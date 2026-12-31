import {
	projectAiResponseSchema,
	sanitizeUserFacingText,
	type AiFailureReason,
	type ProjectAiBatchItem,
} from "@hambuilder/shared-types";
import { z } from "zod";

export type { AiFailureReason };

export const ANTHROPIC_MODEL = "claude-haiku-5-5";
export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const MAX_OUTPUT_TOKENS = 128000;
const MAX_TEXT_OUTPUT_TOKENS = 4096;
const MAX_GENERATION_CONTINUATIONS = 2;

const anthropicUsageSchema = z
	.object({
		input_tokens: z.number().optional(),
		output_tokens: z.number().optional(),
		cache_creation_input_tokens: z.number().optional(),
		cache_read_input_tokens: z.number().optional(),
	})
	.optional();

const anthropicMessageSchema = z.object({
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	stop_reason: z.string().nullable(),
	usage: anthropicUsageSchema,
});

export type AiUsageSource = "provider" | "partial_stream" | "unavailable";

export type AiBudgetSettlement = (outcome: {
	inputTokens?: number;
	outputTokens?: number;
	usageSource: AiUsageSource;
	estimatedInputTokens?: number;
	consumedRetry?: boolean;
	label?: string;
}) => Promise<void>;

export type AiCallReserveHook = (info: {
	estimatedInputTokens: number;
	maxOutputTokens: number;
	isRetry: boolean;
}) => Promise<AiBudgetSettlement>;

export function estimateAiInputTokens(system: string, user: string | unknown[]): number {
	let chars = system.length;
	let imageTokens = 0;
	if (typeof user === "string") {
		chars += user.length;
	} else if (Array.isArray(user)) {
		for (const part of user) {
			if (part && typeof part === "object") {
				const rec = part as { type?: unknown; text?: unknown };
				if (rec.type === "image") {
					imageTokens += 1600;
				} else if (typeof rec.text === "string") {
					chars += rec.text.length;
				} else {
					chars += JSON.stringify(part).length;
				}
			}
		}
	}
	return Math.max(100, Math.ceil(chars / 4) + imageTokens);
}

export type AiTokenUsage = {
	inputTokens: number;
	outputTokens: number;
	cacheCreationInputTokens?: number;
	cacheReadInputTokens?: number;
};

export class AiGenerationError extends Error {
	constructor(
		message: string,
		readonly reason: AiFailureReason = "unknown",
		readonly status?: number,
	) {
		super(message);
		this.name = "AiGenerationError";
	}
}

const ANTHROPIC_BATCHES_URL = "https://api.anthropic.com/v1/messages/batches";
const SYNC_BATCH_CONCURRENCY = 3;
const REQUEST_TIMEOUT_MS = 120_000;
const APP_GENERATION_TIMEOUT_MS = 300_000;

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

export function anthropicHeaders(apiKey: string) {
	return {
		"content-type": "application/json",
		"x-api-key": apiKey,
		"anthropic-version": "2023-06-01",
	};
}

