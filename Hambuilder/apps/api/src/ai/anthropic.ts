import { projectAiResponseSchema, type ProjectAiBatchItem } from "@hambuilder/shared-types";
import { z } from "zod";

export const ANTHROPIC_MODEL = "claude-haiku-5-5";
const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const MAX_OUTPUT_TOKENS = 32000;

const anthropicMessageSchema = z.object({
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	stop_reason: z.string().nullable(),
});

export class AiGenerationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AiGenerationError";
	}
}

const ANTHROPIC_BATCHES_URL = "https://api.anthropic.com/v1/messages/batches";
const SYNC_BATCH_CONCURRENCY = 3;
const REQUEST_TIMEOUT_MS = 120_000;

const anthropicBatchSchema = z.object({
	id: z.string().min(1),
	processing_status: z.enum(["in_progress", "canceling", "ended"]),
	results_url: z.string().nullable(),
});

const anthropicBatchResultLineSchema = z.object({
	custom_id: z.string().regex(/^prompt-\d+$/),
	result: z.object({
		type: z.string(),
		message: anthropicMessageSchema.optional(),
	}),
});

function anthropicHeaders(apiKey: string) {
	return {
		"content-type": "application/json",
		"x-api-key": apiKey,
		"anthropic-version": "2023-06-01",
	};
}

function messageParams(prompt: string) {
	return {
		model: ANTHROPIC_MODEL,
		max_tokens: MAX_OUTPUT_TOKENS,
		messages: [{ role: "user", content: prompt }],
	};
}

function toAppCodeResponse(message: z.infer<typeof anthropicMessageSchema>) {
	const text = message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("");

	return projectAiResponseSchema.parse({
		text,
		finishReason: message.stop_reason ?? "unknown",
	});
}

function assertOk(response: Response) {
	if (!response.ok) {
		throw new AiGenerationError(`Model API returned HTTP ${response.status}.`);
	}
}

