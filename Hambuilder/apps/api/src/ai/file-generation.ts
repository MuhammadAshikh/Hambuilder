import { assertSafeProjectFilePath } from "@hambuilder/virtual-fs";
import { z } from "zod";
import {
	ANTHROPIC_MESSAGES_URL,
	ANTHROPIC_MODEL,
	AiGenerationError,
	anthropicHeaders,
	assertOk,
	generateStructuredAppChanges,
	generationRules,
	userContent,
	type GenerationMode,
	type ImageInput,
} from "./anthropic";
import { DependencyError, importSpecifiersOf } from "@hambuilder/shared-types";
import { syncDependencies, type MetadataLookup } from "../build/dependency-sync";
import { declaredPackageNames, findImportProblems, findSyntaxErrors } from "./code-validation";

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
const FILE_CONCURRENCY = 20;
const MAX_PLANNED_FILES = 60;
const MAX_SUMMARY_CHARS = 6000;
// Template placeholder text that must never reach a finished app.
const PLACEHOLDER_PATTERN = /Starter App|Starter item|Replace with your own data|lorem ipsum/i;
// Shared quality bar for the planner and every file writer. It raises output quality without a bigger model.
const QUALITY_BAR = [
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
});

function placeholderProblems(path: string, content: string): string[] {
	return PLACEHOLDER_PATTERN.test(content)
		? [`${path} still contains template placeholder text. Replace it with real content for this app.`]
		: [];
}

export type PlannedFile = z.infer<typeof plannedFileSchema>;
export type AppPlan = z.infer<typeof planSchema>;

// Live updates shown in the build view. Only paths and short messages are sent, never file contents.
export type GenerationActivity = {
	kind: "plan" | "read" | "write" | "repair" | "done" | "retry";
	path?: string;
	message?: string;
};

type GenerationInput = {
	prompt: string;
	templateName: string;
	existingPaths: string[];
	// Template-owned files the model must not write or delete (for example, authentication).
	protectedPaths?: string[];
	// Frontend-only projects get rules without backend or sign-in; fullstack projects get the full set.
	mode?: GenerationMode;
	// Screenshots or mockups the user attached to the request.
	images?: ImageInput[];
	// Registry metadata for choosing versions of packages the generated code imports.
	lookupPackage?: MetadataLookup;
	// Returns the current content of an existing project file, or null when it is unavailable.
	readExisting: (path: string) => Promise<string | null>;
	signal?: AbortSignal;
	onFile?: (path: string, action: "edit" | "create") => void;
	onActivity?: (activity: GenerationActivity) => void;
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
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
	return Math.min(1000 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 500);
}