function messageParams(prompt: string, maxTokens = MAX_OUTPUT_TOKENS) {
	return {
		model: ANTHROPIC_MODEL,
		max_tokens: maxTokens,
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

export function assertOk(response: Response) {
	if (!response.ok) {
		if (response.status === 429) {
			throw new AiGenerationError(
				"The AI service is temporarily rate-limited. Please wait and retry.",
				"rate_limited",
				response.status,
			);
		}
		if (response.status === 401 || response.status === 403) {
			throw new AiGenerationError(
				`AI provider rejected the API key (HTTP ${response.status}).`,
				"http",
				response.status,
			);
		}
		throw new AiGenerationError(
			`Model API returned HTTP ${response.status}.`,
			"http",
			response.status,
		);
	}
}

export async function generateAppCode(
	apiKey: string,
	prompt: string,
	onUsage?: (usage: AiTokenUsage) => void | Promise<void>,
) {
	const startedAt = Date.now();
	const response = await fetch(ANTHROPIC_MESSAGES_URL, {
		method: "POST",
		headers: anthropicHeaders(apiKey),
		body: JSON.stringify(messageParams(prompt)),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) {
		console.info(
			JSON.stringify({
				event: "ai_call",
				label: "generate_app_code",
				attempt: 1,
				outcome: "http_error",
				status: response.status,
				durationMs: Date.now() - startedAt,
			}),
		);
		assertOk(response);
	}
	const message = anthropicMessageSchema.parse(await response.json());
	const usage = {
		inputTokens: message.usage?.input_tokens ?? 0,
		outputTokens: message.usage?.output_tokens ?? 0,
	};
	console.info(
		JSON.stringify({
			event: "ai_call",
			label: "generate_app_code",
			attempt: 1,
			outcome: "completed",
			status: response.status,
			stopReason: message.stop_reason ?? "unknown",
			inputTokens: message.usage?.input_tokens,
			outputTokens: message.usage?.output_tokens,
			durationMs: Date.now() - startedAt,
		}),
	);
	await onUsage?.(usage);
	return toAppCodeResponse(message);
}

async function completeText(
	apiKey: string,
	prompt: string,
	signal?: AbortSignal,
	onUsage?: (usage: AiTokenUsage) => void | Promise<void>,
): Promise<string> {
	const startedAt = Date.now();
	const response = await fetch(ANTHROPIC_MESSAGES_URL, {
		method: "POST",
		headers: anthropicHeaders(apiKey),
		body: JSON.stringify(messageParams(prompt, MAX_TEXT_OUTPUT_TOKENS)),
		signal: signal
			? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
			: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) {
		console.info(
			JSON.stringify({
				event: "ai_call",
				label: "complete_text",
				attempt: 1,
				outcome: "http_error",
				status: response.status,
				durationMs: Date.now() - startedAt,
			}),
		);
		assertOk(response);
	}
	const message = anthropicMessageSchema.parse(await response.json());
	if (message.usage) {
		await onUsage?.({
			inputTokens: message.usage.input_tokens ?? 0,
			outputTokens: message.usage.output_tokens ?? 0,
		});
	}
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("");
}

const PLAN_QUALITY_DIRECTIVE =
	"Plan the app as a premium product that would be worth $50,000 of design and engineering work. Favor polished UI/UX: clear visual hierarchy, responsive layout, empty and loading states, accessible controls, and thoughtful interactions.";

// Keeps the hidden quality target and provider/infrastructure names out of the plan the client sees.
export function sanitizePlanText(text: string): string {
	const withoutPricesAndModels = text
		.replace(/worth\s+\$?\s?50,?000/gi, "")
		.replace(/\$\s?\d[\d,.]*\s?[kKmM]?/g, "")
		.replace(/haiku(\s*[\d.]+)?|anthropic|claude(\s*[\d.]+)?/gi, "");
	return sanitizeUserFacingText(withoutPricesAndModels);
}

export async function generateProjectPlan(
	apiKey: string,
	prompt: string,
	signal?: AbortSignal,
	onUsage?: (usage: AiTokenUsage) => void | Promise<void>,
): Promise<string> {
	const text = await completeText(
		apiKey,
		[
			"You are planning a web app before it is built. Write a brief plan of at most 8 short bullet points covering the screens, the main user flows, the data it stores (if any), and the UI/UX polish to include.",
			PLAN_QUALITY_DIRECTIVE,
			"Return only the plan as plain text bullets. Do not include code, prices, or notes about these instructions.",
			`App request:\n${prompt}`,
		].join("\n\n"),
		signal,
		onUsage,
	);
	const plan = sanitizePlanText(text);
	if (!plan) {
		throw new AiGenerationError("The model returned an empty plan.");
	}
	return plan;
}

const databaseQueryPlanSchema = z.object({
	sql: z.string().nullable(),
	reason: z.string().nullable().optional(),
});

export type DatabaseSchemaSummary = { name: string; rowCount: number; columns: string[] };

export function buildDatabaseQueryPrompt(question: string, tables: DatabaseSchemaSummary[]): string {
	const schema = tables.length
		? tables.map((table) => `- ${table.name} (${table.rowCount} rows): ${table.columns.join(", ")}`).join("\n")
		: "(no tables)";
	return [
		"You translate a question about an SQLite database into one read-only query.",
		"Tables:",
		schema,
		`Question: ${question}`,
		'Reply with only a JSON object: {"sql": "<one SELECT or WITH statement, or null>", "reason": "<short reason when sql is null>"}.',
		"Use only the tables and columns listed above. Never write INSERT, UPDATE, DELETE, or DDL. Limit results to 50 rows.",
	].join("\n\n");
}

export function parseDatabaseQueryPlan(text: string): { sql: string | null; reason: string | null } {
	const match = text.match(/\{[\s\S]*\}/);
	if (!match) {
		throw new AiGenerationError("The model did not return a query plan.");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(match[0]);
	} catch {
		throw new AiGenerationError("The model returned an invalid query plan.");
	}
	const plan = databaseQueryPlanSchema.safeParse(parsed);
	if (!plan.success) {
		throw new AiGenerationError("The model returned an invalid query plan.");
	}
	return { sql: plan.data.sql, reason: plan.data.reason ?? null };
}

export function buildDatabaseAnswerPrompt(
	question: string,
	sql: string,
	columns: string[],
	rows: Record<string, unknown>[],
): string {
	return [
		"Answer the user's question about their database using only the query result below.",
		`Question: ${question}`,
		`Query: ${sql}`,
		`Columns: ${columns.join(", ") || "(none)"}`,
		`Rows (JSON, ${rows.length} shown): ${JSON.stringify(rows)}`,
		"Answer briefly in plain text. If the rows do not contain the answer, say so.",
	].join("\n\n");
}

export async function planDatabaseQuery(
	apiKey: string,
	question: string,
	tables: DatabaseSchemaSummary[],
	options?: { signal?: AbortSignal; onUsage?: (usage: AiTokenUsage) => void | Promise<void> },
) {
	return parseDatabaseQueryPlan(
		await completeText(apiKey, buildDatabaseQueryPrompt(question, tables), options?.signal, options?.onUsage),
	);
}

export async function answerDatabaseQuestion(
	apiKey: string,
	question: string,
	sql: string,
	columns: string[],
	rows: Record<string, unknown>[],
	options?: { signal?: AbortSignal; onUsage?: (usage: AiTokenUsage) => void | Promise<void> },
): Promise<string> {
	return (
		await completeText(
			apiKey,
			buildDatabaseAnswerPrompt(question, sql, columns, rows),
			options?.signal,
			options?.onUsage,
		)
	).trim();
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
export async function generateAppCodeBatch(
	apiKey: string,
	prompts: string[],
	options?: {
		beforeCall?: () => void | Promise<void>;
		onUsage?: (usage: AiTokenUsage) => void | Promise<void>;
		reserveCall?: AiCallReserveHook;
	},
): Promise<ProjectAiBatchItem[]> {
	return mapWithConcurrency(prompts, SYNC_BATCH_CONCURRENCY, async (prompt, index): Promise<ProjectAiBatchItem> => {
		let settle: AiBudgetSettlement | undefined;
		let reported: AiTokenUsage | undefined;
		const estimatedInputTokens = estimateAiInputTokens("", prompt);
		try {
			if (options?.reserveCall) {
				settle = await options.reserveCall({
					estimatedInputTokens,
					maxOutputTokens: MAX_OUTPUT_TOKENS,
					isRetry: false,
				});
			} else {
				await options?.beforeCall?.();
			}
			const generated = await generateAppCode(apiKey, prompt, async (usage) => {
				reported = usage;
				if (!settle) await options?.onUsage?.(usage);
			});
			return { index, status: "succeeded", ...generated };
		} catch (error) {
			if (error instanceof AiGenerationError && error.reason === "budget_exceeded") {
				return { index, status: "failed", error: error.message.slice(0, 200) };
			}
			return { index, status: "failed", error: "AI generation failed." };
		} finally {
			if (settle) {
				await settle({
					inputTokens: reported?.inputTokens ?? 0,
					outputTokens: reported?.outputTokens ?? 0,
					usageSource: reported ? "provider" : "unavailable",
					estimatedInputTokens,
					consumedRetry: false,
					label: "ai_batch",
				}).catch(() => undefined);
			}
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

export async function fetchAppCodeBatchResults(
	apiKey: string,
	resultsUrl: string,
	onUsage?: (usage: AiTokenUsage) => void | Promise<void>,
): Promise<ProjectAiBatchItem[]> {
	const response = await fetch(resultsUrl, {
		headers: anthropicHeaders(apiKey),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	assertOk(response);

	const lines = (await response.text()).split("\n").filter((line) => line.trim() !== "");
	let batchInput = 0;
	let batchOutput = 0;
	const items = lines.map((line): ProjectAiBatchItem => {
		const parsed = anthropicBatchResultLineSchema.parse(JSON.parse(line));
		const index = Number(parsed.custom_id.slice("prompt-".length));
		if (parsed.result.message?.usage) {
			batchInput += parsed.result.message.usage.input_tokens ?? 0;
			batchOutput += parsed.result.message.usage.output_tokens ?? 0;
		}
		if (parsed.result.type !== "succeeded" || !parsed.result.message) {
			return { index, status: "failed", error: "AI generation did not complete." };
		}
		try {
			return { index, status: "succeeded", ...toAppCodeResponse(parsed.result.message) };
		} catch {
			return { index, status: "failed", error: "AI generation returned an invalid response." };
		}
	});
	if (batchInput > 0 || batchOutput > 0) {
		await onUsage?.({ inputTokens: batchInput, outputTokens: batchOutput });
	}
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

const STREAMED_PATH_PATTERN = /"path"\s*:\s*"((?:[^"\\]|\\.){1,1024})"/g;
const STREAMED_PATH_LOOKBEHIND = 1100;

export async function readAnthropicMessageStream(
	response: Response,
	options?: {
		onTextDelta?: (chunk: string, fullText: string) => void;
		onFirstToken?: () => void;
	},
): Promise<{ text: string; finishReason: string | undefined; usage: AiTokenUsage }> {
	const reader = response.body?.getReader();
	if (!reader) {
		throw new AiGenerationError("AI returned an empty response. Try again.", "invalid_output");
	}
	const decoder = new TextDecoder();
	let buffer = "";
	let text = "";
	let finishReason: string | undefined;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheCreationInputTokens = 0;
	let cacheReadInputTokens = 0;

	const applyUsage = (usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
	}) => {
		if (!usage) return;
		if (typeof usage.input_tokens === "number") inputTokens = Math.max(inputTokens, usage.input_tokens);
		if (typeof usage.output_tokens === "number") outputTokens = Math.max(outputTokens, usage.output_tokens);
		if (typeof usage.cache_creation_input_tokens === "number") {
			cacheCreationInputTokens = Math.max(cacheCreationInputTokens, usage.cache_creation_input_tokens);
		}
		if (typeof usage.cache_read_input_tokens === "number") {
			cacheReadInputTokens = Math.max(cacheReadInputTokens, usage.cache_read_input_tokens);
		}
	};

	const handleEvent = (event: {
		type?: string;
		message?: {
			usage?: {
				input_tokens?: number;
				output_tokens?: number;
				cache_creation_input_tokens?: number;
				cache_read_input_tokens?: number;
			};
		};
		delta?: { type?: string; text?: string; stop_reason?: string };
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			cache_creation_input_tokens?: number;
			cache_read_input_tokens?: number;
		};
		error?: { message?: string };
	}) => {
		if (event.type === "error") {
			throw new AiGenerationError(event.error?.message ?? "AI generation failed. Try again.", "http");
		}
		if (event.type === "message_start" && event.message?.usage) {
			applyUsage(event.message.usage);
		}
		if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
			options?.onFirstToken?.();
			const chunk = event.delta.text ?? "";
			text += chunk;
			options?.onTextDelta?.(chunk, text);
		}
		if (event.type === "message_delta") {
			if (event.delta?.stop_reason) finishReason = event.delta.stop_reason;
			applyUsage(event.usage);
		}
	};

	const handleFrame = (frame: string) => {
		const data = frame
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trim())
			.join("");
		if (data && data !== "[DONE]") {
			handleEvent(JSON.parse(data));
		}
	};

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let boundary = buffer.match(/\r?\n\r?\n/);
			while (boundary?.index !== undefined) {
				handleFrame(buffer.slice(0, boundary.index));
				buffer = buffer.slice(boundary.index + boundary[0].length);
				boundary = buffer.match(/\r?\n\r?\n/);
			}
		}
		buffer += decoder.decode();
		if (buffer.trim()) handleFrame(buffer);
	} catch (error) {
		await reader.cancel().catch(() => undefined);
		if (error instanceof AiGenerationError) {
			(error as AiGenerationError & { partialUsage?: AiTokenUsage }).partialUsage = {
				inputTokens,
				outputTokens,
				cacheCreationInputTokens,
				cacheReadInputTokens,
			};
		}
		throw error;
	}

	return {
		text,
		finishReason,
		usage: { inputTokens, outputTokens, cacheCreationInputTokens, cacheReadInputTokens },
	};
}

async function readStructuredStream(
	response: Response,
	onFile?: (path: string) => void,
	onFirstToken?: () => void,
) {
	const seenPaths = new Set<string>();
	let scannedUpTo = 0;

	return readAnthropicMessageStream(response, {
		onFirstToken,
		onTextDelta: (_chunk, text) => {
			if (!onFile) return;
			const from = Math.max(0, scannedUpTo - STREAMED_PATH_LOOKBEHIND);
			for (const match of text.slice(from).matchAll(STREAMED_PATH_PATTERN)) {
				const path = JSON.parse(`"${match[1]}"`) as string;
				if (!seenPaths.has(path)) {
					seenPaths.add(path);
					onFile(path);
				}
			}
			scannedUpTo = text.length;
		},
	});
}

// Static rules shared by the single-call and per-file generators.
export type GenerationMode = "frontend" | "fullstack";
export type DatabaseDialect = "d1" | "hyperdrive-postgres";

export type ImageInput = { mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; data: string };

// Rules that only apply when the project has a backend, sign-in or the built-in cloud.
const BACKEND_RULE_PREFIXES = [
	"Protected template files",
	"CANONICAL FULLSTACK STRUCTURE",
	"Sign-in uses the built-in cloud",
	"File storage is built in",
	"Backend data uses",
	"CLOUD PRO POSTGRESQL",
	"Use this REST convention",
	"When the app shows data",
	"Frontend lists backed",
	"When the user asks to connect",
	"Never put secrets",
];

const UI_UX_DEFOCUS_PATTERNS = [
	/\b(?:defocus|de-focus|deprioritize|de-prioritize|ignore|skip|omit|don'?t\s+(?:focus|optimize|prioritize|spend\s+(?:effort|tokens))(?:\s+on)?)\s+(?:the\s+)?(?:ui\/?ux|ui\s+and\s+ux|ui|ux|visual\s+design|styling|aesthetics|frontend\s+polish)\b/i,
	/\bfocus\s+(?:only|solely|exclusively|purely)\s+on\s+(?:the\s+)?(?:backend|api|database|sql|schema|logic|security|performance|algorithms?|data\s+model)\b/i,
	/\b(?:focus\s+on\s+.{1,60}\s+)?instead\s+of\s+(?:the\s+)?(?:ui\/?ux|ui|ux|styling|visual\s+design)\b/i,
	/\bminimal\s+(?:unpolished|barebones|basic)\s+(?:ui|interface|frontend)\b/i,
];

export function shouldPrioritizeUiUx(prompt?: string): boolean {
	if (!prompt?.trim()) return true;
	return !UI_UX_DEFOCUS_PATTERNS.some((pattern) => pattern.test(prompt));
}

export function selectDesignDirection(prompt?: string): string {
	if (!shouldPrioritizeUiUx(prompt)) return "";
	const lower = (prompt ?? "").toLowerCase();
	const prefix =
		"Honor exact hex colors, theme polarity (light/dark), or visual styles named by the user first; otherwise apply this cohesive domain design system:";
	if (/\b(stripe|mesh gradient|blurple)\b/.test(lower)) {
		return `${prefix} Iconic Stripe kinetic craft — full-saturation vivid diagonal angled hero mesh gradient (#A960EE violet, #FF333D / #FF7A59 coral-red, #90E0FF / #00D4FF electric cyan, #FFCB57 warm gold over #635BFF blurple at crisp full chroma, NEVER washed-out pale pastels or whitespace-padded hex strings) sloping cleanly onto #FFFFFF / #F6F9FC canvas with generous bottom clearance + relative z-10 solid background on following sections so scrolling NEVER overlaps Hero sections, deep midnight slate ink (#0A2540 / #425466), hairline #E3E8EE borders, Google Fonts "Inter" + "JetBrains Mono" with tabular-nums, real Recharts charts when charts are requested, clean human-readable IDs (pi_demo_001, never raw userId UUID prefixes), and GPU-smooth waves & drawer transitions.`;
	}
	if (/\b(linear|issue tracker|issue|ticket|sprint|backlog|devtools|monochrome dark|obsidian)\b/.test(lower)) {
		return `${prefix} Precision monochrome dark workspace — deep graphite surfaces (#08090A sidebar, #0F1012 primary canvas, #16171B elevated panels/modals), 1px hairline rgba(255,255,255,0.08) borders, high-contrast ink (#F7F8F8 primary, #8A8F98 secondary, #5E646E metadata), crisp indigo accent (#5E6AD2), "Inter" + "JetBrains Mono" with tabular-nums, instant keyboard-first popovers & command palette, and fluid 150ms–220ms cubic-bezier drawer/route transitions.`;
	}
	if (/\b(wallet|ledger|fintech|bank|payment|checkout|invoice|payroll|expense|treasury|trading|crypto)\b/.test(lower)) {
		return `${prefix} Financial precision aesthetic — crisp alabaster canvas (#F8FAFC) with elevated pure-white surfaces (#FFFFFF), 1px slate hairlines (#E2E8F0), high-contrast ink (#0F172A / #475569), deep emerald primary accent (#047857 hover #065F46), Google Font pairing "Plus Jakarta Sans" + "JetBrains Mono", tabular-nums for every monetary/numeric figure, compact KPI strip above the primary ledger table, and semantic status pills.`;
	}
	if (/\b(message|messaging|chat|inbox|realtime|forum|community|social|comments|dm|thread)\b/.test(lower)) {
		return `${prefix} Tactile conversational workspace — warm stone canvas (#F7F3EE) with crisp white message surfaces (#FFFFFF), subtle warm borders (#E7E0D8), deep charcoal ink (#1C1917), rich terracotta/cobalt brand accent, Google Font "Inter" or "DM Sans", master-detail or focused thread shell with sticky compose dock, sender badges, relative timestamps, and instant inline optimistic feedback.`;
	}
	if (/\b(health|medical|clinic|habit|fitness|wellness|journal|recipe|yoga|booking|spa|appointment)\b/.test(lower)) {
		return `${prefix} Calm studio aesthetic — soft off-white canvas (#FAF9F6), elevated paper cards (#FFFFFF), subtle stone borders (#E5E7EB), deep forest/teal accent (#0F766E hover #115E59), generous breathing room (24px–32px section padding), "Plus Jakarta Sans" headings with tight tracking, clear streak/progress indicators, and frictionless single-click actions.`;
	}
	if (/\b(analytics|dashboard|crm|inventory|admin|ops|monitor|telemetry|pipeline|erp|support|hr)\b/.test(lower)) {
		return `${prefix} High-craft workspace console — crisp light workspace (#F8FAFC canvas, #FFFFFF elevated panels, #E2E8F0 1px borders) or obsidian dark console when requested, indigo-free primary cobalt/teal accent (#0F766E or #2563EB), Google Font "Inter" + "JetBrains Mono" with tabular-nums, persistent left navigation rail + clean top context bar with search/primary CTA, and compact scannable rows.`;
	}
	if (/\b(store|shop|marketplace|commerce|catalog|ecommerce|pricing|product showcase|saas showcase|agency|portfolio)\b/.test(lower)) {
		return `${prefix} Kinetic editorial storefront — luminous high-contrast canvas with layered translucent/glass surfaces, expressive "Plus Jakarta Sans" display typography (-0.03em tracking) paired with crisp body copy, ambient GPU hero motion (flowing canvas or translate3d aurora orbs), scroll-triggered section reveals, tactile card hover depth, and smooth slide-over drawers/modals.`;
	}
	return `${prefix} Modern editorial craft — clean bright canvas (#FAFAFA), layered elevated white surfaces (#FFFFFF) with 1px neutral hairlines (#E4E4E7), high-contrast ink (#09090B / #52525B), distinctive single brand accent tailored to the product topic (avoid default Indigo+Slate boilerplate), "Plus Jakarta Sans" headings with tight tracking (-0.025em), intentional above-the-fold focal hierarchy, balanced whitespace, and smooth ambient & micro-interactive motion.`;
}

export function uiUxGuidanceRules(prompt?: string): string[] {
	if (shouldPrioritizeUiUx(prompt)) {
		const direction = selectDesignDirection(prompt);
		return [
			"UI/UX PRIORITY: Treat visual craft, hierarchy, and usability as a primary deliverable. Establish a cohesive domain-tailored visual system (3-level surface hierarchy with 1px borders and restrained shadows, >= 4.5:1 text contrast, clear typography scale with tight headings and tabular-nums on metrics, clear focal hierarchy above the fold, and intentional navigation layout instead of repetitive card stacks).",
			"MULTI-PAGE & INTERACTIVE PARITY RULE: Every page, sub-route, control, navigation link, mode switcher, and popover identified from the prompt MUST wire cleanly to dedicated live views/panels—NEVER drop secondary pages (Analytics, Settings, Billing, Customers, Detail views, etc.), NEVER render stub placeholder screens ('not available yet', 'coming soon'), and NEVER collapse distinct Dashboard views into a generic read-only `<ResourceBlock>` table! (1) Route ALL multi-page navigation through `react-router-dom` (`BrowserRouter`, `Routes`, `Route`, `NavLink`/`Link`, `useNavigate`, `useLocation`) OR direct React view state (`setActiveSection(key)` with `<button>`, NEVER bare `<a href='/...'>` tags without `<Link>` or `e.preventDefault()`, and NEVER parse `window.location.pathname` directly because the preview iframe runs on `about:srcdoc` while shimming `BrowserRouter`/`HashRouter` -> `MemoryRouter`); (2) Compute sidebar/team/view badges directly from the loaded reactive store rather than hardcoded 0s; (3) Split-pane Inbox/master-detail rows must render visible titles/summaries and update `selectedId` + right-hand detail preview on click; (4) Toolbar popovers (Filter, Display, Sort, Switcher) must use a single mutual-exclusion state (`activePopover`), dismiss on outside click or Escape, and NEVER be clipped by `overflow-hidden` on a parent `<header>`; (5) Modals/palettes (`Cmd+K`/`C`/`?`) must mount once globally and dismiss on backdrop click and `Escape`; wrap every `<table>` in `overflow-x-auto` with `whitespace-nowrap` action buttons; (6) When interactive telemetry/time-series charts are requested, use `recharts` (`ResponsiveContainer`, `AreaChart`/`BarChart`, `XAxis`, `YAxis`, `Tooltip`) and declare `'recharts'` in `package.json`.",
			"TAILWIND & PREVIEW FIDELITY: When the user specifies exact colors, surface hex codes, font families, border alphas, or dark/light polarity, match every token verbatim using standard Tailwind classes or arbitrary values (e.g. bg-[#0F1012], border-white/[0.08], text-[#F7F8F8]) and CSS variables—never depend only on Tailwind v4 @theme rules. Always import `./index.css` at the top of `src/App.tsx`, start `src/index.css` with `@import \"tailwindcss\";` (never external `@import url(...)` inside Tailwind CSS—put Google Fonts `<link>` tags in `index.html` instead so deployed Cloudflare CSS bundles compile cleanly).",
			"ANIMATION & MOTION FIDELITY: Build genuinely fluid, GPU-composited motion into EVERY app on the first pass (never static stiff screens or un-defined keyframes): (1) Create `src/index.css` starting with `@import \"tailwindcss\";` and imported by `src/App.tsx`, defining cohesive `@keyframes` & utilities: `pageEnter` (`240ms cubic-bezier(0.16, 1, 0.3, 1)` translateY + opacity on `<main key={activeRoute}>` / page wrappers so every page transition glides smoothly), `staggerFadeUp` (staggered entrance for hero cards, KPI strips, and table/list rows using `--stagger-index`), `drawerSlideIn` / `modalPopIn` (`cubic-bezier(0.16, 1, 0.3, 1)` spring reveal for drawers/modals), and `shimmer` (`background-size: 200% 100%` for loading skeletons); (2) Add tactile micro-interactions everywhere: sliding active-tab/nav pill indicator (`transition-all duration-200`), card hover lift (`hover:-translate-y-0.5 transition-all duration-200`), button press (`active:scale-[0.98]`), live status pulse dots, and smooth SVG/Recharts transitions; (3) For landing/showcase or diagonal/aurora mesh heroes (like Stripe.com), combine an angled clip-path seam (`polygon(0 0, 100% 0, 100% 78%, 0 100%)`) with a 60fps `requestAnimationFrame` flowing `<canvas>` mesh OR 3-4 overlapping blurred radial-gradient orbs animating slowly with `transform: translate3d(...) scale(...)` + `background-size: 260% 260%` position shift (`12s–18s ease-in-out infinite alternate`; NEVER animate `background-position` without `background-size >= 200%`), plus `IntersectionObserver` scroll-triggered reveals on showcase sections; (4) Always include `@media (prefers-reduced-motion: reduce)` fallbacks in `src/index.css`.",
			"UX COMPLETENESS & PREVIEWS: Make every interactive flow effortless from 375px mobile to 1440px desktop (zero horizontal scroll, >= 40px comfortable touch targets, clear primary CTA, focus-visible rings, accessible labels). Include realistic content, crisp loading skeletons, actionable empty states with a primary next step, inline validation errors, smooth hover/disabled transitions, and accessible in-app confirmation dialogs/toasts. NEVER call window.alert(), window.confirm(), or window.prompt() (sandboxed previews block native dialogs).",
			...(direction ? [`DESIGN DIRECTION: ${direction}`] : []),
		];
	}
	return [
		"UI/UX DE-EMPHASIZED BY USER: Keep the UI minimal, clean, and strictly functional without extra visual polish overhead, and prioritize the user's specified technical focus.",
	];
}

const POSTGRES_BACKEND_RULES = [
	"Protected template files (never write them): src/worker.ts, src/server/pg.ts, src/server/auth.ts, wrangler.jsonc, and migrations 0001 and 0002. These form the Cloud Pro PostgreSQL + Cloudflare Hyperdrive contract for sessions, users, and R2 file storage. Note that protected src/worker.ts has NO global session middleware before registerAppRoutes(app): individual protected routes MUST pass requireUser from ./auth directly (and NEVER add a global app.use('/api/*', ...) in src/server/routes.ts checking c.get('user') before requireUser runs, and NEVER gate /api/health or /api/auth/*). You may edit src/auth/AuthGate.tsx, src/lib/api.ts and src/App.tsx to restyle sign-in for dark/branded themes while preserving /api/auth/* calls and { call, asArray, normalizeList, ApiError, type User }. Build feature screens in src/Home.tsx and components under src/pages/ / src/components/, and backend routes in src/server/routes.ts importing { pgQuery, pgOne, pgExec, pgTx } from './pg'.",
	"CLOUD PRO POSTGRESQL: Backend data uses PostgreSQL (Cloudflare Hyperdrive c.env.HYPERDRIVE in production, host PGlite in browser preview). In src/server/routes.ts and sub-modules, ALWAYS query PostgreSQL through `pgQuery<T>(c.env, sql, params)`, `pgOne<T>(c.env, sql, params)`, `pgExec(c.env, sql, params)`, and `pgTx(c.env, fn)` exported by `./pg` using positional `$1, $2, ...` placeholders (NEVER use `c.env.DB`, `.prepare().bind()`, or `?` placeholders). Put schema and seed changes in new PostgreSQL migrations (`migrations/NNNN_name.sql`) using pure PostgreSQL DDL (`INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY` or `BIGSERIAL PRIMARY KEY` or `TEXT PRIMARY KEY`, `TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `BOOLEAN`, `JSONB`, `NUMERIC`, `ON CONFLICT (...) DO NOTHING` — NEVER SQLite `AUTOINCREMENT`, `INSERT OR IGNORE`, or `datetime('now')`). Never edit existing migrations or expose users, sessions, files, or app_meta.",
	"When the user asks to connect, wire, or secure the database or an external service, do it server-side only: reach PostgreSQL through `pgQuery`/`pgOne`/`pgExec`/`pgTx` in src/server/routes.ts with `$1, $2` parameters, validate request bodies with zod, require a signed-in user on writes and scope rows to their owner, and keep third-party keys out of frontend code, migrations, and source files. Finish the summary by telling the user to add each key in the Cloud Secret section, under the exact name the code reads.",
];

export function generationRules(
	mode: GenerationMode,
	prompt?: string,
	databaseDialect: DatabaseDialect = "d1",
): string[] {
	const uiRules = uiUxGuidanceRules(prompt);
	if (mode === "fullstack") {
		if (databaseDialect === "hyperdrive-postgres") {
			const filtered = APP_GENERATION_RULES.filter(
				(rule) =>
					!rule.startsWith("Protected template files") &&
					!rule.startsWith("Backend data uses") &&
					!rule.startsWith("When the user asks to connect"),
			);
			return [...filtered, ...POSTGRES_BACKEND_RULES, ...uiRules];
		}
		return [...APP_GENERATION_RULES, ...uiRules];
	}
	return [
		...APP_GENERATION_RULES.filter((rule) => !BACKEND_RULE_PREFIXES.some((prefix) => rule.startsWith(prefix))),
		"This project is a React, Vite and Tailwind frontend with no backend and no sign-in. src/App.tsx is the entry point: it has a default export and renders the whole feature, directly or through components it imports from src/components/. Every new component must be imported and rendered by a file reachable from src/App.tsx. Do not call /api routes, add sign-in, or store user data on a server.",
		...uiRules,
	];
}

// Attached images go before the text so the model reads them as the reference for the request.
export function userContent(text: string, images?: ImageInput[]): string | unknown[] {
	if (!images?.length) return text;
	return [
		...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } })),
		{ type: "text", text },
	];
}

