import { assertSafeProjectFilePath } from "@hambuilder/virtual-fs";
import { z } from "zod";
import {
	ANTHROPIC_MESSAGES_URL,
	ANTHROPIC_MODEL,
	APP_GENERATION_RULES,
	AiGenerationError,
	anthropicHeaders,
	assertOk,
	generateStructuredAppChanges,
} from "./anthropic";
import { findSyntaxErrors } from "./code-validation";

// Parallel generation: one planning call decides the file set, then every file is written by its own
// small call. This keeps each model response short, so complex apps finish in about the time of the
// largest file instead of the time of the whole app, and no single response has to hold the full app.

const PLAN_MAX_TOKENS = 8192;
const FILE_MAX_TOKENS = 64000;
const PLAN_TIMEOUT_MS = 120_000;
const FILE_TIMEOUT_MS = 300_000;
const FILE_CONCURRENCY = 8;
const MAX_PLANNED_FILES = 60;

const plannedFileSchema = z.object({
	path: z.string().min(1).max(1024),
	action: z.enum(["create", "edit", "delete"]),
	purpose: z.string().max(600).default(""),
	interface: z.string().max(800).default(""),
});

const planSchema = z.object({
	summary: z
		.string()
		.trim()
		.min(1)
		.transform((summary) => summary.slice(0, 240)),
	files: z.array(plannedFileSchema).max(MAX_PLANNED_FILES),
});

const messageSchema = z.object({
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	stop_reason: z.string().nullable(),
});

export type PlannedFile = z.infer<typeof plannedFileSchema>;
export type AppPlan = z.infer<typeof planSchema>;

type GenerationInput = {
	prompt: string;
	templateName: string;
	existingPaths: string[];
	// Returns the current content of an existing project file, or null when it is unavailable.
	readExisting: (path: string) => Promise<string | null>;
	signal?: AbortSignal;
	onFile?: (path: string, action: "edit" | "create") => void;
};

async function callModel(
	apiKey: string,
	options: { system: string; user: string; maxTokens: number; timeoutMs: number; signal?: AbortSignal },
) {
	const timeout = AbortSignal.timeout(options.timeoutMs);
	const response = await fetch(ANTHROPIC_MESSAGES_URL, {
		method: "POST",
		headers: anthropicHeaders(apiKey),
		body: JSON.stringify({
			model: ANTHROPIC_MODEL,
			max_tokens: options.maxTokens,
			system: options.system,
			messages: [{ role: "user", content: options.user }],
		}),
		signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
	});
	assertOk(response);
	const message = messageSchema.parse(await response.json());
	return {
		text: message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join(""),
		truncated: message.stop_reason === "max_tokens",
	};
}

function toPublicError(error: unknown): Error {
	if (error instanceof AiGenerationError) return error;
	if (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name)) {
		return new AiGenerationError("The AI service timed out before it could finish. Try a shorter prompt and retry.");
	}
	if (error instanceof TypeError) {
		return new AiGenerationError("Could not connect to the AI service. Check the connection and try again.");
	}
	return new AiGenerationError("The AI service returned an unexpected response. Please retry.");
}

function parsePlan(text: string): AppPlan {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) {
		throw new AiGenerationError("AI returned no plan. Try again.");
	}
	let json: unknown;
	try {
		json = JSON.parse(text.slice(start, end + 1));
	} catch {
		throw new AiGenerationError("AI returned an invalid plan. Try again.");
	}
	const parsed = planSchema.safeParse(json);
	if (!parsed.success) {
		throw new AiGenerationError("AI returned an unexpected plan. Try again.");
	}
	// Reject unsafe paths here so no generated file is requested under a path that cannot be saved.
	const seen = new Set<string>();
	const files: PlannedFile[] = [];
	for (const file of parsed.data.files) {
		const path = assertSafeProjectFilePath(file.path);
		if (seen.has(path)) continue;
		seen.add(path);
		files.push({ ...file, path });
	}
	return { summary: parsed.data.summary, files };
}

async function planApp(apiKey: string, input: GenerationInput): Promise<AppPlan> {
	const system = [
		"You are Hambuilder's software architect. You decide which files make up a web app before any code is written.",
		`Target template: ${input.templateName}.`,
		`Existing project files: ${input.existingPaths.join(", ") || "none"}.`,
		"Plan a complete, polished product around the user's actual use case. Think through the screens, the data, and the file structure. Size the file count to the app: a small tool needs a few files, a large app can use up to 60, with one component per file where that keeps things clear.",
		"For each file give: path; action (create for a new file, edit for an existing file that must change, delete for a file to remove); purpose (one sentence); and interface (the exports it provides, the props or types other files rely on, and the project files it imports). Files are written in parallel from this plan, so interfaces must match exactly across files.",
		"List only files that must be created, changed, or deleted. Leave untouched files out.",
		...APP_GENERATION_RULES,
		'Respond ONLY with valid JSON: {"summary": string, "files": [{"path": string, "action": "create" | "edit" | "delete", "purpose": string, "interface": string}]}.',
	].join("\n");
	const { text, truncated } = await callModel(apiKey, {
		system,
		user: input.prompt,
		maxTokens: PLAN_MAX_TOKENS,
		timeoutMs: PLAN_TIMEOUT_MS,
		signal: input.signal,
	});
	if (truncated) throw new AiGenerationError("The app plan was too large. Try a shorter prompt.");
	return parsePlan(text);
}

// Models sometimes wrap a file in a markdown fence even when told not to.
function stripFence(text: string): string {
	const trimmed = text.trim();
	const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
	return fenced ? fenced[1] : trimmed;
}

