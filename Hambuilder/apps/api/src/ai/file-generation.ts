import { assertSafeProjectFilePath } from "@hambuilder/virtual-fs";
import { z } from "zod";
import {
	type AiCallReserveHook,
	type AiTokenUsage,
	type AiUsageSource,
	ANTHROPIC_MESSAGES_URL,
	ANTHROPIC_MODEL,
	AiFailureReason,
	AiGenerationError,
	anthropicHeaders,
	assertOk,
	estimateAiInputTokens,
	generateStructuredAppChanges,
	generationRules,
	readAnthropicMessageStream,
	userContent,
	type DatabaseDialect,
	type GenerationMode,
	type ImageInput,
} from "./anthropic";
import { DependencyError, importSpecifiersOf } from "@hambuilder/shared-types";
import { syncDependencies, type MetadataLookup } from "../build/dependency-sync";
import {
	declaredPackageNames,
	findImportProblems,
	findMissingReactNamespaceProblems,
	findSqlMigrationProblems,
	findSyntaxErrors,
	trimDiagnosticMessages,
} from "./code-validation";
import { applySearchReplacePatches, hasSearchReplaceMarkers, PatchApplyError } from "./diff-patch";
import { MAX_FILES_PER_GENERATION_WAVE } from "./limits";

// Parallel generation: one planning call decides the file set, then every file is written by its own
// small call. Each response stays short, so a complex app takes about as long as its largest file
// instead of the whole app in sequence.

// The planner and the file writers both use the fast model. The plan carries the design direction, data
// model and interfaces, so each file call stays small and consistent with the rest of the app.
const PLANNER_MODEL = "claude-haiku-5-5";
const PLAN_MAX_TOKENS = 16000;
const FILE_MAX_TOKENS = 64000;
const PLAN_TIMEOUT_MS = 240_000;
const PLAN_HEARTBEAT_MS = 10_000;
const FILE_TIMEOUT_MS = 300_000;
const FILE_CONCURRENCY = MAX_FILES_PER_GENERATION_WAVE;
const MAX_PLANNED_FILES = 60;
const MAX_SUMMARY_CHARS = 6000;
// Template placeholder and stubbed-view text that must never reach a finished app.
const PLACEHOLDER_PATTERN = /Starter App|Starter item|Replace with your own data|lorem ipsum/i;
const STUB_SCREEN_PATTERN = /\bis not available(?: in [\w-]+ mode)? yet\b|\bnot implemented yet\b|\bcoming soon\b|\bunder construction\b|\bhold(?:s|ing)? the live test data for\b/i;
const NATIVE_MODAL_PATTERN = /(?:window\s*\.\s*)?\b(?:alert|confirm|prompt)\s*\(/;
// Shared quality bar for the planner and every file writer. It raises output quality without a bigger model.
export const QUALITY_BAR = [
	"Quality bar: build a finished product for this exact use case, not a starter or demo. Use realistic domain content and sample data instead of placeholders. Every screen handles loading, empty, error and success states. The layout is responsive for phones and desktops, with clear navigation, consistent spacing and accessible labels.",
	"Never leave template placeholder text in the app (for example \"Starter App\", \"Starter item\" or lorem ipsum).",
];
const MAX_ATTEMPTS = 4;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 529]);
const MAX_RETRY_DELAY_MS = 20_000;

// Long descriptions are trimmed rather than rejected: one verbose field must not discard the whole plan.
const plannedFileSchema = z.object({
	path: z.string().min(1).max(1024),
	action: z.enum(["create", "edit", "delete"]),
	purpose: z.string().default("").transform((text) => text.slice(0, 600)),
	interface: z.string().default("").transform((text) => text.slice(0, 2000)),
});

const planSchema = z.object({
	summary: z
		.string()
		.trim()
		.min(1)
		.transform((summary) => summary.slice(0, MAX_SUMMARY_CHARS)),
	files: z.array(plannedFileSchema).transform((files) => files.slice(0, MAX_PLANNED_FILES)),
});

const messageSchema = z.object({
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	stop_reason: z.string().nullable(),
	usage: z
		.object({
			input_tokens: z.number().optional(),
			output_tokens: z.number().optional(),
			cache_creation_input_tokens: z.number().optional(),
			cache_read_input_tokens: z.number().optional(),
		})
		.optional(),
});

function effectiveInputTokensForUsage(usage?: {
	inputTokens?: number;
	cacheCreationInputTokens?: number;
	cacheReadInputTokens?: number;
}): number {
	const uncached = usage?.inputTokens ?? 0;
	const created = usage?.cacheCreationInputTokens ?? 0;
	const read = usage?.cacheReadInputTokens ?? 0;
	return uncached + Math.round(created * 1.25) + Math.round(read * 0.1);
}

export function placeholderProblems(path: string, content: string): string[] {
	const problems: string[] = [];
	if (PLACEHOLDER_PATTERN.test(content)) {
		problems.push(`${path} still contains template placeholder text. Replace it with real content for this app.`);
	}
	if (/\.(tsx|jsx)$/i.test(path) && STUB_SCREEN_PATTERN.test(content)) {
		problems.push(
			`${path} contains a stubbed "not available yet / coming soon" placeholder screen. Implement the full interactive view wired to the existing SQLite table / REST endpoint.`,
		);
	}
	if (/\.(tsx|jsx)$/i.test(path) && NATIVE_MODAL_PATTERN.test(content)) {
		problems.push(
			`${path} calls native alert()/confirm()/prompt(), which is blocked in sandboxed previews. Replace it with an accessible in-app confirmation modal or banner.`,
		);
	}
	return problems;
}

export type { GenerationActivity } from "@hambuilder/shared-types";
import type { GenerationActivity } from "@hambuilder/shared-types";

export type PlannedFile = z.infer<typeof plannedFileSchema>;
export type AppPlan = z.infer<typeof planSchema>;