export const APP_GENERATION_RULES: string[] = [
		"Build a complete, polished product around the user's actual use case, not a generic dashboard or static mockup. Implement the main user journey end to end with working controls, realistic seeded content where appropriate, and useful loading, empty, success, and error states.",
		"Use product-specific visual direction: a deliberate color palette, readable type hierarchy, consistent spacing, restrained shadows, clear navigation, and responsive layouts that feel designed for this product. Make primary actions obvious, provide hover/focus/disabled states, use accessible labels and semantic HTML, and avoid emoji as interface icons.",
		"Keep implementation concise and cohesive. Reuse existing project patterns, avoid duplicate components and speculative features, and keep each output focused on files needed for this request. Do not omit functional details merely to save tokens.",
		"SINGLE CANONICAL MODULE RULE: Keep codebase compact and cohesive (~24–40 focused files, NEVER 50+ fragmented micro-files). Co-locate tiny shared UI atoms (Badge, Icon, Avatar, MonoKey, Row, Surface) into ONE `src/components/ui/Primitives.tsx` rather than separate per-atom files! Never create competing duplicate modules (`AppSidebar.tsx` + `Sidebar.tsx`, `CommandMenu` + `CommandPalette`, `TopHeader`/`AppHeader` + `Header`, `useKeyboardShortcuts` + `useShortcuts`, `lib/theme` + `state/theme`). Reuse ONE single source of truth for data store, state hook/context, shortcut manager, and overlay chrome, and NEVER nest one `<aside>` Sidebar inside another `<aside>` Sidebar. Derive sidebar counts/unread badges directly from that single reactive store rather than hardcoding mismatched counts.",
		"DEPENDENCY HYGIENE RULE: Build dialogs, popovers, dropdowns, tabs, and tooltips cleanly with React (createPortal), Tailwind CSS, ARIA roles, and Escape/click-outside handlers. NEVER import unpinned @radix-ui/* packages (several conflict with React 19 in browser preview) or server-only SDKs (stripe, pg, fs) in frontend apps; rely on pre-installed packages unless genuinely necessary.",
		"BRAND & CSS FIDELITY RULE: Never leave 'Hambuilder' or 'Hambuilder App' anywhere in generated <title>, sidebars, navbars, or footers—always use the user's product name. Load Google Fonts via <link> in index.html <head> (or clean fallback stacks); NEVER put external `@import url(...)` inside a Tailwind `src/index.css` compiled for Cloudflare Worker deploy, and NEVER split a CSS `@import` across selectors or rule braces.",
		"CLIPBOARD & HEADER SHRINK RULE: Always wrap navigator.clipboard.writeText(...) in try/catch with a hidden <textarea> document.execCommand('copy') fallback AND ALWAYS set optimistic `copied = true` UI feedback (resetting after 2s) in the click handler regardless of sandboxed clipboard permissions! Apply shrink-0 whitespace-nowrap to header brand logos and mode-switcher pills so navbar text never clips at ~640px–1024px widths.",
		"LAYOUT SHELL FLEX RULE: When an app has BOTH a public Marketing/Showcase site AND an authenticated Dashboard, NEVER wrap the full-bleed Marketing landing page inside the Dashboard `Sidebar` (`AppShell`) or stack duplicate headers—render Marketing cleanly with a single top bar (`Open Dashboard` + Showcase nav), and wrap ONLY Dashboard views inside `AppShell` (optional `<AuthGate>` around Dashboard mode if auth is needed). For Dashboard `AppShell`, organize the outer frame as horizontal flex (`flex h-screen overflow-hidden`) containing `[Sidebar | flex-1 min-w-0 flex flex-col -> TopHeader? + ScrollableMain]`. NEVER render `<header>` bars in BOTH `AppShell` and child `src/pages/*` views.",
		"ICON IDENTIFIER RULE: Use strictly ASCII English identifiers for all lucide-react imports (e.g. Minus, Search, Plus, X, Check, Circle—NEVER non-ASCII characters like Cyrillic Минус).",
		"RESPONSIVE DRAWER RULE: Use `sm:` (640px) — NOT `lg:` (1024px) or `md:` — for persistent desktop sidebars (`hidden sm:flex sm:w-[216px] md:w-[240px]`) and split panels so ~660px–960px embedded Studio split-screen preview panes show the full desktop shell! Any mobile (<640px) navigation drawer MUST initialize CLOSED (`isMobileOpen = false`) and dismiss on backdrop click, Escape key, close button, and nav click.",
		"Choose the stack that fits the request. For a React app, write TypeScript (TSX) under src/ and split it into focused modules (components, hooks, lib, pages) as the app grows; src/App.tsx must have a default export. Imports between project files are supported with relative paths or the @/ alias for src/. npm packages listed in package.json are loaded in the live preview from a CDN, so you may use them (for example react-router-dom, lucide-react, zod, date-fns, recharts) and must add them to package.json dependencies. CSS files and Tailwind utility classes are supported.",
		"For a static site or a single-page tool with no build step, return index.html with its CSS and JavaScript in separate files referenced by relative paths, or in one file. Use plain HTML, CSS and JavaScript only when a framework adds no value.",
		"Protected template files (never write them): src/worker.ts, src/server/auth.ts, wrangler.jsonc, and migrations 0001 and 0002. These form the built-in cloud contract for sessions, the users table and file storage. Note that protected src/worker.ts has NO global session middleware before registerAppRoutes(app): individual protected routes MUST pass requireUser from ./auth directly (or mount app.use('/api/<resource>/*', requireUser)) — NEVER add a global app.use('/api/*', ...) in src/server/routes.ts checking c.get('user') before requireUser runs (and NEVER gate /api/health or /api/auth/*). You may edit src/auth/AuthGate.tsx, src/lib/api.ts and src/App.tsx to change the sign-in look, copy, fields or flow (and when building a dark-mode or branded palette, ALWAYS restyle src/auth/AuthGate.tsx to match that exact theme instead of leaving the default light white card), while keeping /api/auth/me, /api/auth/login, /api/auth/signup, /api/auth/logout, src/lib/api.ts exporting ONLY { call, asArray, normalizeList, ApiError, type User } (use `asArray(res)` — NEVER invent unexported helpers like `apiCall` or `requestJson` from `./lib/api`), call() taking { method, body: JSON.stringify(...) }, ApiError, User, and AuthGate handling `data?.user ?? data` cleanly. Never replace JSX runtime React.* with `import type * as React` (use value `import * as React from 'react'` or named imports). Build the feature screens in src/Home.tsx (named export Home with props { user: User; onSignOut: () => void }, importing User from ./lib/api) and its own components. Backend routes go in src/server/routes.ts, which exports registerAppRoutes(app: Hono<AppEnv>); import AppEnv and requireUser from ./auth.",
		"AUTH & WORKSPACE AUTO-PROVISIONING RULE: ONLY query workspaces/workspace_members tables if your migrations/*.sql actually create those tables! For apps whose schema scopes rows directly by user_id/owner_id (no workspaces table), scope SQL strictly to the columns defined in migrations/*.sql and NEVER invent SELECT ... FROM workspaces or un-migrated columns like client_hash. When your schema DOES define workspaces/workspace_members, look up the existing seeded workspace FIRST (`SELECT id FROM workspaces ORDER BY rowid LIMIT 1`) and link via `INSERT OR IGNORE INTO` followed by `SELECT`—NEVER plain `INSERT INTO` or 403 membership errors.",
		"CANONICAL FULLSTACK STRUCTURE: Keep all frontend modules directly under src/ (src/Home.tsx, src/components/, src/pages/, src/hooks/, src/state/, src/types/). NEVER invent parallel root folders like src/client/ or src/shared/, NEVER create a duplicate AuthGate/SignInForm outside src/auth/AuthGate.tsx, and NEVER create another API client outside src/lib/api.ts.",
			"Product patterns for complex apps: lists and tables get search, filters, sorting and pagination, with the filter state kept in the URL or component state. Forms validate with zod before submit, show field-level errors, disable the submit button while saving, and keep the entered values on failure. Create, edit and delete update the list without a full reload and confirm destructive actions in a dialog. Dashboards show the key numbers first, then a trend, then the detail list. Multi-step workflows show a progress indicator and can resume after a refresh. Roles decide which screens and buttons appear, and the server enforces the same rule on every write. Dates, money and counts are formatted for the user's locale. Every screen has an obvious primary action and a way back.",
			"Quality bar: the app must compile and run. Every import resolves to a file that exists or an installed package; every component is used; no lorem ipsum, TODO, or 'replace with' placeholder text; screens that show data read it from the API, never from hard-coded arrays; every action has loading, error and empty states; forms validate input and show field-level messages; layouts work at 375px and 1440px; interactive elements have visible focus styles and accessible names; destructive actions ask for confirmation.",
		"Sign-in uses the built-in cloud: email and password with HttpOnly session cookies, through POST /api/auth/signup, POST /api/auth/login, POST /api/auth/logout and GET /api/auth/me. Do not write session code, auth routes, or token storage, and never store tokens in localStorage or sessionStorage. Sign-up asks only for email and password unless the user asks for more fields; the name is optional and defaults to the email prefix. Get the signed-in user from the user prop in Home. Call ALL `/api/*` backend endpoints exclusively through `call()` and `asArray()` from `./lib/api` (never bypass `call()` with raw `fetch('/api/...')` calls, ensuring `credentials: 'same-origin'`, `Content-Type: application/json`, and `ApiError` consistency across preview and deployed Worker). For a protected write in src/server/routes.ts, add requireUser as route middleware and read the user with c.get('user').",
		"File storage is built in. Upload with POST /api/files as multipart form data in a field named file, list with GET /api/files, download with GET /api/files/:id, and delete with DELETE /api/files/:id. Call these from Home through call(). Keep the 5 MB limit and MIME allowlist as they are.",
		"Backend data uses the project's D1 database, bound as c.env.DB in src/server/routes.ts. Put schema changes in new migrations/NNNN_name.sql files, numbered after the existing ones, and never edit an existing migration. The template already creates an items table with seed rows and CRUD routes in src/server/routes.ts; extend items with new columns in a new migration and reuse its routes rather than recreating them.",
		"Use this REST convention for backend routes so the live in-browser preview and deployed Worker behave identically (the in-browser preview routes /api/<table_name> directly to SQLite tables and runs no custom server RPCs!): GET /api/health returns {\"status\":\"ok\"}; each table <name> is served at GET and POST /api/<name> and at GET, PATCH and DELETE /api/<name>/:id (plus GET/POST /api/<parent>/:id/<child_table>). ALWAYS call exact table names from the frontend (e.g. /api/view_preferences instead of /api/preferences, /api/workspaces instead of /api/workspace, PATCH /api/payments/:id instead of POST /api/payments/:id/refund) and NEVER call synthetic non-table analytics paths like /api/dashboard/volume/30d or /api/stats/summary (fetch /api/payments or /api/balance_transactions and aggregate metrics client-side!). Row bodies and responses are JSON objects, list responses are JSON arrays `[...]`, and frontend `POST /api/<name>` calls must include all non-null columns directly in the JSON payload. Never expose users, sessions, files or app_meta.",
		"When the app shows data from its database, put seed INSERT statements in the first migration (or immediately after schema creation) with literal values strictly matching declared INTEGER/TEXT column types and every CHECK (...) constraint (e.g. integers for `priority INTEGER CHECK (priority BETWEEN 0 AND 4)` — NEVER string literals like 'high' in INTEGER columns), parent rows before child FOREIGN KEY rows. For shared workspace/dashboard apps, auto-link unlinked seeded rows (`user_id IS NULL`) or auto-provision default membership/workspace rows for newly signed-up users on first authenticated request while enforcing `requireUser` on every write.",
		"Frontend lists backed by a database must load from GET /api/<name> in useEffect, never from hard-coded arrays. Include loading and error states. Do not put query strings in fetch URLs.",
		"Guard optional strings, props, API arrays, and optional callbacks defensively: ALWAYS provide safe default values when destructuring React props (`const { searchQuery = '', statusFilter = 'all' } = props;`), normalize API list responses before storing or calling .find/.map/.filter (`const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.rows) ? raw.rows : []`), use `Array.isArray(x)` checks before array methods, and use `String(x ?? '').trim()` / `String(a?.key ?? '').localeCompare(String(b?.key ?? ''))` so partial props or API payloads never crash React.",
		"When the user asks to connect, wire, or secure the database or an external service, do it server-side only: reach D1 through c.env.DB in src/server/routes.ts with .bind() parameters, validate request bodies with zod, require a signed-in user on writes and scope rows to their owner, and keep third-party keys out of frontend code, migrations, and source files. Finish the summary by telling the user to add each key in the Cloud Secret section, under the exact name the code reads.",
		"Never put secrets, API keys, or passwords in source files. Read each one in src/server/routes.ts as (c.env as Record<string, string | undefined>).NAME. The Cloud Secret section binds it to the Worker on the next deploy, so the preview cannot read it.",
		"Do NOT replace index.html with a standalone HTML-only app when building a React/Vite template.",
		"Apply targeted file modifications instead of regenerating unrelated files.",
		"Never include secrets, .env files, .git, or node_modules.",
];