async function writeFile(
	apiKey: string,
	input: GenerationInput,
	plan: AppPlan,
	file: PlannedFile,
	current: string | null,
	signal: AbortSignal,
	repairErrors?: string,
): Promise<string> {
	const system = [
		"You are Hambuilder's code generator. You write exactly one file of a web app. Other files are being written in parallel from the same plan, so use the interfaces exactly as planned.",
		`Target template: ${input.templateName}.`,
		"Write the complete final content of the target file, polished and production quality. Import only paths and names that the plan or the existing files define.",
		"Output only the raw file content: no markdown fences, no explanation, no JSON.",
		...APP_GENERATION_RULES,
	].join("\n");
	const planLines = plan.files
		.filter((item) => item.action !== "delete")
		.map((item) => `- ${item.path}: ${item.purpose}${item.interface ? ` | interface: ${item.interface}` : ""}`)
		.join("\n");
	const user = [
		`User request:\n${input.prompt}`,
		`App summary: ${plan.summary}`,
		`Full file plan:\n${planLines}`,
		`Target file: ${file.path}\nTarget purpose: ${file.purpose}\nTarget interface: ${file.interface}`,
		current !== null
			? `Current content of ${file.path} (edit it and keep unrelated parts unchanged):\n<current>\n${current}\n</current>`
			: "This is a new file.",
		repairErrors
			? `Your previous output had syntax errors. Fix them and return the complete corrected file:\n${repairErrors}`
			: "",
		`Return only the complete content of ${file.path}.`,
	]
		.filter(Boolean)
		.join("\n\n");
	const { text, truncated } = await callModel(apiKey, {
		system,
		user,
		maxTokens: FILE_MAX_TOKENS,
		timeoutMs: FILE_TIMEOUT_MS,
		signal,
	});
	if (truncated) {
		throw new AiGenerationError(`${file.path} is too large for one pass. Split it into smaller files and retry.`);
	}
	const content = stripFence(text);
	if (!content) throw new AiGenerationError(`The model returned an empty ${file.path}.`);
	return `${content.replace(/\s+$/, "")}\n`;
}

async function generateFile(apiKey: string, input: GenerationInput, plan: AppPlan, file: PlannedFile, signal: AbortSignal) {
	const current = file.action === "edit" ? await input.readExisting(file.path) : null;
	let content = await writeFile(apiKey, input, plan, file, current, signal);
	let errors = findSyntaxErrors([{ path: file.path, content }]);
	if (errors.length > 0) {
		content = await writeFile(apiKey, input, plan, file, current, signal, errors.join("\n"));
		errors = findSyntaxErrors([{ path: file.path, content }]);
		if (errors.length > 0) {
			throw new AiGenerationError(`Generated code has syntax errors. ${errors[0]}`);
		}
	}
	return { path: file.path, content };
}

export async function generateAppChangesInParallel(apiKey: string, input: GenerationInput) {
	const startedAt = Date.now();
	let plan: AppPlan;
	try {
		plan = await planApp(apiKey, input);
	} catch (error) {
		if (input.signal?.aborted) throw error;
		console.error(
			JSON.stringify({
				event: "app_plan_failed",
				errorName: error instanceof Error ? error.name : "UnknownError",
				errorMessage: error instanceof Error ? error.message.slice(0, 300) : "Unknown error",
			}),
		);
		// A failed plan falls back to the single-call generator, so the build still finishes.
		return generateStructuredAppChanges(apiKey, {
			prompt: input.prompt,
			templateName: input.templateName,
			existingPaths: input.existingPaths,
			signal: input.signal,
			onFile: input.onFile,
		});
	}
	const planMs = Date.now() - startedAt;

	const existing = new Set(input.existingPaths);
	const writes = plan.files
		.filter((file) => file.action !== "delete")
		.map((file) => ({ ...file, action: existing.has(file.path) ? ("edit" as const) : ("create" as const) }));
	const deletePaths = plan.files
		.filter((file) => file.action === "delete" && existing.has(file.path))
		.map((file) => file.path);

	// Show every planned file right away, before any content is written.
	for (const file of writes) input.onFile?.(file.path, file.action);

	const controller = new AbortController();
	const cancel = () => controller.abort();
	input.signal?.addEventListener("abort", cancel, { once: true });
	try {
		let next = 0;
		const slots: ({ path: string; content: string } | undefined)[] = Array.from({ length: writes.length });
		const workers = Array.from({ length: Math.min(FILE_CONCURRENCY, writes.length) }, async () => {
			while (next < writes.length) {
				const index = next++;
				slots[index] = await generateFile(apiKey, input, plan, writes[index], controller.signal);
			}
		});
		await Promise.all(workers);
		const upsertFiles = slots.filter((file): file is { path: string; content: string } => file !== undefined);
		console.info(
			JSON.stringify({
				event: "app_generation_parallel_completed",
				fileCount: upsertFiles.length,
				planMs,
				durationMs: Date.now() - startedAt,
			}),
		);
		return { summary: plan.summary, upsertFiles, deletePaths };
	} catch (error) {
		// Stop the remaining file requests as soon as one fails.
		controller.abort();
		if (input.signal?.aborted) throw error;
		console.error(
			JSON.stringify({
				event: "app_generation_parallel_failed",
				durationMs: Date.now() - startedAt,
				errorName: error instanceof Error ? error.name : "UnknownError",
				errorMessage: error instanceof Error ? error.message.slice(0, 300) : "Unknown error",
			}),
		);
		throw toPublicError(error);
	} finally {
		input.signal?.removeEventListener("abort", cancel);
	}
}