export type GenerationInput = {
	prompt: string;
	templateName: string;
	existingPaths: string[];
	// Template-owned files the model must not write or delete (for example, authentication).
	protectedPaths?: string[];
	// Frontend-only projects get rules without backend or sign-in; fullstack projects get the full set.
	mode?: GenerationMode;
	// Backend SQL engine: Cloudflare D1 (SQLite) for Normal Cloud, or Hyperdrive + PostgreSQL for Cloud Pro.
	databaseDialect?: DatabaseDialect;
	// Curated or planned design system tokens shared via ephemeral prompt cache across parallel wave files.
	designDirection?: string;
	// Screenshots or mockups the user attached to the request.
	images?: ImageInput[];
	// Registry metadata for choosing versions of packages the generated code imports.
	lookupPackage?: MetadataLookup;
	// Returns the current content of an existing project file, or null when it is unavailable.
	readExisting: (path: string) => Promise<string | null>;
	signal?: AbortSignal;
	onFile?: (path: string, action: "edit" | "create") => void;
	onActivity?: (activity: GenerationActivity) => void;
	beforeCall?: () => void | Promise<void>;
	onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void | Promise<void>;
	onRetryAttempt?: () => void | Promise<void>;
	reserveCall?: AiCallReserveHook;
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new DOMException("Build cancelled.", "AbortError"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new DOMException("Build cancelled.", "AbortError"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

// Exponential backoff with jitter; honours Retry-After when the API sends it.
function retryDelayMs(attempt: number, retryAfter: string | null): number {
	const seconds = retryAfter ? Number(retryAfter) : Number.NaN;
	if (Number.isFinite(seconds) && seconds >= 0) {
		if (seconds === 0) return 0;
		// Stagger positive Retry-After sleeps so parallel wave workers do not collide again on wakeup.
		return Math.min(seconds * 1000 + Math.floor(Math.random() * 1500), MAX_RETRY_DELAY_MS);
	}
	return Math.min(1000 * 2 ** (attempt - 1), 12_000) + Math.floor(Math.random() * 600);
}

// One log line per model call: how many tokens it used and why it stopped. Never prompts or file contents.
function logAiCall(label: string, fields: Record<string, unknown>) {
	console.info(JSON.stringify({ event: "ai_call", label, ...fields }));
}

// Maps a failed AI call to the reason shown to the user and written to the logs.
export function classifyFailure(error: unknown): AiFailureReason {
	if (error instanceof AiGenerationError) return error.reason;
	if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
	if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
	if (error instanceof TypeError) return "network";
	return "unknown";
}

export type RetryInfo = { attempt: number; maxAttempts: number; status?: number; reason: "network" | "http" };

export async function callModel(
	apiKey: string,
	options: {
		model?: string;
		effort?: "low" | "medium" | "high";
		system: string;
		cachedContext?: string;
		cachePolicy?: "auto" | "shared" | "none";
		stream?: boolean;
		user: string | unknown[];
		maxTokens: number;
		timeoutMs: number;
		signal?: AbortSignal;
		onRetry?: (info: RetryInfo) => void;
		beforeCall?: () => void | Promise<void>;
		onUsage?: (usage: AiTokenUsage) => void | Promise<void>;
		onRetryAttempt?: () => void | Promise<void>;
		reserveCall?: AiCallReserveHook;
		initialIsRetry?: boolean;
		// Short name for logs, such as "plan" or a file path.
		label: string;
	},
) {
	const combinedSystemForEstimate = options.cachedContext ? `${options.system}\n${options.cachedContext}` : options.system;
	const estimatedInputTokens = estimateAiInputTokens(combinedSystemForEstimate, options.user);
	const useCache =
		options.cachePolicy === "shared" ||
		(options.cachePolicy !== "none" && Boolean(options.cachedContext));
	const useStreaming = options.stream !== false;
	const systemBlocks = options.cachedContext
		? [
				{ type: "text", text: options.system },
				useCache
					? { type: "text", text: options.cachedContext, cache_control: { type: "ephemeral" as const } }
					: { type: "text", text: options.cachedContext },
			]
		: [
				useCache
					? { type: "text", text: options.system, cache_control: { type: "ephemeral" as const } }
					: { type: "text", text: options.system },
			];

	for (let attempt = 1; ; attempt++) {
		const isRetry = Boolean(options.initialIsRetry) || attempt > 1;
		const settle = options.reserveCall
			? await options.reserveCall({
					estimatedInputTokens,
					maxOutputTokens: options.maxTokens,
					isRetry,
				})
			: undefined;
		if (!settle && options.beforeCall) await options.beforeCall();
		if (!settle && options.initialIsRetry && attempt === 1) {
			await options.onRetryAttempt?.();
		}
		const startedAt = Date.now();
		const timeout = AbortSignal.timeout(options.timeoutMs);
		let response: Response;
		let usageSource: AiUsageSource = "unavailable";
		let reportedIn = 0;
		let reportedOut = 0;
		let shouldRetry = false;
		let retryStatus: number | undefined;
		let retryAfter: string | null = null;

		try {
			try {
				response = await fetch(ANTHROPIC_MESSAGES_URL, {
					method: "POST",
					headers: anthropicHeaders(apiKey),
					body: JSON.stringify({
						model: options.model ?? ANTHROPIC_MODEL,
						max_tokens: options.maxTokens,
						...(options.effort ? { output_config: { effort: options.effort } } : {}),
						...(useStreaming ? { stream: true } : {}),
						system: systemBlocks,
						messages: [{ role: "user", content: options.user }],
					}),
					signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
				});
			} catch (error) {
				// Network failures are retried; timeouts and cancellation are not.
				const retryable = !options.signal?.aborted && attempt < MAX_ATTEMPTS && error instanceof TypeError;
				logAiCall(options.label, {
					attempt,
					outcome: retryable ? "retry_network" : "request_failed",
					durationMs: Date.now() - startedAt,
					errorName: error instanceof Error ? error.name : "UnknownError",
				});
				if (!retryable) throw error;
				if (!settle) await options.onRetryAttempt?.();
				options.onRetry?.({ attempt, maxAttempts: MAX_ATTEMPTS, reason: "network" });
				shouldRetry = true;
			}

			if (!shouldRetry) {
				if (RETRYABLE_STATUS.has(response!.status) && attempt < MAX_ATTEMPTS) {
					await response!.body?.cancel();
					logAiCall(options.label, { attempt, outcome: "retry_status", status: response!.status, durationMs: Date.now() - startedAt });
					if (!settle) await options.onRetryAttempt?.();
					options.onRetry?.({ attempt, maxAttempts: MAX_ATTEMPTS, status: response!.status, reason: "http" });
					shouldRetry = true;
					retryStatus = response!.status;
					retryAfter = response!.headers.get("retry-after");
				} else if (!response!.ok) {
					await response!.body?.cancel();
					logAiCall(options.label, {
						attempt,
						outcome: "http_error",
						status: response!.status,
						durationMs: Date.now() - startedAt,
					});
					assertOk(response!);
				} else {
					const contentType = response!.headers.get("content-type")?.toLowerCase() ?? "";
					let text: string;
					let stopReason: string | null | undefined;
					let rawIn = 0;
					let cacheCreationInputTokens = 0;
					let cacheReadInputTokens = 0;
					let ttftMs: number | null = null;
					const streamedResponse = contentType.includes("text/event-stream");

					if (streamedResponse) {
						let completion: Awaited<ReturnType<typeof readAnthropicMessageStream>>;
						try {
							completion = await readAnthropicMessageStream(response!, {
								onFirstToken: () => {
									if (ttftMs === null) ttftMs = Date.now() - startedAt;
								},
							});
						} catch (streamError) {
							const partial = (streamError as { partialUsage?: AiTokenUsage } | null)?.partialUsage;
							if (partial && (partial.inputTokens > 0 || partial.outputTokens > 0)) {
								usageSource = "partial_stream";
								reportedIn = effectiveInputTokensForUsage(partial);
								reportedOut = partial.outputTokens;
								if (!settle) {
									await options.onUsage?.({
										inputTokens: reportedIn,
										outputTokens: reportedOut,
										cacheCreationInputTokens: partial.cacheCreationInputTokens,
										cacheReadInputTokens: partial.cacheReadInputTokens,
									});
								}
							}
							throw streamError;
						}
						text = completion.text;
						stopReason = completion.finishReason;
						rawIn = completion.usage.inputTokens;
						reportedOut = completion.usage.outputTokens;
						cacheCreationInputTokens = completion.usage.cacheCreationInputTokens ?? 0;
						cacheReadInputTokens = completion.usage.cacheReadInputTokens ?? 0;
					} else {
						const message = messageSchema.parse(await response!.json());
						text = message.content
							.filter((block) => block.type === "text")
							.map((block) => block.text ?? "")
							.join("");
						stopReason = message.stop_reason;
						rawIn = message.usage?.input_tokens ?? 0;
						reportedOut = message.usage?.output_tokens ?? 0;
						cacheCreationInputTokens = message.usage?.cache_creation_input_tokens ?? 0;
						cacheReadInputTokens = message.usage?.cache_read_input_tokens ?? 0;
					}

					usageSource = "provider";
					reportedIn = effectiveInputTokensForUsage({
						inputTokens: rawIn,
						cacheCreationInputTokens,
						cacheReadInputTokens,
					});
					logAiCall(options.label, {
						attempt,
						outcome: "completed",
						status: response!.status,
						stopReason: stopReason ?? "unknown",
						inputTokens: reportedIn,
						uncachedInputTokens: rawIn,
						cacheCreationTokens: cacheCreationInputTokens || undefined,
						cacheReadTokens: cacheReadInputTokens || undefined,
						outputTokens: reportedOut,
						streamed: streamedResponse || undefined,
						ttftMs: ttftMs ?? undefined,
						durationMs: Date.now() - startedAt,
					});
					if (!settle) {
						await options.onUsage?.({
							inputTokens: reportedIn,
							outputTokens: reportedOut,
							cacheCreationInputTokens,
							cacheReadInputTokens,
						});
					}
					return {
						text,
						truncated: stopReason === "max_tokens",
						usage: {
							inputTokens: reportedIn,
							outputTokens: reportedOut,
							cacheCreationInputTokens,
							cacheReadInputTokens,
						},
					};
				}
			}
		} finally {
			await settle?.({
				inputTokens: reportedIn,
				outputTokens: reportedOut,
				usageSource,
				estimatedInputTokens,
				consumedRetry: isRetry,
				label: options.label,
			});
		}

		if (shouldRetry) {
			await sleep(retryStatus !== undefined ? retryDelayMs(attempt, retryAfter) : retryDelayMs(attempt, null), options.signal);
			continue;
		}
	}
}

export function toPublicError(error: unknown): Error {
	if (error instanceof AiGenerationError) return error;
	if (error instanceof DOMException && error.name === "TimeoutError") {
		return new AiGenerationError("The AI service timed out before it could finish. Try a shorter prompt and retry.", "timeout");
	}
	if (error instanceof DOMException && error.name === "AbortError") {
		return new AiGenerationError("Build cancelled.", "cancelled");
	}
	if (error instanceof TypeError) {
		return new AiGenerationError("Could not connect to the AI service. Check the connection and try again.", "network");
	}
	return new AiGenerationError("The AI service returned an unexpected response. Please retry.", "unknown");
}

export function parsePlan(text: string): AppPlan {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) {
		throw new AiGenerationError("AI returned no plan. Try again.", "invalid_output");
	}
	let json: unknown;
	try {
		json = JSON.parse(text.slice(start, end + 1));
	} catch {
		throw new AiGenerationError("AI returned an invalid plan. Try again.", "invalid_output");
	}
	const parsed = planSchema.safeParse(json);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		console.error(
			JSON.stringify({ event: "app_plan_invalid", field: issue?.path.join("."), message: issue?.message?.slice(0, 200) }),
		);
		throw new AiGenerationError("AI returned an unexpected plan. Try again.", "invalid_output");
	}
	// Reject unsafe paths here so no generated file is requested under a path that cannot be saved.
	const seen = new Set<string>();
	const files: PlannedFile[] = [];
	for (const file of parsed.data.files) {
		let path: string;
		try {
			path = assertSafeProjectFilePath(file.path);
		} catch {
			throw new AiGenerationError("The plan names a file path that cannot be saved.", "invalid_output");
		}
		if (seen.has(path)) continue;
		seen.add(path);
		files.push({ ...file, path });
	}
	return { summary: parsed.data.summary, files };
}

export async function planApp(apiKey: string, input: GenerationInput): Promise<AppPlan> {
	const system = [
		"You are Hambuilder's software architect. You decide which files make up a web app before any code is written.",
		`Target template: ${input.templateName}.`,
		`Existing project files: ${input.existingPaths.join(", ") || "none"}.`,
		"Plan a complete, polished product around the user's actual use case. Work through these before listing files: (1) the user roles and the main journeys end to end, including what happens on errors and empty data; (2) the data model: every table, its columns, relations and which API route reads or writes it; (3) the screens and their states (loading, empty, error, success) and how they navigate; (4) the shared UI pieces (layout, forms, tables, dialogs, toasts) that several screens reuse. Size the file count to the app: a small tool needs a few files, a complex product (several screens, several tables, roles, dashboards, search or workflows) needs 15 to 60 focused files. Put each screen, each reusable component and each route group in its own file.",
			"For a complex product, the summary must name the data model in one line per table and the journeys the app supports, so the file writers can keep every screen consistent with the same data.",
		"For each file give: path; action (create for a new file, edit for an existing file that must change, delete for a file to remove); purpose (one sentence); and interface (the exports it provides, the props or types other files rely on, and the project files it imports). Files are written in parallel from this plan, so interfaces must match exactly across files.",
		"List only files that must be created, changed, or deleted. Leave untouched files out.",
			`Protected files (template-owned; never plan them): ${(input.protectedPaths ?? []).join(", ") || "none"}. ${input.mode === "frontend" ? "Build the feature in src/App.tsx and components under src/components/." : "Build the feature screens in src/Home.tsx and its components, and backend routes in src/server/routes.ts."}`,
			...QUALITY_BAR,
		"Before listing files, decide the design direction: palette, type scale, spacing, radius, and component style. Name it in the summary and make every file use the same tokens and classes so the app looks like one product.",
		...generationRules(input.mode ?? "fullstack", input.prompt),
		'Respond ONLY with valid JSON: {"summary": string, "files": [{"path": string, "action": "create" | "edit" | "delete", "purpose": string, "interface": string}]}.',
	].join("\n");
	const { text, truncated } = await callModel(apiKey, {
		system,
		user: userContent(input.prompt, input.images),
		model: PLANNER_MODEL,
		label: "plan",
		maxTokens: PLAN_MAX_TOKENS,
		timeoutMs: PLAN_TIMEOUT_MS,
		signal: input.signal,
		beforeCall: input.beforeCall,
		onUsage: input.onUsage,
		onRetryAttempt: input.onRetryAttempt,
		reserveCall: input.reserveCall,
		onRetry: (info) =>
			input.onActivity?.({
				kind: "retry",
				attempt: info.attempt,
				maxAttempts: info.maxAttempts,
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying plan (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (truncated) throw new AiGenerationError(
			"Planning stopped at its output limit before the file list was complete. Try again, or shorten the prompt.",
			"truncated",
		);
	const plan = parsePlan(text);
	console.info(JSON.stringify({ event: "app_plan_completed", files: plan.files.length, summaryChars: plan.summary.length }));
	return plan;
}

// Models sometimes wrap a file in a markdown fence even when told not to.
function stripFence(text: string): string {
	const trimmed = text.trim();
	const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
	return fenced ? fenced[1] : trimmed;
}

export async function writeFile(
	apiKey: string,
	input: GenerationInput,
	plan: AppPlan,
	file: PlannedFile,
	current: string | null,
	signal: AbortSignal,
	repairErrors?: string,
	options?: {
		scopedPlan?: AppPlan;
		includeImages?: boolean;
		extraContext?: string;
		editMode?: "auto" | "full" | "patch";
		allowFullFallback?: boolean;
	},
): Promise<string> {
	const contextPlan = options?.scopedPlan ?? plan;
	const includeImages = options?.includeImages ?? true;
	const requestedEditMode = options?.editMode ?? "auto";
	const usePatchMode =
		current !== null &&
		(requestedEditMode === "patch" ||
			(requestedEditMode === "auto" &&
				((Boolean(repairErrors) && current.length >= 450) ||
					(file.action === "edit" && current.length >= 1_200 && file.path !== "src/auth/AuthGate.tsx"))));

	// Keep system + cachedContext 100% invariant across file waves, edits, patches, and repairs for strict prompt cache hits.
	const system = [
		"You are Hambuilder's code generator. You write or patch exactly one file of a web app. Other files are built from the same plan, so use the interfaces exactly as planned.",
		`Target template: ${input.templateName}.`,
		"Write clean, production quality code. Import only paths and names that the plan or the existing files define. Keep code idiomatic, DRY, and concise without redundant comments or bloated repeated markup.",
		...QUALITY_BAR,
		"Follow the output format requested in the user message strictly: no markdown fences or extra prose.",
		...generationRules(input.mode ?? "fullstack", input.prompt, input.databaseDialect ?? "d1"),
	].join("\n");

	const isEntryFile = file.path === "src/Home.tsx" || file.path === "src/App.tsx";
	const planLinesCap = isEntryFile ? 8_500 : 6_000;
	let planChars = 0;
	const planLineList: string[] = [];
	for (const item of contextPlan.files) {
		if (item.action === "delete") continue;
		const isTarget = item.path === file.path;
		const ifaceCap = isTarget ? 1_200 : 220;
		const iface = item.interface.length > ifaceCap ? `${item.interface.slice(0, ifaceCap - 3)}...` : item.interface;
		const purpose = isTarget || !iface ? `: ${item.purpose}` : "";
		const entryLine = `- ${item.path}${purpose}${iface ? ` | interface: ${iface}` : ""}`;
		if (!isTarget && planLineList.length > 0 && planChars + entryLine.length + 1 > planLinesCap) {
			break;
		}
		planLineList.push(entryLine);
		planChars += entryLine.length + 1;
	}
	const planLines = planLineList.join("\n");

	const cachedContext = [
		`User request:\n${input.prompt}`,
		`App summary: ${plan.summary}`,
		input.designDirection ? `Design system & tokens (follow strictly for visual consistency):\n${input.designDirection}` : "",
	]
		.filter(Boolean)
		.join("\n\n");

	const trimmedRepairErrors = repairErrors ? trimDiagnosticMessages(repairErrors.split(/\r?\n/), 8, 1600).join("\n") : "";
	const user = [
		planLines ? `Relevant file interfaces:\n${planLines}` : "",
		options?.extraContext ?? "",
		`Target file: ${file.path}\nTarget purpose: ${file.purpose}\nTarget interface: ${file.interface}`,
		current !== null
			? `Current content of ${file.path} (edit it and keep unrelated parts unchanged):\n<current>\n${current}\n</current>`
			: "This is a new file.",
		file.path.endsWith(".sql")
			? input.databaseDialect === "hyperdrive-postgres"
				? "Cloud Pro PostgreSQL migration rules: use valid PostgreSQL types (INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY or SERIAL PRIMARY KEY or TEXT PRIMARY KEY, TIMESTAMPTZ NOT NULL DEFAULT NOW(), BOOLEAN, JSONB, NUMERIC, TEXT); define at most ONE PRIMARY KEY per table; include DEFAULT on ALTER TABLE ADD COLUMN NOT NULL; avoid unquoted SQL keywords (use orders/user_groups); never redefine reserved tables (users, sessions, files, app_meta, pg_*); use ON CONFLICT DO NOTHING instead of INSERT OR IGNORE; use NOW() instead of datetime('now'). For seed INSERT migrations, use compact multi-row INSERT VALUES syntax cleanly."
				: "SQLite/D1 migration rules: use valid SQLite types (TEXT, INTEGER, REAL, BLOB); define at most ONE PRIMARY KEY per table (INTEGER PRIMARY KEY AUTOINCREMENT, TEXT PRIMARY KEY NOT NULL, or one composite PRIMARY KEY (a, b)); include DEFAULT on ALTER TABLE ADD COLUMN NOT NULL; avoid unquoted SQL keywords (use orders/user_groups); never redefine reserved tables (users, sessions, files, app_meta, sqlite_*, _cf_*, d1_migrations). For seed INSERT migrations, use compact multi-row INSERT VALUES syntax and keep JSON/text payload excerpts brief (<= 140 chars per row, 2-5 sample log/webhook event rows) while seeding all requested core entities cleanly."
			: "",
		file.path.startsWith("src/server/") && file.path !== "src/server/pg.ts" && file.path !== "src/server/auth.ts" && input.databaseDialect === "hyperdrive-postgres"
			? 'Cloud Pro PostgreSQL server rule: import { pgQuery, pgOne, pgExec, pgTx } from "./pg" and use positional $1, $2 parameters cleanly (NEVER c.env.DB or ? placeholders).'
			: "",
		file.path === "src/index.css"
			? 'Tailwind v4 & GPU motion rules: start on line 1 with `@import "tailwindcss";`, NEVER include external `@import url(...)` inside this stylesheet (deployed Cloudflare CSS compilation rejects non-tailwindcss @imports; put Google Fonts links in index.html instead), define bespoke `@keyframes` (`pageEnter`, `staggerFadeUp`, `drawerSlideIn`, `shimmer`) and utility classes (`.page-enter`, `.stagger-item`, `.drawer-enter`, `.shimmer-skeleton`, plus hero orb/wave animations using transform: translate3d or background-size >= 200%), and include a `@media (prefers-reduced-motion: reduce)` rule.'
			: "",
		isEntryFile
			? `Keep ${file.path} a clean, concise shell/tab/router orchestrator (< 240 lines): import "./index.css" in src/App.tsx when src/index.css exists, mount EVERY planned view/page inside an animated key container (\`className="page-enter"\`) rather than inlining multi-screen JSX blocks directly inside ${file.path}, and call all backend endpoints exclusively via \`call()\` and \`asArray()\` from "./lib/api".`
			: "",
		trimmedRepairErrors
			? `Your previous output has these problems. Fix them cleanly:\n${trimmedRepairErrors}`
			: "",
		usePatchMode
			? `PATCH EDIT MODE — Return ONLY minimal search/replace diff block(s) for ${file.path} (never rewrite unchanged lines):\n<<<<<<< SEARCH\n<exact existing contiguous lines from current>\n=======\n<replacement lines>\n>>>>>>> REPLACE\nInclude enough unchanged surrounding lines in SEARCH so every block matches once. Preserve all unrelated logic, auth guards, and exports.`
			: `Return only the complete raw content of ${file.path} (no markdown fences, no explanation, no JSON).`,
	]
		.filter(Boolean)
		.join("\n\n");

	// Keep .sql migrations out of isLeafAsset so multi-table seed migrations receive the full FILE_MAX_TOKENS ceiling.
	const isLeafAsset =
		/\.(css|json|md|html)$/i.test(file.path) ||
		/(?:^|\/)(?:types?|constants?|schema|validators?)\.(?:ts|tsx)$/i.test(file.path);
	// Targeted patches use low effort & tight output ceilings so repairs finish fast & cheaply.
	const effort: "low" | "medium" | "high" = usePatchMode
		? trimmedRepairErrors
			? "low"
			: "medium"
		: isLeafAsset && !trimmedRepairErrors
			? "low"
			: "medium";
	const maxTokens = usePatchMode
		? Math.min(12_000, Math.max(4_096, Math.ceil(current.length * 0.45) + 1_500))
		: isLeafAsset && !trimmedRepairErrors
			? 16_000
			: FILE_MAX_TOKENS;

	let { text, truncated } = await callModel(apiKey, {
		system,
		cachedContext,
		cachePolicy: "shared",
		user: userContent(user, includeImages && !usePatchMode ? input.images : undefined),
		effort,
		maxTokens,
		timeoutMs: FILE_TIMEOUT_MS,
		label: usePatchMode ? `${file.path}:patch` : file.path,
		signal,
		beforeCall: input.beforeCall,
		onUsage: input.onUsage,
		onRetryAttempt: input.onRetryAttempt,
		reserveCall: input.reserveCall,
		onRetry: (info) =>
			input.onActivity?.({
				kind: "retry",
				path: file.path,
				attempt: info.attempt,
				maxAttempts: info.maxAttempts,
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying ${file.path} (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (usePatchMode) {
		const cleanedPatch = stripFence(text);
		if (!truncated && hasSearchReplaceMarkers(cleanedPatch)) {
			try {
				return applySearchReplacePatches(current, cleanedPatch).content;
			} catch (err) {
				if (options?.allowFullFallback !== false && err instanceof PatchApplyError && !signal.aborted) {
					console.info(
						JSON.stringify({
							event: "ai_patch_fallback",
							path: file.path,
							reason: err.message.slice(0, 140),
						}),
					);
					return writeFile(apiKey, input, plan, file, current, signal, repairErrors, {
						...options,
						editMode: "full",
						allowFullFallback: false,
					});
				}
				throw new AiGenerationError(
					`Failed to apply targeted patch to ${file.path}: ${err instanceof Error ? err.message : "patch error"}`,
					"invalid_output",
				);
			}
		}
		if (truncated || hasSearchReplaceMarkers(cleanedPatch)) {
			if (options?.allowFullFallback !== false && !signal.aborted) {
				return writeFile(apiKey, input, plan, file, current, signal, repairErrors, {
					...options,
					editMode: "full",
					allowFullFallback: false,
				});
			}
			throw new AiGenerationError(`${file.path} patch exceeded output space.`, "truncated");
		}
		if (!cleanedPatch) throw new AiGenerationError(`The model returned an empty ${file.path}.`, "invalid_output");
		return `${cleanedPatch.replace(/\s+$/, "")}\n`;
	}
	if (truncated && file.path.endsWith(".sql") && !repairErrors && !signal.aborted) {
		input.onActivity?.({
			kind: "retry",
			path: file.path,
			attempt: 1,
			maxAttempts: 2,
			message: `${file.path} exceeded output space; retrying with compact multi-row SQL formatting.`,
		});
		const compactUser = `${user}\n\nCRITICAL RETRY CONSTRAINT: Your previous SQL exceeded output token space. Use compact multi-row INSERT INTO tbl (...) VALUES (...),(...); syntax with ZERO comments, short <=90-char JSON/text excerpts, and <=5 rows for auxiliary log/event tables while keeping all requested core domain rows.`;
		const retryRes = await callModel(apiKey, {
			system,
			cachedContext,
			cachePolicy: "shared",
			user: userContent(compactUser, includeImages ? input.images : undefined),
			effort: "low",
			maxTokens: FILE_MAX_TOKENS,
			timeoutMs: FILE_TIMEOUT_MS,
			label: `${file.path}:compact`,
			signal,
			beforeCall: input.beforeCall,
			onUsage: input.onUsage,
			onRetryAttempt: input.onRetryAttempt,
			reserveCall: input.reserveCall,
		});
		text = retryRes.text;
		truncated = retryRes.truncated;
	}
	if (truncated) {
		throw new AiGenerationError(`${file.path} is too large for one pass. Split it into smaller files and retry.`, "truncated");
	}
	const content = stripFence(text);
	if (!content) throw new AiGenerationError(`The model returned an empty ${file.path}.`, "invalid_output");
	return `${content.replace(/\s+$/, "")}\n`;
}

export async function generateFile(
	apiKey: string,
	input: GenerationInput,
	plan: AppPlan,
	file: PlannedFile,
	signal: AbortSignal,
	options?: {
		scopedPlan?: AppPlan;
		includeImages?: boolean;
		extraContext?: string;
		validateContent?: (content: string) => string[];
	},
) {
	let current: string | null = null;
	if (file.action === "edit") {
		input.onActivity?.({ kind: "read", path: file.path });
		current = await input.readExisting(file.path);
	}
	input.onActivity?.({ kind: "write", path: file.path });
	let content = await writeFile(apiKey, input, plan, file, current, signal, undefined, options);
	const problemsIn = (text: string) => [
		...findSyntaxErrors([{ path: file.path, content: text }]),
		...findSqlMigrationProblems({ path: file.path, content: text }, { dialect: input.databaseDialect }),
		...findMissingReactNamespaceProblems([{ path: file.path, content: text }]),
		...placeholderProblems(file.path, text),
		...(options?.validateContent ? options.validateContent(text) : []),
	];
	let errors = problemsIn(content);
	if (errors.length > 0) {
		input.onActivity?.({ kind: "repair", path: file.path });
		const hasSyntaxErr = findSyntaxErrors([{ path: file.path, content }]).length > 0;
		const repairTargetBase = !hasSyntaxErr && content.length >= 450 ? content : current;
		content = await writeFile(
			apiKey,
			input,
			plan,
			file,
			repairTargetBase,
			signal,
			trimDiagnosticMessages(errors, 8, 1600).join("\n"),
			options,
		);
		errors = problemsIn(content);
		const hardErrors = [
			...findSyntaxErrors([{ path: file.path, content }]),
			...findSqlMigrationProblems({ path: file.path, content }, { dialect: input.databaseDialect }),
			...findMissingReactNamespaceProblems([{ path: file.path, content }]),
			...placeholderProblems(file.path, content),
		];
		if (hardErrors.length > 0) {
			throw new AiGenerationError(`Generated code has problems. ${hardErrors[0]}`, "validation_failed");
		}
	}
	input.onActivity?.({ kind: "done", path: file.path });
	return { path: file.path, content };
}

// Declares the packages the generated code imports but package.json does not list, before the import check, so
// a missing declaration never costs a model repair call. A failure keeps package.json as generated; the import
// check and the preview then report the problem.
export async function syncGeneratedDependencies(
	input: GenerationInput,
	files: { path: string; content: string }[],
): Promise<{ path: string; content: string }[]> {
	const sources = files.filter((file) => file.path !== "package.json");
	const packageJson = files.find((file) => file.path === "package.json")?.content ?? (await input.readExisting("package.json"));
	const considered = packageJson === null || packageJson === undefined ? sources : [...sources, { path: "package.json", content: packageJson }];
	try {
		const synced = await syncDependencies(considered, { lookup: input.lookupPackage });
		if (!synced.changed || synced.packageJson === null) return files;
		input.onActivity?.({
			kind: "plan",
			message: `Added ${synced.added.map((dependency) => `${dependency.name}@${dependency.version}`).join(", ")} to package.json.`,
		});
		return [...sources, { path: "package.json", content: synced.packageJson }];
	} catch (error) {
		if (!(error instanceof DependencyError)) throw error;
		console.warn(JSON.stringify({ event: "app_dependency_sync_failed", code: error.code, message: error.message.slice(0, 300) }));
		return files;
	}
}

// Checks imports across the finished project and repairs each file that has a broken one. A file is
// repaired once; problems that remain are logged and left for the preview to show, so the build still saves.
export async function repairImportProblems(
	apiKey: string,
	input: GenerationInput,
	plan: AppPlan,
	files: { path: string; content: string }[],
	deletePaths: string[],
	signal: AbortSignal,
): Promise<{ path: string; content: string }[]> {
	const knownPaths = new Set([
		...input.existingPaths.filter((path) => !deletePaths.includes(path)),
		...files.map((file) => file.path),
	]);
	const packageJson = files.find((file) => file.path === "package.json")?.content ?? (await input.readExisting("package.json"));
	const declared = declaredPackageNames(packageJson);
	const filesByPath = new Map(files.map((file) => [file.path, file.content]));
	const existingFilesByPath = new Map<string, string>();
	await Promise.all(
		input.existingPaths
			.filter((path) => !deletePaths.includes(path) && !filesByPath.has(path) && /\.(?:ts|tsx|js|jsx|mjs)$/i.test(path))
			.map(async (path) => {
				const existing = await input.readExisting(path);
				if (existing !== null) {
					filesByPath.set(path, existing);
					existingFilesByPath.set(path, existing);
				}
			}),
	);

	let currentFiles = [...files];
	for (let pass = 0; pass < 2; pass++) {
		const passMap = new Map<string, string>(existingFilesByPath);
		for (const f of currentFiles) passMap.set(f.path, f.content);
		const problems = new Map<string, string[]>();
		for (const file of currentFiles) {
			const found = findImportProblems(file, knownPaths, declared, passMap);
			if (found.length > 0) problems.set(file.path, found);
		}
		if (problems.size === 0) return currentFiles;

		const repairTargets = [...problems.keys()].slice(0, pass === 0 ? 14 : 6);
		const repairedContents = new Map<string, string>();
		let nextIdx = 0;
		const workers = Array.from(
			{ length: Math.min(MAX_FILES_PER_GENERATION_WAVE, repairTargets.length) },
			async () => {
				while (nextIdx < repairTargets.length) {
					const path = repairTargets[nextIdx++];
					const file = currentFiles.find((item) => item.path === path);
					const found = problems.get(path);
					if (!file || !found) continue;
					input.onActivity?.({ kind: "repair", path: file.path });
					const planned = plan.files.find((item) => item.path === file.path) ?? {
						path: file.path,
						action: "edit" as const,
						purpose: "",
						interface: "",
					};
					const hasUnlistedPkg = found.some((m) => m.includes("not listed in package.json dependencies"));
					const pkgGuidance = hasUnlistedPkg
						? "\nDependency auto-sync already ran and could not pin missing package(s) (common with @radix-ui/* React 19 peer conflicts or server-only SDKs). Remove those unpinned package imports and replace them cleanly with pure React + Tailwind CSS (createPortal/state) or already-declared packages in package.json."
						: "";
					const trimmedFound = trimDiagnosticMessages(found, 8, 1600);
					const content = await writeFile(apiKey, input, plan, planned, file.content, signal, `${trimmedFound.join("\n")}${pkgGuidance}`);
					repairedContents.set(file.path, content);
				}
			},
		);
		await Promise.all(workers);
		currentFiles = currentFiles.map((file) => {
			const updated = repairedContents.get(file.path);
			return updated !== undefined ? { path: file.path, content: updated } : file;
		});
	}

	const finalMap = new Map<string, string>(existingFilesByPath);
	for (const f of currentFiles) finalMap.set(f.path, f.content);
	const remaining = currentFiles.flatMap((file) => findImportProblems(file, knownPaths, declared, finalMap));
	if (remaining.length > 0) {
		console.warn(JSON.stringify({ event: "app_import_problems_remaining", count: remaining.length, first: remaining[0] }));
	}
	return currentFiles;
}

function resolveProjectImport(from: string, spec: string, known: Set<string>): string | null {
	let base: string;
	if (spec.startsWith("./") || spec.startsWith("../")) {
		const parts: string[] = [];
		for (const segment of [...from.split("/").slice(0, -1), ...spec.split("/")]) {
			if (segment === "..") parts.pop();
			else if (segment !== "." && segment !== "") parts.push(segment);
		}
		base = parts.join("/");
	} else if (spec.startsWith("@/")) {
		base = `src/${spec.slice(2)}`;
	} else {
		return null;
	}
	for (const candidate of [base, `${base}.tsx`, `${base}.ts`, `${base}/index.tsx`, `${base}/index.ts`]) {
		if (known.has(candidate)) return candidate;
	}
	return null;
}

const DUPLICATE_CHROME_BASENAME_RE =
	/^(?:AppSidebar|Sidebar|NavigationRail|NavSidebar|SideNav|Header|TopHeader|HeaderBar|AppHeader|SiteHeader|Navbar|Footer|FooterBar|SiteFooter|WorkspaceSwitcher|AppShell|FilterBar|FilterPanel|FilterDisplayBar|FilterSubBar|CommandMenu|CommandPalette)\.(?:tsx|jsx)$/i;

function computeReachedFiles(
	entries: string[],
	knownPaths: Set<string>,
	loadContent: (path: string) => Promise<string | null>,
): Promise<Set<string>> {
	return (async () => {
		const reached = new Set<string>();
		const queue = entries.filter((entry) => knownPaths.has(entry));
		while (queue.length > 0) {
			const path = queue.shift() as string;
			if (reached.has(path)) continue;
			reached.add(path);
			const text = await loadContent(path);
			if (!text) continue;
			for (const { specifier } of importSpecifiersOf(text)) {
				const target = resolveProjectImport(path, specifier, knownPaths);
				if (target && !reached.has(target)) queue.push(target);
			}
		}
		return reached;
	})();
}

// Finds new components that no entry screen reaches through imports, so the user would never see them.
export async function findUnrenderedComponents(
	input: GenerationInput,
	plan: AppPlan,
	files: { path: string; content: string }[],
	knownPaths: Set<string>,
): Promise<string[]> {
	const contents = new Map<string, string | null>(files.map((file) => [file.path, file.content]));
	const loadContent = async (path: string) => {
		if (!contents.has(path)) contents.set(path, await input.readExisting(path));
		return contents.get(path) ?? null;
	};
	const entries = input.mode === "frontend" ? ["src/App.tsx"] : ["src/App.tsx", "src/Home.tsx"];
	const reached = await computeReachedFiles(entries, knownPaths, loadContent);
	const appAlreadyMountedShell = [...reached].some((p) => /\/(?:AppShell|Sidebar)\.(?:tsx|jsx)$/i.test(p));
	const reachedHasPalette = [...reached].some((p) => /\/(?:CommandPalette|CommandMenu)\.(?:tsx|jsx)$/i.test(p));

	return plan.files
		.filter((item) => item.action === "create" && /^src\/.+\.tsx$/.test(item.path))
		.filter((item) => !entries.includes(item.path) && item.path !== "src/main.tsx" && !(input.protectedPaths ?? []).includes(item.path))
		.filter((item) => knownPaths.has(item.path) && !reached.has(item.path))
		.filter((item) => {
			const base = item.path.split("/").pop() ?? "";
			if (/^AuthGate\.(?:tsx|jsx)$/i.test(base) && item.path !== "src/auth/AuthGate.tsx") return false;
			if (/^Command(?:Palette|Menu)\.(?:tsx|jsx)$/i.test(base) && reachedHasPalette) return false;
			if (!appAlreadyMountedShell) return true;
			// When App/Home already mounts an AppShell/Sidebar, never force-wire orphaned duplicate chrome bars into App.tsx.
			if (DUPLICATE_CHROME_BASENAME_RE.test(base)) {
				return /command/i.test(base) && !reachedHasPalette;
			}
			return true;
		})
		.map((item) => item.path);
}

// Narrows unrendered components down to top-level disconnected roots (components not already imported
// by another unrendered component), so wiring into App.tsx/Home.tsx stays compact and avoids output truncation.
export async function findUnrenderedRootComponents(
	input: GenerationInput,
	plan: AppPlan,
	files: { path: string; content: string }[],
	knownPaths: Set<string>,
): Promise<string[]> {
	const unrendered = await findUnrenderedComponents(input, plan, files, knownPaths);
	if (unrendered.length <= 1) return unrendered;

	const contents = new Map<string, string | null>(files.map((file) => [file.path, file.content]));
	const loadContent = async (path: string) => {
		if (!contents.has(path)) contents.set(path, await input.readExisting(path));
		return contents.get(path) ?? null;
	};
	const unrenderedSet = new Set(unrendered);
	const adj = new Map<string, string[]>();
	const importedByUnrendered = new Set<string>();

	for (const path of unrendered) {
		const text = await loadContent(path);
		const deps: string[] = [];
		if (text) {
			for (const { specifier } of importSpecifiersOf(text)) {
				const target = resolveProjectImport(path, specifier, knownPaths);
				if (target && target !== path && unrenderedSet.has(target)) {
					importedByUnrendered.add(target);
					deps.push(target);
				}
			}
		}
		adj.set(path, deps);
	}

	const rankRoot = (path: string): number => {
		if (/(?:^|\/)(?:AppShell|WorkspacePage|Workspace|Home|MainLayout|AppLayout)\b/i.test(path)) return 0;
		if (/^src\/(?:pages|app|views)\//.test(path)) return 1;
		if (/^src\/components\/(?:shell|layout)\//.test(path)) return 2;
		return 3;
	};

	const roots = unrendered
		.filter((path) => !importedByUnrendered.has(path))
		.sort((a, b) => rankRoot(a) - rankRoot(b) || a.localeCompare(b));

	const covered = new Set<string>();
	const markReachable = (start: string) => {
		const q = [start];
		while (q.length > 0) {
			const cur = q.shift() as string;
			if (covered.has(cur)) continue;
			covered.add(cur);
			for (const nxt of adj.get(cur) ?? []) {
				if (!covered.has(nxt)) q.push(nxt);
			}
		}
	};
	for (const r of roots) markReachable(r);

	// Break any self-contained cycle in unrendered files by picking the highest-priority node per component.
	const leftover = unrendered
		.filter((p) => !covered.has(p))
		.sort((a, b) => rankRoot(a) - rankRoot(b) || a.split("/").length - b.split("/").length || a.localeCompare(b));
	for (const candidate of leftover) {
		if (covered.has(candidate)) continue;
		roots.push(candidate);
		markReachable(candidate);
	}

	return roots;
}

const MAX_WIRING_ROOTS_PER_PASS = 8;

// Adds top-level unrendered components to the entry screen cleanly without flooding it with leaf imports.
export async function wireUnrenderedComponents(
	apiKey: string,
	input: GenerationInput,
	plan: AppPlan,
	files: { path: string; content: string }[],
	deletePaths: string[],
	signal: AbortSignal,
): Promise<{ path: string; content: string }[]> {
	const knownPaths = new Set([
		...input.existingPaths.filter((path) => !deletePaths.includes(path)),
		...files.map((file) => file.path),
	]);
	const unrenderedRoots = await findUnrenderedRootComponents(input, plan, files, knownPaths);
	if (unrenderedRoots.length === 0) return files;
	const entry = input.mode === "frontend" ? "src/App.tsx" : "src/Home.tsx";
	const current = files.find((file) => file.path === entry)?.content ?? (await input.readExisting(entry));
	if (current === null) return files;
	const selectedRoots = unrenderedRoots.slice(0, MAX_WIRING_ROOTS_PER_PASS);
	input.onActivity?.({ kind: "repair", path: entry, message: `Rendering new root components (${selectedRoots.length})` });
	const planned = plan.files.find((item) => item.path === entry) ?? { path: entry, action: "edit" as const, purpose: "", interface: "" };
	const wireHint = (targets: string[]) =>
		`These top-level components are not yet reachable from ${entry}. Import and integrate ONLY missing unique features cleanly inside their proper layout band, route, or mode/tab (NEVER duplicate CheckoutSimulator, SiteFooter, Hero, Sidebar, Header, or Showcase panels that are already mounted in ${entry} or child views, and place showcase cards in the Hero band rather than appending disconnected blocks at the bottom): ${targets.join(", ")}.`;

	let content: string;
	try {
		content = await writeFile(apiKey, input, plan, planned, current, signal, wireHint(selectedRoots));
	} catch (error) {
		if (
			error instanceof AiGenerationError &&
			error.reason === "truncated" &&
			selectedRoots.length > 2 &&
			!signal.aborted
		) {
			const minimalRoots = selectedRoots.slice(0, Math.min(3, selectedRoots.length));
			content = await writeFile(apiKey, input, plan, planned, current, signal, wireHint(minimalRoots));
		} else {
			throw error;
		}
	}
	return [...files.filter((file) => file.path !== entry), { path: entry, content }];
}

// What the user sees when planning fails. Each reason names the cause; nothing is hidden behind a generic message.
export function plannerFailureSummary(reason: AiFailureReason): string {
	switch (reason) {
		case "truncated":
			return "Planning ran out of output space before the file list was complete.";
		case "timeout":
			return "Planning timed out.";
		case "network":
			return "The AI service could not be reached.";
		case "http":
			return "The AI service returned an HTTP error.";
		case "rate_limited":
			return "The AI service is temporarily rate-limited.";
		case "invalid_output":
			return "The planner returned a plan that could not be used.";
		case "validation_failed":
			return "The planned app failed consistency checks.";
		case "budget_exceeded":
			return "The build reached its resource budget.";
		case "conflict":
			return "The project changed during planning.";
		case "cancelled":
			return "Planning was cancelled.";
		default:
			return "Planning failed unexpectedly.";
	}
}

export async function generateAppChangesInParallel(apiKey: string, input: GenerationInput) {
	const startedAt = Date.now();
	// Show progress at once and keep it moving while the planner works, instead of waiting for the first plan.
	input.onActivity?.({ kind: "plan", message: "Reading your request and designing the app." });
	const heartbeat = setInterval(() => {
		const seconds = Math.round((Date.now() - startedAt) / 1000);
		input.onActivity?.({ kind: "plan", message: `Still planning the app files (${seconds}s).` });
	}, PLAN_HEARTBEAT_MS);
	let plan: AppPlan;
	try {
		plan = await planApp(apiKey, input);
	} catch (error) {
		clearInterval(heartbeat);
		if (input.signal?.aborted) throw error;
		const reason = classifyFailure(error);
		console.error(
			JSON.stringify({
				event: "app_plan_failed",
				reason,
				durationMs: Date.now() - startedAt,
				errorName: error instanceof Error ? error.name : "UnknownError",
				errorMessage: error instanceof Error ? error.message.slice(0, 300) : "Unknown error",
			}),
		);
		// A failed plan falls back to the single-call generator only when explicitly used outside the phased orchestrator.
		input.onActivity?.({ kind: "plan", message: `${plannerFailureSummary(reason)} The app is written in one pass.` });
		return generateStructuredAppChanges(apiKey, {
			prompt: input.prompt,
			templateName: input.templateName,
			existingPaths: input.existingPaths,
			mode: input.mode,
			images: input.images,
			signal: input.signal,
			onFile: input.onFile,
			beforeCall: input.beforeCall,
			onUsage: input.onUsage,
		});
	}
	clearInterval(heartbeat);
	const planMs = Date.now() - startedAt;

	const existing = new Set(input.existingPaths);
	const protectedSet = new Set(input.protectedPaths ?? []);
		const writes = plan.files
			.filter((file) => !protectedSet.has(file.path))
		.filter((file) => file.action !== "delete")
		.map((file) => ({ ...file, action: existing.has(file.path) ? ("edit" as const) : ("create" as const) }));
	const deletePaths = plan.files
			.filter((file) => !protectedSet.has(file.path))
		.filter((file) => file.action === "delete" && existing.has(file.path))
		.map((file) => file.path);

	// Show the plan before any content is written: the design and data model, then each file's purpose.
	input.onActivity?.({ kind: "plan", message: `Planned ${writes.length} file${writes.length === 1 ? "" : "s"}.` });
	input.onActivity?.({ kind: "plan", message: plan.summary });
	for (const file of writes) {
		input.onActivity?.({ kind: "plan", path: file.path, message: file.purpose || undefined });
	}
	for (const file of writes) input.onFile?.(file.path, file.action);

	const controller = new AbortController();
	const cancel = () => controller.abort();
	input.signal?.addEventListener("abort", cancel, { once: true });
	try {
		const slots: ({ path: string; content: string } | undefined)[] = Array.from({ length: writes.length });
		if (writes.length > 0) {
			// Warm the shared system+prompt cache on the first file before fanning out parallel workers.
			slots[0] = await generateFile(apiKey, input, plan, writes[0], controller.signal);
		}
		if (writes.length > 1) {
			let next = 1;
			const workers = Array.from({ length: Math.min(FILE_CONCURRENCY, writes.length - 1) }, async () => {
				while (next < writes.length) {
					const index = next++;
					slots[index] = await generateFile(apiKey, input, plan, writes[index], controller.signal);
				}
			});
			await Promise.all(workers);
		}
		const generatedFiles = slots.filter((file): file is { path: string; content: string } => file !== undefined);
		const dependencyChecked = await syncGeneratedDependencies(input, generatedFiles);
		const importChecked = await repairImportProblems(apiKey, input, plan, dependencyChecked, deletePaths, controller.signal);
		const upsertFiles = await wireUnrenderedComponents(apiKey, input, plan, importChecked, deletePaths, controller.signal);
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
