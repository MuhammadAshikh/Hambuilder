import { assertSafeProjectFilePath } from "@hambuilder/virtual-fs";
import { z } from "zod";
import {
	type AiCallReserveHook,
	ANTHROPIC_MODEL,
	AiGenerationError,
	generationRules,
	userContent,
	type GenerationMode,
	type ImageInput,
} from "./anthropic";
import { callModel, parsePlan, type AppPlan, type GenerationActivity, type PlannedFile } from "./file-generation";
import {
	ARCH_PLAN_MAX_TOKENS,
	MAX_FILES_PER_BUILD,
	MAX_FILES_PER_PLAN_PHASE,
	MAX_FILES_PER_PROJECT,
	MAX_SUMMARY_CHARS,
	MIN_FILES_PER_PLAN_PHASE,
	PHASE_PLAN_MAX_TOKENS,
	PLAN_TIMEOUT_MS,
} from "./limits";
import type { GenerationComplexity } from "./checkpoint-store";
import { RESERVED_TABLE_NAMES, type StarterTemplateId } from "../templates/registry";

const PLANNER_MODEL = ANTHROPIC_MODEL;

export const requirementsRecordSchema = z.object({
	appTitle: z.string().trim().min(1).max(120),
	summary: z.string().trim().min(1).max(2000),
	mustPreserveRequirements: z.array(z.string().trim().min(1).max(500)).min(1).max(50),
	userRoles: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
	features: z.array(z.string().trim().min(1).max(300)).max(40).default([]),
	dataEntities: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
	authRequired: z.boolean().default(false),
	storageRequired: z.boolean().default(false),
	visualRequirements: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
	constraints: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
});

export type RequirementsRecord = z.infer<typeof requirementsRecordSchema>;

export const architecturePlanSchema = z.object({
	summary: z.string().trim().min(1).max(MAX_SUMMARY_CHARS),
	designTokens: z.string().trim().max(1500).default(""),
	dataModel: z
		.array(
			z.object({
				table: z.string().trim().min(1).max(120),
				columns: z.array(z.string().trim().min(1).max(120)).max(40),
				relations: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
			}),
		)
		.max(30)
		.default([]),
	apiContracts: z
		.array(
			z.object({
				method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
				path: z.string().trim().min(1).max(200),
				authRequired: z.boolean().default(true),
				summary: z.string().trim().max(300).default(""),
				requestShape: z.string().trim().max(500).optional(),
				responseShape: z.string().trim().max(500).optional(),
			}),
		)
		.max(60)
		.default([]),
	authAndSecurity: z
		.object({
			authRequired: z.boolean().default(false),
			rules: z.array(z.string().trim().max(300)).max(20).default([]),
			secretNames: z.array(z.string().trim().max(120)).max(20).default([]),
		})
		.default({ authRequired: false, rules: [], secretNames: [] }),
	sharedTypes: z
		.array(
			z.object({
				path: z.string().trim().min(1).max(1024),
				exports: z.array(z.string().trim().max(120)).max(30).default([]),
				description: z.string().trim().max(400).default(""),
			}),
		)
		.max(15)
		.default([]),
	moduleGroups: z
		.array(
			z.object({
				groupKey: z.string().trim().min(1).max(80),
				layer: z.enum(["shared", "ui", "pages", "entry"]).default("ui"),
				description: z.string().trim().max(600).default(""),
				targetPaths: z.array(z.string().trim().min(1).max(1024)).max(40).default([]),
			}),
		)
		.min(1)
		.max(12),
});

export type ArchitecturePlan = z.infer<typeof architecturePlanSchema>;
export type ModuleGroup = ArchitecturePlan["moduleGroups"][number];

const detailedPlannedFileSchema = z.object({
	path: z.string().min(1).max(1024),
	action: z.enum(["create", "edit", "delete"]),
	purpose: z.string().default("").transform((t) => t.slice(0, 600)),
	interface: z.string().default("").transform((t) => t.slice(0, 2000)),
	imports: z.array(z.string().min(1).max(1024)).max(40).default([]),
});

const phaseFilePlanSchema = z.object({
	summary: z.string().trim().max(MAX_SUMMARY_CHARS).optional(),
	files: z.array(detailedPlannedFileSchema).max(MAX_FILES_PER_BUILD),
});

export type DetailedPlannedFile = z.infer<typeof detailedPlannedFileSchema> & {
	wave: number;
};