export async function generateAppCode(apiKey: string, prompt: string) {
	const response = await fetch(ANTHROPIC_MESSAGES_URL, {
		method: "POST",
		headers: anthropicHeaders(apiKey),
		body: JSON.stringify(messageParams(prompt)),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	assertOk(response);
	return toAppCodeResponse(anthropicMessageSchema.parse(await response.json()));
}

async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await task(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

// Synchronous batch: each prompt is generated with bounded concurrency, and one failure does not fail the others.
export async function generateAppCodeBatch(apiKey: string, prompts: string[]): Promise<ProjectAiBatchItem[]> {
	return mapWithConcurrency(prompts, SYNC_BATCH_CONCURRENCY, async (prompt, index): Promise<ProjectAiBatchItem> => {
		try {
			return { index, status: "succeeded", ...(await generateAppCode(apiKey, prompt)) };
		} catch {
			return { index, status: "failed", error: "AI generation failed." };
		}
	});
}

// Asynchronous batch: submits prompts to the Anthropic Message Batches API (discounted, processed later).
export async function submitAppCodeBatch(apiKey: string, prompts: string[]) {
	const response = await fetch(ANTHROPIC_BATCHES_URL, {
		method: "POST",
		headers: anthropicHeaders(apiKey),
		body: JSON.stringify({
			requests: prompts.map((prompt, index) => ({
				custom_id: `prompt-${index}`,
				params: messageParams(prompt),
			})),
		}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	assertOk(response);
	return anthropicBatchSchema.parse(await response.json());
}

export async function retrieveAppCodeBatch(apiKey: string, providerBatchId: string) {
	const response = await fetch(`${ANTHROPIC_BATCHES_URL}/${encodeURIComponent(providerBatchId)}`, {
		headers: anthropicHeaders(apiKey),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	assertOk(response);
	return anthropicBatchSchema.parse(await response.json());
}

export async function fetchAppCodeBatchResults(apiKey: string, resultsUrl: string): Promise<ProjectAiBatchItem[]> {
	const response = await fetch(resultsUrl, {
		headers: anthropicHeaders(apiKey),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	assertOk(response);

	const lines = (await response.text()).split("\n").filter((line) => line.trim() !== "");
	const items = lines.map((line): ProjectAiBatchItem => {
		const parsed = anthropicBatchResultLineSchema.parse(JSON.parse(line));
		const index = Number(parsed.custom_id.slice("prompt-".length));
		if (parsed.result.type !== "succeeded" || !parsed.result.message) {
			return { index, status: "failed", error: "AI generation did not complete." };
		}
		try {
			return { index, status: "succeeded", ...toAppCodeResponse(parsed.result.message) };
		} catch {
			return { index, status: "failed", error: "AI generation returned an invalid response." };
		}
	});
	return items.sort((a, b) => a.index - b.index);
}

const structuredGenerationOutputSchema = z.object({
	summary: z
		.string()
		.trim()
		.min(1)
		.transform((summary) => summary.slice(0, 240)),
	upsertFiles: z
		.array(z.object({ path: z.string().min(1).max(1024), content: z.string().max(512_000) }))
		.max(80)
		.default([]),
	deletePaths: z.array(z.string().min(1).max(1024)).max(80).default([]),
});

export async function generateStructuredAppChanges(
	apiKey: string,
	input: {
		prompt: string;
		templateName: string;
		existingPaths: string[];
	},
) {
	const systemPrompt = [
		"You are Hambuilder's full-stack code generator.",
		`Target template: ${input.templateName}.`,
		`Existing project files: ${input.existingPaths.join(", ") || "none"}.`,
			"Generate clean React + TypeScript (TSX) + Tailwind CSS components in src/App.tsx (and Hono TypeScript routes in src/worker.ts or src/index.ts when backend is needed).",
		"Backend data uses the project's own D1 database, bound as c.env.DB in the Hono worker. Put schema changes in new migrations/NNNN_name.sql files and never edit an existing migration.",
		"Use this REST convention for backend routes so the preview and the deployed app behave the same: GET /api/health returns {\"status\":\"ok\"}; each table <name> is served at GET and POST /api/<name> and at GET, PATCH and DELETE /api/<name>/:id, where :id is the table's primary key. Use the table name exactly as created in the migration. Row bodies and responses are JSON objects, and list responses are JSON arrays.",
		"Never put secrets, API keys, or passwords in source files; read them from the Worker environment.",
		"Do NOT replace index.html with a standalone HTML-only app when building a React/Vite template.",
		"Apply targeted file modifications instead of regenerating unrelated files.",
		"Never include secrets, .env files, .git, or node_modules.",
		'Respond ONLY with valid JSON: {"summary": string, "upsertFiles": [{"path": string, "content": string}], "deletePaths": string[]}.',
	].join("\n");

	const response = await fetch(ANTHROPIC_MESSAGES_URL, {
		method: "POST",
		headers: anthropicHeaders(apiKey),
		body: JSON.stringify({
			model: ANTHROPIC_MODEL,
			max_tokens: MAX_OUTPUT_TOKENS,
			system: systemPrompt,
			messages: [{ role: "user", content: input.prompt }],
		}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	assertOk(response);
	const { text, finishReason } = toAppCodeResponse(anthropicMessageSchema.parse(await response.json()));
	if (finishReason === "max_tokens") {
		throw new AiGenerationError("AI response was too long to finish. Try a smaller change.");
	}
	return parseStructuredOutput(text);
}

function parseStructuredOutput(text: string) {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) {
		throw new AiGenerationError("AI returned no JSON object. Try again.");
	}
	let json: unknown;
	try {
		json = JSON.parse(text.slice(start, end + 1));
	} catch {
		throw new AiGenerationError("AI returned invalid JSON. Try again.");
	}
	const result = structuredGenerationOutputSchema.safeParse(json);
	if (!result.success) {
		console.error(
			JSON.stringify({
				event: "ai_output_shape_invalid",
				issues: result.error.issues.slice(0, 5).map((issue) => ({
					path: issue.path.join("."),
					code: issue.code,
				})),
			}),
		);
		throw new AiGenerationError("AI returned an unexpected response shape. Try again.");
	}
	return result.data;
}