export async function generateStructuredAppChanges(
	apiKey: string,
	input: {
		prompt: string;
		templateName: string;
		existingPaths: string[];
		mode?: GenerationMode;
		images?: ImageInput[];
		signal?: AbortSignal;
		onFile?: (path: string, action: "edit" | "create") => void;
		beforeCall?: () => void | Promise<void>;
		onUsage?: (usage: AiTokenUsage) => void | Promise<void>;
		reserveCall?: AiCallReserveHook;
	},
) {
	const startedAt = Date.now();
	let firstTokenMs: number | null = null;
	const systemPrompt = [
		"You are Hambuilder's full-stack code generator.",
		`Target template: ${input.templateName}.`,
		`Existing project files: ${input.existingPaths.join(", ") || "none"}.`,
		...generationRules(input.mode ?? "fullstack", input.prompt),
		'The "summary" field must describe what was actually built or changed in past tense (e.g. "Added...", "Updated..."), not restate the user prompt. Never mention Cloudflare, Hono, D1, Wrangler, or infrastructure names in "summary".',
		'Respond ONLY with valid JSON: {"summary": string, "upsertFiles": [{"path": string, "content": string}], "deletePaths": string[]}.',
	].join("\n");

	try {
		const messages: { role: "user" | "assistant"; content: unknown }[] = [
			{ role: "user", content: userContent(input.prompt, input.images) },
		];
		let output = "";
		let continuationCount = 0;
		for (;;) {
			const estimatedInputTokens = estimateAiInputTokens(systemPrompt, messages);
			const settle = input.reserveCall
				? await input.reserveCall({
						estimatedInputTokens,
						maxOutputTokens: MAX_OUTPUT_TOKENS,
						isRetry: false,
					})
				: undefined;
			if (!settle && input.beforeCall) await input.beforeCall();
			const callStart = Date.now();
			let usageSource: AiUsageSource = "unavailable";
			let reportedIn = 0;
			let reportedOut = 0;
			try {
				const response = await fetch(ANTHROPIC_MESSAGES_URL, {
					method: "POST",
					headers: anthropicHeaders(apiKey),
					body: JSON.stringify({
						model: ANTHROPIC_MODEL,
						max_tokens: MAX_OUTPUT_TOKENS,
						system: systemPrompt,
						messages,
						stream: true,
					}),
					signal: input.signal
						? AbortSignal.any([input.signal, AbortSignal.timeout(APP_GENERATION_TIMEOUT_MS)])
						: AbortSignal.timeout(APP_GENERATION_TIMEOUT_MS),
				});
				if (!response.ok) {
					console.info(
						JSON.stringify({
							event: "ai_call",
							label: `single_pass_${continuationCount}`,
							attempt: 1,
							outcome: "http_error",
							status: response.status,
							durationMs: Date.now() - callStart,
						}),
					);
					assertOk(response);
				}
				let completion: Awaited<ReturnType<typeof readStructuredStream>>;
				try {
					completion = await readStructuredStream(
						response,
						(path) => input.onFile?.(path, input.existingPaths.includes(path) ? "edit" : "create"),
						() => {
							if (firstTokenMs === null) firstTokenMs = Date.now() - startedAt;
						},
					);
				} catch (streamError) {
					const partial = (streamError as { partialUsage?: AiTokenUsage } | null)?.partialUsage;
					if (partial && (partial.inputTokens > 0 || partial.outputTokens > 0)) {
						usageSource = "partial_stream";
						reportedIn = partial.inputTokens;
						reportedOut = partial.outputTokens;
						if (!settle) await input.onUsage?.(partial);
					}
					throw streamError;
				}
				usageSource = "provider";
				reportedIn = completion.usage.inputTokens;
				reportedOut = completion.usage.outputTokens;
				if (!settle) await input.onUsage?.(completion.usage);
				output += completion.text;
				if (completion.finishReason !== "max_tokens") break;
				if (continuationCount >= MAX_GENERATION_CONTINUATIONS) {
					throw new AiGenerationError(
						"Your app needs more output than can fit in one build. Build the core app first, then request the remaining features.",
						"truncated",
					);
				}
				messages.push(
					{ role: "assistant", content: completion.text },
					{
						role: "user",
						content:
							"Continue the same JSON response exactly where it stopped. Do not repeat prior text, add markdown, or explain. Finish all remaining file contents and close the JSON object.",
					},
				);
				continuationCount++;
			} finally {
				await settle?.({
					inputTokens: reportedIn,
					outputTokens: reportedOut,
					usageSource,
					estimatedInputTokens,
					consumedRetry: false,
					label: `single_pass_${continuationCount}`,
				});
			}
		}
		const result = parseStructuredOutput(output);
		result.summary = sanitizeUserFacingText(result.summary) || "Applied the requested changes.";
		console.info(
			JSON.stringify({
				event: "ai_generation_completed",
				model: ANTHROPIC_MODEL,
				durationMs: Date.now() - startedAt,
				firstTokenMs,
				outputChars: output.length,
				continuations: continuationCount,
			}),
		);
		return result;
	} catch (error) {
		if (input.signal?.aborted) throw error;
		const publicError =
			error instanceof AiGenerationError
				? error
				: error instanceof DOMException && error.name === "TimeoutError"
					? new AiGenerationError(
							"The AI service timed out before it could finish. Try a shorter prompt and retry.",
							"timeout",
						)
					: error instanceof DOMException && error.name === "AbortError"
						? new AiGenerationError("Build cancelled.", "cancelled")
						: error instanceof TypeError
							? new AiGenerationError(
									"Could not connect to the AI service. Check the connection and try again.",
									"network",
								)
							: new AiGenerationError("The AI service returned an unexpected response. Please retry.", "unknown");
		console.error(
			JSON.stringify({
				event: "ai_generation_failed",
				model: ANTHROPIC_MODEL,
				durationMs: Date.now() - startedAt,
				firstTokenMs,
				reason: publicError.reason,
				errorName: error instanceof Error ? error.name : "UnknownError",
				errorMessage: error instanceof Error ? error.message.slice(0, 300) : "Unknown error",
			}),
		);
		throw publicError;
	}
}

function parseStructuredOutput(text: string) {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) {
		throw new AiGenerationError("AI returned no JSON object. Try again.", "invalid_output");
	}
	let json: unknown;
	try {
		json = JSON.parse(text.slice(start, end + 1));
	} catch {
		throw new AiGenerationError("AI returned invalid JSON. Try again.", "invalid_output");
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
		throw new AiGenerationError("AI returned an unexpected response shape. Try again.", "invalid_output");
	}
	return result.data;
}