async function callModel(
	apiKey: string,
	options: {
		model?: string;
		effort?: "high";
		system: string;
		user: string | unknown[];
		maxTokens: number;
		timeoutMs: number;
		signal?: AbortSignal;
		onRetry?: () => void;
	},
) {
	for (let attempt = 1; ; attempt++) {
		const timeout = AbortSignal.timeout(options.timeoutMs);
		let response: Response;
		try {
			response = await fetch(ANTHROPIC_MESSAGES_URL, {
				method: "POST",
				headers: anthropicHeaders(apiKey),
				body: JSON.stringify({
					model: options.model ?? ANTHROPIC_MODEL,
					max_tokens: options.maxTokens,
						...(options.effort ? { output_config: { effort: options.effort } } : {}),
					// Cache the shared rules so the parallel file requests reuse them.
					system: [{ type: "text", text: options.system, cache_control: { type: "ephemeral" } }],
					messages: [{ role: "user", content: options.user }],
				}),
				signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
			});
		} catch (error) {
			// Network failures are retried; timeouts and cancellation are not.
			if (options.signal?.aborted || attempt >= MAX_ATTEMPTS || !(error instanceof TypeError)) throw error;
			options.onRetry?.();
			await sleep(retryDelayMs(attempt, null), options.signal);
			continue;
		}
		if (RETRYABLE_STATUS.has(response.status) && attempt < MAX_ATTEMPTS) {
			await response.body?.cancel();
			options.onRetry?.();
			await sleep(retryDelayMs(attempt, response.headers.get("retry-after")), options.signal);
			continue;
		}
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

export function parsePlan(text: string): AppPlan {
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
		const issue = parsed.error.issues[0];
		console.error(
			JSON.stringify({ event: "app_plan_invalid", field: issue?.path.join("."), message: issue?.message?.slice(0, 200) }),
		);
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
		"Plan a complete, polished product around the user's actual use case. Work through these before listing files: (1) the user roles and the main journeys end to end, including what happens on errors and empty data; (2) the data model: every table, its columns, relations and which API route reads or writes it; (3) the screens and their states (loading, empty, error, success) and how they navigate; (4) the shared UI pieces (layout, forms, tables, dialogs, toasts) that several screens reuse. Size the file count to the app: a small tool needs a few files, a complex product (several screens, several tables, roles, dashboards, search or workflows) needs 15 to 60 focused files. Put each screen, each reusable component and each route group in its own file.",
			"For a complex product, the summary must name the data model in one line per table and the journeys the app supports, so the file writers can keep every screen consistent with the same data.",
		"For each file give: path; action (create for a new file, edit for an existing file that must change, delete for a file to remove); purpose (one sentence); and interface (the exports it provides, the props or types other files rely on, and the project files it imports). Files are written in parallel from this plan, so interfaces must match exactly across files.",
		"List only files that must be created, changed, or deleted. Leave untouched files out.",
			`Protected files (template-owned; never plan them): ${(input.protectedPaths ?? []).join(", ") || "none"}. ${input.mode === "frontend" ? "Build the feature in src/App.tsx and components under src/components/." : "Build the feature screens in src/Home.tsx and its components, and backend routes in src/server/routes.ts."}`,
			...QUALITY_BAR,
		"Before listing files, decide the design direction: palette, type scale, spacing, radius, and component style. Name it in the summary and make every file use the same tokens and classes so the app looks like one product.",
		...generationRules(input.mode ?? "fullstack"),
		'Respond ONLY with valid JSON: {"summary": string, "files": [{"path": string, "action": "create" | "edit" | "delete", "purpose": string, "interface": string}]}.',
	].join("\n");
	const { text, truncated } = await callModel(apiKey, {
		system,
		user: userContent(input.prompt, input.images),
		model: PLANNER_MODEL,
		maxTokens: PLAN_MAX_TOKENS,
		timeoutMs: PLAN_TIMEOUT_MS,
		signal: input.signal,
		onRetry: () => input.onActivity?.({ kind: "retry", message: "The AI service is busy. Retrying the plan." }),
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
		...QUALITY_BAR,
		"Output only the raw file content: no markdown fences, no explanation, no JSON.",
		...generationRules(input.mode ?? "fullstack"),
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
			? `Your previous output has these problems. Fix them and return the complete corrected file:\n${repairErrors}`
			: "",
		`Return only the complete content of ${file.path}.`,
	]
		.filter(Boolean)
		.join("\n\n");
	const { text, truncated } = await callModel(apiKey, {
		system,
		user: userContent(user, input.images),
		effort: "high",
		maxTokens: FILE_MAX_TOKENS,
		timeoutMs: FILE_TIMEOUT_MS,
		signal,
		onRetry: () => input.onActivity?.({ kind: "retry", path: file.path, message: "The AI service is busy. Retrying." }),
	});
	if (truncated) {
		throw new AiGenerationError(`${file.path} is too large for one pass. Split it into smaller files and retry.`);
	}
	const content = stripFence(text);
	if (!content) throw new AiGenerationError(`The model returned an empty ${file.path}.`);
	return `${content.replace(/\s+$/, "")}\n`;
}

async function generateFile(apiKey: string, input: GenerationInput, plan: AppPlan, file: PlannedFile, signal: AbortSignal) {
	let current: string | null = null;
	if (file.action === "edit") {
		input.onActivity?.({ kind: "read", path: file.path });
		current = await input.readExisting(file.path);
	}
	input.onActivity?.({ kind: "write", path: file.path });
	let content = await writeFile(apiKey, input, plan, file, current, signal);
	const problemsIn = (text: string) => [
		...findSyntaxErrors([{ path: file.path, content: text }]),
		...placeholderProblems(file.path, text),
	];
	let errors = problemsIn(content);
	if (errors.length > 0) {
		input.onActivity?.({ kind: "repair", path: file.path });
		content = await writeFile(apiKey, input, plan, file, current, signal, errors.join("\n"));
		errors = problemsIn(content);
		if (errors.length > 0) {
			throw new AiGenerationError(`Generated code has problems. ${errors[0]}`);
		}
	}
	input.onActivity?.({ kind: "done", path: file.path });
	return { path: file.path, content };
}

// Declares the packages the generated code imports but package.json does not list, before the import check, so
// a missing declaration never costs a model repair call. A failure keeps package.json as generated; the import
// check and the preview then report the problem.
async function syncGeneratedDependencies(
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
async function repairImportProblems(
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
	const problems = new Map<string, string[]>();
	for (const file of files) {
		const found = findImportProblems(file, knownPaths, declared);
		if (found.length > 0) problems.set(file.path, found);
	}
	if (problems.size === 0) return files;

	const repaired = await Promise.all(
		files.map(async (file) => {
			const found = problems.get(file.path);
			if (!found) return file;
			input.onActivity?.({ kind: "repair", path: file.path });
			const planned = plan.files.find((item) => item.path === file.path) ?? {
				path: file.path,
				action: "edit" as const,
				purpose: "",
				interface: "",
			};
			const content = await writeFile(apiKey, input, plan, planned, file.content, signal, found.join("\n"));
			return { path: file.path, content };
		}),
	);
	const remaining = repaired.flatMap((file) => findImportProblems(file, knownPaths, declared));
	if (remaining.length > 0) {
		console.warn(JSON.stringify({ event: "app_import_problems_remaining", count: remaining.length, first: remaining[0] }));
	}
	return repaired;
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
	return plan.files
		.filter((item) => item.action === "create" && /^src\/.+\.tsx$/.test(item.path))
		.filter((item) => !entries.includes(item.path) && item.path !== "src/main.tsx" && !(input.protectedPaths ?? []).includes(item.path))
		.filter((item) => knownPaths.has(item.path) && !reached.has(item.path))
		.map((item) => item.path);
}

// Adds the components nothing renders to the entry screen, so every generated screen is visible.
async function wireUnrenderedComponents(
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
	const unrendered = await findUnrenderedComponents(input, plan, files, knownPaths);
	if (unrendered.length === 0) return files;
	const entry = input.mode === "frontend" ? "src/App.tsx" : "src/Home.tsx";
	const current = files.find((file) => file.path === entry)?.content ?? (await input.readExisting(entry));
	if (current === null) return files;
	input.onActivity?.({ kind: "repair", path: entry, message: "Rendering new components" });
	const planned = plan.files.find((item) => item.path === entry) ?? { path: entry, action: "edit" as const, purpose: "", interface: "" };
	const content = await writeFile(
		apiKey,
		input,
		plan,
		planned,
		current,
		signal,
		`These new components are never rendered. Import each one and render it where it belongs in the feature so the user can see it: ${unrendered.join(", ")}.`,
	);
	return [...files.filter((file) => file.path !== entry), { path: entry, content }];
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
		console.error(
			JSON.stringify({
				event: "app_plan_failed",
				errorName: error instanceof Error ? error.name : "UnknownError",
				errorMessage: error instanceof Error ? error.message.slice(0, 300) : "Unknown error",
			}),
		);
		// A failed plan falls back to the single-call generator, so the build still finishes.
		input.onActivity?.({ kind: "plan", message: "Planning was unavailable, so the app is written in one pass." });
		return generateStructuredAppChanges(apiKey, {
			prompt: input.prompt,
			templateName: input.templateName,
			existingPaths: input.existingPaths,
			signal: input.signal,
			onFile: input.onFile,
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
		let next = 0;
		const slots: ({ path: string; content: string } | undefined)[] = Array.from({ length: writes.length });
		const workers = Array.from({ length: Math.min(FILE_CONCURRENCY, writes.length) }, async () => {
			while (next < writes.length) {
				const index = next++;
				slots[index] = await generateFile(apiKey, input, plan, writes[index], controller.signal);
			}
		});
		await Promise.all(workers);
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