export type PlannerCallContext = {
	prompt: string;
	templateId: StarterTemplateId;
	templateName: string;
	mode: GenerationMode;
	existingPaths: string[];
	protectedPaths: string[];
	images?: ImageInput[];
	signal?: AbortSignal;
	onActivity?: (activity: GenerationActivity) => void;
	beforeCall?: () => void | Promise<void>;
	onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void | Promise<void>;
	onRetryAttempt?: () => void | Promise<void>;
	reserveCall?: AiCallReserveHook;
};

export function classifyPromptComplexity(input: {
	prompt: string;
	mode: GenerationMode;
	existingPaths: string[];
	images?: ImageInput[];
	approvedPlan?: string;
}): GenerationComplexity {
	const trimmed = input.prompt.trim();
	const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
	const hasMultiFeatureSignals =
		/\b(dashboard|admin|role|rbac|analytics|billing|invoice|workflow|multi[- ]?step|inventory|booking|calendar|wallet|transfer|ledger|audit|permission|notification|report|kanban|crm|marketplace|e-commerce|checkout|messaging|chat)\b/i.test(
			trimmed,
		);
	const hasMultipleSections = lines.length >= 8 || (trimmed.match(/(?:^|\n)\s*(?:[-*]|\d+\.)\s+/g)?.length ?? 0) >= 4;

	if (
		trimmed.length > 1200 ||
		hasMultipleSections ||
		(input.mode === "fullstack" && hasMultiFeatureSignals) ||
		input.existingPaths.length >= 16 ||
		Boolean(input.approvedPlan && input.approvedPlan.length > 1200)
	) {
		return "complex";
	}
	if (
		input.mode === "fullstack" ||
		trimmed.length > 380 ||
		hasMultiFeatureSignals ||
		(input.images?.length ?? 0) > 0 ||
		input.existingPaths.length > 6
	) {
		return "standard";
	}
	return "simple";
}

function parseJsonObject<T>(text: string, schema: z.ZodType<T>, label: string): T {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) {
		throw new AiGenerationError(`AI returned no ${label}. Try again.`, "invalid_output");
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text.slice(start, end + 1));
	} catch {
		throw new AiGenerationError(`AI returned invalid ${label} JSON. Try again.`, "invalid_output");
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		console.error(
			JSON.stringify({
				event: "ai_phase_invalid_output",
				label,
				field: issue?.path.join("."),
				message: issue?.message?.slice(0, 200),
			}),
		);
		throw new AiGenerationError(`AI returned an unexpected ${label}. Try again.`, "invalid_output");
	}
	return parsed.data;
}

// Guarantees key prompt lines/clauses remain in mustPreserveRequirements even if the model over-summarizes.
export function ensurePromptCoverage(prompt: string, record: RequirementsRecord): RequirementsRecord {
	const existingLower = record.mustPreserveRequirements.map((r) => r.toLowerCase());
	const extras: string[] = [];
	for (const rawLine of prompt.split(/\r?\n/)) {
		const line = rawLine.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6})\s*/, "").trim();
		if (line.length < 12) continue;
		const snippet = line.slice(0, 300);
		const keyToken = snippet.toLowerCase().slice(0, 36);
		if (!existingLower.some((item) => item.includes(keyToken))) {
			extras.push(snippet);
			existingLower.push(snippet.toLowerCase());
		}
		if (record.mustPreserveRequirements.length + extras.length >= 45) break;
	}
	return {
		...record,
		mustPreserveRequirements: [...record.mustPreserveRequirements, ...extras].slice(0, 50),
	};
}

export async function extractRequirementsRecord(
	apiKey: string,
	ctx: PlannerCallContext,
): Promise<RequirementsRecord> {
	const system = [
		"You are Hambuilder's requirements analyst. Extract every explicit user requirement without dropping details.",
		`Target mode: ${ctx.mode}. Target template: ${ctx.templateName}.`,
		"If screenshots or mockups are attached, capture their layout, color palette, navigation, and components in visualRequirements.",
		'Respond ONLY with valid JSON: {"appTitle": string, "summary": string, "mustPreserveRequirements": string[], "userRoles": string[], "features": string[], "dataEntities": string[], "authRequired": boolean, "storageRequired": boolean, "visualRequirements": string[], "constraints": string[]}.',
	].join("\n");

	const { text, truncated } = await callModel(apiKey, {
		model: PLANNER_MODEL,
		label: "analyze_requirements",
		system,
		user: userContent(ctx.prompt, ctx.images),
		maxTokens: 4096,
		timeoutMs: PLAN_TIMEOUT_MS,
		signal: ctx.signal,
		beforeCall: ctx.beforeCall,
		onUsage: ctx.onUsage,
		onRetryAttempt: ctx.onRetryAttempt,
		reserveCall: ctx.reserveCall,
		onRetry: (info) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: info.attempt,
				maxAttempts: info.maxAttempts,
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying requirements analysis (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (truncated) {
		throw new AiGenerationError("Requirements analysis ran out of output space.", "truncated");
	}
	const parsed = parseJsonObject(text, requirementsRecordSchema, "requirements record");
	return ensurePromptCoverage(ctx.prompt, parsed);
}

export async function planArchitecture(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
): Promise<ArchitecturePlan> {
	const system = [
		"You are Hambuilder's software architect. Produce a compact, high-precision architecture plan before detailed file planning.",
		`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
		`Existing project files: ${ctx.existingPaths.join(", ") || "none"}.`,
		`Protected files (never modify or delete): ${ctx.protectedPaths.join(", ") || "none"}.`,
		`Keep each moduleGroup at or below ${MAX_FILES_PER_PLAN_PHASE} files so downstream file planning never truncates.`,
		...generationRules(ctx.mode),
		'Respond ONLY with valid JSON: {"summary": string, "designTokens": string, "dataModel": [{"table": string, "columns": string[], "relations": string[]}], "apiContracts": [{"method": "GET"|"POST"|"PATCH"|"PUT"|"DELETE", "path": string, "authRequired": boolean, "summary": string, "requestShape": string, "responseShape": string}], "authAndSecurity": {"authRequired": boolean, "rules": string[], "secretNames": string[]}, "sharedTypes": [{"path": string, "exports": string[], "description": string}], "moduleGroups": [{"groupKey": string, "layer": "shared"|"ui"|"pages"|"entry", "description": string, "targetPaths": string[]}]}.',
	].join("\n");

	const user = [
		`Full user prompt:\n${ctx.prompt}`,
		`Structured requirements record:\n${JSON.stringify(requirements, null, 2)}`,
	].join("\n\n");

	const { text, truncated } = await callModel(apiKey, {
		model: PLANNER_MODEL,
		label: "plan_architecture",
		system,
		user: userContent(user, ctx.images),
		maxTokens: ARCH_PLAN_MAX_TOKENS,
		timeoutMs: PLAN_TIMEOUT_MS,
		signal: ctx.signal,
		beforeCall: ctx.beforeCall,
		onUsage: ctx.onUsage,
		onRetryAttempt: ctx.onRetryAttempt,
		reserveCall: ctx.reserveCall,
		onRetry: (info) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: info.attempt,
				maxAttempts: info.maxAttempts,
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying architecture plan (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (truncated) {
		throw new AiGenerationError("Architecture planning ran out of output space.", "truncated");
	}
	return parseJsonObject(text, architecturePlanSchema, "architecture plan");
}

export async function planBackendFiles(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	const existingBackend = ctx.existingPaths.filter(
		(p) => p.startsWith("migrations/") || p.startsWith("src/server/") || p === "src/index.ts",
	);
	const system = [
		"You are Hambuilder's backend architect. Plan ONLY backend files (new migrations/NNNN_*.sql, src/server/*, or src/index.ts for API-only).",
		`Existing backend files: ${existingBackend.join(", ") || "none"}.`,
		`Protected files (never touch): ${ctx.protectedPaths.join(", ") || "none"}.`,
		`Reserved tables (never expose via generic CRUD): ${RESERVED_TABLE_NAMES.join(", ")}.`,
		"Never edit existing migrations; add new numbered migrations after existing ones.",
		`Return at most ${MAX_FILES_PER_PLAN_PHASE} backend files.`,
		'Respond ONLY with valid JSON: {"files": [{"path": string, "action": "create"|"edit"|"delete", "purpose": string, "interface": string, "imports": string[]}]}.',
	].join("\n");

	const user = [
		`Requirements:\n${JSON.stringify(requirements)}`,
		`Data model:\n${JSON.stringify(architecture.dataModel)}`,
		`API contracts:\n${JSON.stringify(architecture.apiContracts)}`,
		`Auth & security:\n${JSON.stringify(architecture.authAndSecurity)}`,
		`Shared types:\n${JSON.stringify(architecture.sharedTypes)}`,
	].join("\n\n");

	const { text, truncated } = await callModel(apiKey, {
		model: PLANNER_MODEL,
		label: "plan_backend",
		system,
		user,
		maxTokens: PHASE_PLAN_MAX_TOKENS,
		timeoutMs: PLAN_TIMEOUT_MS,
		signal: ctx.signal,
		beforeCall: ctx.beforeCall,
		onUsage: ctx.onUsage,
		onRetryAttempt: ctx.onRetryAttempt,
		reserveCall: ctx.reserveCall,
		onRetry: (info) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: info.attempt,
				maxAttempts: info.maxAttempts,
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying backend plan (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (truncated) {
		throw new AiGenerationError("Backend file planning ran out of output space.", "truncated");
	}
	return parseJsonObject(text, phaseFilePlanSchema, "backend plan").files;
}

async function planFileGroupOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
	backendFiles: z.infer<typeof detailedPlannedFileSchema>[],
	group: ModuleGroup,
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	const system = [
		"You are Hambuilder's frontend & shared-module planner. Plan detailed file specs ONLY for the requested module group.",
		`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
		`Existing project files: ${ctx.existingPaths.join(", ") || "none"}.`,
		`Protected files (never plan): ${ctx.protectedPaths.join(", ") || "none"}.`,
		`Plan at most ${MAX_FILES_PER_PLAN_PHASE} files in this response. For each file include exact exports/props in interface and project-relative imports in imports.`,
		...generationRules(ctx.mode),
		'Respond ONLY with valid JSON: {"files": [{"path": string, "action": "create"|"edit"|"delete", "purpose": string, "interface": string, "imports": string[]}]}.',
	].join("\n");

	const backendSummary = backendFiles.map((f) => `- ${f.path}: ${f.interface || f.purpose}`).join("\n");
	const user = [
		`Module group: ${group.groupKey} (layer: ${group.layer})`,
		`Group goal: ${group.description}`,
		group.targetPaths.length ? `Target paths in this group: ${group.targetPaths.join(", ")}` : "",
		`Design tokens: ${architecture.designTokens}`,
		`Shared types: ${JSON.stringify(architecture.sharedTypes)}`,
		`API contracts: ${JSON.stringify(architecture.apiContracts)}`,
		backendSummary ? `Backend files:\n${backendSummary}` : "",
		`Must-preserve requirements:\n${requirements.mustPreserveRequirements.map((r) => `- ${r}`).join("\n")}`,
	]
		.filter(Boolean)
		.join("\n\n");

	const { text, truncated } = await callModel(apiKey, {
		model: PLANNER_MODEL,
		label: `plan_files:${group.groupKey}`,
		system,
		user: userContent(user, group.layer === "ui" || group.layer === "pages" ? ctx.images : undefined),
		maxTokens: PHASE_PLAN_MAX_TOKENS,
		timeoutMs: PLAN_TIMEOUT_MS,
		signal: ctx.signal,
		beforeCall: ctx.beforeCall,
		onUsage: ctx.onUsage,
		onRetryAttempt: ctx.onRetryAttempt,
		reserveCall: ctx.reserveCall,
		onRetry: (info) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: info.attempt,
				maxAttempts: info.maxAttempts,
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying ${group.groupKey} file plan (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (truncated) {
		throw new AiGenerationError(`File planning for ${group.groupKey} ran out of output space.`, "truncated");
	}
	return parseJsonObject(text, phaseFilePlanSchema, `file plan (${group.groupKey})`).files;
}

export function splitModuleGroup(group: ModuleGroup): [ModuleGroup, ModuleGroup] | null {
	if (group.targetPaths.length >= 2) {
		const mid = Math.ceil(group.targetPaths.length / 2);
		return [
			{
				...group,
				groupKey: `${group.groupKey}_a`,
				targetPaths: group.targetPaths.slice(0, mid),
			},
			{
				...group,
				groupKey: `${group.groupKey}_b`,
				targetPaths: group.targetPaths.slice(mid),
			},
		];
	}
	if (group.description.length > 20 && !group.groupKey.endsWith("_part2")) {
		return [
			{
				...group,
				groupKey: `${group.groupKey}_part1`,
				description: `${group.description} (First half only — keep under ${MIN_FILES_PER_PLAN_PHASE * 2} files.)`,
			},
			{
				...group,
				groupKey: `${group.groupKey}_part2`,
				description: `${group.description} (Remaining files not in ${group.groupKey}_part1 — keep under ${MIN_FILES_PER_PLAN_PHASE * 2} files.)`,
			},
		];
	}
	return null;
}

// Plans a module group and adaptively splits it if planning hits max_tokens or exceeds per-phase file caps.
export async function planFileGroupAdaptive(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
	backendFiles: z.infer<typeof detailedPlannedFileSchema>[],
	group: ModuleGroup,
	onSplit?: (fromKey: string, intoKeys: [string, string]) => Promise<void> | void,
	depth = 0,
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	if (group.targetPaths.length > MAX_FILES_PER_PLAN_PHASE && depth < 3) {
		const pair = splitModuleGroup(group);
		if (pair) {
			await onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
			const [left, right] = await Promise.all([
				planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[0], onSplit, depth + 1),
				planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[1], onSplit, depth + 1),
			]);
			return [...left, ...right];
		}
	}

	try {
		return await planFileGroupOnce(apiKey, ctx, requirements, architecture, backendFiles, group);
	} catch (error) {
		if (error instanceof AiGenerationError && error.reason === "truncated" && depth < 3) {
			const pair = splitModuleGroup(group);
			if (pair) {
				await onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
				ctx.onActivity?.({
					kind: "plan",
					message: `Splitting ${group.groupKey} into smaller planning batches (${pair[0].groupKey}, ${pair[1].groupKey}).`,
				});
				const [left, right] = await Promise.all([
					planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[0], onSplit, depth + 1),
					planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[1], onSplit, depth + 1),
				]);
				return [...left, ...right];
			}
		}
		throw error;
	}
}

function defaultWaveForPath(path: string): number {
	if (path === "package.json" || path.startsWith("migrations/") || path.startsWith("src/types/") || path === "src/lib/types.ts") {
		return 0;
	}
	if (path.startsWith("src/server/") || path.startsWith("src/lib/") || path.startsWith("src/hooks/") || path === "src/index.ts") {
		return 1;
	}
	if (path.startsWith("src/components/")) {
		return 2;
	}
	if (path.startsWith("src/pages/") || path === "src/Home.tsx") {
		return 3;
	}
	if (path === "src/App.tsx" || path === "src/main.tsx" || path === "index.html") {
		return 4;
	}
	return 2;
}

function resolvePlannedImport(fromPath: string, specifier: string, knownPaths: Set<string>): string | null {
	let base: string;
	if (specifier.startsWith("./") || specifier.startsWith("../")) {
		const parts: string[] = [];
		for (const segment of [...fromPath.split("/").slice(0, -1), ...specifier.split("/")]) {
			if (segment === "..") parts.pop();
			else if (segment !== "." && segment !== "") parts.push(segment);
		}
		base = parts.join("/");
	} else if (specifier.startsWith("@/")) {
		base = `src/${specifier.slice(2)}`;
	} else if (knownPaths.has(specifier)) {
		return specifier;
	} else {
		return null;
	}
	for (const candidate of [base, `${base}.tsx`, `${base}.ts`, `${base}.jsx`, `${base}.js`, `${base}/index.tsx`, `${base}/index.ts`]) {
		if (knownPaths.has(candidate)) return candidate;
	}
	return null;
}

// Validates paths, enforces protected-file and build/project file limits, and assigns dependency-aware waves.
export function validateAndOrderPlan(input: {
	summary: string;
	files: z.infer<typeof detailedPlannedFileSchema>[];
	existingPaths: string[];
	protectedPaths: string[];
}): { summary: string; files: DetailedPlannedFile[]; waves: DetailedPlannedFile[][] } {
	const protectedSet = new Set(input.protectedPaths);
	const existingSet = new Set(input.existingPaths);
	const deduped = new Map<string, z.infer<typeof detailedPlannedFileSchema>>();

	for (const raw of input.files) {
		let safePath: string;
		try {
			safePath = assertSafeProjectFilePath(raw.path);
		} catch {
			throw new AiGenerationError(`The plan names an invalid file path: ${raw.path}`, "validation_failed");
		}
		if (protectedSet.has(safePath)) continue;
		// Never allow editing an existing migration file.
		if (safePath.startsWith("migrations/") && existingSet.has(safePath) && raw.action === "edit") {
			continue;
		}
		if (!deduped.has(safePath)) {
			deduped.set(safePath, { ...raw, path: safePath });
		}
	}

	const allFiles = Array.from(deduped.values());
	const writeFiles = allFiles.filter((f) => f.action !== "delete");
	if (writeFiles.length === 0) {
		throw new AiGenerationError("Planning produced no writable application files.", "validation_failed");
	}
	if (writeFiles.length > MAX_FILES_PER_BUILD) {
		throw new AiGenerationError(
			`Planned build has ${writeFiles.length} files, exceeding the ${MAX_FILES_PER_BUILD}-file per-build limit.`,
			"validation_failed",
		);
	}

	const deleteSet = new Set(allFiles.filter((f) => f.action === "delete").map((f) => f.path));
	const projectedTotal = new Set([
		...input.existingPaths.filter((p) => !deleteSet.has(p)),
		...writeFiles.map((f) => f.path),
	]).size;
	if (projectedTotal > MAX_FILES_PER_PROJECT) {
		throw new AiGenerationError(
			`Project would reach ${projectedTotal} files, exceeding the ${MAX_FILES_PER_PROJECT}-file project limit.`,
			"validation_failed",
		);
	}

	const knownPaths = new Set([...input.existingPaths, ...writeFiles.map((f) => f.path)]);
	const waveMap = new Map<string, number>();
	for (const file of allFiles) {
		waveMap.set(file.path, file.action === "delete" ? 4 : defaultWaveForPath(file.path));
	}

	// Propagate topological constraints so a consumer always lands in a later wave than its planned dependencies.
	const writePaths = new Set(writeFiles.map((f) => f.path));
	for (let pass = 0; pass < writeFiles.length; pass++) {
		let changed = false;
		for (const file of writeFiles) {
			const currentWave = waveMap.get(file.path) ?? 0;
			for (const spec of file.imports) {
				const dep = resolvePlannedImport(file.path, spec, knownPaths);
				if (!dep || dep === file.path || !writePaths.has(dep)) continue;
				const depWave = waveMap.get(dep) ?? 0;
				if (currentWave <= depWave) {
					waveMap.set(file.path, Math.min(depWave + 1, 8));
					changed = true;
				}
			}
		}
		if (!changed) break;
	}

	const ordered: DetailedPlannedFile[] = allFiles.map((file) => ({
		...file,
		wave: waveMap.get(file.path) ?? 0,
	}));

	const maxWave = ordered.reduce((max, f) => Math.max(max, f.wave), 0);
	const waves: DetailedPlannedFile[][] = [];
	for (let w = 0; w <= maxWave; w++) {
		const waveFiles = ordered.filter((f) => f.action !== "delete" && f.wave === w);
		if (waveFiles.length > 0) waves.push(waveFiles);
	}

	return {
		summary: input.summary.slice(0, MAX_SUMMARY_CHARS),
		files: ordered,
		waves,
	};
}

// Scopes the plan passed to one file writer so it receives its direct dependencies and shared contracts
// instead of repeating every file description in the entire app.
export function scopedPlanForFile(
	allFiles: DetailedPlannedFile[],
	target: DetailedPlannedFile,
	summary: string,
): AppPlan {
	const known = new Set(allFiles.map((f) => f.path));
	const directDeps = new Set<string>();
	for (const spec of target.imports) {
		const resolved = resolvePlannedImport(target.path, spec, known);
		if (resolved) directDeps.add(resolved);
	}
	const relevant = allFiles.filter(
		(file) =>
			file.action !== "delete" &&
			(file.path === target.path ||
				directDeps.has(file.path) ||
				file.wave === 0 ||
				file.path.startsWith("src/server/") ||
				file.path === "src/lib/api.ts"),
	);
	return {
		summary,
		files: (relevant.length > 0 ? relevant : allFiles.slice(0, 15)).map((f) => ({
			path: f.path,
			action: f.action,
			purpose: f.purpose,
			interface: f.interface,
		})),
	};
}

// Reuses legacy single-call parsePlan cleanly when feature flag disables phased planning.
export function toDetailedPlanFromLegacy(plan: AppPlan, existingPaths: string[], protectedPaths: string[]) {
	return validateAndOrderPlan({
		summary: plan.summary,
		files: plan.files.map((f) => ({ ...f, imports: [] })),
		existingPaths,
		protectedPaths,
	});
}

export { parsePlan };
