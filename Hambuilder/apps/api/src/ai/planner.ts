import { assertSafeProjectFilePath } from "@hambuilder/virtual-fs";
import { z } from "zod";
import {
	type AiCallReserveHook,
	ANTHROPIC_MODEL,
	AiGenerationError,
	type DatabaseDialect,
	generationRules,
	selectDesignDirection,
	shouldPrioritizeUiUx,
	userContent,
	type GenerationMode,
	type ImageInput,
} from "./anthropic";
import { callModel, parsePlan, type AppPlan, type GenerationActivity, type PlannedFile } from "./file-generation";
import {
	ARCH_DOMAIN_MAX_TOKENS,
	ARCH_PLAN_MAX_TOKENS,
	MAX_ARCH_SPLIT_DEPTH,
	MAX_BACKEND_SPLIT_DEPTH,
	MAX_FILES_PER_BUILD,
	MAX_FILES_PER_PLAN_PHASE,
	MAX_FILES_PER_PROJECT,
	MAX_INVALID_OUTPUT_RECOVERIES_PER_BUILD,
	MAX_REQ_SPLIT_DEPTH,
	MAX_REQUIREMENTS_GROUP_CHARS,
	MAX_REQUIREMENTS_INITIAL_GROUPS,
	MAX_ROUTES_PER_BACKEND_GROUP,
	MAX_SUMMARY_CHARS,
	MAX_TABLES_PER_BACKEND_GROUP,
	MIN_FILES_PER_PLAN_PHASE,
	MIN_REQUIREMENTS_SPLIT_CHARS,
	PHASE_PLAN_MAX_TOKENS,
	PLAN_TIMEOUT_MS,
	REQUIREMENTS_GROUP_MAX_TOKENS,
} from "./limits";
import {
	createRecoveryCoordinator,
	executeWithStructuredRecovery,
	extractJsonObjectCandidate,
	formatZodIssues,
	logStructuredInvalidOutput,
	parseStructuredJsonObject,
	StructuredOutputValidationError,
	type PersistentRecoveryState,
	type RecoveryBudgetCoordinator,
} from "./structured-output";
import type { GenerationComplexity } from "./checkpoint-store";
import { RESERVED_TABLE_NAMES, hasFrontendOnlyOptOut, type StarterTemplateId } from "../templates/registry";

const PLANNER_MODEL = ANTHROPIC_MODEL;

export const requirementCategorySchema = z.enum([
	"functional",
	"security",
	"business",
	"backend",
	"ui",
	"constraint",
]);

export type RequirementCategory = z.infer<typeof requirementCategorySchema>;

export const requirementItemSchema = z.object({
	id: z.string().trim().min(1).max(24),
	category: requirementCategorySchema,
	subcategory: z.string().trim().min(1).max(48).optional(),
	text: z.string().trim().min(1).max(1200),
	groupKey: z.string().trim().max(64).optional(),
	dependsOn: z.array(z.string().trim().max(200)).max(20).optional(),
});

export type RequirementItem = z.infer<typeof requirementItemSchema>;

export const requiredPageSchema = z.union([
	z.object({
		route: z.string().trim().min(1).max(120),
		title: z.string().trim().min(1).max(80),
		layout: z.enum(["public", "auth", "dashboard", "detail"]).optional(),
		purpose: z
			.string()
			.trim()
			.max(240)
			.nullish()
			.transform((v) => v ?? ""),
	}),
	z
		.string()
		.trim()
		.min(1)
		.max(240)
		.transform((raw) => {
			const parts = raw.split(/\s+[-–—:]\s+/, 2);
			const first = parts[0]?.trim() ?? raw;
			const isRoute = first.startsWith("/");
			const route = isRoute
				? first
				: `/${first
						.toLowerCase()
						.replace(/[^a-z0-9]+/g, "-")
						.replace(/^-|-$/g, "") || "home"}`;
			return {
				route,
				title: (isRoute ? parts[1] ?? first.slice(1) : first).slice(0, 80) || "Page",
				purpose: (parts[1] ?? raw).slice(0, 240),
			};
		}),
]);

export type RequiredPageSpec = z.infer<typeof requiredPageSchema>;

export const requirementsRecordSchema = z.object({
	appTitle: z.string().trim().min(1).max(160),
	summary: z.string().trim().min(1).max(4000),
	mustPreserveRequirements: z.array(z.string().trim().min(1).max(1280)).min(1).max(200),
	userRoles: z.array(z.string().trim().min(1).max(160)).max(35).default([]),
	features: z.array(z.string().trim().min(1).max(1200)).max(120).default([]),
	dataEntities: z.array(z.string().trim().min(1).max(160)).max(50).default([]),
	authRequired: z.boolean().default(false),
	storageRequired: z.boolean().default(false),
	visualRequirements: z.array(z.string().trim().min(1).max(800)).max(40).default([]),
	requiredPages: z.array(requiredPageSchema).max(24).optional(),
	motionRequirements: z.array(z.string().trim().min(1).max(300)).max(24).optional(),
	constraints: z.array(z.string().trim().min(1).max(1200)).max(120).default([]),
	requirementItems: z.array(requirementItemSchema).max(240).optional(),
	crossGroupDependencies: z.array(z.string().trim().min(1).max(800)).max(80).optional(),
	globalConstraints: z.array(z.string().trim().min(1).max(1200)).max(120).optional(),
	coverage: z
		.object({
			groupCount: z.number().int().positive(),
			totalPromptClauses: z.number().int().nonnegative(),
			coveredPromptClauses: z.number().int().nonnegative(),
			addedByCoverageGuard: z.number().int().nonnegative(),
			verified: z.boolean(),
		})
		.optional(),
});

export type RequirementsRecord = z.infer<typeof requirementsRecordSchema>;

const CATEGORY_ALIASES: Record<string, { category: RequirementCategory; preserveSubcategory?: boolean }> = {
	functional: { category: "functional" },
	feature: { category: "functional" },
	features: { category: "functional" },
	core: { category: "functional" },
	workflow: { category: "functional", preserveSubcategory: true },
	workflows: { category: "functional", preserveSubcategory: true },
	security: { category: "security" },
	auth: { category: "security", preserveSubcategory: true },
	authentication: { category: "security", preserveSubcategory: true },
	authorization: { category: "security", preserveSubcategory: true },
	rbac: { category: "security", preserveSubcategory: true },
	privacy: { category: "security", preserveSubcategory: true },
	access_control: { category: "security", preserveSubcategory: true },
	business: { category: "business" },
	compliance: { category: "business", preserveSubcategory: true },
	audit: { category: "security", preserveSubcategory: true },
	financial: { category: "business", preserveSubcategory: true },
	finance: { category: "business", preserveSubcategory: true },
	ledger: { category: "business", preserveSubcategory: true },
	billing: { category: "business", preserveSubcategory: true },
	accounting: { category: "business", preserveSubcategory: true },
	legal: { category: "business", preserveSubcategory: true },
	kyc: { category: "business", preserveSubcategory: true },
	risk: { category: "business", preserveSubcategory: true },
	reporting: { category: "business", preserveSubcategory: true },
	analytics: { category: "business", preserveSubcategory: true },
	backend: { category: "backend" },
	api: { category: "backend" },
	database: { category: "backend", preserveSubcategory: true },
	db: { category: "backend", preserveSubcategory: true },
	data: { category: "backend", preserveSubcategory: true },
	storage: { category: "backend", preserveSubcategory: true },
	server: { category: "backend" },
	integration: { category: "backend", preserveSubcategory: true },
	migration: { category: "backend", preserveSubcategory: true },
	infrastructure: { category: "backend", preserveSubcategory: true },
	ui: { category: "ui" },
	ux: { category: "ui" },
	frontend: { category: "ui" },
	design: { category: "ui" },
	visual: { category: "ui" },
	layout: { category: "ui" },
	accessibility: { category: "ui", preserveSubcategory: true },
	constraint: { category: "constraint" },
	constraints: { category: "constraint" },
	rule: { category: "constraint" },
	rules: { category: "constraint" },
	policy: { category: "constraint", preserveSubcategory: true },
	limitation: { category: "constraint", preserveSubcategory: true },
	restriction: { category: "constraint", preserveSubcategory: true },
	negative: { category: "constraint", preserveSubcategory: true },
	non_functional: { category: "constraint", preserveSubcategory: true },
	reliability: { category: "constraint", preserveSubcategory: true },
	performance: { category: "constraint", preserveSubcategory: true },
	operations: { category: "constraint", preserveSubcategory: true },
	testing: { category: "constraint", preserveSubcategory: true },
};

const normalizedRequirementCategoryInputSchema = z
	.string()
	.optional()
	.transform((val, ctx): { category: RequirementCategory; subcategory?: string } => {
		if (val === undefined) return { category: "functional" };
		const trimmed = val.trim();
		if (!trimmed) {
			ctx.addIssue({
				code: "custom",
				message: "Requirement category must be non-empty.",
			});
			return z.NEVER;
		}
		const key = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
		const mapped = CATEGORY_ALIASES[key];
		if (mapped) {
			return mapped.preserveSubcategory
				? { category: mapped.category, subcategory: key }
				: { category: mapped.category };
		}
		ctx.addIssue({
			code: "custom",
			message: "Unsupported requirement category value.",
		});
		return z.NEVER;
	});

const requirementsGroupItemSchema = z
	.object({
		category: normalizedRequirementCategoryInputSchema,
		text: z.string().trim().min(1).max(1200),
		dependsOn: z
			.array(z.string().trim().min(1).max(200))
			.max(20)
			.nullish()
			.transform((arr) => arr ?? undefined),
	})
	.transform((item) => ({
		category: item.category.category,
		...(item.category.subcategory ? { subcategory: item.category.subcategory } : {}),
		text: item.text,
		...(item.dependsOn ? { dependsOn: item.dependsOn } : {}),
	}));

// Strict array-type validator: omitted fields default to [], while explicit null or non-array rejects to prevent silent omission.
const strictStringListSchema = (itemMax: number, arrayMax: number) =>
	z.array(z.string().trim().min(1).max(itemMax)).max(arrayMax).optional().default([]);

const requirementsGroupResponseSchema = z.object({
	appTitle: z
		.string()
		.trim()
		.min(1)
		.max(160)
		.nullish()
		.transform((t) => t ?? undefined),
	groupSummary: z
		.string()
		.trim()
		.nullish()
		.transform((t) => (t ? t.slice(0, 1500) : "")),
	requirements: z.array(requirementsGroupItemSchema).max(150).optional().default([]),
	userRoles: strictStringListSchema(160, 35),
	dataEntities: strictStringListSchema(160, 50),
	authRequired: z
		.boolean()
		.nullish()
		.transform((b) => b ?? false),
	storageRequired: z
		.boolean()
		.nullish()
		.transform((b) => b ?? false),
	visualRequirements: strictStringListSchema(800, 35),
	requiredPages: z.array(requiredPageSchema).max(20).optional().default([]),
	motionRequirements: strictStringListSchema(300, 20),
	crossGroupDependencies: strictStringListSchema(800, 60),
	globalConstraints: strictStringListSchema(1200, 80),
});

export type RequirementsGroupArtifact = {
	groupKey: string;
	title: string;
	appTitle?: string;
	groupSummary: string;
	requirements: Array<{ category: RequirementCategory; subcategory?: string; text: string; dependsOn?: string[] }>;
	userRoles: string[];
	dataEntities: string[];
	authRequired: boolean;
	storageRequired: boolean;
	visualRequirements: string[];
	requiredPages?: RequiredPageSpec[];
	motionRequirements?: string[];
	crossGroupDependencies: string[];
	globalConstraints: string[];
};

export type RequirementChunkSpec = {
	groupKey: string;
	startOffset: number;
	endOffset: number;
	title: string;
	depth: number;
};

export type RequirementsManifest = {
	groups: RequirementChunkSpec[];
	invalidRecoveriesUsed?: number;
	retriedGroupKeys?: string[];
};

export type PhasedStageOptions = {
	complexity?: GenerationComplexity;
	recoveryCoordinator?: RecoveryBudgetCoordinator;
	loadPhase?: <T>(phaseKey: string) => Promise<T | null>;
	savePhase?: (input: {
		phaseKey: string;
		phaseOrder: number;
		status: "completed" | "split";
		artifact?: unknown;
	}) => Promise<void>;
	onSplit?: (fromKey: string, intoKeys: [string, string]) => Promise<void>;
	onProgress?: (detail: {
		currentItem: string;
		requestLabel: string;
		completedSteps: number;
		totalSteps: number;
	}) => Promise<void> | void;
};

export type RequirementsExtractionOptions = PhasedStageOptions;

export const unsupportedCapabilitySchema = z.object({
	capability: z.string().trim().min(1).max(200),
	reason: z.string().trim().min(1).max(500),
	workaround: z
		.string()
		.trim()
		.min(1)
		.max(400)
		.nullish()
		.transform((v) => v ?? undefined),
});

export type UnsupportedCapability = z.infer<typeof unsupportedCapabilitySchema>;

const LAYER_ALIASES: Record<string, "shared" | "ui" | "pages" | "entry"> = {
	shared: "shared",
	core: "shared",
	backend: "shared",
	server: "shared",
	api: "shared",
	database: "shared",
	db: "shared",
	data: "shared",
	types: "shared",
	lib: "shared",
	hooks: "shared",
	auth: "shared",
	security: "shared",
	foundation: "shared",
	platform: "shared",
	infra: "shared",
	infrastructure: "shared",
	migration: "shared",
	migrations: "shared",
	integration: "shared",
	integrations: "shared",
	ui: "ui",
	component: "ui",
	components: "ui",
	frontend: "ui",
	layout: "ui",
	view: "ui",
	views: "ui",
	pages: "pages",
	page: "pages",
	screen: "pages",
	screens: "pages",
	route: "pages",
	routes: "pages",
	workflow: "pages",
	workflows: "pages",
	feature: "pages",
	domain: "pages",
	module: "pages",
	dashboard: "pages",
	admin: "pages",
	reporting: "pages",
	analytics: "pages",
	entry: "entry",
	app: "entry",
	main: "entry",
	root: "entry",
};

const normalizedLayerSchema = z
	.string()
	.nullish()
	.transform((val, ctx): "shared" | "ui" | "pages" | "entry" => {
		if (val === undefined || val === null) return "ui";
		const key = val.trim().toLowerCase().replace(/[\s-]+/g, "_");
		const mapped = LAYER_ALIASES[key];
		if (mapped) return mapped;
		ctx.addIssue({ code: "custom", message: "Unsupported layer value; use shared|ui|pages|entry." });
		return z.NEVER;
	});

const normalizedHttpMethodSchema = z
	.string()
	.trim()
	.transform((val, ctx): "GET" | "POST" | "PATCH" | "PUT" | "DELETE" => {
		const upper = val.toUpperCase();
		if (upper === "GET" || upper === "POST" || upper === "PATCH" || upper === "PUT" || upper === "DELETE") {
			return upper;
		}
		ctx.addIssue({ code: "custom", message: "Unsupported HTTP method; use GET|POST|PATCH|PUT|DELETE." });
		return z.NEVER;
	});

// Losslessly normalizes string, structured JSON object, array, or null into compact string or undefined.
const normalizedShapeTextSchema = (maxLen: number) =>
	z
		.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())])
		.nullish()
		.transform((val, ctx): string | undefined => {
			if (val === null || val === undefined) return undefined;
			const str = typeof val === "string" ? val.trim() : JSON.stringify(val);
			if (!str) return undefined;
			if (str.length > maxLen) {
				ctx.addIssue({ code: "too_big", maximum: maxLen, origin: "string", inclusive: true, message: `Shape exceeds ${maxLen} characters.` });
				return z.NEVER;
			}
			return str;
		});

const normalizedColumnSpecSchema = z
	.union([z.string(), z.record(z.string(), z.unknown())])
	.transform((val, ctx): string => {
		if (typeof val === "string") {
			const trimmed = val.trim();
			if (!trimmed || trimmed.length > 240) {
				ctx.addIssue({ code: trimmed ? "too_big" : "too_small", maximum: 240, minimum: 1, origin: "string", inclusive: true, message: "Column spec invalid length." });
				return z.NEVER;
			}
			return trimmed;
		}
		const name = typeof val.name === "string" ? val.name.trim() : "";
		const type = typeof val.type === "string" ? val.type.trim() : "";
		if (!name) {
			ctx.addIssue({ code: "custom", message: "Column object missing name." });
			return z.NEVER;
		}
		const rest = [type, typeof val.constraints === "string" ? val.constraints.trim() : ""].filter(Boolean).join(" ");
		return (rest ? `${name} ${rest}` : name).slice(0, 240);
	});

const ACTION_ALIASES: Record<string, "create" | "edit" | "delete"> = {
	create: "create",
	add: "create",
	new: "create",
	edit: "edit",
	update: "edit",
	modify: "edit",
	patch: "edit",
	delete: "delete",
	remove: "delete",
};

const normalizedFileActionSchema = z.string().trim().transform((val, ctx): "create" | "edit" | "delete" => {
	const mapped = ACTION_ALIASES[val.toLowerCase()];
	if (mapped) return mapped;
	ctx.addIssue({ code: "custom", message: "Unsupported action; use create|edit|delete." });
	return z.NEVER;
});

export const architecturePlanSchema = z.object({
	summary: z.string().trim().min(1).max(MAX_SUMMARY_CHARS),
	designTokens: z
		.string()
		.trim()
		.max(4000)
		.nullish()
		.transform((v) => v ?? ""),
	dataModel: z
		.array(
			z.object({
				table: z.string().trim().min(1).max(120),
				columns: z.array(normalizedColumnSpecSchema).min(1).max(60),
				relations: z.array(z.union([z.string().trim().min(1).max(300), z.record(z.string(), z.unknown()).transform((r) => JSON.stringify(r))])).max(30).optional().default([]),
			}),
		)
		.max(40)
		.optional()
		.default([]),
	apiContracts: z
		.array(
			z.object({
				method: normalizedHttpMethodSchema,
				path: z.string().trim().min(1).max(240),
				authRequired: z.boolean().nullish().transform((b) => b ?? true),
				summary: z.string().trim().max(1600).nullish().transform((v) => v ?? ""),
				requestShape: normalizedShapeTextSchema(1600),
				responseShape: normalizedShapeTextSchema(1600),
			}),
		)
		.max(80)
		.optional()
		.default([]),
	authAndSecurity: z
		.object({
			authRequired: z.boolean().nullish().transform((b) => b ?? false),
			rules: strictStringListSchema(400, 35),
			secretNames: strictStringListSchema(160, 25),
		})
		.optional()
		.default({ authRequired: false, rules: [], secretNames: [] }),
	sharedTypes: z
		.array(
			z.object({
				path: z.string().trim().min(1).max(1024),
				exports: strictStringListSchema(160, 40),
				description: z.string().trim().max(1600).nullish().transform((v) => v ?? ""),
			}),
		)
		.max(25)
		.optional()
		.default([]),
	moduleGroups: z
		.array(
			z.object({
				groupKey: z.string().trim().min(1).max(80),
				layer: normalizedLayerSchema,
				description: z.string().trim().max(2400).nullish().transform((v) => v ?? ""),
				targetPaths: strictStringListSchema(1024, 40),
				dependsOn: strictStringListSchema(80, 15).optional(),
				requirementIds: strictStringListSchema(24, 60).optional(),
			}),
		)
		.min(1)
		.max(16),
	integrationRules: strictStringListSchema(400, 35).optional(),
	unsupportedCapabilities: z.array(unsupportedCapabilitySchema).max(20).optional(),
});

export type ArchitecturePlan = z.infer<typeof architecturePlanSchema>;
export type ModuleGroup = ArchitecturePlan["moduleGroups"][number];

const detailedPlannedFileSchema = z.object({
	path: z.string().trim().min(1).max(1024),
	action: normalizedFileActionSchema,
	purpose: z.string().trim().max(4000).nullish().transform((t) => t ?? ""),
	interface: normalizedShapeTextSchema(6000).transform((t) => t ?? ""),
	imports: strictStringListSchema(1024, 60),
});

const phaseFilePlanSchema = z.object({
	summary: z.string().trim().max(MAX_SUMMARY_CHARS).nullish().transform((v) => v ?? undefined),
	files: z.array(detailedPlannedFileSchema).max(MAX_FILES_PER_BUILD),
});

export type DetailedPlannedFile = z.infer<typeof detailedPlannedFileSchema> & {
	wave: number;
};

export type PlannerCallContext = {
	prompt: string;
	templateId: StarterTemplateId;
	templateName: string;
	databaseDialect?: DatabaseDialect;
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
	const multiFeatureMatches = new Set(
		Array.from(
			trimmed.matchAll(
				/\b(dashboard|admin|role|rbac|analytics|billing|invoice|workflow|multi[- ]?step|inventory|booking|calendar|wallet|transfer|ledger|audit|permission|notification|report|kanban|crm|marketplace|e-commerce|checkout|messaging|chat)\b/gi,
			),
			(m) => m[1].toLowerCase(),
		),
	);
	const hasMultiFeatureSignals = multiFeatureMatches.size > 0;
	const hasMultipleSections = lines.length >= 8 || (trimmed.match(/(?:^|\n)\s*(?:[-*]|\d+\.)\s+/g)?.length ?? 0) >= 4;

	if (
		trimmed.length > 1200 ||
		hasMultipleSections ||
		(input.mode === "fullstack" && (multiFeatureMatches.size >= 2 || (hasMultiFeatureSignals && trimmed.length > 380))) ||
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

function sanitizeChunkTitle(raw: string, fallback: string): string {
	const cleaned = raw.replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)])\s*/, "").replace(/\s+/g, " ").trim();
	if (cleaned.length < 3) return fallback;
	return cleaned.length > 56 ? `${cleaned.slice(0, 53).trim()}...` : cleaned;
}

function inferChunkTitle(prompt: string, startOffset: number, endOffset: number, fallback: string): string {
	const slice = prompt.slice(startOffset, endOffset);
	for (const line of slice.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (/^(?:#{1,6}\s+\S|\d+[.)]\s+\S)/.test(trimmed)) {
			return sanitizeChunkTitle(trimmed, fallback);
		}
	}
	const firstLine = slice.split(/\r?\n/).find((l) => l.trim().length > 0);
	return firstLine ? sanitizeChunkTitle(firstLine, fallback) : fallback;
}

// Builds a compact section outline of the entire prompt so bounded extraction groups preserve global context.
export function extractPromptOutline(prompt: string): string {
	const headings: string[] = [];
	for (const line of prompt.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (/^(?:#{1,4}\s+\S|\d+[.)]\s+[A-Z#])/.test(trimmed)) {
			headings.push(sanitizeChunkTitle(trimmed, trimmed.slice(0, 50)));
		}
		if (headings.length >= 24) break;
	}
	if (!headings.length) return "";
	return headings.join(" | ").slice(0, 900);
}

function findSafeSplitOffset(prompt: string, startOffset: number, endOffset: number): number {
	const len = endOffset - startOffset;
	const target = startOffset + Math.floor(len / 2);
	const minPos = startOffset + Math.max(80, Math.floor(len * 0.25));
	const maxPos = startOffset + Math.min(len - 80, Math.floor(len * 0.75));
	const windowSlice = prompt.slice(minPos, maxPos);

	const headingMatch = /\n(?:#{1,4}\s+|\d+[.)]\s+)/g;
	let bestOffset = -1;
	let bestDistance = Infinity;
	for (const match of windowSlice.matchAll(headingMatch)) {
		const abs = minPos + (match.index ?? 0) + 1;
		const dist = Math.abs(abs - target);
		if (dist < bestDistance) {
			bestDistance = dist;
			bestOffset = abs;
		}
	}
	if (bestOffset !== -1) return bestOffset;

	const paraBefore = prompt.lastIndexOf("\n\n", target);
	if (paraBefore >= minPos && paraBefore <= maxPos) return paraBefore + 2;
	const paraAfter = prompt.indexOf("\n\n", target);
	if (paraAfter >= minPos && paraAfter <= maxPos) return paraAfter + 2;

	const lineBefore = prompt.lastIndexOf("\n", target);
	if (lineBefore >= minPos && lineBefore <= maxPos) return lineBefore + 1;
	const lineAfter = prompt.indexOf("\n", target);
	if (lineAfter >= minPos && lineAfter <= maxPos) return lineAfter + 1;

	const spaceBefore = prompt.lastIndexOf(" ", target);
	if (spaceBefore >= minPos && spaceBefore <= maxPos) return spaceBefore + 1;
	return target;
}

// Deterministically partitions the complete original prompt along heading/paragraph boundaries without dropping characters.
export function buildInitialRequirementsGroups(
	prompt: string,
	complexity: GenerationComplexity = "complex",
): RequirementChunkSpec[] {
	const total = prompt.length;
	if (total === 0) {
		return [{ groupKey: "g0", startOffset: 0, endOffset: 0, title: "Core requirements", depth: 0 }];
	}

	const sectionStarts: number[] = [0];
	let cursor = 0;
	for (const rawLine of prompt.split("\n")) {
		const lineEnd = cursor + rawLine.length + 1;
		if (cursor > 0 && /^(?:#{1,4}\s+\S|\d+[.)]\s+\S)/.test(rawLine.trim())) {
			sectionStarts.push(cursor);
		}
		cursor = lineEnd;
	}

	const multiSectionComplex = complexity === "complex" && sectionStarts.length >= 4 && total > 2000;
	if (total <= MAX_REQUIREMENTS_GROUP_CHARS && !multiSectionComplex) {
		return [{ groupKey: "g0", startOffset: 0, endOffset: total, title: "Core requirements", depth: 0 }];
	}

	const targetChunkChars = Math.max(
		MIN_REQUIREMENTS_SPLIT_CHARS * 2,
		Math.min(MAX_REQUIREMENTS_GROUP_CHARS, Math.ceil(total / MAX_REQUIREMENTS_INITIAL_GROUPS)),
	);

	// Group section spans greedily without crossing MAX_REQUIREMENTS_INITIAL_GROUPS, splitting oversized spans cleanly.
	const spanBoundaries: number[] = [0];
	for (let i = 1; i < sectionStarts.length; i++) {
		const prevStart = spanBoundaries[spanBoundaries.length - 1];
		const nextStart = sectionStarts[i];
		const nextEnd = i + 1 < sectionStarts.length ? sectionStarts[i + 1] : total;
		if (nextEnd - prevStart > targetChunkChars && nextStart - prevStart >= MIN_REQUIREMENTS_SPLIT_CHARS * 2) {
			spanBoundaries.push(nextStart);
		}
	}
	spanBoundaries.push(total);

	// Subdivide any individual span still exceeding targetChunkChars (e.g., dense wall of text without headings).
	const refined: Array<{ start: number; end: number }> = [];
	for (let i = 0; i < spanBoundaries.length - 1; i++) {
		const stack: Array<{ start: number; end: number }> = [{ start: spanBoundaries[i], end: spanBoundaries[i + 1] }];
		while (stack.length > 0) {
			const cur = stack.shift()!;
			if (cur.end - cur.start > MAX_REQUIREMENTS_GROUP_CHARS && cur.end - cur.start >= MIN_REQUIREMENTS_SPLIT_CHARS * 2) {
				const mid = findSafeSplitOffset(prompt, cur.start, cur.end);
				if (mid > cur.start && mid < cur.end) {
					stack.unshift({ start: mid, end: cur.end });
					stack.unshift({ start: cur.start, end: mid });
					continue;
				}
			}
			refined.push(cur);
		}
	}

	// Coalesce adjacent spans only if initial count exceeds MAX_REQUIREMENTS_INITIAL_GROUPS.
	while (refined.length > MAX_REQUIREMENTS_INITIAL_GROUPS) {
		let bestIdx = 0;
		let minCombined = Infinity;
		for (let i = 0; i < refined.length - 1; i++) {
			const combined = refined[i + 1].end - refined[i].start;
			if (combined < minCombined) {
				minCombined = combined;
				bestIdx = i;
			}
		}
		refined.splice(bestIdx, 2, { start: refined[bestIdx].start, end: refined[bestIdx + 1].end });
	}

	return refined.map((span, idx) => ({
		groupKey: `g${idx}`,
		startOffset: span.start,
		endOffset: span.end,
		title: inferChunkTitle(prompt, span.start, span.end, `Group ${idx + 1}`),
		depth: 0,
	}));
}

export function splitRequirementChunk(
	prompt: string,
	chunk: RequirementChunkSpec,
): [RequirementChunkSpec, RequirementChunkSpec] | null {
	const len = chunk.endOffset - chunk.startOffset;
	if (len < MIN_REQUIREMENTS_SPLIT_CHARS || chunk.depth >= MAX_REQ_SPLIT_DEPTH) {
		return null;
	}
	const mid = findSafeSplitOffset(prompt, chunk.startOffset, chunk.endOffset);
	if (mid <= chunk.startOffset || mid >= chunk.endOffset) return null;
	const leftKey = `${chunk.groupKey}_a`;
	const rightKey = `${chunk.groupKey}_b`;
	return [
		{
			groupKey: leftKey,
			startOffset: chunk.startOffset,
			endOffset: mid,
			title: inferChunkTitle(prompt, chunk.startOffset, mid, `${chunk.title} (part A)`),
			depth: chunk.depth + 1,
		},
		{
			groupKey: rightKey,
			startOffset: mid,
			endOffset: chunk.endOffset,
			title: inferChunkTitle(prompt, mid, chunk.endOffset, `${chunk.title} (part B)`),
			depth: chunk.depth + 1,
		},
	];
}

function normalizeTextKey(text: string): string {
	return text
		.toLowerCase()
		.replace(/^\[?req-\d+\]?\s*/i, "")
		.replace(/[^\p{L}\p{N}\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

const STOPWORDS = new Set([
	"an",
	"as",
	"at",
	"be",
	"by",
	"do",
	"if",
	"in",
	"is",
	"it",
	"no",
	"of",
	"on",
	"or",
	"so",
	"to",
	"up",
	"us",
	"we",
	"all",
	"and",
	"any",
	"are",
	"but",
	"can",
	"for",
	"has",
	"not",
	"the",
	"use",
]);

function tokenFingerprint(normalized: string): Set<string> {
	return new Set(normalized.split(" ").filter((word) => word.length >= 2 && !STOPWORDS.has(word)));
}

function extractNumbers(tokens: Set<string>): string[] {
	return [...tokens].filter((t) => /^\d+$/.test(t));
}

function isNearDuplicateRequirement(candidateKey: string, existingKeys: Array<{ key: string; tokens: Set<string> }>): number {
	if (!candidateKey) return -1;
	const candTokens = tokenFingerprint(candidateKey);
	const candNums = extractNumbers(candTokens);
	for (let i = 0; i < existingKeys.length; i++) {
		const prev = existingKeys[i];
		if (prev.key === candidateKey) return i;
		if (candTokens.size >= 4 && prev.tokens.size >= 4) {
			const prevNums = extractNumbers(prev.tokens);
			if (candNums.length !== prevNums.length || candNums.some((n, idx) => n !== prevNums[idx])) {
				continue;
			}
			let overlap = 0;
			for (const token of candTokens) {
				if (prev.tokens.has(token)) overlap++;
			}
			const minLen = Math.min(candTokens.size, prev.tokens.size);
			if (overlap / minLen >= 0.92 && Math.max(candTokens.size, prev.tokens.size) <= minLen + 1) {
				return i;
			}
		}
	}
	return -1;
}

function inferRequirementCategory(line: string): RequirementCategory {
	if (/\b(auth|rbac|permission|token|secret|encrypt|csrf|xss|sql injection|rate limit|security|isolate|unauthorized)\b/i.test(line)) {
		return "security";
	}
	if (/\b(do not|never|must not|cannot|without|forbid|prohibit|strictly|limit|budget|cap)\b/i.test(line)) {
		return "constraint";
	}
	if (/\b(api|database|d1|migration|schema|endpoint|server|r2|webhook|ledger|transaction|idempoten|atomic)\b/i.test(line)) {
		return "backend";
	}
	if (/\b(ui|layout|theme|color|chart|responsive|accessibility|modal|navigation|screen|dashboard|button|palette)\b/i.test(line)) {
		return "ui";
	}
	if (/\b(fee|currency|aed|wallet|balance|settlement|approval|invoice|pricing|compliance|audit)\b/i.test(line)) {
		return "business";
	}
	return "functional";
}

function splitLosslessClauses(text: string, maxLen = 480): string[] {
	const cleaned = text.replace(/\s+/g, " ").trim();
	if (!cleaned) return [];
	if (cleaned.length <= maxLen) return [cleaned];
	const parts: string[] = [];
	const segments = cleaned.split(/(?<=[.;])\s+/);
	let current = "";
	for (const seg of segments) {
		if (!seg) continue;
		if (!current) {
			current = seg;
		} else if (current.length + 1 + seg.length <= maxLen) {
			current = `${current} ${seg}`;
		} else {
			parts.push(current);
			current = seg;
		}
	}
	if (current) parts.push(current);
	return parts;
}

function extractPromptClauses(prompt: string): string[] {
	const clauses: string[] = [];
	for (const rawLine of prompt.split(/\r?\n/)) {
		const cleaned = rawLine
			.replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6})\s*/, "")
			.replace(/[`*_~]/g, "")
			.trim();
		if (cleaned.length < 14) continue;
		const isStructured = /^\s*(?:[-*+]|\d+[.)]|#{1,6})\s*/.test(rawLine);
		const hasDirective = /\b(must|never|do not|required?|should|support|enforce|prevent|preserve|verify|reject|limit)\b/i.test(
			cleaned,
		);
		if (!isStructured && !hasDirective) continue;
		// Split oversized multi-sentence lines losslessly so exceptions/numbers at line ends are never clipped.
		for (const piece of splitLosslessClauses(cleaned, 480)) {
			clauses.push(piece);
		}
	}
	return clauses;
}

function clauseCoveredInSet(clause: string, corpusKeys: Array<{ key: string; tokens: Set<string> }>): boolean {
	const norm = normalizeTextKey(clause);
	if (!norm) return true;
	const shortPrefix = norm.slice(0, 36);
	for (const entry of corpusKeys) {
		if (entry.key.includes(shortPrefix) || norm.includes(entry.key.slice(0, 36))) return true;
	}
	const tokenSet = tokenFingerprint(norm);
	const words = [...tokenSet];
	if (words.length < 2) return true;
	const numbers = extractNumbers(tokenSet);
	const requiredHits = Math.max(2, Math.ceil(words.length * 0.8));
	for (const entry of corpusKeys) {
		if (numbers.some((num) => !entry.tokens.has(num))) continue;
		let hits = 0;
		for (const word of words) {
			if (entry.tokens.has(word)) hits++;
		}
		if (hits >= requiredHits) {
			return true;
		}
	}
	return false;
}

// Guarantees key prompt lines/clauses remain in mustPreserveRequirements even if the model over-summarizes.
export function ensurePromptCoverage(prompt: string, record: RequirementsRecord): RequirementsRecord {
	const corpus = [
		...record.mustPreserveRequirements,
		...(record.constraints ?? []),
		...(record.globalConstraints ?? []),
		...(record.crossGroupDependencies ?? []),
	].map((text) => {
		const key = normalizeTextKey(text);
		return { key, tokens: tokenFingerprint(key) };
	});

	const extras: string[] = [];
	const items = [...(record.requirementItems ?? [])];
	let nextSeq = items.length + 1;
	const clauses = extractPromptClauses(prompt);

	for (const clause of clauses) {
		if (clauseCoveredInSet(clause, corpus)) continue;
		const id = `REQ-${String(nextSeq++).padStart(3, "0")}`;
		const key = normalizeTextKey(clause);
		corpus.push({ key, tokens: tokenFingerprint(key) });
		extras.push(`[${id}] ${clause}`);
		if (items.length < 240) {
			items.push({
				id,
				category: inferRequirementCategory(clause),
				text: clause.length <= 1200 ? clause : clause.slice(0, 1200),
			});
		}
		if (record.mustPreserveRequirements.length + extras.length >= 195) break;
	}

	return {
		...record,
		mustPreserveRequirements: [...record.mustPreserveRequirements, ...extras].slice(0, 200),
		...(items.length > 0 ? { requirementItems: items.slice(0, 240) } : {}),
		coverage: {
			groupCount: record.coverage?.groupCount ?? 1,
			totalPromptClauses: clauses.length,
			coveredPromptClauses: clauses.length,
			addedByCoverageGuard: (record.coverage?.addedByCoverageGuard ?? 0) + extras.length,
			verified: true,
		},
	};
}

function dedupeStrings(values: string[], limit: number): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const trimmed = value.trim();
		if (!trimmed) continue;
		const key = normalizeTextKey(trimmed);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
		if (out.length >= limit) break;
	}
	return out;
}

export function mergeAndVerifyRequirements(
	prompt: string,
	groups: Array<{ spec: RequirementChunkSpec; data: RequirementsGroupArtifact }>,
): RequirementsRecord {
	const appTitle =
		groups.map((g) => g.data.appTitle?.trim()).find((t) => Boolean(t && t.length > 0)) ?? "Generated Application";
	const summaryParts = groups
		.map((g) => g.data.groupSummary.trim())
		.filter((s) => s.length > 0)
		.map((s, idx) => (groups.length > 1 ? `[${groups[idx].spec.title}] ${s}` : s));
	const summary = (summaryParts.join(" ") || `Application specification for ${appTitle}.`).slice(0, 4000);

	const mergedItems: RequirementItem[] = [];
	const itemCorpus: Array<{ key: string; tokens: Set<string> }> = [];
	const featuresRaw: string[] = [];
	const constraintsRaw: string[] = [];
	const globalConstraintsRaw: string[] = [];
	const crossDepsRaw: string[] = [];
	const rolesRaw: string[] = [];
	const entitiesRaw: string[] = [];
	const visualRaw: string[] = [];
	const pagesByRoute = new Map<string, RequiredPageSpec>();
	const motionRaw: string[] = [];
	let authRequired = false;
	let storageRequired = false;
	const forceFrontendOnly = hasFrontendOnlyOptOut(prompt);

	for (const { spec, data } of groups) {
		if (!forceFrontendOnly) {
			if (data.authRequired) authRequired = true;
			if (data.storageRequired) storageRequired = true;
		}
		rolesRaw.push(...data.userRoles);
		entitiesRaw.push(...data.dataEntities);
		visualRaw.push(...data.visualRequirements);
		for (const page of data.requiredPages ?? []) {
			const normRoute = page.route.trim().toLowerCase() || "/";
			if (!pagesByRoute.has(normRoute) && pagesByRoute.size < 24) {
				pagesByRoute.set(normRoute, page);
			}
		}
		motionRaw.push(...(data.motionRequirements ?? []));
		globalConstraintsRaw.push(...data.globalConstraints);
		crossDepsRaw.push(...data.crossGroupDependencies);

		for (const item of data.requirements) {
			const cleaned = item.text.trim();
			if (!cleaned) continue;
			const key = normalizeTextKey(cleaned);
			const dupIdx = isNearDuplicateRequirement(key, itemCorpus);
			if (dupIdx !== -1) {
				if (cleaned.length > mergedItems[dupIdx].text.length) {
					mergedItems[dupIdx].text = cleaned;
					itemCorpus[dupIdx] = { key, tokens: tokenFingerprint(key) };
				}
				if (item.subcategory && !mergedItems[dupIdx].subcategory) {
					mergedItems[dupIdx].subcategory = item.subcategory;
				}
				if (item.dependsOn?.length) {
					mergedItems[dupIdx].dependsOn = [...new Set([...(mergedItems[dupIdx].dependsOn ?? []), ...item.dependsOn])].slice(0, 20);
				}
				continue;
			}
			if (mergedItems.length >= 200) continue;
			const id = `REQ-${String(mergedItems.length + 1).padStart(3, "0")}`;
			const normalizedItem: RequirementItem = {
				id,
				category: item.category,
				...(item.subcategory ? { subcategory: item.subcategory } : {}),
				text: cleaned,
				groupKey: spec.groupKey,
				...(item.dependsOn?.length ? { dependsOn: item.dependsOn.slice(0, 20) } : {}),
			};
			mergedItems.push(normalizedItem);
			itemCorpus.push({ key, tokens: tokenFingerprint(key) });

			if (item.category === "constraint" || item.category === "security") {
				constraintsRaw.push(cleaned);
			} else {
				featuresRaw.push(cleaned);
			}
		}
	}

	const globalConstraints = dedupeStrings([...globalConstraintsRaw, ...constraintsRaw], 120);
	const crossGroupDependencies = dedupeStrings(crossDepsRaw, 80);

	// Ensure constraints & cross-group dependencies are represented even if extracted separately from requirements list.
	for (const gc of [...globalConstraintsRaw, ...crossGroupDependencies]) {
		const key = normalizeTextKey(gc);
		if (isNearDuplicateRequirement(key, itemCorpus) !== -1 || mergedItems.length >= 200) continue;
		const id = `REQ-${String(mergedItems.length + 1).padStart(3, "0")}`;
		mergedItems.push({ id, category: "constraint", text: gc });
		itemCorpus.push({ key, tokens: tokenFingerprint(key) });
	}

	const mustPreserveRequirements = mergedItems.map((item) => {
		const tag = item.subcategory ? `${item.category}:${item.subcategory}` : item.category;
		return `[${item.id}] (${tag}) ${item.text}`;
	});
	const mergedPages = [...pagesByRoute.values()];
	const mergedMotion = dedupeStrings(motionRaw, 24);
	const baseRecord: RequirementsRecord = {
		appTitle: appTitle.slice(0, 160),
		summary,
		mustPreserveRequirements: mustPreserveRequirements.length
			? mustPreserveRequirements.slice(0, 200)
			: [`[REQ-001] (functional) ${summary.slice(0, 400)}`],
		userRoles: dedupeStrings(rolesRaw, 35),
		features: dedupeStrings(featuresRaw, 120),
		dataEntities: dedupeStrings(entitiesRaw, 50),
		authRequired,
		storageRequired,
		visualRequirements: dedupeStrings(visualRaw, 40),
		...(mergedPages.length ? { requiredPages: mergedPages } : {}),
		...(mergedMotion.length ? { motionRequirements: mergedMotion } : {}),
		constraints: dedupeStrings(constraintsRaw, 120),
		requirementItems: mergedItems.length ? mergedItems : undefined,
		...(crossGroupDependencies.length ? { crossGroupDependencies } : {}),
		...(globalConstraints.length ? { globalConstraints } : {}),
		coverage: {
			groupCount: groups.length,
			totalPromptClauses: 0,
			coveredPromptClauses: 0,
			addedByCoverageGuard: 0,
			verified: false,
		},
	};

	return ensurePromptCoverage(prompt, baseRecord);
}

function parseGroupOrLegacyResponse(text: string, group: RequirementChunkSpec, chunkText = ""): RequirementsGroupArtifact {
	const stageKey = `analyze_requirements:${group.groupKey}`;
	const candidate = extractJsonObjectCandidate(text);
	if (!candidate) {
		logStructuredInvalidOutput(stageKey, "no_json", [], { responseChars: text.length });
		throw new StructuredOutputValidationError(
			`AI did not return a JSON object for requirements group ${group.groupKey}.`,
			"no_json",
			[],
			false,
			stageKey,
		);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(candidate);
	} catch {
		logStructuredInvalidOutput(stageKey, "malformed_json", [], { responseChars: candidate.length });
		throw new StructuredOutputValidationError(
			`AI returned malformed JSON for requirements group ${group.groupKey}.`,
			"malformed_json",
			[],
			false,
			stageKey,
		);
	}

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		const issues = [
			{
				path: "(root)",
				code: "invalid_type",
				message: Array.isArray(raw) ? "Received array instead of object" : "Received non-object",
			},
		];
		logStructuredInvalidOutput(stageKey, "unexpected_shape", issues, { responseChars: candidate.length });
		throw new StructuredOutputValidationError(
			`AI returned an unexpected structure for requirements group ${group.groupKey}.`,
			"unexpected_shape",
			issues,
			false,
			stageKey,
		);
	}
	const rawRecord = raw as Record<string, unknown>;
	const oversized =
		(Array.isArray(rawRecord.requirements) && rawRecord.requirements.length > 150) || candidate.length > 18_000;

	// Accept compact group JSON primarily; fall back cleanly to legacy requirementsRecordSchema for simple-prompt mocks.
	const compact = requirementsGroupResponseSchema.safeParse(raw);
	const hasCompactKey = "requirements" in rawRecord || "groupSummary" in rawRecord;
	if (
		compact.success &&
		hasCompactKey &&
		(compact.data.requirements.length > 0 ||
			compact.data.globalConstraints.length > 0 ||
			!("mustPreserveRequirements" in rawRecord))
	) {
		// Prevent silent omission when a substantive prompt group returns zero requirements and zero global constraints.
		if (
			compact.data.requirements.length === 0 &&
			compact.data.globalConstraints.length === 0 &&
			extractPromptClauses(chunkText).length >= 2
		) {
			const issues = [
				{
					path: "requirements",
					code: "too_small",
					message: "Substantive requirements section returned zero extracted items",
				},
			];
			logStructuredInvalidOutput(stageKey, "unexpected_shape", issues, { responseChars: candidate.length });
			throw new StructuredOutputValidationError(
				`Requirements group ${group.groupKey} omitted requirements for a substantive prompt section.`,
				"unexpected_shape",
				issues,
				false,
				stageKey,
			);
		}
		return {
			groupKey: group.groupKey,
			title: group.title,
			appTitle: compact.data.appTitle || undefined,
			groupSummary: compact.data.groupSummary,
			requirements: compact.data.requirements,
			userRoles: compact.data.userRoles,
			dataEntities: compact.data.dataEntities,
			authRequired: compact.data.authRequired,
			storageRequired: compact.data.storageRequired,
			visualRequirements: compact.data.visualRequirements,
			...(compact.data.requiredPages.length ? { requiredPages: compact.data.requiredPages } : {}),
			...(compact.data.motionRequirements.length ? { motionRequirements: compact.data.motionRequirements } : {}),
			crossGroupDependencies: compact.data.crossGroupDependencies,
			globalConstraints: compact.data.globalConstraints,
		};
	}

	const legacy = requirementsRecordSchema.safeParse(raw);
	if (legacy.success) {
		return {
			groupKey: group.groupKey,
			title: group.title,
			appTitle: legacy.data.appTitle,
			groupSummary: legacy.data.summary,
			requirements: [
				...legacy.data.mustPreserveRequirements.map((t) => ({ category: inferRequirementCategory(t), text: t })),
				...legacy.data.features.map((t) => ({ category: "functional" as const, text: t })),
				...legacy.data.constraints.map((t) => ({ category: "constraint" as const, text: t })),
			],
			userRoles: legacy.data.userRoles,
			dataEntities: legacy.data.dataEntities,
			authRequired: legacy.data.authRequired,
			storageRequired: legacy.data.storageRequired,
			visualRequirements: legacy.data.visualRequirements,
			...(legacy.data.requiredPages?.length ? { requiredPages: legacy.data.requiredPages } : {}),
			...(legacy.data.motionRequirements?.length ? { motionRequirements: legacy.data.motionRequirements } : {}),
			crossGroupDependencies: legacy.data.crossGroupDependencies ?? [],
			globalConstraints: legacy.data.globalConstraints ?? legacy.data.constraints,
		};
	}

	const issues = formatZodIssues(compact.success ? (legacy.error?.issues ?? []) : compact.error.issues, 6);
	if (!hasCompactKey && !("mustPreserveRequirements" in rawRecord)) {
		issues.unshift({
			path: "requirements",
			code: "missing_required_key",
			message: 'Missing "requirements" array or legacy "mustPreserveRequirements" array',
		});
	}
	const itemLengthOverflow = issues.some((i) => i.code === "too_big");
	const category = hasCompactKey || "mustPreserveRequirements" in rawRecord ? "schema_mismatch" : "unexpected_shape";
	logStructuredInvalidOutput(stageKey, category, issues, {
		responseChars: candidate.length,
		oversized: oversized || itemLengthOverflow,
	});
	const issueSummary = issues
		.slice(0, 3)
		.map((i) => `${i.path} (${i.code})`)
		.join(", ");
	throw new StructuredOutputValidationError(
		`Requirements group ${group.groupKey} failed schema validation${issueSummary ? `: ${issueSummary}` : "."}`,
		category,
		issues,
		oversized || itemLengthOverflow,
		stageKey,
	);
}

const REQUIREMENTS_GROUP_SCHEMA_DESC =
	'{"appTitle": string, "groupSummary": string, "requirements": [{"category": "functional"|"security"|"business"|"backend"|"ui"|"constraint", "text": string, "dependsOn": string[]}], "userRoles": string[], "dataEntities": string[], "authRequired": boolean, "storageRequired": boolean, "visualRequirements": string[], "requiredPages": [{"route": string, "title": string, "layout": "public"|"auth"|"dashboard"|"detail", "purpose": string}], "motionRequirements": string[], "crossGroupDependencies": string[], "globalConstraints": string[]}.';

async function extractRequirementsGroupOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	group: RequirementChunkSpec,
	index: number,
	totalGroups: number,
	outline: string,
	globalHint: string,
	recoveryCoordinator?: RecoveryBudgetCoordinator,
): Promise<RequirementsGroupArtifact> {
	const chunkText = ctx.prompt.slice(group.startOffset, group.endOffset);
	const singleChunk = totalGroups === 1;
	const system = [
		"You are Hambuilder's requirements analyst. Extract every explicit requirement and constraint from the supplied prompt section in compact form without repeating items across multiple lists.",
		`Target mode: ${ctx.mode}. Target template: ${ctx.templateName}.`,
		singleChunk
			? "Analyze the full prompt concisely. Keep each requirement to one clear sentence (<= 220 chars)."
			: "Analyze ONLY the assigned target prompt section concisely (<= 220 chars per requirement). Do NOT duplicate other sections unless explicitly referenced as a cross-group dependency.",
		"Capture every functional rule, security control, business rule, backend/data rule, and negative constraint ('never'/'do not').",
		"Allowed category values ONLY: functional, security, business, backend, ui, constraint.",
		"MULTI-PAGE EXTRACTION: Always enumerate every required screen, sub-page, view tab, detail route, settings/analytics/billing page, or public landing view implied by this prompt section in `requiredPages` (so zero secondary pages get dropped or merged into stub screens later).",
		ctx.mode === "frontend"
			? "FRONTEND-ONLY MODE: Do NOT invent backend API routes, auth flows, or SQL tables. Set authRequired: false and storageRequired: false, and capture all data/persistence requirements as local client state or optional localStorage."
			: "BUILT-IN CLOUD ALIGNMENT: When the app persists user data, accounts, payments, workspaces, uploads, or multi-screen CRM/SaaS records, map each entity cleanly in `dataEntities` and set `authRequired` / `storageRequired` accurately for built-in D1 + Hono + Auth + R2.",
		"If screenshots or mockups are attached, capture their layout, color palette, navigation, and components in visualRequirements.",
		ctx.templateId !== "hono-api"
			? shouldPrioritizeUiUx(ctx.prompt)
				? "UI/UX & MOTION PRIORITY: Always populate concrete visualRequirements (domain palette, typography, navigation hierarchy, responsive states) AND `motionRequirements` (page-enter transitions, staggered card/row reveal, sliding nav/tab indicator, drawer/modal spring entrance, skeleton shimmer, interactive hover depth, and animated hero canvas/aurora motion where public/marketing views exist) so top-tier animations are planned from the first prompt."
				: "UI/UX DE-EMPHASIZED BY USER: Keep visualRequirements and motionRequirements minimal and focus requirement detail on the technical/non-UI domain specified by the user."
			: "",
		`Respond ONLY with valid JSON: ${REQUIREMENTS_GROUP_SCHEMA_DESC}`,
	]
		.filter(Boolean)
		.join("\n");

	const cachedContext = !singleChunk && outline ? `Application section outline (context only): ${outline}` : undefined;
	const baseUserParts = [
		singleChunk ? "" : globalHint ? `Previously identified constraints/entities (context only): ${globalHint}` : "",
		singleChunk ? chunkText : `Target section (${group.title}, group ${index + 1}/${totalGroups}):\n${chunkText}`,
	];

	return executeWithStructuredRecovery({
		phaseKey: `req:${group.groupKey}`,
		displayLabel: `requirements group ${group.groupKey}`,
		schemaDescription: REQUIREMENTS_GROUP_SCHEMA_DESC,
		signal: ctx.signal,
		recoveryCoordinator,
		maxBuildRecoveries: 4,
		dispatch: (correctionNote) => {
			const userText = [...baseUserParts, correctionNote ?? ""].filter(Boolean).join("\n\n");
			return callModel(apiKey, {
				model: PLANNER_MODEL,
				effort: "low",
				label: singleChunk ? "analyze_requirements" : `analyze_requirements:${group.groupKey}`,
				system,
				cachedContext,
				cachePolicy: singleChunk ? "none" : "shared",
				user: userContent(userText, index === 0 && !correctionNote ? ctx.images : undefined),
				maxTokens: REQUIREMENTS_GROUP_MAX_TOKENS,
				timeoutMs: PLAN_TIMEOUT_MS,
				signal: ctx.signal,
				beforeCall: ctx.beforeCall,
				onUsage: ctx.onUsage,
				onRetryAttempt: ctx.onRetryAttempt,
				reserveCall: ctx.reserveCall,
				initialIsRetry: Boolean(correctionNote),
				onRetry: (info) =>
					ctx.onActivity?.({
						kind: "retry",
						attempt: info.attempt,
						maxAttempts: info.maxAttempts,
						message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying requirements group "${group.title}" (${info.attempt}/${info.maxAttempts - 1}).`,
					}),
			});
		},
		parse: (text) => parseGroupOrLegacyResponse(text, group, chunkText),
		onRetryActivity: ({ category }) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: 1,
				maxAttempts: 2,
				message: `Requirements group ${group.groupKey} returned ${category}; requesting structured correction.`,
			}),
	});
}

export async function extractRequirementsRecord(
	apiKey: string,
	ctx: PlannerCallContext,
	options: RequirementsExtractionOptions = {},
): Promise<RequirementsRecord> {
	const existingManifest = await options.loadPhase?.<RequirementsManifest>("req_manifest");
	const manifest: RequirementsManifest = existingManifest
		? {
				groups: existingManifest.groups,
				invalidRecoveriesUsed: existingManifest.invalidRecoveriesUsed ?? 0,
				retriedGroupKeys: existingManifest.retriedGroupKeys ?? [],
			}
		: {
				groups: buildInitialRequirementsGroups(ctx.prompt, options.complexity ?? "complex"),
				invalidRecoveriesUsed: 0,
				retriedGroupKeys: [],
			};
	if (!existingManifest) {
		await options.savePhase?.({
			phaseKey: "req_manifest",
			phaseOrder: 0,
			status: "completed",
			artifact: manifest,
		});
	}

	const savedRecoveryState = await options.loadPhase?.<PersistentRecoveryState>("recovery_state");
	const coordinator =
		options.recoveryCoordinator ??
		createRecoveryCoordinator(
			{
				invalidRecoveriesUsed: Math.max(
					savedRecoveryState?.invalidRecoveriesUsed ?? 0,
					manifest.invalidRecoveriesUsed ?? 0,
				),
				retriedPhaseKeys: [
					...(savedRecoveryState?.retriedPhaseKeys ?? []),
					...(manifest.retriedGroupKeys ?? []).map((k) => (k.includes(":") ? k : `req:${k}`)),
				],
			},
			async (state) => {
				manifest.invalidRecoveriesUsed = state.invalidRecoveriesUsed;
				manifest.retriedGroupKeys = state.retriedPhaseKeys;
				await options.savePhase?.({
					phaseKey: "recovery_state",
					phaseOrder: 0,
					status: "completed",
					artifact: state,
				});
				await options.savePhase?.({
					phaseKey: "req_manifest",
					phaseOrder: 0,
					status: "completed",
					artifact: manifest,
				});
			},
		);

	const outline = extractPromptOutline(ctx.prompt);
	const completedByKey = new Map<string, RequirementsGroupArtifact>();
	const priorHints: string[] = [];

	const REQ_WAVE_CONCURRENCY = 3;
	let reqGuard = 0;
	while (reqGuard++ < 40) {
		if (ctx.signal?.aborted) {
			throw new AiGenerationError("Build cancelled.", "cancelled");
		}
		const pending: Array<{ group: RequirementChunkSpec; index: number }> = [];
		for (let i = 0; i < manifest.groups.length; i++) {
			const group = manifest.groups[i];
			if (completedByKey.has(group.groupKey)) continue;
			const phaseKey = `req_${group.groupKey}`;
			const saved = await options.loadPhase?.<RequirementsGroupArtifact>(phaseKey);
			if (saved) {
				completedByKey.set(group.groupKey, saved);
				if (saved.globalConstraints.length || saved.dataEntities.length) {
					priorHints.push(...saved.globalConstraints.slice(0, 3), ...saved.dataEntities.slice(0, 3));
				}
				ctx.onActivity?.({
					kind: "checkpoint",
					message: `Reused requirements checkpoint: ${group.title} (${completedByKey.size}/${manifest.groups.length})`,
				});
				await options.onProgress?.({
					currentItem: group.title,
					requestLabel: `Reusing requirements checkpoint (${completedByKey.size}/${manifest.groups.length}): ${group.title}`,
					completedSteps: completedByKey.size,
					totalSteps: manifest.groups.length,
				});
				continue;
			}
			pending.push({ group, index: i });
			// Always run the first uncached group (g0) alone first to seed globalHints and deterministic early splits,
			// then batch subsequent independent chunks in bounded waves of 3.
			const waveCap = completedByKey.size === 0 ? 1 : REQ_WAVE_CONCURRENCY;
			if (pending.length >= waveCap) break;
		}
		if (pending.length === 0) break;

		const globalHint = dedupeStrings(priorHints, 12).join("; ").slice(0, 600);
		await options.onProgress?.({
			currentItem: pending.map((p) => p.group.title).join(", "),
			requestLabel:
				pending.length > 1
					? `Extracting ${pending.length} requirements groups in parallel (${completedByKey.size}/${manifest.groups.length})`
					: manifest.groups.length > 1
						? `Extracting requirements group ${pending[0].index + 1}/${manifest.groups.length}: ${pending[0].group.title}`
						: "Analyzing user requirements and constraints",
			completedSteps: completedByKey.size,
			totalSteps: manifest.groups.length,
		});

		const results = await Promise.allSettled(
			pending.map(async ({ group }) => {
				const phaseKey = `req_${group.groupKey}`;
				const groupArtifact = await extractRequirementsGroupOnce(
					apiKey,
					ctx,
					group,
					manifest.groups.findIndex((g) => g.groupKey === group.groupKey),
					manifest.groups.length,
					outline,
					globalHint,
					coordinator,
				);
				await options.savePhase?.({
					phaseKey,
					phaseOrder: 1,
					status: "completed",
					artifact: groupArtifact,
				});
				completedByKey.set(group.groupKey, groupArtifact);
				if (groupArtifact.globalConstraints.length || groupArtifact.dataEntities.length) {
					priorHints.push(...groupArtifact.globalConstraints.slice(0, 3), ...groupArtifact.dataEntities.slice(0, 3));
				}
				await options.onProgress?.({
					currentItem: group.title,
					requestLabel:
						manifest.groups.length > 1
							? `Completed requirements group ${completedByKey.size}/${manifest.groups.length}: ${group.title}`
							: "Analyzed user requirements",
					completedSteps: completedByKey.size,
					totalSteps: manifest.groups.length,
				});
				if (manifest.groups.length > 1) {
					ctx.onActivity?.({
						kind: "checkpoint",
						message: `Checkpoint saved: requirements group ${completedByKey.size}/${manifest.groups.length} (${groupArtifact.requirements.length} items)`,
					});
				}
				return groupArtifact;
			}),
		);

		let manifestUpdated = false;
		let fatalError: unknown = null;
		for (let r = 0; r < results.length; r++) {
			const res = results[r];
			if (res.status !== "rejected") continue;
			const error = res.reason;
			const group = pending[r].group;
			const phaseKey = `req_${group.groupKey}`;
			const splittableOversized =
				error instanceof StructuredOutputValidationError && error.oversized && !ctx.signal?.aborted;
			if (((error instanceof AiGenerationError && error.reason === "truncated") || splittableOversized) && !ctx.signal?.aborted) {
				const pair = splitRequirementChunk(ctx.prompt, group);
				const targetIdx = manifest.groups.findIndex((g) => g.groupKey === group.groupKey);
				if (pair && targetIdx !== -1) {
					await options.onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
					manifest.groups.splice(targetIdx, 1, pair[0], pair[1]);
					manifestUpdated = true;
					await options.savePhase?.({
						phaseKey,
						phaseOrder: 1,
						status: "split",
					});
					ctx.onActivity?.({
						kind: "plan",
						message: `Requirements group ${group.groupKey} exceeded structured budget; split into 2 smaller groups (${pair[0].groupKey}, ${pair[1].groupKey}).`,
					});
					continue;
				}
			}
			if (!fatalError) fatalError = error;
		}
		if (manifestUpdated) {
			await options.savePhase?.({
				phaseKey: "req_manifest",
				phaseOrder: 0,
				status: "completed",
				artifact: manifest,
			});
		}
		if (fatalError) {
			throw fatalError;
		}
	}

	const completed = manifest.groups.map((spec) => {
		const data = completedByKey.get(spec.groupKey);
		if (!data) {
			throw new AiGenerationError(`Missing requirements group (${spec.groupKey}). Try again.`, "invalid_output");
		}
		return { spec, data };
	});

	const merged = mergeAndVerifyRequirements(ctx.prompt, completed);
	await options.onProgress?.({
		currentItem: "Coverage verification",
		requestLabel: "Verifying prompt coverage and requirement IDs",
		completedSteps: manifest.groups.length,
		totalSteps: manifest.groups.length,
	});
	ctx.onActivity?.({
		kind: "validate",
		message: `Verified requirements coverage across ${completed.length} group(s): ${merged.mustPreserveRequirements.length} requirements preserved.`,
	});
	return merged;
}

const UNSUPPORTED_CAPABILITY_RULES: Array<{
	pattern: RegExp;
	capability: string;
	reason: string;
	workaround: string;
}> = [
	{
		pattern: /\b(swift|iban clearing|fedwire|ach settlement|live banking rail|central bank|uaepgs|real-money clearing)\b/i,
		capability: "Live bank settlement / clearing rails",
		reason: "Hambuilder Workers & D1 cannot directly settle real-money bank transfers without an external regulated payment provider API.",
		workaround: "Implement internal ledger accounting with explicit pending/external-settlement states and configure provider API secrets.",
	},
	{
		pattern: /\b(card number vault|pci[- ]dss|store cvv|credit card vault)\b/i,
		capability: "Raw payment card vaulting (PCI-DSS)",
		reason: "Raw card PAN/CVV storage is unsupported in application D1 tables.",
		workaround: "Use hosted tokenization or external PSP webhooks with server-side secret configuration.",
	},
	{
		pattern: /\b(raw tcp socket|smtp server|native c\+\+ binary|ffmpeg binary|puppeteer chrome)\b/i,
		capability: "Native OS binaries or raw TCP server sockets",
		reason: "Standard Cloudflare Worker isolates do not expose arbitrary native binaries or inbound raw TCP listeners.",
		workaround: "Delegate to external HTTP APIs using Worker secrets and fetch().",
	},
];

export function analyzeBackendCapabilities(
	requirements: RequirementsRecord,
	architecture?: Pick<ArchitecturePlan, "unsupportedCapabilities">,
	prompt?: string,
): UnsupportedCapability[] {
	const corpus = [
		prompt ?? "",
		requirements.summary,
		...requirements.mustPreserveRequirements,
		...(requirements.globalConstraints ?? []),
	].join("\n");
	const detected = new Map<string, UnsupportedCapability>();
	for (const cap of architecture?.unsupportedCapabilities ?? []) {
		detected.set(cap.capability.toLowerCase(), cap);
	}
	for (const rule of UNSUPPORTED_CAPABILITY_RULES) {
		if (rule.pattern.test(corpus) && !detected.has(rule.capability.toLowerCase())) {
			detected.set(rule.capability.toLowerCase(), {
				capability: rule.capability,
				reason: rule.reason,
				workaround: rule.workaround,
			});
		}
	}
	return [...detected.values()].slice(0, 20);
}

const architectureDomainSpecSchema = z.object({
	domainKey: z.string().trim().min(1).max(64),
	title: z.string().trim().min(1).max(160),
	layer: normalizedLayerSchema,
	description: z
		.string()
		.trim()
		.max(1600)
		.nullish()
		.transform((v) => v ?? ""),
	requirementIds: strictStringListSchema(32, 80),
	dependsOn: strictStringListSchema(64, 16),
	targetPaths: strictStringListSchema(1024, 40),
	depth: z
		.number()
		.int()
		.nonnegative()
		.nullish()
		.transform((d) => d ?? 0),
});

export type ArchitectureDomainSpec = z.infer<typeof architectureDomainSpecSchema> & { depth: number };

const architectureBlueprintSchema = z.object({
	summary: z.string().trim().min(1).max(MAX_SUMMARY_CHARS),
	designTokens: normalizedShapeTextSchema(4000).transform((v) => v ?? ""),
	authAndSecurity: z
		.object({
			authRequired: z
				.boolean()
				.nullish()
				.transform((b) => b ?? false),
			rules: strictStringListSchema(400, 35),
			secretNames: strictStringListSchema(160, 25),
		})
		.optional()
		.default({ authRequired: false, rules: [], secretNames: [] }),
	sharedTypes: z
		.array(
			z.object({
				path: z.string().trim().min(1).max(1024),
				exports: strictStringListSchema(160, 40),
				description: z
					.string()
					.trim()
					.max(1600)
					.nullish()
					.transform((v) => v ?? ""),
			}),
		)
		.max(25)
		.optional()
		.default([]),
	integrationRules: strictStringListSchema(400, 35),
	unsupportedCapabilities: z.array(unsupportedCapabilitySchema).max(20).optional().default([]),
	domains: z.array(architectureDomainSpecSchema).min(1).max(14),
});

type ArchitectureBlueprint = z.infer<typeof architectureBlueprintSchema>;

const architectureDomainDetailSchema = z.object({
	dataModel: z
		.array(
			z.object({
				table: z.string().trim().min(1).max(120),
				columns: z.array(normalizedColumnSpecSchema).min(1).max(60),
				relations: z
					.array(
						z.union([
							z.string().trim().min(1).max(300),
							z.record(z.string(), z.unknown()).transform((r) => JSON.stringify(r)),
						]),
					)
					.max(30)
					.optional()
					.default([]),
			}),
		)
		.max(35)
		.optional()
		.default([]),
	apiContracts: z
		.array(
			z.object({
				method: normalizedHttpMethodSchema,
				path: z.string().trim().min(1).max(240),
				authRequired: z
					.boolean()
					.nullish()
					.transform((b) => b ?? true),
				summary: z
					.string()
					.trim()
					.max(1600)
					.nullish()
					.transform((v) => v ?? ""),
				requestShape: normalizedShapeTextSchema(1600),
				responseShape: normalizedShapeTextSchema(1600),
			}),
		)
		.max(60)
		.optional()
		.default([]),
	moduleGroups: z
		.array(
			z.object({
				groupKey: z.string().trim().min(1).max(80),
				layer: normalizedLayerSchema,
				description: z
					.string()
					.trim()
					.max(2400)
					.nullish()
					.transform((v) => v ?? ""),
				targetPaths: strictStringListSchema(1024, 40),
				dependsOn: strictStringListSchema(80, 15).optional(),
				requirementIds: strictStringListSchema(32, 60).optional(),
			}),
		)
		.min(1)
		.max(16),
	unsupportedCapabilities: z.array(unsupportedCapabilitySchema).max(15).optional(),
});

type ArchitectureDomainDetail = z.infer<typeof architectureDomainDetailSchema>;

export function detectCycleInGraph(edges: Map<string, string[]>): string[] | null {
	const state = new Map<string, 1 | 2>();
	const stack: string[] = [];

	const visit = (node: string): string[] | null => {
		state.set(node, 1);
		stack.push(node);
		for (const dep of edges.get(node) ?? []) {
			if (!edges.has(dep)) continue;
			const s = state.get(dep);
			if (s === 1) {
				const startIdx = stack.indexOf(dep);
				return [...stack.slice(Math.max(0, startIdx)), dep];
			}
			if (!s) {
				const found = visit(dep);
				if (found) return found;
			}
		}
		stack.pop();
		state.set(node, 2);
		return null;
	};

	for (const node of edges.keys()) {
		if (!state.get(node)) {
			const cycle = visit(node);
			if (cycle) return cycle;
		}
	}
	return null;
}

const INTERNAL_SYSTEM_TABLE_NAMES = new Set([
	"sqlite_sequence",
	"sqlite_master",
	"sqlite_schema",
	"sqlite_temp_master",
	"sqlite_temp_schema",
	"d1_migrations",
	"hb_schema_migrations",
]);

function normalizeTableIdentifier(raw: string): string {
	return raw.trim().replace(/^[`"\[]|[`"\]]$/g, "").trim();
}

function isInternalSystemTableName(normLower: string): boolean {
	return (
		normLower.startsWith("sqlite_") ||
		normLower.startsWith("_cf_") ||
		INTERNAL_SYSTEM_TABLE_NAMES.has(normLower)
	);
}

type ParsedArchColumn = {
	raw: string;
	name: string;
	baseType: "text" | "integer" | "real" | "boolean" | "blob" | "";
	isPk: boolean;
	isTableConstraint: boolean;
	tableConstraintKind: "primary_key" | "unique" | "foreign_key" | "check" | "other";
	tableConstraintCols: string[];
	hasNotNull: boolean;
	hasDefault: boolean;
	hasReferences: boolean;
	hasAutoIncrement: boolean;
	score: number;
};

function parseArchColumnSpec(col: string): ParsedArchColumn {
	const raw = col.trim();
	const isTableConstraint = /^(?:PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|CONSTRAINT)\b/i.test(raw);
	let tableConstraintKind: ParsedArchColumn["tableConstraintKind"] = "other";
	let tableConstraintCols: string[] = [];
	if (isTableConstraint) {
		if (/\bPRIMARY\s+KEY\b/i.test(raw)) tableConstraintKind = "primary_key";
		else if (/\bUNIQUE\b/i.test(raw)) tableConstraintKind = "unique";
		else if (/\bFOREIGN\s+KEY\b/i.test(raw)) tableConstraintKind = "foreign_key";
		else if (/\bCHECK\b/i.test(raw)) tableConstraintKind = "check";
		const parenMatch = /\b(?:PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY)\s*\(([^)]+)\)/i.exec(raw);
		if (parenMatch) {
			tableConstraintCols = parenMatch[1]
				.split(",")
				.map((s) => normalizeTableIdentifier(s).toLowerCase())
				.filter(Boolean);
		}
		return {
			raw,
			name: raw.toLowerCase(),
			baseType: "",
			isPk: tableConstraintKind === "primary_key",
			isTableConstraint: true,
			tableConstraintKind,
			tableConstraintCols,
			hasNotNull: false,
			hasDefault: false,
			hasReferences: tableConstraintKind === "foreign_key",
			hasAutoIncrement: false,
			score: raw.length,
		};
	}

	const tokens = raw.replace(/[:,]/g, " ").trim().split(/\s+/).filter(Boolean);
	const cleanName = normalizeTableIdentifier(tokens[0] ?? raw);
	const name = cleanName.toLowerCase();
	const rawType = (tokens[1] ?? "").toLowerCase().replace(/\(.*\)$/, "").replace(/[`"']/g, "");
	const baseType: ParsedArchColumn["baseType"] =
		/^(text|varchar|char|uuid|cuid|ulid|string|clob|json|jsonb|date|datetime|timestamp|timestamptz|email|url)$/.test(
			rawType,
		)
			? "text"
			: /^(integer|int|smallint|bigint|tinyint|serial|bigserial|number|int64|int32)$/.test(rawType)
				? "integer"
				: /^(real|float|double|numeric|decimal)$/.test(rawType)
					? "real"
					: /^(boolean|bool)$/.test(rawType)
						? "boolean"
						: /^(blob|bytea|binary)$/.test(rawType)
							? "blob"
							: "";
	const isPk = /\bPRIMARY\s+KEY\b|\(PK\)|\bPK\b/i.test(raw);
	const hasNotNull = /\bNOT\s+NULL\b/i.test(raw);
	const hasDefault = /\bDEFAULT\b/i.test(raw);
	const hasReferences = /\bREFERENCES\b/i.test(raw);
	const hasAutoIncrement = /\bAUTO_?INCREMENT\b|\bSERIAL\b/i.test(raw);
	const score =
		(isPk ? 100 : 0) +
		(hasNotNull ? 20 : 0) +
		(hasDefault ? 15 : 0) +
		(hasReferences ? 15 : 0) +
		(baseType ? 10 : 0) +
		Math.min(raw.length, 60) / 100;
	return {
		raw,
		name,
		baseType,
		isPk,
		isTableConstraint: false,
		tableConstraintKind: "other",
		tableConstraintCols: [],
		hasNotNull,
		hasDefault,
		hasReferences,
		hasAutoIncrement,
		score,
	};
}

function stripInlinePrimaryKey(colSpec: string): string {
	const cleaned = colSpec
		.replace(/\s*\(PK\)\s*/gi, " ")
		.replace(/\bPRIMARY\s+KEY\b(?:\s+AUTOINCREMENT)?/gi, " ")
		.replace(/\s{2,}/g, " ")
		.trim();
	return /\bNOT\s+NULL\b/i.test(cleaned) ? cleaned : `${cleaned} NOT NULL`.trim();
}

const ARCH_LAYER_RANK: Record<ArchitecturePlan["moduleGroups"][number]["layer"], number> = {
	shared: 0,
	ui: 1,
	pages: 2,
	entry: 3,
};

// Deterministically breaks conceptual mutual/cyclic dependsOn edges between moduleGroups (e.g. page-shell <-> widget)
// so downstream dependency-ordered file planning proceeds as a strict DAG, while real file import cycles use resolvePlannedFileCycles.
export function resolveArchitectureModuleGroupCycles(
	groups: ArchitecturePlan["moduleGroups"],
	onActivity?: PlannerCallContext["onActivity"],
): ArchitecturePlan["moduleGroups"] {
	const knownKeys = new Set(groups.map((g) => g.groupKey));
	const byKey = new Map<string, ArchitecturePlan["moduleGroups"][number]>();
	const current = groups.map((g) => {
		const cleanedDeps = (g.dependsOn ?? []).filter((dep) => dep !== g.groupKey && knownKeys.has(dep));
		const next = { ...g, dependsOn: [...new Set(cleanedDeps)] };
		byKey.set(next.groupKey, next);
		return next;
	});

	const resolvedCycles: string[] = [];
	let guard = current.length * 4 + 4;
	while (guard-- > 0) {
		const graph = new Map<string, string[]>();
		for (const g of current) {
			graph.set(g.groupKey, [...(g.dependsOn ?? [])]);
		}
		const cycle = detectCycleInGraph(graph);
		if (!cycle || cycle.length < 2) break;

		resolvedCycles.push(cycle.join(" -> "));
		// Pick the edge (u -> v) along the cycle most likely to be inverted:
		// 1) lower architectural layer pointing to higher layer (e.g. ui -> pages),
		// 2) edge pointing back into a *-shell/*-layout group,
		// 3) backward edge in declaration order.
		let bestIdx = 0;
		let bestScore = -1;
		const indexOfKey = new Map(current.map((g, i) => [g.groupKey, i]));
		for (let i = 0; i < cycle.length - 1; i++) {
			const uKey = cycle[i];
			const vKey = cycle[i + 1];
			const u = byKey.get(uKey);
			const v = byKey.get(vKey);
			if (!u || !v) continue;
			let score = 0;
			if (ARCH_LAYER_RANK[u.layer] < ARCH_LAYER_RANK[v.layer]) score += 100;
			if (/(?:^|-)(?:shell|layout|page-shell)$/i.test(vKey) && !/(?:^|-)(?:shell|layout|page-shell)$/i.test(uKey)) score += 30;
			if ((indexOfKey.get(uKey) ?? 0) > (indexOfKey.get(vKey) ?? 0)) score += 10;
			if (score > bestScore) {
				bestScore = score;
				bestIdx = i;
			}
		}

		const dropFrom = byKey.get(cycle[bestIdx]);
		const dropTo = cycle[bestIdx + 1];
		if (!dropFrom) break;
		dropFrom.dependsOn = (dropFrom.dependsOn ?? []).filter((d) => d !== dropTo);
	}

	if (resolvedCycles.length > 0) {
		onActivity?.({
			kind: "repair",
			message: `Resolved circular architecture module group dependency (${resolvedCycles[0]})`,
		});
	}
	return current;
}

export function validateArchitecturePlanConsistency(
	plan: ArchitecturePlan,
	requirements: RequirementsRecord,
	mode?: GenerationMode,
): ArchitecturePlan {
	const reservedLower = new Set(RESERVED_TABLE_NAMES.map((t) => t.toLowerCase()));
	type AccumTable = {
		table: string;
		columnsByName: Map<string, ParsedArchColumn>;
		constraints: Map<string, ParsedArchColumn>;
		relations: Map<string, string>;
	};
	const tableMap = new Map<string, AccumTable>();

	for (const tableSpec of plan.dataModel) {
		const cleanTable = normalizeTableIdentifier(tableSpec.table);
		const normName = cleanTable.toLowerCase();
		if (!cleanTable || /[;'"`\s]/.test(cleanTable)) {
			throw new AiGenerationError(
				`Architecture data model contains an invalid table identifier "${tableSpec.table}".`,
				"validation_failed",
			);
		}
		if (reservedLower.has(normName)) {
			throw new AiGenerationError(
				`Architecture data model cannot redefine reserved table "${cleanTable}".`,
				"validation_failed",
			);
		}
		if (isInternalSystemTableName(normName)) {
			throw new AiGenerationError(
				`Architecture data model cannot define internal system table "${cleanTable}".`,
				"validation_failed",
			);
		}

		let acc = tableMap.get(normName);
		if (!acc) {
			acc = {
				table: cleanTable,
				columnsByName: new Map(),
				constraints: new Map(),
				relations: new Map(),
			};
			tableMap.set(normName, acc);
		}

		for (const rawCol of tableSpec.columns) {
			const parsed = parseArchColumnSpec(rawCol);
			if (!parsed.raw) continue;
			if (parsed.isTableConstraint) {
				const constraintKey = `${parsed.tableConstraintKind}:${parsed.tableConstraintCols.join(",") || parsed.raw.toLowerCase()}`;
				const prev = acc.constraints.get(constraintKey);
				if (!prev || parsed.raw.length > prev.raw.length) {
					acc.constraints.set(constraintKey, parsed);
				}
				continue;
			}
			const existing = acc.columnsByName.get(parsed.name);
			if (!existing) {
				acc.columnsByName.set(parsed.name, parsed);
				continue;
			}
			// Cross-domain reconciliation on same column name:
			// Never crash when parallel domains choose e.g. TEXT vs INTEGER for the same column, or omit/add PK modifiers.
			let winner = existing;
			if (parsed.isPk && !existing.isPk) {
				winner = parsed;
			} else if (parsed.isPk === existing.isPk) {
				if (parsed.isPk && existing.baseType && parsed.baseType && existing.baseType !== parsed.baseType) {
					// When both specify incompatible PK types across domains, prefer TEXT if UUID/randomblob is present or FK string hints appear, else keep existing canonical domain choice.
					const parsedTextPreferred =
						parsed.baseType === "text" && !existing.hasAutoIncrement && /uuid|randomblob|cuid|ulid/i.test(parsed.raw);
					const existingTextPreferred =
						existing.baseType === "text" && !parsed.hasAutoIncrement && /uuid|randomblob|cuid|ulid/i.test(existing.raw);
					if (parsedTextPreferred && !existingTextPreferred) winner = parsed;
				} else if (parsed.score > existing.score) {
					winner = parsed;
				}
			}
			// Preserve NOT NULL / REFERENCES from losing side if missing on winner and type matches cleanly.
			if (winner === existing && parsed.hasNotNull && !existing.hasNotNull && existing.baseType === parsed.baseType) {
				winner = parseArchColumnSpec(`${existing.raw} NOT NULL`);
			}
			acc.columnsByName.set(parsed.name, winner);
		}

		for (const rawRel of tableSpec.relations) {
			const cleanRel = rawRel.trim();
			if (!cleanRel) continue;
			const relKey = cleanRel.toLowerCase();
			if (!acc.relations.has(relKey)) {
				acc.relations.set(relKey, cleanRel);
			}
		}
	}

	const mergedTables: ArchitecturePlan["dataModel"] = [];
	for (const acc of tableMap.values()) {
		const cols = Array.from(acc.columnsByName.values());
		const pkCols = cols.filter((c) => c.isPk);
		const compositePkConstraint = Array.from(acc.constraints.values()).find(
			(c) => c.tableConstraintKind === "primary_key",
		);

		if (pkCols.length > 1) {
			// Surrogate "id" wins as the sole single-column PK; secondary PK columns become non-null/unique.
			const preferredPk = pkCols.find((c) => c.name === "id") ?? pkCols[0];
			for (const c of pkCols) {
				if (c === preferredPk) continue;
				const downgraded = stripInlinePrimaryKey(c.raw);
				acc.columnsByName.set(c.name, parseArchColumnSpec(/\bUNIQUE\b/i.test(downgraded) ? downgraded : `${downgraded} UNIQUE`));
			}
		}

		const finalCols = Array.from(acc.columnsByName.values());
		const finalPkCols = finalCols.filter((c) => c.isPk);
		const finalConstraints: string[] = [];
		for (const c of acc.constraints.values()) {
			if (c.tableConstraintKind === "primary_key" && finalPkCols.length > 0 && compositePkConstraint) {
				// Avoid emitting both inline column PRIMARY KEY and table-level PRIMARY KEY (...).
				finalConstraints.push(c.raw.replace(/\bPRIMARY\s+KEY\b/i, "UNIQUE"));
			} else {
				finalConstraints.push(c.raw);
			}
		}

		mergedTables.push({
			table: acc.table,
			columns: [...finalCols.map((c) => c.raw), ...finalConstraints],
			relations: Array.from(acc.relations.values()),
		});
	}

	const canonicalPublicPlatformRoutes = new Set([
		"GET /api/health",
		"GET /api/auth/me",
		"POST /api/auth/signup",
		"POST /api/auth/login",
		"POST /api/auth/logout",
	]);
	const routeMap = new Map<string, ArchitecturePlan["apiContracts"][number]>();
	for (const route of plan.apiContracts) {
		const routeKey = `${route.method} ${route.path.replace(/\/+$/, "") || "/"}`;
		const normalizedAuthRequired = canonicalPublicPlatformRoutes.has(routeKey)
			? false
			: route.authRequired;
		const normalizedRoute =
			normalizedAuthRequired === route.authRequired
				? route
				: { ...route, authRequired: normalizedAuthRequired };
		const existing = routeMap.get(routeKey);
		if (existing) {
			if (existing.authRequired !== normalizedRoute.authRequired) {
				throw new AiGenerationError(
					`Conflicting authorization rules defined for ${routeKey}.`,
					"validation_failed",
				);
			}
			continue;
		}
		routeMap.set(routeKey, normalizedRoute);
	}

	const graph = new Map<string, string[]>();
	for (const group of plan.moduleGroups) {
		graph.set(group.groupKey, [...(group.dependsOn ?? [])]);
	}
	const cycle = detectCycleInGraph(graph);
	if (cycle) {
		throw new AiGenerationError(
			`Architecture contains circular module dependencies: ${cycle.join(" -> ")}.`,
			"validation_failed",
		);
	}

	const mappedIds = new Set(plan.moduleGroups.flatMap((g) => g.requirementIds ?? []));
	const allReqIds = (requirements.requirementItems ?? []).map((r) => r.id);
	const unmappedIds = allReqIds.filter((id) => !mappedIds.has(id));
	const moduleGroups = plan.moduleGroups.map((g, idx) =>
		idx === 0 && unmappedIds.length > 0 && (g.requirementIds?.length ?? 0) > 0
			? { ...g, requirementIds: [...new Set([...(g.requirementIds ?? []), ...unmappedIds])].slice(0, 40) }
			: g,
	);

	return {
		...plan,
		authAndSecurity: {
			...plan.authAndSecurity,
			authRequired:
				mode === "frontend" ? false : plan.authAndSecurity.authRequired || requirements.authRequired,
		},
		dataModel: mode === "frontend" ? [] : mergedTables.slice(0, 40),
		apiContracts: mode === "frontend" ? [] : [...routeMap.values()].slice(0, 80),
		moduleGroups: moduleGroups.slice(0, 16),
	};
}

export function splitArchitectureDomain(
	domain: ArchitectureDomainSpec,
): [ArchitectureDomainSpec, ArchitectureDomainSpec] | null {
	if (domain.depth >= MAX_ARCH_SPLIT_DEPTH) return null;
	if (domain.requirementIds.length >= 2) {
		const mid = Math.ceil(domain.requirementIds.length / 2);
		const pathMid = Math.ceil(domain.targetPaths.length / 2);
		return [
			{
				...domain,
				domainKey: `${domain.domainKey}_a`,
				title: `${domain.title} (Part A)`,
				requirementIds: domain.requirementIds.slice(0, mid),
				targetPaths: domain.targetPaths.slice(0, pathMid),
				depth: domain.depth + 1,
			},
			{
				...domain,
				domainKey: `${domain.domainKey}_b`,
				title: `${domain.title} (Part B)`,
				requirementIds: domain.requirementIds.slice(mid),
				targetPaths: domain.targetPaths.slice(pathMid),
				depth: domain.depth + 1,
			},
		];
	}
	if (domain.targetPaths.length >= 2) {
		const mid = Math.ceil(domain.targetPaths.length / 2);
		return [
			{
				...domain,
				domainKey: `${domain.domainKey}_a`,
				title: `${domain.title} (Part A)`,
				targetPaths: domain.targetPaths.slice(0, mid),
				depth: domain.depth + 1,
			},
			{
				...domain,
				domainKey: `${domain.domainKey}_b`,
				title: `${domain.title} (Part B)`,
				targetPaths: domain.targetPaths.slice(mid),
				depth: domain.depth + 1,
			},
		];
	}
	if (!domain.domainKey.endsWith("_b")) {
		return [
			{
				...domain,
				domainKey: `${domain.domainKey}_a`,
				title: `${domain.title} (Core)`,
				description: `${domain.description} (Core models and primary endpoints only.)`,
				depth: domain.depth + 1,
			},
			{
				...domain,
				domainKey: `${domain.domainKey}_b`,
				title: `${domain.title} (Secondary)`,
				description: `${domain.description} (Remaining screens, filters, and secondary endpoints only.)`,
				depth: domain.depth + 1,
			},
		];
	}
	return null;
}

function buildCompactRequirementsDigest(requirements: RequirementsRecord): string {
	const rawItems = requirements.requirementItems ?? [];
	const lineMax = rawItems.length > 60 ? 140 : 240;
	const items = rawItems
		.map((r) => `[${r.id}|${r.category}] ${r.text.length > lineMax ? `${r.text.slice(0, lineMax - 1)}…` : r.text}`)
		.join("\n");
	const fallback = requirements.mustPreserveRequirements.join("\n");
	return JSON.stringify({
		appTitle: requirements.appTitle,
		summary: requirements.summary.slice(0, 1200),
		authRequired: requirements.authRequired,
		storageRequired: requirements.storageRequired,
		userRoles: requirements.userRoles,
		dataEntities: requirements.dataEntities,
		...(requirements.requiredPages?.length ? { requiredPages: requirements.requiredPages } : {}),
		...(requirements.motionRequirements?.length ? { motionRequirements: requirements.motionRequirements } : {}),
		globalConstraints: requirements.globalConstraints ?? requirements.constraints,
		crossGroupDependencies: requirements.crossGroupDependencies ?? [],
		requirementsList: (items || fallback).slice(0, 14000),
	});
}

function mergeArchitectureBlueprints(blueprints: ArchitectureBlueprint[]): ArchitectureBlueprint {
	const seenDomains = new Set<string>();
	const combinedDomains = blueprints
		.flatMap((bp) => bp.domains)
		.map((d) => {
			let key = d.domainKey;
			while (seenDomains.has(key)) key = `${key}_2`;
			seenDomains.add(key);
			return { ...d, domainKey: key };
		});

	// If recursive blueprint splits produced > 7 domains, coalesce smallest same-layer domains without dropping requirements.
	while (combinedDomains.length > 7) {
		let bestPair: [number, number] | null = null;
		let bestScore = Number.POSITIVE_INFINITY;
		for (let i = 0; i < combinedDomains.length; i++) {
			for (let j = i + 1; j < combinedDomains.length; j++) {
				if (combinedDomains[i].layer !== combinedDomains[j].layer) continue;
				const score =
					combinedDomains[i].requirementIds.length +
					combinedDomains[j].requirementIds.length +
					combinedDomains[i].targetPaths.length +
					combinedDomains[j].targetPaths.length;
				if (score < bestScore) {
					bestScore = score;
					bestPair = [i, j];
				}
			}
		}
		if (!bestPair) {
			bestPair = [combinedDomains.length - 2, combinedDomains.length - 1];
		}
		const [idxA, idxB] = bestPair;
		const a = combinedDomains[idxA];
		const b = combinedDomains[idxB];
		combinedDomains[idxA] = {
			...a,
			title: `${a.title} & ${b.title}`.slice(0, 140),
			description: `${a.description}; ${b.description}`.slice(0, 600),
			requirementIds: dedupeStrings([...a.requirementIds, ...b.requirementIds], 80),
			dependsOn: dedupeStrings(
				[...a.dependsOn, ...b.dependsOn].filter((dep) => dep !== a.domainKey && dep !== b.domainKey),
				20,
			),
			targetPaths: dedupeStrings([...a.targetPaths, ...b.targetPaths], 25),
		};
		combinedDomains.splice(idxB, 1);
	}

	const sharedTypeMap = new Map<string, ArchitectureBlueprint["sharedTypes"][number]>();
	for (const bp of blueprints) {
		for (const st of bp.sharedTypes) {
			const existing = sharedTypeMap.get(st.path);
			if (!existing) {
				sharedTypeMap.set(st.path, st);
			} else {
				sharedTypeMap.set(st.path, {
					...existing,
					exports: dedupeStrings([...existing.exports, ...st.exports], 40),
				});
			}
		}
	}

	const summary = dedupeStrings(
		blueprints.map((b) => b.summary.trim()).filter(Boolean),
		blueprints.length,
	)
		.join(" ")
		.slice(0, MAX_SUMMARY_CHARS);

	return {
		summary: summary || blueprints[0]?.summary || "Application architecture blueprint",
		designTokens: blueprints.map((b) => b.designTokens).find(Boolean) ?? "",
		authAndSecurity: {
			authRequired: blueprints.some((b) => b.authAndSecurity.authRequired),
			rules: dedupeStrings(
				blueprints.flatMap((b) => b.authAndSecurity.rules),
				35,
			),
			secretNames: dedupeStrings(
				blueprints.flatMap((b) => b.authAndSecurity.secretNames),
				25,
			),
		},
		sharedTypes: [...sharedTypeMap.values()].slice(0, 20),
		integrationRules: dedupeStrings(
			blueprints.flatMap((b) => b.integrationRules),
			35,
		),
		unsupportedCapabilities: blueprints
			.flatMap((b) => b.unsupportedCapabilities)
			.slice(0, 20),
		domains: combinedDomains,
	};
}

const ARCH_DOMAIN_SCHEMA_DESC =
	'{"dataModel": [{"table": string, "columns": string[], "relations": string[]}], "apiContracts": [{"method": "GET"|"POST"|"PATCH"|"PUT"|"DELETE", "path": string, "authRequired": boolean, "summary": string, "requestShape": string, "responseShape": string}], "moduleGroups": [{"groupKey": string, "layer": "shared"|"ui"|"pages"|"entry", "description": string, "targetPaths": string[], "dependsOn": string[], "requirementIds": string[]}], "unsupportedCapabilities": [{"capability": string, "reason": string, "workaround": string}]}';

const ARCH_BLUEPRINT_SCHEMA_DESC =
	'{"summary": string, "designTokens": string, "authAndSecurity": {"authRequired": boolean, "rules": string[], "secretNames": string[]}, "sharedTypes": [{"path": string, "exports": string[], "description": string}], "integrationRules": string[], "unsupportedCapabilities": [{"capability": string, "reason": string, "workaround": string}], "domains": [{"domainKey": string, "title": string, "layer": "shared"|"ui"|"pages"|"entry", "description": string, "requirementIds": string[], "dependsOn": string[], "targetPaths": string[]}]}';

const RESERVED_TABLE_SET = new Set(RESERVED_TABLE_NAMES.map((t) => t.toLowerCase()));

function findReservedTablesInDataModel(dataModel: Array<{ table: string }>): string[] {
	return [
		...new Set(
			dataModel
				.map((t) => normalizeTableIdentifier(t.table))
				.filter((name) => {
					const norm = name.toLowerCase();
					return RESERVED_TABLE_SET.has(norm) || isInternalSystemTableName(norm);
				}),
		),
	];
}

function assertNoReservedTablesInDataModel(dataModel: Array<{ table: string }>, stageKey: string): void {
	const reserved = findReservedTablesInDataModel(dataModel);
	if (reserved.length === 0) return;
	const issues = [
		{
			path: "dataModel",
			code: "reserved_table",
			message: `Reserved table(s) cannot be defined in dataModel: ${reserved.join(", ")}. Reference user IDs via user_id TEXT foreign keys or create a separate app table such as user_profiles.`,
		},
	];
	logStructuredInvalidOutput(stageKey, "schema_mismatch", issues);
	throw new StructuredOutputValidationError(
		`Architecture data model cannot redefine reserved table "${reserved[0]}".`,
		"schema_mismatch",
		issues,
		false,
		stageKey,
	);
}

async function planArchitectureDomainOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	blueprint: ArchitectureBlueprint,
	domain: ArchitectureDomainSpec,
	index: number,
	total: number,
	recoveryCoordinator?: RecoveryBudgetCoordinator,
	priorPlanned?: { tables: string[]; routes: string[]; targetPaths?: string[] },
): Promise<ArchitectureDomainDetail> {
	const domainReqSet = new Set(domain.requirementIds);
	const scopedItems = (requirements.requirementItems ?? []).filter((r) => domainReqSet.has(r.id));
	const isSplitSubdomain = (domain.depth ?? 0) > 0 || domain.domainKey.endsWith("_a") || domain.domainKey.endsWith("_b");
	const hasPriorContracts = (priorPlanned?.routes.length ?? 0) > 0 || (priorPlanned?.tables.length ?? 0) > 0;
	const isFrontendLayerDomain = domain.layer === "ui" || domain.layer === "pages" || domain.layer === "entry";
	const dialect: DatabaseDialect =
		ctx.databaseDialect ?? (ctx.templateId === "fullstack-postgres" ? "hyperdrive-postgres" : "d1");
	const isPostgres = dialect === "hyperdrive-postgres";
	// Keep system + cachedContext strictly identical across all domains so wave retries & UI domains hit prompt cache.
	const system = [
		"You are Hambuilder's software architect. Produce detailed dataModel, apiContracts, and moduleGroups ONLY for the requested domain.",
		`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
		`Protected files (never touch): ${ctx.protectedPaths.join(", ") || "none"}.`,
		ctx.mode === "frontend"
			? "FRONTEND-ONLY MODE: Return dataModel: [] and apiContracts: []. Do NOT design SQL tables, migrations, or /api routes; model local React state and client data modules cleanly."
			: "",
		`Keep each moduleGroup at or below ${MAX_FILES_PER_PLAN_PHASE} files so file planning never truncates.`,
		"Be strictly concise so the full JSON fits comfortably in one response: keep each requestShape/responseShape <= 120 chars using compact TypeScript shapes (no verbose sample payloads), summary <= 80 chars, and moduleGroup description <= 120 chars.",
		"Preserve exact table names, shared types, auth rules, and integration rules from the global blueprint. Place frontend files strictly under src/components/, src/pages/, src/hooks/, src/state/, src/types/, src/lib/, and src/Home.tsx—NEVER emit src/client/, src/ui/, or src/shared/ paths, and never assign overlapping component file paths or duplicate basenames across different domains.",
		isPostgres
			? `Reserved platform tables (managed automatically — NEVER define or list them in dataModel: ${RESERVED_TABLE_NAMES.join(", ")}, pg_*, hb_schema_migrations; use user_id TEXT foreign keys or separate extension tables such as user_profiles instead).`
			: `Reserved platform tables (managed automatically — NEVER define or list them in dataModel: ${RESERVED_TABLE_NAMES.join(", ")}, sqlite_*, _cf_*, d1_migrations; use user_id TEXT foreign keys or separate extension tables such as user_profiles instead).`,
		isPostgres
			? "Table & column schema conventions: avoid SQL reserved keyword table names (use orders, user_groups instead of order, group), use native PostgreSQL types (INTEGER GENERATED ALWAYS AS IDENTITY / SERIAL, TEXT, INTEGER, BIGINT, NUMERIC, TIMESTAMPTZ, BOOLEAN, JSONB, UUID), and define at most ONE PRIMARY KEY per table matching existing priorPlanned tables cleanly."
			: "Table & column schema conventions: avoid SQL reserved keyword table names (use orders, user_groups instead of order, group), use pure SQLite types (TEXT, INTEGER, REAL, BLOB), and define at most ONE PRIMARY KEY per table matching existing priorPlanned tables cleanly.",
		"For moduleGroups[].dependsOn, keep dependencies strictly one-way (shared <- ui <- pages <- entry); child widgets must NEVER also depend on their parent page shell in dependsOn (only one direction, never circular).",
		...generationRules(ctx.mode, ctx.prompt, dialect),
		`Respond ONLY with compact valid JSON: ${ARCH_DOMAIN_SCHEMA_DESC}.`,
	]
		.filter(Boolean)
		.join("\n");

	const siblingTargetPaths = blueprint.domains
		.filter((d) => d.domainKey !== domain.domainKey && !domain.domainKey.startsWith(`${d.domainKey}_`))
		.flatMap((d) => d.targetPaths)
		.filter((p) => !domain.targetPaths.includes(p));
	const cachedContext = [
		`Global architecture blueprint:\n${JSON.stringify({
			summary: blueprint.summary,
			designTokens: blueprint.designTokens,
			authAndSecurity: blueprint.authAndSecurity,
			sharedTypes: blueprint.sharedTypes,
			integrationRules: blueprint.integrationRules,
		})}`,
		`Global constraints:\n${JSON.stringify(requirements.globalConstraints ?? requirements.constraints)}`,
	].join("\n\n");

	const domainScopeNotes = [
		ctx.mode !== "frontend" && isFrontendLayerDomain && hasPriorContracts
			? "UI/PAGES DOMAIN BOUNDARY: The shared/API domain already defined dataModel and apiContracts in priorPlanned. Return dataModel: [] and apiContracts: [] in this UI domain (do NOT re-emit or alter authRequired on existing routes) and focus ONLY on frontend moduleGroups."
			: "",
		isSplitSubdomain
			? "SUB-DOMAIN SLICE: design ONLY the tables, routes, and moduleGroups uniquely required by the target domain and its assigned requirementIds; NEVER repeat tables or endpoints already covered in earlier domains."
			: "",
	]
		.filter(Boolean)
		.join("\n");

	const baseUserParts = [
		domainScopeNotes,
		siblingTargetPaths.length > 0
			? `Paths reserved for other domains (never duplicate): ${JSON.stringify([...new Set(siblingTargetPaths)].slice(0, 40))}`
			: "",
		priorPlanned &&
		(priorPlanned.tables.length > 0 || priorPlanned.routes.length > 0 || (priorPlanned.targetPaths?.length ?? 0) > 0)
			? `Already planned in earlier domains (do NOT re-emit or duplicate these paths under another folder): ${JSON.stringify({
					tables: priorPlanned.tables.slice(0, 40),
					routes: priorPlanned.routes.slice(0, 60),
					targetPaths: (priorPlanned.targetPaths ?? []).slice(0, 60),
				})}`
			: "",
		`Target domain (${index + 1}/${total}): ${JSON.stringify(domain)}`,
		`Domain requirements:\n${JSON.stringify(
			scopedItems.length > 0 ? scopedItems : requirements.mustPreserveRequirements.slice(0, 25),
		)}`,
	].filter(Boolean);

	const stageKey = `plan_architecture:${domain.domainKey}`;
	return executeWithStructuredRecovery({
		phaseKey: `arch:${domain.domainKey}`,
		displayLabel: `architecture domain (${domain.domainKey})`,
		schemaDescription: ARCH_DOMAIN_SCHEMA_DESC,
		signal: ctx.signal,
		recoveryCoordinator,
		dispatch: (correctionNote) => {
			const user = [...baseUserParts, correctionNote ?? ""].filter(Boolean).join("\n\n");
			return callModel(apiKey, {
				model: PLANNER_MODEL,
				effort: "low",
				label: stageKey,
				system,
				cachedContext,
				cachePolicy: total > 1 ? "shared" : "none",
				user: userContent(user, (domain.layer === "ui" || domain.layer === "pages") && !correctionNote ? ctx.images : undefined),
				maxTokens: ARCH_DOMAIN_MAX_TOKENS,
				timeoutMs: PLAN_TIMEOUT_MS,
				signal: ctx.signal,
				beforeCall: ctx.beforeCall,
				onUsage: ctx.onUsage,
				onRetryAttempt: ctx.onRetryAttempt,
				reserveCall: ctx.reserveCall,
				initialIsRetry: Boolean(correctionNote),
				onRetry: (info) =>
					ctx.onActivity?.({
						kind: "retry",
						attempt: info.attempt,
						maxAttempts: info.maxAttempts,
						message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying architecture domain ${domain.domainKey} (${info.attempt}/${info.maxAttempts - 1}).`,
					}),
			});
		},
		parse: (text) => {
			const parsed = parseStructuredJsonObject({
				text,
				stageKey,
				displayLabel: `architecture domain (${domain.domainKey})`,
				schema: architectureDomainDetailSchema,
				oversizedCheck: (raw) =>
					(Array.isArray(raw.dataModel) && raw.dataModel.length > 25) ||
					(Array.isArray(raw.apiContracts) && raw.apiContracts.length > 40) ||
					(Array.isArray(raw.moduleGroups) && raw.moduleGroups.length > 10),
			});
			assertNoReservedTablesInDataModel(parsed.dataModel, stageKey);
			return parsed;
		},
		onRetryActivity: ({ category }) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: 1,
				maxAttempts: 2,
				message: `Architecture domain ${domain.domainKey} returned ${category}; requesting structured correction.`,
			}),
	});
}

function parseBlueprintOrDirectPlan(
	text: string,
	stageKey: string,
	allowDirectFullPlan: boolean,
): { fullPlan?: ArchitecturePlan; blueprint?: ArchitectureBlueprint } {
	const candidate = extractJsonObjectCandidate(text);
	if (!candidate) {
		logStructuredInvalidOutput(stageKey, "no_json", [], { responseChars: text.length });
		throw new StructuredOutputValidationError("AI returned no architecture plan. Try again.", "no_json", [], false, stageKey);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(candidate);
	} catch {
		logStructuredInvalidOutput(stageKey, "malformed_json", [], { responseChars: candidate.length });
		throw new StructuredOutputValidationError("AI returned invalid architecture plan JSON. Try again.", "malformed_json", [], false, stageKey);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		const issues = [{ path: "(root)", code: "invalid_type", message: Array.isArray(raw) ? "Received array instead of object" : "Received non-object" }];
		logStructuredInvalidOutput(stageKey, "unexpected_shape", issues, { responseChars: candidate.length });
		throw new StructuredOutputValidationError("AI returned an unexpected architecture plan. Try again.", "unexpected_shape", issues, false, stageKey);
	}
	const rawRecord = raw as Record<string, unknown>;
	if ("domains" in rawRecord) {
		const bp = architectureBlueprintSchema.safeParse(raw);
		if (bp.success) {
			return { blueprint: bp.data };
		}
		const issues = formatZodIssues(bp.error.issues, 6);
		const oversized = candidate.length > 26_000 || issues.some((i) => i.code === "too_big") || (Array.isArray(rawRecord.domains) && rawRecord.domains.length > 14);
		logStructuredInvalidOutput(stageKey, "schema_mismatch", issues, { responseChars: candidate.length, oversized });
		const summary = issues.slice(0, 3).map((i) => `${i.path} (${i.code})`).join(", ");
		throw new StructuredOutputValidationError(
			`AI returned an unexpected architecture plan${summary ? ` (${summary})` : ""}. Try again.`,
			"schema_mismatch",
			issues,
			oversized,
			stageKey,
		);
	}
	if (allowDirectFullPlan || "moduleGroups" in rawRecord) {
		const full = architecturePlanSchema.safeParse(raw);
		if (full.success) {
			assertNoReservedTablesInDataModel(full.data.dataModel, stageKey);
			return { fullPlan: full.data };
		}
		const issues = formatZodIssues(full.error.issues, 6);
		const oversized = candidate.length > 26_000 || issues.some((i) => i.code === "too_big");
		logStructuredInvalidOutput(stageKey, "schema_mismatch", issues, { responseChars: candidate.length, oversized });
		const summary = issues.slice(0, 3).map((i) => `${i.path} (${i.code})`).join(", ");
		throw new StructuredOutputValidationError(
			`AI returned an unexpected architecture plan${summary ? ` (${summary})` : ""}. Try again.`,
			"schema_mismatch",
			issues,
			oversized,
			stageKey,
		);
	}
	const issues = [{ path: "domains", code: "missing_required_key", message: 'Missing "domains" blueprint array or "moduleGroups" array' }];
	logStructuredInvalidOutput(stageKey, "unexpected_shape", issues, { responseChars: candidate.length });
	throw new StructuredOutputValidationError("AI returned an unexpected architecture plan. Try again.", "unexpected_shape", issues, false, stageKey);
}

async function generateArchitectureBlueprint(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	options: PhasedStageOptions,
	recoveryCoordinator?: RecoveryBudgetCoordinator,
): Promise<{ fullPlan?: ArchitecturePlan; blueprint?: ArchitectureBlueprint }> {
	const reqCount = requirements.requirementItems?.length ?? requirements.mustPreserveRequirements.length;
	const preferDirect =
		options.complexity !== "complex" && reqCount <= 15 && ctx.prompt.length <= 3000;

	const dialect: DatabaseDialect =
		ctx.databaseDialect ?? (ctx.templateId === "fullstack-postgres" ? "hyperdrive-postgres" : "d1");
	const isPostgres = dialect === "hyperdrive-postgres";

	const callBlueprint = async (
		mode: "direct" | "skeleton" | "minimal",
		reqSubset?: string,
		correctionNote?: string,
	): Promise<{ text: string; truncated: boolean }> => {
		const system =
			mode === "direct"
				? [
						"You are Hambuilder's software architect. Produce a compact, high-precision architecture plan before detailed file planning.",
						`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
						ctx.mode === "frontend"
							? "FRONTEND-ONLY MODE: Leave dataModel: [] and apiContracts: [], set authAndSecurity.authRequired: false, and model client state/mock data only."
							: "",
						`Existing project files: ${ctx.existingPaths.join(", ") || "none"}.`,
						`Protected files (never modify or delete): ${ctx.protectedPaths.join(", ") || "none"}.`,
						isPostgres
							? `Reserved platform tables (managed automatically — NEVER define or list them in dataModel: ${RESERVED_TABLE_NAMES.join(", ")}, pg_*, hb_schema_migrations; use user_id TEXT foreign keys or create separate app tables such as user_profiles).`
							: `Reserved platform tables (managed automatically — NEVER define or list them in dataModel: ${RESERVED_TABLE_NAMES.join(", ")}, sqlite_*, _cf_*, d1_migrations; use user_id TEXT foreign keys or create separate app tables such as user_profiles).`,
						isPostgres
							? "Use native PostgreSQL types (INTEGER GENERATED ALWAYS AS IDENTITY / SERIAL, TEXT, INTEGER, BIGINT, NUMERIC, TIMESTAMPTZ, BOOLEAN, JSONB, UUID), plural/safe table names (avoid order/group/user/key), and at most ONE PRIMARY KEY per table."
							: "Use valid SQLite types (TEXT, INTEGER, REAL, BLOB), plural/safe table names (avoid order/group/user/key), and at most ONE PRIMARY KEY per table.",
						`Keep each moduleGroup at or below ${MAX_FILES_PER_PLAN_PHASE} files so downstream file planning never truncates.`,
						...generationRules(ctx.mode, ctx.prompt, dialect),
						'Respond ONLY with valid JSON: {"summary": string, "designTokens": string, "dataModel": [{"table": string, "columns": string[], "relations": string[]}], "apiContracts": [{"method": "GET"|"POST"|"PATCH"|"PUT"|"DELETE", "path": string, "authRequired": boolean, "summary": string, "requestShape": string, "responseShape": string}], "authAndSecurity": {"authRequired": boolean, "rules": string[], "secretNames": string[]}, "sharedTypes": [{"path": string, "exports": string[], "description": string}], "moduleGroups": [{"groupKey": string, "layer": "shared"|"ui"|"pages"|"entry", "description": string, "targetPaths": string[]}]} OR compact domains blueprint.',
					].join("\n")
				: [
						"You are Hambuilder's software architect. Create ONLY a compact global architecture blueprint and partition the app into bounded domain groups (3-6 domains, targeting <= 12 requirementIds per domain so downstream architecture planning never truncates). Do NOT emit tables or API contracts yet.",
						`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
						ctx.mode === "frontend"
							? "FRONTEND-ONLY MODE: Set authAndSecurity.authRequired: false and reserve all domains for client state, mock data, shared UI primitives, workspace views, overlays, and src/App.tsx entry."
							: "",
						`Protected files (never modify or delete): ${ctx.protectedPaths.join(", ") || "none"}.`,
						isPostgres
							? `Reserved platform tables (managed automatically — NEVER define or list them in dataModel: ${RESERVED_TABLE_NAMES.join(", ")}, pg_*, hb_schema_migrations; use user_id TEXT foreign keys or create separate app tables such as user_profiles).`
							: `Reserved platform tables (managed automatically — NEVER define or list them in dataModel: ${RESERVED_TABLE_NAMES.join(", ")}, sqlite_*, _cf_*, d1_migrations; use user_id TEXT foreign keys or create separate app tables such as user_profiles).`,
						isPostgres
							? "Use native PostgreSQL types (INTEGER GENERATED ALWAYS AS IDENTITY / SERIAL, TEXT, INTEGER, BIGINT, NUMERIC, TIMESTAMPTZ, BOOLEAN, JSONB, UUID), plural/safe table names (avoid order/group/user/key), and at most ONE PRIMARY KEY per table."
							: "Use valid SQLite types (TEXT, INTEGER, REAL, BLOB), plural/safe table names (avoid order/group/user/key), and at most ONE PRIMARY KEY per table.",
						"Keep domain descriptions concise (<= 120 chars), list <= 6 primary entry/module paths per domain in targetPaths, and keep sharedTypes <= 8 concise entries.",
						"COHESIVE MODULE & MULTI-PAGE ALLOCATION: Every screen/route listed in `requiredPages` MUST map cleanly into `domains[].targetPaths` (under `src/pages/*` or focused views in `src/components/*`) AND include `src/index.css` for the motion & theme layer — NEVER merge requested secondary pages into stub placeholders or orphan files! NEVER create separate micro-files for tiny UI primitives (`Badge.tsx`, `Icon.tsx`, `Text.tsx`, `Row.tsx`, `Surface.tsx`, `MonoKey.tsx`) OR split domain interfaces into 4-6 separate `src/types/*.ts` files—put shared primitives into ONE `src/components/ui/Primitives.tsx`, put ALL shared TypeScript types into ONE `src/types/api.ts` (never separate domain.ts/payments.ts/customers.ts/webhooks.ts/workspace.ts), and keep shell components singular (`AppShell.tsx` + `Sidebar.tsx` + `Header.tsx` + `CommandPalette.tsx` — NEVER both `AppSidebar` and `Sidebar` or `src/components/shell/AppShell` + `src/components/AppShell`). Combine each major feature view into 1 focused module (`OverviewView.tsx`, `PaymentsView.tsx`, `BalancesView.tsx`, `CustomersView.tsx`, `ProductsBillingView.tsx`, `DevelopersWebhooksView.tsx`, `IssuesWorkspace.tsx` for List+Board+Filters, `IssueDetailPanel.tsx`, `InboxView.tsx`, `ProjectsTeamsView.tsx`) so EVERY requested view/panel fits comfortably in ~24–34 total files AND `src/Home.tsx` stays thin (<220 lines) instead of inlining dropped screens!",
						"CANONICAL PATHS ONLY: Place all frontend files strictly under src/components/, src/pages/, src/hooks/, src/state/, src/types/, src/lib/, src/index.css, and src/Home.tsx (or src/App.tsx for frontend-only). NEVER emit src/client/, src/ui/, or src/shared/ path prefixes.",
						ctx.templateId !== "hono-api"
							? shouldPrioritizeUiUx(ctx.prompt)
								? `UI/UX & MOTION PRIORITY: Define cohesive, domain-specific designTokens (background/surface/accent hex palette, typography scale, spacing/radius rhythm, multi-page navigation layout, and GPU motion tokens) and allocate domains so animations (src/index.css @keyframes + page transitions + tactile interactions) and every required page are built in pass 1. ${selectDesignDirection(ctx.prompt)}`
								: "UI/UX DE-EMPHASIZED BY USER: Keep designTokens brief and allocate domains primarily to the technical concerns requested by the user."
							: "",
						"Assign all REQ-xxx IDs across domains cleanly with zero circular dependsOn references.",
						"SINGLE CANONICAL ARCHITECTURE RULE: Assign navigation shell (one Sidebar, one Top Header, one Footer, global Modals/Overlays) to ONE UI/shell domain, ALL dataModel tables and ALL apiContracts to ONE shared/API domain (`layer: 'shared'`), and keep all other UI/pages domains strictly focused on frontend moduleGroups (`dataModel: []`, `apiContracts: []`) so routes and schemas never duplicate or conflict on `authRequired`. In `authAndSecurity.rules`, explicitly state any intentionally public GET endpoints (`authRequired: false`) vs authenticated routes (`authRequired: true`). Reserve unsupportedCapabilities strictly for external live bank rails, PCI PAN storage, or native OS binaries—NEVER list normal SQLite/Hono REST routes, query filters, or workspace auto-provisioning.",
						`Respond ONLY with compact valid JSON: ${ARCH_BLUEPRINT_SCHEMA_DESC}.`,
					]
						.filter(Boolean)
						.join("\n");

		const baseUser =
			mode === "minimal"
				? `Compact requirements digest:\n${reqSubset ?? buildCompactRequirementsDigest(requirements)}`
				: mode === "skeleton"
					? `Structured requirements digest:\n${buildCompactRequirementsDigest(requirements)}`
					: [`Full user prompt:\n${ctx.prompt}`, `Structured requirements record:\n${JSON.stringify(requirements)}`].join("\n\n");
		const user = correctionNote ? `${baseUser}\n\n${correctionNote}` : baseUser;

		return callModel(apiKey, {
			model: PLANNER_MODEL,
			effort: "low",
			label: mode === "direct" ? "plan_architecture" : "plan_architecture_blueprint",
			system,
			user: userContent(user, mode === "direct" && !correctionNote ? ctx.images : undefined),
			maxTokens: mode === "direct" ? ARCH_PLAN_MAX_TOKENS : ARCH_DOMAIN_MAX_TOKENS,
			timeoutMs: PLAN_TIMEOUT_MS,
			signal: ctx.signal,
			beforeCall: ctx.beforeCall,
			onUsage: ctx.onUsage,
			onRetryAttempt: ctx.onRetryAttempt,
			reserveCall: ctx.reserveCall,
			initialIsRetry: Boolean(correctionNote),
			onRetry: (info) =>
				ctx.onActivity?.({
					kind: "retry",
					attempt: info.attempt,
					maxAttempts: info.maxAttempts,
					message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying architecture blueprint (${info.attempt}/${info.maxAttempts - 1}).`,
				}),
		});
	};

	const baseItems: RequirementItem[] =
		(requirements.requirementItems?.length ?? 0) > 0
			? requirements.requirementItems!
			: requirements.mustPreserveRequirements.map((text, index) => ({
					id: `REQ-${String(index + 1).padStart(3, "0")}`,
					category: "functional" as const,
					text,
				}));

	const formatSlicePayload = (sliceItems: RequirementItem[], scope: string, isPrimary: boolean) =>
		JSON.stringify({
			appTitle: requirements.appTitle,
			summary: requirements.summary.slice(0, 600),
			authRequired: requirements.authRequired,
			...(requirements.requiredPages?.length && isPrimary ? { requiredPages: requirements.requiredPages } : {}),
			...(requirements.motionRequirements?.length && isPrimary
				? { motionRequirements: requirements.motionRequirements.slice(0, 12) }
				: {}),
			globalConstraints: (requirements.globalConstraints ?? requirements.constraints).slice(0, 20),
			scope,
			...(isPrimary
				? {}
				: {
						sharedContractNote:
							"Primary slice defines global designTokens/sharedTypes. Emit 1-4 domains strictly for these items; keep sharedTypes/designTokens minimal unless adding missing entries.",
					}),
			items: sliceItems.map((r) => `[${r.id}|${r.category}] ${r.text}`),
		});

	const planBlueprintSlice = async (
		sliceItems: RequirementItem[],
		scope: string,
		phaseKey: string,
		displayLabel: string,
		depth: number,
		isPrimary = false,
	): Promise<ArchitectureBlueprint> => {
		const savedSlice = await options.loadPhase?.<ArchitectureBlueprint>(phaseKey);
		if (savedSlice) {
			ctx.onActivity?.({
				kind: "checkpoint",
				message: `Reused ${displayLabel} checkpoint`,
			});
			return savedSlice;
		}
		try {
			const parsed = await executeWithStructuredRecovery({
				phaseKey,
				displayLabel,
				schemaDescription: ARCH_BLUEPRINT_SCHEMA_DESC,
				signal: ctx.signal,
				recoveryCoordinator,
				dispatch: (correctionNote) =>
					callBlueprint("minimal", formatSlicePayload(sliceItems, scope, isPrimary), correctionNote),
				parse: (text) =>
					parseStructuredJsonObject({
						text,
						stageKey: `plan_architecture_blueprint:${phaseKey}`,
						displayLabel,
						schema: architectureBlueprintSchema,
					}),
				onRetryActivity: ({ category }) =>
					ctx.onActivity?.({
						kind: "retry",
						attempt: 1,
						maxAttempts: 2,
						message: `${displayLabel} returned ${category}; requesting structured correction.`,
					}),
			});
			await options.savePhase?.({
				phaseKey,
				phaseOrder: 2,
				status: "completed",
				artifact: parsed,
			});
			return parsed;
		} catch (sliceError) {
			const canSplitSlice =
				((sliceError instanceof AiGenerationError && sliceError.reason === "truncated") ||
					(sliceError instanceof StructuredOutputValidationError && sliceError.oversized)) &&
				!ctx.signal?.aborted &&
				depth < MAX_ARCH_SPLIT_DEPTH &&
				sliceItems.length >= 2;
			if (!canSplitSlice) {
				throw sliceError;
			}
			const leftKey = `${phaseKey}_a`;
			const rightKey = `${phaseKey}_b`;
			await options.onSplit?.(phaseKey, [leftKey, rightKey]);
			ctx.onActivity?.({
				kind: "plan",
				message: `${displayLabel} exceeded output budget; splitting into smaller domain slices (${leftKey}, ${rightKey}).`,
			});
			const subMid = Math.ceil(sliceItems.length / 2);
			const [subLeft, subRight] = await Promise.all([
				planBlueprintSlice(
					sliceItems.slice(0, subMid),
					`${scope}_a`,
					leftKey,
					`${displayLabel} (1/2)`,
					depth + 1,
					isPrimary,
				),
				planBlueprintSlice(
					sliceItems.slice(subMid),
					`${scope}_b`,
					rightKey,
					`${displayLabel} (2/2)`,
					depth + 1,
					false,
				),
			]);
			const merged = mergeArchitectureBlueprints([subLeft, subRight]);
			await options.savePhase?.({
				phaseKey,
				phaseOrder: 2,
				status: "completed",
				artifact: merged,
			});
			return merged;
		}
	};

	const runSkeletonWithRecovery = () =>
		executeWithStructuredRecovery({
			phaseKey: "arch_blueprint",
			displayLabel: "architecture blueprint",
			schemaDescription: ARCH_BLUEPRINT_SCHEMA_DESC,
			signal: ctx.signal,
			recoveryCoordinator,
			dispatch: (correctionNote) => callBlueprint("skeleton", undefined, correctionNote),
			parse: (text) => parseBlueprintOrDirectPlan(text, "plan_architecture_blueprint", false),
			onRetryActivity: ({ category }) =>
				ctx.onActivity?.({
					kind: "retry",
					attempt: 1,
					maxAttempts: 2,
					message: `Architecture blueprint returned ${category}; requesting structured correction.`,
				}),
		});

	// For very large requirement records (>90 items), proactively partition into bounded <=50-item slices
	// so blueprint generation avoids an almost-certain initial truncation and preserves adaptive split budget.
	if (!preferDirect && baseItems.length > 90) {
		const chunkCount = Math.min(4, Math.ceil(baseItems.length / 50));
		const chunkSize = Math.ceil(baseItems.length / chunkCount);
		ctx.onActivity?.({
			kind: "plan",
			message: `Large specification (${baseItems.length} requirements); planning architecture blueprint across ${chunkCount} bounded groups.`,
		});
		const sliceBlueprints: ArchitectureBlueprint[] = [];
		for (let i = 0; i < chunkCount; i += 2) {
			const batch = [i, i + 1].filter((idx) => idx < chunkCount);
			const results = await Promise.all(
				batch.map((idx) => {
					const start = idx * chunkSize;
					const end = idx === chunkCount - 1 ? baseItems.length : Math.min(baseItems.length, start + chunkSize);
					return planBlueprintSlice(
						baseItems.slice(start, end),
						idx === 0 ? "core_backend_shared_p1" : `domain_slice_p${idx + 1}`,
						`arch_blueprint_p${idx + 1}`,
						`architecture blueprint (${idx + 1}/${chunkCount})`,
						1,
						idx === 0,
					);
				}),
			);
			sliceBlueprints.push(...results);
		}
		return {
			blueprint: mergeArchitectureBlueprints(sliceBlueprints),
		};
	}

	try {
		if (preferDirect) {
			try {
				return await executeWithStructuredRecovery({
					phaseKey: "arch_direct",
					displayLabel: "architecture plan",
					schemaDescription: ARCH_BLUEPRINT_SCHEMA_DESC,
					signal: ctx.signal,
					recoveryCoordinator,
					dispatch: (correctionNote) => callBlueprint("direct", undefined, correctionNote),
					parse: (text) => parseBlueprintOrDirectPlan(text, "plan_architecture", true),
					onRetryActivity: ({ category }) =>
						ctx.onActivity?.({
							kind: "retry",
							attempt: 1,
							maxAttempts: 2,
							message: `Architecture plan returned ${category}; requesting structured correction.`,
						}),
				});
			} catch (directErr) {
				const shouldDowngradeToSkeleton =
					(directErr instanceof AiGenerationError && directErr.reason === "truncated") ||
					(directErr instanceof StructuredOutputValidationError && directErr.oversized);
				if (!shouldDowngradeToSkeleton) throw directErr;
				await options.onSplit?.("arch_direct", ["arch_blueprint", "arch_domains"]);
				ctx.onActivity?.({
					kind: "plan",
					message: "Architecture response exceeded output space; switching to compact global blueprint and domain planning.",
				});
				return await runSkeletonWithRecovery();
			}
		}
		return await runSkeletonWithRecovery();
	} catch (error) {
		const shouldSplitBlueprint =
			(error instanceof AiGenerationError && error.reason === "truncated") ||
			(error instanceof StructuredOutputValidationError && error.oversized);
		if (!shouldSplitBlueprint || ctx.signal?.aborted) {
			throw error;
		}
		// Split requirement digest recursively with saved sub-checkpoints so oversized requirement lists never fail on a 2-way split.
		await options.onSplit?.("arch_blueprint", ["arch_blueprint_a", "arch_blueprint_b"]);
		ctx.onActivity?.({
			kind: "plan",
			message: "Global architecture blueprint exceeded output budget; splitting blueprint generation into bounded domain slices.",
		});

		const mid = Math.ceil(baseItems.length / 2);
		const [leftBpRes, rightBpRes] = await Promise.all([
			planBlueprintSlice(
				baseItems.slice(0, mid),
				"core_backend_shared",
				"arch_blueprint_a",
				"architecture blueprint (part A)",
				1,
				true,
			),
			planBlueprintSlice(
				baseItems.slice(mid),
				"ui_pages_workflows",
				"arch_blueprint_b",
				"architecture blueprint (part B)",
				1,
				false,
			),
		]);
		return {
			blueprint: mergeArchitectureBlueprints([leftBpRes, rightBpRes]),
		};
	}
}

export async function planArchitecture(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	options: PhasedStageOptions = {},
): Promise<ArchitecturePlan> {
	const savedRecoveryState = await options.loadPhase?.<PersistentRecoveryState>("recovery_state");
	const coordinator =
		options.recoveryCoordinator ??
		createRecoveryCoordinator(savedRecoveryState, async (state) => {
			await options.savePhase?.({
				phaseKey: "recovery_state",
				phaseOrder: 0,
				status: "completed",
				artifact: state,
			});
		});

	let blueprint = await options.loadPhase?.<ArchitectureBlueprint>("arch_blueprint");
	if (!blueprint) {
		await options.onProgress?.({
			currentItem: "Global architecture blueprint",
			requestLabel: "Designing global architecture blueprint and shared contracts",
			completedSteps: 0,
			totalSteps: 1,
		});
		const initial = await generateArchitectureBlueprint(apiKey, ctx, requirements, options, coordinator);
		if (initial.fullPlan) {
			const validated = validateArchitecturePlanConsistency(
				{
					...initial.fullPlan,
					moduleGroups: resolveArchitectureModuleGroupCycles(initial.fullPlan.moduleGroups, ctx.onActivity),
				},
				requirements,
				ctx.mode,
			);
			const detected =
				ctx.mode === "frontend" ? [] : analyzeBackendCapabilities(requirements, validated, ctx.prompt);
			return { ...validated, ...(detected.length ? { unsupportedCapabilities: detected } : {}) };
		}
		blueprint = initial.blueprint!;
		await options.savePhase?.({
			phaseKey: "arch_blueprint",
			phaseOrder: 2,
			status: "completed",
			artifact: blueprint,
		});
		ctx.onActivity?.({
			kind: "checkpoint",
			message: `Checkpoint saved: architecture blueprint (${blueprint.domains.length} domains)`,
		});
	}

	type ArchManifest = { domains: ArchitectureDomainSpec[] };
	let manifest = await options.loadPhase?.<ArchManifest>("arch_manifest");
	if (!manifest) {
		const archLayerRank: Record<string, number> = { shared: 0, ui: 1, pages: 2, entry: 3 };
		const sortedDomains = [...blueprint.domains]
			.map((d, idx) => ({ d: { ...d, depth: d.depth ?? 0 }, idx }))
			.sort((a, b) => (archLayerRank[a.d.layer] ?? 2) - (archLayerRank[b.d.layer] ?? 2) || a.idx - b.idx)
			.map((x) => x.d);
		manifest = {
			domains: sortedDomains,
		};
		await options.savePhase?.({
			phaseKey: "arch_manifest",
			phaseOrder: 2,
			status: "completed",
			artifact: manifest,
		});
	}

	const ARCH_WAVE_CONCURRENCY = 3;
	const detailByKey = new Map<string, ArchitectureDomainDetail>();
	let guard = 0;
	while (guard++ < 40) {
		if (ctx.signal?.aborted) {
			throw new AiGenerationError("Build cancelled.", "cancelled");
		}
		const pending: Array<{ domain: ArchitectureDomainSpec; index: number }> = [];
		for (let i = 0; i < manifest.domains.length; i++) {
			const domain = manifest.domains[i];
			if (detailByKey.has(domain.domainKey)) continue;
			const phaseKey = `arch_${domain.domainKey}`;
			const saved = await options.loadPhase?.<ArchitectureDomainDetail>(phaseKey);
			if (saved && findReservedTablesInDataModel(saved.dataModel).length === 0) {
				detailByKey.set(domain.domainKey, saved);
				ctx.onActivity?.({
					kind: "checkpoint",
					message: `Reused architecture checkpoint (${detailByKey.size}/${manifest.domains.length}): ${domain.domainKey}`,
				});
				await options.onProgress?.({
					currentItem: domain.title,
					requestLabel: `Reusing architecture group (${detailByKey.size}/${manifest.domains.length}): ${domain.domainKey}`,
					completedSteps: detailByKey.size,
					totalSteps: manifest.domains.length,
				});
				continue;
			}
			// Run shared API/schema domains one at a time before any UI/pages domains so backend tables and route auth rules never collide.
			if (pending.length > 0 && (pending[0].domain.layer === "shared" || domain.layer === "shared")) break;
			pending.push({ domain, index: i });
			const archWaveCap = detailByKey.size === 0 || domain.layer === "shared" ? 1 : ARCH_WAVE_CONCURRENCY;
			if (pending.length >= archWaveCap) break;
		}
		if (pending.length === 0) break;

		const completedBeforeWave = Array.from(detailByKey.values());
		const priorPlanned = {
			tables: [...new Set(completedBeforeWave.flatMap((d) => d.dataModel.map((t) => t.table.trim())))],
			routes: [
				...new Set(
					completedBeforeWave.flatMap((d) =>
						d.apiContracts.map((r) => `${r.method} ${r.path} [authRequired=${r.authRequired}]`),
					),
				),
			],
			targetPaths: [
				...new Set(completedBeforeWave.flatMap((d) => d.moduleGroups.flatMap((m) => m.targetPaths))),
			],
		};

		await options.onProgress?.({
			currentItem: pending.map((p) => p.domain.domainKey).join(", "),
			requestLabel:
				pending.length > 1
					? `Designing ${pending.length} architecture groups in parallel (${detailByKey.size}/${manifest.domains.length})`
					: `Designing architecture group ${pending[0].index + 1}/${manifest.domains.length}: ${pending[0].domain.domainKey}`,
			completedSteps: detailByKey.size,
			totalSteps: manifest.domains.length,
		});

		const results = await Promise.allSettled(
			pending.map(async ({ domain, index }) => {
				const phaseKey = `arch_${domain.domainKey}`;
				const detail = await planArchitectureDomainOnce(
					apiKey,
					ctx,
					requirements,
					blueprint,
					domain,
					index,
					manifest.domains.length,
					coordinator,
					priorPlanned,
				);
				await options.savePhase?.({
					phaseKey,
					phaseOrder: 2,
					status: "completed",
					artifact: detail,
				});
				detailByKey.set(domain.domainKey, detail);
				await options.onProgress?.({
					currentItem: domain.title,
					requestLabel: `Completed architecture group ${detailByKey.size}/${manifest.domains.length}: ${domain.title}`,
					completedSteps: detailByKey.size,
					totalSteps: manifest.domains.length,
				});
				ctx.onActivity?.({
					kind: "checkpoint",
					message: `Checkpoint saved: architecture group ${domain.domainKey} (${detail.moduleGroups.length} module group(s))`,
				});
				return detail;
			}),
		);

		let manifestUpdated = false;
		let fatalError: unknown = null;
		for (let r = 0; r < results.length; r++) {
			const res = results[r];
			if (res.status !== "rejected") continue;
			const error = res.reason;
			const domain = pending[r].domain;
			const phaseKey = `arch_${domain.domainKey}`;
			const canSplitDomain =
				(error instanceof AiGenerationError && error.reason === "truncated") ||
				(error instanceof StructuredOutputValidationError &&
					!ctx.signal?.aborted &&
					(error.oversized || domain.requirementIds.length >= 6 || domain.targetPaths.length >= 6));
			if (canSplitDomain && !ctx.signal?.aborted) {
				const pair = splitArchitectureDomain(domain);
				const targetIdx = manifest.domains.findIndex((d) => d.domainKey === domain.domainKey);
				if (pair && targetIdx !== -1) {
					await options.onSplit?.(domain.domainKey, [pair[0].domainKey, pair[1].domainKey]);
					manifest.domains.splice(targetIdx, 1, pair[0], pair[1]);
					manifestUpdated = true;
					await options.savePhase?.({ phaseKey, phaseOrder: 2, status: "split" });
					ctx.onActivity?.({
						kind: "plan",
						message: `Architecture group ${domain.domainKey} exceeded structured budget; split into ${pair[0].domainKey} and ${pair[1].domainKey}.`,
					});
					continue;
				}
			}
			if (!fatalError) fatalError = error;
		}
		if (manifestUpdated) {
			await options.savePhase?.({
				phaseKey: "arch_manifest",
				phaseOrder: 2,
				status: "completed",
				artifact: manifest,
			});
		}
		if (fatalError) {
			throw fatalError;
		}
	}

	const collectedDetails: ArchitectureDomainDetail[] = manifest.domains.map((d) => {
		const detail = detailByKey.get(d.domainKey);
		if (!detail) {
			throw new AiGenerationError(`Missing planned architecture domain (${d.domainKey}). Try again.`, "invalid_output");
		}
		return detail;
	});

	const mergedPlan = validateArchitecturePlanConsistency(
		{
			summary: blueprint.summary,
			designTokens: blueprint.designTokens,
			dataModel: collectedDetails.flatMap((d) => d.dataModel),
			apiContracts: collectedDetails.flatMap((d) => d.apiContracts),
			authAndSecurity: blueprint.authAndSecurity,
			sharedTypes: blueprint.sharedTypes,
			moduleGroups: resolveArchitectureModuleGroupCycles(
				collectedDetails.flatMap((d) => d.moduleGroups),
				ctx.onActivity,
			),
			integrationRules: blueprint.integrationRules,
			unsupportedCapabilities:
				ctx.mode === "frontend"
					? []
					: analyzeBackendCapabilities(
							requirements,
							{
								unsupportedCapabilities: [
									...blueprint.unsupportedCapabilities,
									...collectedDetails.flatMap((d) => d.unsupportedCapabilities ?? []),
								],
							},
							ctx.prompt,
						),
		},
		requirements,
		ctx.mode,
	);
	ctx.onActivity?.({
		kind: "validate",
		message: `Validated architecture across ${collectedDetails.length} domain(s): ${mergedPlan.dataModel.length} table(s), ${mergedPlan.apiContracts.length} API contract(s), ${mergedPlan.moduleGroups.length} module group(s).`,
	});
	return mergedPlan;
}

export type BackendPlanGroupSpec = {
	groupKey: string;
	kind: "combined" | "migrations" | "routes" | "entry";
	title: string;
	tables: ArchitecturePlan["dataModel"];
	routes: ArchitecturePlan["apiContracts"];
	depth: number;
};

type BackendManifest = {
	groups: BackendPlanGroupSpec[];
	nextMigrationNumber: number;
	unsupportedCapabilities: UnsupportedCapability[];
};

function nextMigrationNumberFromPaths(existingPaths: string[]): number {
	let maxNum = 2;
	for (const p of existingPaths) {
		const m = /^migrations\/(\d{4})_/.exec(p);
		if (m) {
			const parsed = Number.parseInt(m[1], 10);
			if (Number.isFinite(parsed)) maxNum = Math.max(maxNum, parsed);
		}
	}
	return maxNum + 1;
}

export function buildInitialBackendGroups(
	architecture: ArchitecturePlan,
	ctx: PlannerCallContext,
	complexity: GenerationComplexity = "complex",
): BackendPlanGroupSpec[] {
	const tables = architecture.dataModel;
	const routes = architecture.apiContracts;
	const isSimpleBackend =
		tables.length <= 3 && routes.length <= 6 && (complexity !== "complex" || (tables.length <= 2 && routes.length <= 3));

	if (isSimpleBackend) {
		return [
			{
				groupKey: "core",
				kind: "combined",
				title: "Migrations and API routes",
				tables,
				routes,
				depth: 0,
			},
		];
	}

	const groups: BackendPlanGroupSpec[] = [
		{
			groupKey: "db_migrations",
			kind: "migrations",
			title: "Database schemas and migrations",
			tables,
			routes: [],
			depth: 0,
		},
	];

	const routeBatchCount = Math.max(
		1,
		Math.ceil(tables.length / MAX_TABLES_PER_BACKEND_GROUP),
		Math.ceil(routes.length / MAX_ROUTES_PER_BACKEND_GROUP),
	);
	const tablesPerBatch = Math.ceil(tables.length / routeBatchCount) || 1;
	const routesPerBatch = Math.ceil(routes.length / routeBatchCount) || 1;
	for (let i = 0; i < routeBatchCount; i++) {
		const batchTables = tables.slice(i * tablesPerBatch, (i + 1) * tablesPerBatch);
		const batchRoutes = routes.slice(i * routesPerBatch, (i + 1) * routesPerBatch);
		if (batchTables.length === 0 && batchRoutes.length === 0 && routeBatchCount > 1) continue;
		groups.push({
			groupKey: routeBatchCount === 1 ? "routes_main" : `routes_g${i}`,
			kind: "routes",
			title: routeBatchCount === 1 ? "API routes and validation" : `API route group ${i + 1}`,
			tables: batchTables,
			routes: batchRoutes,
			depth: 0,
		});
	}

	if (routeBatchCount > 1 || ctx.templateId !== "hono-api") {
		groups.push({
			groupKey: "routes_entry",
			kind: "entry",
			title: "Backend router wiring & shared auth guards",
			tables: [],
			routes,
			depth: 0,
		});
	}

	return groups;
}

export function splitBackendGroup(group: BackendPlanGroupSpec): [BackendPlanGroupSpec, BackendPlanGroupSpec] | null {
	if (group.kind === "entry" || group.depth >= MAX_BACKEND_SPLIT_DEPTH) return null;
	if (group.kind === "combined") {
		return [
			{
				groupKey: "db_migrations",
				kind: "migrations",
				title: "Database schemas and migrations",
				tables: group.tables,
				routes: [],
				depth: group.depth + 1,
			},
			{
				groupKey: "routes_main",
				kind: "routes",
				title: "API routes and validation",
				tables: group.tables,
				routes: group.routes,
				depth: group.depth + 1,
			},
		];
	}
	if (group.routes.length >= 2 || group.tables.length >= 2) {
		const tMid = Math.ceil(group.tables.length / 2);
		const rMid = Math.ceil(group.routes.length / 2);
		return [
			{
				...group,
				groupKey: `${group.groupKey}_a`,
				title: `${group.title} (Part A)`,
				tables: group.tables.slice(0, tMid),
				routes: group.routes.slice(0, rMid),
				depth: group.depth + 1,
			},
			{
				...group,
				groupKey: `${group.groupKey}_b`,
				title: `${group.title} (Part B)`,
				tables: group.tables.slice(tMid),
				routes: group.routes.slice(rMid),
				depth: group.depth + 1,
			},
		];
	}
	return null;
}

const PHASE_FILES_SCHEMA_DESC =
	'{"files": [{"path": string, "action": "create"|"edit"|"delete", "purpose": string, "interface": string, "imports": string[]}]}';

async function planBackendGroupOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
	group: BackendPlanGroupSpec,
	manifest: BackendManifest,
	priorBackendFiles: z.infer<typeof detailedPlannedFileSchema>[],
	recoveryCoordinator?: RecoveryBudgetCoordinator,
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	const existingBackend = ctx.existingPaths.filter(
		(p) => p.startsWith("migrations/") || p.startsWith("src/server/") || p === "src/index.ts",
	);
	const migrationFiles = priorBackendFiles.filter((f) => f.path.startsWith("migrations/"));
	const routeModules = priorBackendFiles.filter((f) => f.path.startsWith("src/server/") && f.path !== "src/server/routes.ts");

	const routeGroupCount = Math.max(1, manifest.groups.filter((g) => g.kind === "routes").length);
	const perRouteGroupMaxFiles =
		routeGroupCount <= 1
			? Math.min(3, MAX_FILES_PER_PLAN_PHASE)
			: routeGroupCount === 2
				? 2
				: 1;

	const isFullstackWorker =
		ctx.mode !== "frontend" &&
		(ctx.protectedPaths.includes("src/worker.ts") || ctx.existingPaths.includes("src/server/routes.ts"));
	const dialect: DatabaseDialect =
		ctx.databaseDialect ?? (ctx.templateId === "fullstack-postgres" ? "hyperdrive-postgres" : "d1");
	const isPostgres = dialect === "hyperdrive-postgres";
	const roleRule =
		group.kind === "migrations"
			? isPostgres
				? "Plan AT MOST 2 PostgreSQL migration files total (0003_*_schema.sql for tables/indexes/FKs and 0004_*_seed.sql for ALL seed rows—NEVER create a third 0005 seed file). Define at most ONE PRIMARY KEY per table (INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, SERIAL PRIMARY KEY, TEXT PRIMARY KEY NOT NULL, or composite PRIMARY KEY (a, b) for junction tables), use native PostgreSQL types (TEXT, INTEGER, BIGINT, DOUBLE PRECISION, NUMERIC, BOOLEAN, TIMESTAMPTZ, JSONB, UUID — never SQLite AUTOINCREMENT or MySQL AUTO_INCREMENT), include DEFAULT on ALTER TABLE ADD COLUMN NOT NULL, use INSERT INTO ... ON CONFLICT DO NOTHING/UPDATE for idempotent seeds (never SQLite INSERT OR IGNORE), avoid SQL keyword table names (orders instead of order), and include indexes, foreign keys, and COMPLETE seed rows matching EVERY requested entity count/category from the prompt (e.g. all 20-25 issues across ALL 3 teams, 4 members, 3 projects, comments, sub-issues, cycles, labels—NEVER abbreviate to 4-5 rows!) whose literal types & CHECK constraints strictly match the schema."
				: "Plan AT MOST 2 SQLite/D1 migration files total (0003_*_schema.sql for tables/indexes/FKs and 0004_*_seed.sql for ALL seed rows—NEVER create a third 0005 seed file). Define at most ONE PRIMARY KEY per table (INTEGER PRIMARY KEY AUTOINCREMENT, TEXT PRIMARY KEY NOT NULL, or composite PRIMARY KEY (a, b) for junction tables), use pure SQLite types (TEXT, INTEGER, REAL, BLOB — never SERIAL/AUTO_INCREMENT/ENUM), include DEFAULT on ALTER TABLE ADD COLUMN NOT NULL, avoid SQL keyword table names (orders instead of order), and include indexes, foreign keys, and COMPLETE seed rows matching EVERY requested entity count/category from the prompt (e.g. all 20-25 issues across ALL 3 teams, 4 members, 3 projects, comments, sub-issues, cycles, labels—NEVER abbreviate to 4-5 rows!) whose literal types & CHECK constraints strictly match the schema (use integers 0..4 for INTEGER priority columns, never strings like 'high')."
			: group.kind === "routes"
				? isPostgres
					? `Plan ONLY modular server route/validation files under src/server/ (e.g. src/server/${group.groupKey.replace(/^routes_/, "")}_routes.ts or src/server/<domain>.ts${routeGroupCount > 1 ? "; keep file paths unique to this group and co-locate validation helpers inside your domain file so parallel route groups never collide" : " or src/server/validators.ts"}). Group cohesive domain endpoints into 1-${perRouteGroupMaxFiles} focused files (at most ${perRouteGroupMaxFiles} files in this group so backend stays concise across ${routeGroupCount} route group(s) and leaves file budget for frontend modules). Keep imports strictly acyclic (put shared types/helpers in leaf modules; NEVER create mutual imports between route modules). Enforce zod validation, requireUser, Cloud Pro PostgreSQL via { pgQuery, pgOne, pgExec, pgTx } from ./pg using positional $1, $2 parameters (NEVER use c.env.DB.prepare, .bind(), or '?' placeholders!), and idempotent auto-provisioning/linking of default workspace/member rows for newly registered users in scope helpers (since protected src/server/auth.ts never inserts into app tables on signup).`
					: `Plan ONLY modular server route/validation files under src/server/ (e.g. src/server/${group.groupKey.replace(/^routes_/, "")}_routes.ts or src/server/<domain>.ts${routeGroupCount > 1 ? "; keep file paths unique to this group and co-locate validation helpers inside your domain file so parallel route groups never collide" : " or src/server/validators.ts"}). Group cohesive domain endpoints into 1-${perRouteGroupMaxFiles} focused files (at most ${perRouteGroupMaxFiles} files in this group so backend stays concise across ${routeGroupCount} route group(s) and leaves file budget for frontend modules). Keep imports strictly acyclic (put shared types/helpers in leaf modules; NEVER create mutual imports between route modules). Enforce zod validation, requireUser, D1 .bind() parameters, and idempotent auto-provisioning/linking of default workspace/member rows for newly registered users in scope helpers (since protected src/server/auth.ts never inserts into app tables on signup).`
				: group.kind === "entry"
					? isFullstackWorker
						? `Plan ONLY ONE entry file: src/server/routes.ts exporting registerAppRoutes(app). Do NOT create src/index.ts (src/worker.ts already imports ./server/routes). Do NOT repeat any sub-router files listed in routeModules (import and mount every module from routeModules inside registerAppRoutes(app) via imports[]). IMPORTANT: protected src/worker.ts has NO global session middleware before registerAppRoutes(app) — NEVER add app.use('/api/*', ...) in src/server/routes.ts checking c.get('user') before requireUser runs (attach requireUser from ./auth on protected routes/routers instead). Keep interface concise (<= 500 chars: registerAppRoutes signature and mounted base paths only).`
						: `Plan ONLY ONE entry file (src/server/routes.ts or src/index.ts for API-only). Do NOT repeat any sub-router files listed in routeModules (import them in imports[] instead). Keep interface concise (<= 500 chars: registerAppRoutes signature and mounted base paths only).`
					: isFullstackWorker
						? "Plan ONLY backend files (new migrations/NNNN_*.sql and src/server/*). Do NOT create src/index.ts. Keep imports strictly acyclic."
						: "Plan ONLY backend files (new migrations/NNNN_*.sql, src/server/*, or src/index.ts for API-only). Keep imports strictly acyclic.";

	const system = [
		"You are Hambuilder's backend architect.",
		roleRule,
		`Existing backend files: ${existingBackend.join(", ") || "none"}.`,
		`Protected files (never touch): ${ctx.protectedPaths.join(", ") || "none"}.`,
		`Reserved tables (never expose via generic CRUD): ${RESERVED_TABLE_NAMES.join(", ")}.`,
		"Never edit existing migrations; start new migrations at number " +
			String(manifest.nextMigrationNumber + migrationFiles.length).padStart(4, "0") +
			".",
		manifest.unsupportedCapabilities.length
			? `Unsupported capabilities (do NOT fake them): ${manifest.unsupportedCapabilities.map((c) => `${c.capability}: ${c.workaround ?? c.reason}`).join("; ")}`
			: "",
		group.kind === "entry"
			? "Return ONLY 1 file entry in files[]."
			: group.kind === "routes"
				? `Return at most ${perRouteGroupMaxFiles} backend files.`
				: `Return at most ${MAX_FILES_PER_PLAN_PHASE} backend files.`,
		`Respond ONLY with valid JSON: ${PHASE_FILES_SCHEMA_DESC}.`,
	]
		.filter(Boolean)
		.join("\n");

	const compactRouteIndex =
		group.kind === "entry" && group.routes.length > 0
			? group.routes.map((r) => `${r.method} ${r.path}`).slice(0, 60)
			: [];
	const baseUserParts = [
		`Group: ${group.groupKey} (${group.kind})`,
		group.kind === "entry"
			? ""
			: `Shared types:\n${JSON.stringify(architecture.sharedTypes)}`,
		`Auth & security:\n${JSON.stringify(architecture.authAndSecurity)}`,
		group.tables.length ? `Assigned data model:\n${JSON.stringify(group.tables)}` : "",
		group.kind === "entry"
			? compactRouteIndex.length > 0 && routeModules.length === 0
				? `Routes to mount:\n${JSON.stringify(compactRouteIndex)}`
				: ""
			: group.routes.length
				? `Assigned API contracts:\n${JSON.stringify(group.routes)}`
				: "",
		migrationFiles.length && group.kind !== "entry"
			? `Finalized migration files:\n${migrationFiles.map((f) => `- ${f.path}: ${f.interface || f.purpose}`).join("\n")}`
			: "",
		routeModules.length
			? `Planned backend sub-modules (import and mount these — do NOT recreate them in files[]):\n${routeModules.map((f) => `- ${f.path}: ${f.interface || f.purpose}`).join("\n")}`
			: "",
		group.kind === "migrations" || group.kind === "combined"
			? `Entities & seed/dataset requirements (preserve exact counts/teams/categories requested):\n${JSON.stringify({
					dataEntities: requirements.dataEntities ?? [],
					seedAndFeatureRequirements: (requirements.features ?? requirements.mustPreserveRequirements ?? []).slice(0, 20),
					constraints: (requirements.globalConstraints ?? requirements.constraints ?? []).slice(0, 20),
				})}`
			: group.kind === "entry"
				? ""
				: `Requirements & security constraints:\n${JSON.stringify(
						(requirements.globalConstraints ?? requirements.constraints).slice(0, 30),
					)}`,
	].filter(Boolean);

	const stageKey = group.kind === "combined" ? "plan_backend" : `plan_backend:${group.groupKey}`;
	return executeWithStructuredRecovery({
		phaseKey: `backend:${group.groupKey}`,
		displayLabel: `backend plan (${group.groupKey})`,
		schemaDescription: PHASE_FILES_SCHEMA_DESC,
		signal: ctx.signal,
		recoveryCoordinator,
		allowRetryOnOversized: group.kind === "entry",
		dispatch: (correctionNote) => {
			const user = [...baseUserParts, correctionNote ?? ""].filter(Boolean).join("\n\n");
			return callModel(apiKey, {
				model: PLANNER_MODEL,
				effort: "low",
				label: stageKey,
				system,
				user,
				maxTokens: PHASE_PLAN_MAX_TOKENS,
				timeoutMs: PLAN_TIMEOUT_MS,
				signal: ctx.signal,
				beforeCall: ctx.beforeCall,
				onUsage: ctx.onUsage,
				onRetryAttempt: ctx.onRetryAttempt,
				reserveCall: ctx.reserveCall,
				initialIsRetry: Boolean(correctionNote),
				onRetry: (info) =>
					ctx.onActivity?.({
						kind: "retry",
						attempt: info.attempt,
						maxAttempts: info.maxAttempts,
						message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying backend group ${group.groupKey} (${info.attempt}/${info.maxAttempts - 1}).`,
					}),
			});
		},
		parse: (text) =>
			parseStructuredJsonObject({
				text,
				stageKey,
				displayLabel: `backend plan (${group.groupKey})`,
				schema: phaseFilePlanSchema,
				oversizedCheck: (raw) => Array.isArray(raw.files) && raw.files.length > MAX_FILES_PER_PLAN_PHASE,
			}).files,
		onRetryActivity: ({ category }) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: 1,
				maxAttempts: 2,
				message: `Backend plan ${group.groupKey} returned ${category}; requesting structured correction.`,
			}),
	});
}

function validateAndOrderBackendFiles(
	planned: z.infer<typeof detailedPlannedFileSchema>[],
	existingPaths: string[],
	protectedPaths: string[],
	nextMigrationNumber: number,
): z.infer<typeof detailedPlannedFileSchema>[] {
	const protectedSet = new Set(protectedPaths);
	const existingSet = new Set(existingPaths);
	const deduped = new Map<string, z.infer<typeof detailedPlannedFileSchema>>();
	let migSeq = nextMigrationNumber;

	for (const raw of planned) {
		let safePath = assertSafeProjectFilePath(raw.path);
		if (protectedSet.has(safePath)) continue;
		// Existing migrations are immutable: never edit or delete/remove them.
		if (safePath.startsWith("migrations/") && existingSet.has(safePath) && (raw.action === "edit" || raw.action === "delete")) {
			continue;
		}

		if (safePath.startsWith("migrations/") && raw.action === "create") {
			// Flatten nested migration subdirectories and guarantee unique sequential migration numbering across split groups.
			const baseName = safePath.split("/").pop() || "migration.sql";
			const suffix = baseName.replace(/^\d+_/, "") || "schema.sql";
			safePath = `migrations/${String(migSeq++).padStart(4, "0")}_${suffix}`;
		}

		const prev = deduped.get(safePath);
		if (prev) {
			deduped.set(safePath, {
				...prev,
				purpose: prev.purpose || raw.purpose,
				interface: prev.interface.length >= raw.interface.length ? prev.interface : raw.interface,
				imports: [...new Set([...prev.imports, ...raw.imports])],
			});
		} else {
			deduped.set(safePath, { ...raw, path: safePath });
		}
	}

	const result = [...deduped.values()];
	const known = new Set([...existingPaths, ...result.map((f) => f.path)]);
	const cycle = detectPlannedFileCycles(result, known);
	if (cycle) {
		throw new AiGenerationError(`Backend plan contains circular module dependencies: ${cycle.join(" -> ")}.`, "validation_failed");
	}
	return result;
}

// Breaks circular file-plan dependencies using bounded AI calls on only the cycle participants before validation fails.
export async function resolvePlannedFileCycles(input: {
	apiKey: string;
	ctx: PlannerCallContext;
	planned: z.infer<typeof detailedPlannedFileSchema>[];
	stagePrefix: "backend" | "files";
	recoveryCoordinator?: RecoveryBudgetCoordinator;
	sharedTypesJson?: string;
	maxPasses?: number;
}): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	const protectedSet = new Set(input.ctx.protectedPaths);
	const existingSet = new Set(input.ctx.existingPaths);
	let current = input.planned.map((f) => ({ ...f, imports: [...f.imports] }));
	const maxPasses = input.maxPasses ?? 2;

	for (let pass = 1; pass <= maxPasses; pass++) {
		const known = new Set([...input.ctx.existingPaths, ...current.filter((f) => f.action !== "delete").map((f) => f.path)]);
		const cycle = detectPlannedFileCycles(current, known);
		if (!cycle) return current;

		const cyclePaths = new Set(cycle);
		const involved = current.filter((f) => f.action !== "delete" && cyclePaths.has(f.path));
		if (involved.length < 2) return current;

		input.ctx.onActivity?.({
			kind: "repair",
			message: `Breaking circular module dependencies (${cycle.join(" -> ")})`,
		});

		const stageKey = `${input.stagePrefix}_cycle_repair_${pass}`;
		const system = [
			"You are resolving a circular module import in a planned TypeScript application.",
			"Make module dependencies strictly acyclic (a DAG): remove mutual imports by making the dependency one-way or moving shared helpers/types into a leaf module (or an existing shared types module).",
			`Protected files (never plan): ${input.ctx.protectedPaths.join(", ") || "none"}.`,
			`Existing files: ${input.ctx.existingPaths.join(", ") || "none"}.`,
			"Return ONLY the updated cyclic file entries (and at most 1 new leaf helper module if needed) in files[]. Never introduce new cycles.",
			`Respond ONLY with valid JSON: ${PHASE_FILES_SCHEMA_DESC}.`,
		].join("\n");

		const baseUser = [
			`Detected cycle: ${cycle.join(" -> ")}`,
			input.sharedTypesJson ? `Shared types:\n${input.sharedTypesJson}` : "",
			`Files in cycle:\n${JSON.stringify(involved)}`,
		]
			.filter(Boolean)
			.join("\n\n");

		const repaired = await executeWithStructuredRecovery({
			phaseKey: `${input.stagePrefix}:cycle_repair_${pass}`,
			displayLabel: "circular dependency repair",
			schemaDescription: PHASE_FILES_SCHEMA_DESC,
			signal: input.ctx.signal,
			recoveryCoordinator: input.recoveryCoordinator,
			dispatch: (correctionNote) =>
				callModel(input.apiKey, {
					model: PLANNER_MODEL,
					effort: "low",
					label: stageKey,
					system,
					user: correctionNote ? `${baseUser}\n\n${correctionNote}` : baseUser,
					maxTokens: PHASE_PLAN_MAX_TOKENS,
					timeoutMs: PLAN_TIMEOUT_MS,
					signal: input.ctx.signal,
					beforeCall: input.ctx.beforeCall,
					onUsage: input.ctx.onUsage,
					onRetryAttempt: input.ctx.onRetryAttempt,
					reserveCall: input.ctx.reserveCall,
					initialIsRetry: Boolean(correctionNote),
				}),
			parse: (text) =>
				parseStructuredJsonObject({
					text,
					stageKey,
					displayLabel: "circular dependency repair",
					schema: phaseFilePlanSchema,
				}).files,
			onRetryActivity: ({ category }) =>
				input.ctx.onActivity?.({
					kind: "retry",
					attempt: 1,
					maxAttempts: 2,
					message: `Circular dependency repair returned ${category}; requesting structured correction.`,
				}),
		});

		const updatedByPath = new Map<string, z.infer<typeof detailedPlannedFileSchema>>();
		for (const item of repaired) {
			const safePath = assertSafeProjectFilePath(item.path);
			if (protectedSet.has(safePath)) continue;
			if (safePath.startsWith("migrations/") && existingSet.has(safePath) && (item.action === "edit" || item.action === "delete")) {
				continue;
			}
			updatedByPath.set(safePath, { ...item, path: safePath });
		}

		current = current.map((f) => updatedByPath.get(f.path) ?? f);
		for (const [safePath, entry] of updatedByPath) {
			if (!current.some((f) => f.path === safePath)) {
				current.push(entry);
			}
		}
	}

	return current;
}

export async function planBackendFiles(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
	options: PhasedStageOptions = {},
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	const savedRecoveryState = await options.loadPhase?.<PersistentRecoveryState>("recovery_state");
	const coordinator =
		options.recoveryCoordinator ??
		createRecoveryCoordinator(savedRecoveryState, async (state) => {
			await options.savePhase?.({
				phaseKey: "recovery_state",
				phaseOrder: 0,
				status: "completed",
				artifact: state,
			});
		});

	let manifest = await options.loadPhase?.<BackendManifest>("backend_manifest");
	if (!manifest) {
		const unsupportedCapabilities = analyzeBackendCapabilities(requirements, architecture, ctx.prompt);
		if (unsupportedCapabilities.length > 0) {
			ctx.onActivity?.({
				kind: "validate",
				message: `Unsupported backend capabilities detected (${unsupportedCapabilities.map((c) => c.capability).join(", ")}); guarding against fabricated implementations.`,
			});
		}
		manifest = {
			groups: buildInitialBackendGroups(architecture, ctx, options.complexity),
			nextMigrationNumber: nextMigrationNumberFromPaths(ctx.existingPaths),
			unsupportedCapabilities,
		};
		await options.savePhase?.({
			phaseKey: "backend_manifest",
			phaseOrder: 3,
			status: "completed",
			artifact: manifest,
		});
	}

	const BACKEND_WAVE_CONCURRENCY = 3;
	const backendByKey = new Map<string, z.infer<typeof detailedPlannedFileSchema>[]>();
	let guard = 0;
	while (guard++ < 40) {
		if (ctx.signal?.aborted) {
			throw new AiGenerationError("Build cancelled.", "cancelled");
		}
		for (const group of manifest.groups) {
			if (backendByKey.has(group.groupKey)) continue;
			const phaseKey = `backend_${group.groupKey}`;
			const saved = await options.loadPhase?.<z.infer<typeof detailedPlannedFileSchema>[]>(phaseKey);
			if (saved) {
				backendByKey.set(group.groupKey, saved);
				ctx.onActivity?.({
					kind: "checkpoint",
					message: `Reused backend checkpoint: ${group.title} (${backendByKey.size}/${manifest.groups.length})`,
				});
				await options.onProgress?.({
					currentItem: group.title,
					requestLabel: `Reusing backend group (${backendByKey.size}/${manifest.groups.length}): ${group.title}`,
					completedSteps: backendByKey.size,
					totalSteps: manifest.groups.length,
				});
			}
		}

		const uncached = manifest.groups
			.map((group, index) => ({ group, index }))
			.filter(({ group }) => !backendByKey.has(group.groupKey));
		if (uncached.length === 0) break;

		const hasPreRoute = uncached.some(({ group }) => group.kind === "migrations" || group.kind === "combined");
		const wave = hasPreRoute
			? uncached.filter(({ group }) => group.kind === "migrations" || group.kind === "combined").slice(0, 1)
			: uncached.some(({ group }) => group.kind === "routes")
				? uncached.filter(({ group }) => group.kind === "routes").slice(0, BACKEND_WAVE_CONCURRENCY)
				: uncached.filter(({ group }) => group.kind === "entry").slice(0, 1);

		const priorSnapshot = manifest.groups
			.filter((g) => backendByKey.has(g.groupKey))
			.flatMap((g) => backendByKey.get(g.groupKey)!);

		await options.onProgress?.({
			currentItem: wave.map((w) => w.group.title).join(", "),
			requestLabel:
				wave.length > 1
					? `Planning ${wave.length} backend route groups in parallel (${backendByKey.size}/${manifest.groups.length})`
					: manifest.groups.length > 1
						? `Planning backend group ${wave[0].index + 1}/${manifest.groups.length}: ${wave[0].group.title}`
						: "Designing backend and database structure",
			completedSteps: backendByKey.size,
			totalSteps: manifest.groups.length,
		});

		const results = await Promise.allSettled(
			wave.map(async ({ group }) => {
				const phaseKey = `backend_${group.groupKey}`;
				const planned = await planBackendGroupOnce(
					apiKey,
					ctx,
					requirements,
					architecture,
					group,
					manifest,
					priorSnapshot,
					coordinator,
				);
				await options.savePhase?.({
					phaseKey,
					phaseOrder: 3,
					status: "completed",
					artifact: planned,
				});
				backendByKey.set(group.groupKey, planned);
				await options.onProgress?.({
					currentItem: group.title,
					requestLabel:
						manifest.groups.length > 1
							? `Completed backend group ${backendByKey.size}/${manifest.groups.length}: ${group.title}`
							: "Planned backend routes and migrations",
					completedSteps: backendByKey.size,
					totalSteps: manifest.groups.length,
				});
				if (manifest.groups.length > 1) {
					ctx.onActivity?.({
						kind: "checkpoint",
						message: `Checkpoint saved: backend group ${group.groupKey} (${planned.length} file(s))`,
					});
				}
				return planned;
			}),
		);

		let manifestUpdated = false;
		let fatalError: unknown = null;
		for (let r = 0; r < results.length; r++) {
			const res = results[r];
			if (res.status !== "rejected") continue;
			const error = res.reason;
			const group = wave[r].group;
			const phaseKey = `backend_${group.groupKey}`;
			const canSplitGroup =
				(error instanceof AiGenerationError && error.reason === "truncated") ||
				(error instanceof StructuredOutputValidationError &&
					!ctx.signal?.aborted &&
					(error.oversized || group.routes.length >= 4 || group.tables.length >= 3 || group.kind === "combined"));
			if (canSplitGroup && !ctx.signal?.aborted) {
				const pair = splitBackendGroup(group);
				const targetIdx = manifest.groups.findIndex((g) => g.groupKey === group.groupKey);
				if (pair && targetIdx !== -1) {
					await options.onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
					manifest.groups.splice(targetIdx, 1, pair[0], pair[1]);
					manifestUpdated = true;
					await options.savePhase?.({ phaseKey, phaseOrder: 3, status: "split" });
					ctx.onActivity?.({
						kind: "plan",
						message: `Backend group ${group.groupKey} exceeded structured budget; split into ${pair[0].groupKey} and ${pair[1].groupKey}.`,
					});
					continue;
				}
			}
			if (!fatalError) fatalError = error;
		}
		if (manifestUpdated) {
			await options.savePhase?.({
				phaseKey: "backend_manifest",
				phaseOrder: 3,
				status: "completed",
				artifact: manifest,
			});
		}
		if (fatalError) {
			throw fatalError;
		}
	}

	const allFiles: z.infer<typeof detailedPlannedFileSchema>[] = manifest.groups.flatMap(
		(g) => backendByKey.get(g.groupKey) ?? [],
	);

	const resolvedFiles = await resolvePlannedFileCycles({
		apiKey,
		ctx,
		planned: allFiles,
		stagePrefix: "backend",
		recoveryCoordinator: coordinator,
		sharedTypesJson: JSON.stringify(architecture.sharedTypes),
	});
	return validateAndOrderBackendFiles(resolvedFiles, ctx.existingPaths, ctx.protectedPaths, manifest.nextMigrationNumber);
}

async function planFileGroupOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
	backendFiles: z.infer<typeof detailedPlannedFileSchema>[],
	group: ModuleGroup,
	recoveryCoordinator?: RecoveryBudgetCoordinator,
	fileBudget?: {
		remainingFiles: number;
		remainingGroups: number;
		priorFiles?: Array<{ path: string; interface?: string; purpose?: string }>;
	},
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	const remainingFiles = Math.max(1, fileBudget?.remainingFiles ?? MAX_FILES_PER_BUILD - backendFiles.length);
	const remainingGroups = Math.max(1, fileBudget?.remainingGroups ?? 1);
	const perGroupMax =
		fileBudget && remainingGroups > 1
			? Math.max(1, Math.min(MAX_FILES_PER_PLAN_PHASE, Math.ceil(remainingFiles / remainingGroups)))
			: Math.min(MAX_FILES_PER_PLAN_PHASE, remainingFiles);
	// Keep system + cachedContext byte-identical across all file-planning groups to maximize cache read hits.
	const system = [
		"You are Hambuilder's frontend & shared-module planner. Plan detailed file specs ONLY for the requested module group.",
		`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
		`Existing project files: ${ctx.existingPaths.join(", ") || "none"}.`,
		`Protected files (never plan): ${ctx.protectedPaths.join(", ") || "none"}.`,
		"Plan cohesive feature modules cleanly respecting the remaining file budget given in the user prompt. Put ALL shared types in ONE file ('src/types/api.ts')—NEVER create separate src/types/payments.ts, customers.ts, webhooks.ts, domain.ts, or workspace.ts files! Consolidate each complete screen/tab (table + drawer + add modal OR KPIs + Recharts + table OR List + Board + Filter) into 1–2 cohesive files rather than 3–4 sub-files so ALL requested screens (e.g. Stripe Payments/Balances/Customers/Products/Billing/Developers/Webhooks OR Linear List/Board/IssueDetail/Inbox/Projects/Teams/Views) get dedicated files and 'src/Home.tsx' stays thin (<240 lines). Place all frontend code strictly under src/components/, src/pages/, src/hooks/, src/state/, src/types/, src/lib/, and src/Home.tsx (or src/App.tsx)—NEVER emit src/server/, migrations/, src/client/, src/ui/, or src/shared/ paths here! NEVER create a duplicate file or competing version of any path or role already listed in prior planned files (never create AppSidebar alongside Sidebar, two AppShell files, AppHeader alongside Header, CommandMenu alongside CommandPalette, Icons alongside Icon, or useKeyboardShortcuts alongside useShortcuts)—import and reuse existing/prior paths directly. Keep each file purpose concise (<= 140 chars), module imports strictly acyclic, and exact exports/props in interface with project-relative imports in imports.",
		...generationRules(
			ctx.mode,
			ctx.prompt,
			ctx.databaseDialect ?? (ctx.templateId === "fullstack-postgres" ? "hyperdrive-postgres" : "d1"),
		),
		`Respond ONLY with valid JSON: ${PHASE_FILES_SCHEMA_DESC}.`,
	]
		.filter(Boolean)
		.join("\n");

	const groupReqSet = new Set(group.requirementIds ?? []);
	const scopedRequirements =
		groupReqSet.size > 0 && requirements.requirementItems?.length
			? requirements.requirementItems
					.filter(
						(r) =>
							groupReqSet.has(r.id) ||
							r.category === "security" ||
							r.category === "business" ||
							r.category === "constraint",
					)
					.map((r) => `- [${r.id}] (${r.category}) ${r.text}`)
			: requirements.mustPreserveRequirements.map((r) => `- ${r}`);
	const globalConstraintsList = (requirements.globalConstraints ?? requirements.constraints).map((c) => `- ${c}`);
	const isContractHeavy = architecture.apiContracts.length > 10;
	const groupKeywords = `${group.groupKey} ${group.description} ${group.targetPaths.join(" ")}`
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((w) => w.length >= 3);
	const formattedContracts = (() => {
		if (!isContractHeavy || group.layer === "entry") {
			return `API contracts: ${JSON.stringify(architecture.apiContracts)}`;
		}
		const matching: ArchitecturePlan["apiContracts"] = [];
		const compactIndex: string[] = [];
		for (const c of architecture.apiContracts) {
			const hay = `${c.path} ${c.summary}`.toLowerCase();
			if (matching.length < 16 && groupKeywords.some((kw) => hay.includes(kw))) {
				matching.push(c);
			} else {
				compactIndex.push(`${c.method} ${c.path} (auth:${c.authRequired})`);
			}
		}
		return [
			matching.length ? `Relevant API contracts:\n${JSON.stringify(matching)}` : "",
			compactIndex.length ? `Other API endpoints:\n${compactIndex.join("\n")}` : "",
		]
			.filter(Boolean)
			.join("\n");
	})();
	const backendSummary = backendFiles
		.map((f) => {
			if (backendFiles.length <= 10 || f.path === "src/server/routes.ts" || f.path.startsWith("src/types/")) {
				return `- ${f.path}: ${f.interface || f.purpose}`;
			}
			const sig = f.interface || f.purpose;
			return `- ${f.path}: ${sig.length > 220 ? `${sig.slice(0, 217)}...` : sig}`;
		})
		.join("\n");
	const backendPathSet = new Set(backendFiles.map((f) => f.path));
	const reservedSiblingPaths = [
		...new Set(
			architecture.moduleGroups
				.filter((m) => m.groupKey !== group.groupKey)
				.flatMap((m) => m.targetPaths)
				.filter((p) => !backendPathSet.has(p) && !group.targetPaths.includes(p)),
		),
	];
	const priorFilesSummary = (fileBudget?.priorFiles ?? [])
		.slice(0, 75)
		.map((f) => {
			const sig = f.interface || f.purpose || "";
			return `- ${f.path}${sig ? `: ${sig.length > 160 ? `${sig.slice(0, 157)}...` : sig}` : ""}`;
		})
		.join("\n");

	const cachedContext = [
		`Design tokens: ${architecture.designTokens}`,
		`Auth & security: ${JSON.stringify(architecture.authAndSecurity)}`,
		`Shared types: ${JSON.stringify(architecture.sharedTypes)}`,
		architecture.integrationRules?.length
			? `Integration rules: ${JSON.stringify(architecture.integrationRules)}`
			: "",
		architecture.unsupportedCapabilities?.length
			? `Unsupported capabilities (do NOT fake): ${JSON.stringify(architecture.unsupportedCapabilities)}`
			: "",
		backendSummary ? `Backend files:\n${backendSummary}` : "",
		requirements.requiredPages?.length
			? `Required pages/routes to cover cleanly without stubs or omissions:\n${JSON.stringify(requirements.requiredPages)}`
			: "",
		requirements.motionRequirements?.length
			? `Motion & animation goals:\n${requirements.motionRequirements.map((m) => `- ${m}`).join("\n")}`
			: "",
		globalConstraintsList.length ? `Global constraints:\n${globalConstraintsList.join("\n")}` : "",
	]
		.filter(Boolean)
		.join("\n\n");

	const layerRule =
		group.layer === "pages"
			? "PAGES LAYER RULE: Pages and view modules render ONLY inner workspace content inside the shared shell. NEVER plan a second Sidebar, Top Header/HeaderBar, Footer, AppShell, duplicate mock dataset, duplicate command palette, or duplicate shortcut hook when one already exists in prior planned files."
			: group.layer === "entry"
				? ctx.mode === "frontend"
					? "ENTRY GROUP REQUIREMENT: Plan \"src/index.css\" (starting with `@import \"tailwindcss\";` + reusable @keyframes `pageEnter`, `staggerFadeUp`, `drawerSlideIn`, `shimmer` + `@media (prefers-reduced-motion: reduce)`), \"src/App.tsx\" (default export importing \"./index.css\" and rendering the primary multi-page shell/router, all planned pages inside animated `<div key={activeRoute} className=\"page-enter\">` containers, detail/inbox/projects panels, and global overlays), plus \"index.html\" if Google Font links or title are needed."
					: "ENTRY GROUP REQUIREMENT: Plan \"src/index.css\" (starting with `@import \"tailwindcss\";` + reusable @keyframes `pageEnter`, `staggerFadeUp`, `drawerSlideIn`, `shimmer` + `@media (prefers-reduced-motion: reduce)`), \"src/Home.tsx\" (named export Home wiring ALL sidebar nav tabs/pages cleanly with zero stub placeholder screens, animated view transitions, and direct router/state navigation, never duplicating headers/ModeSwitcher), update \"src/App.tsx\" to import \"./index.css\" cleanly, update \"package.json\" if packages like \"recharts\" are needed, and if the prompt combines BOTH a public Marketing showcase AND a Dashboard, you MUST ALWAYS include action:'edit' for BOTH \"src/App.tsx\" AND \"src/Home.tsx\" so \"src/App.tsx\" renders the unauthenticated full-bleed Marketing showcase first (outside <AuthGate> and <AppShell>) and mounts <AuthGate> ONLY inside Dashboard mode; otherwise ALWAYS include action:'edit' for \"src/auth/AuthGate.tsx\" when dark mode or custom brand theme is requested so SignInScreen matches designTokens while keeping /api/auth/* calls and defensive `data?.user ?? data` parsing."
				: group.layer === "ui"
					? "UI LAYER REQUIREMENT: If \"src/index.css\" is not already planned in an earlier group, include \"src/index.css\" with `@import \"tailwindcss\";`, cohesive `@keyframes` animations (`pageEnter`, `staggerFadeUp`, `drawerSlideIn`, `shimmer`), and `@media (prefers-reduced-motion: reduce)`."
					: "";

	const baseUserParts = [
		`Group file budget: plan at most ${perGroupMax} files in this group (${remainingFiles} remaining files across ${remainingGroups} remaining group(s)).`,
		layerRule,
		`Module group: ${group.groupKey} (layer: ${group.layer})`,
		`Group goal: ${group.description}`,
		group.targetPaths.length ? `Target paths in this group: ${group.targetPaths.join(", ")}` : "",
		reservedSiblingPaths.length
			? `Paths reserved for other groups (DO NOT create competing duplicates): ${reservedSiblingPaths.join(", ")}`
			: "",
		formattedContracts,
		priorFilesSummary ? `Already planned files in earlier groups (REUSE these exact paths—never recreate duplicate components under new filenames):\n${priorFilesSummary}` : "",
		`Group & cross-cutting security/business requirements:\n${scopedRequirements.join("\n")}`,
	].filter(Boolean);

	const stageKey = `plan_files:${group.groupKey}`;
	return executeWithStructuredRecovery({
		phaseKey: `files:${group.groupKey}`,
		displayLabel: `file plan (${group.groupKey})`,
		schemaDescription: PHASE_FILES_SCHEMA_DESC,
		signal: ctx.signal,
		recoveryCoordinator,
		allowRetryOnOversized: splitModuleGroup(group) === null,
		dispatch: (correctionNote) => {
			const user = [...baseUserParts, correctionNote ?? ""].filter(Boolean).join("\n\n");
			return callModel(apiKey, {
				model: PLANNER_MODEL,
				effort: "low",
				label: stageKey,
				system,
				cachedContext,
				cachePolicy: architecture.moduleGroups.length > 1 ? "shared" : "none",
				user: userContent(user, (group.layer === "ui" || group.layer === "pages") && !correctionNote ? ctx.images : undefined),
				maxTokens: PHASE_PLAN_MAX_TOKENS,
				timeoutMs: PLAN_TIMEOUT_MS,
				signal: ctx.signal,
				beforeCall: ctx.beforeCall,
				onUsage: ctx.onUsage,
				onRetryAttempt: ctx.onRetryAttempt,
				reserveCall: ctx.reserveCall,
				initialIsRetry: Boolean(correctionNote),
				onRetry: (info) =>
					ctx.onActivity?.({
						kind: "retry",
						attempt: info.attempt,
						maxAttempts: info.maxAttempts,
						message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying ${group.groupKey} file plan (${info.attempt}/${info.maxAttempts - 1}).`,
					}),
			});
		},
		parse: (text) => {
			const parsed = parseStructuredJsonObject({
				text,
				stageKey,
				displayLabel: `file plan (${group.groupKey})`,
				schema: phaseFilePlanSchema,
				oversizedCheck: (raw) => Array.isArray(raw.files) && raw.files.length > MAX_FILES_PER_PLAN_PHASE,
			});
			// Backend migrations and src/server/* modules are already owned by planBackendFiles; strip duplicates hallucinated in frontend groups.
			return backendFiles.length > 0
				? parsed.files.filter((f) => !(f.path.startsWith("migrations/") || f.path.startsWith("src/server/")))
				: parsed.files;
		},
		onRetryActivity: ({ category }) =>
			ctx.onActivity?.({
				kind: "retry",
				attempt: 1,
				maxAttempts: 2,
				message: `File plan ${group.groupKey} returned ${category}; requesting structured correction.`,
			}),
	});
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
	recoveryCoordinator?: RecoveryBudgetCoordinator,
	fileBudget?: {
		remainingFiles: number;
		remainingGroups: number;
		priorFiles?: Array<{ path: string; interface?: string; purpose?: string }>;
	},
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	if (group.targetPaths.length > MAX_FILES_PER_PLAN_PHASE && depth < 3) {
		const pair = splitModuleGroup(group);
		if (pair) {
			await onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
			const splitBudget = fileBudget
				? { remainingFiles: fileBudget.remainingFiles, remainingGroups: fileBudget.remainingGroups + 1 }
				: undefined;
			const [left, right] = await Promise.all([
				planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[0], onSplit, depth + 1, recoveryCoordinator, splitBudget),
				planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[1], onSplit, depth + 1, recoveryCoordinator, splitBudget),
			]);
			return [...left, ...right];
		}
	}

	try {
		return await planFileGroupOnce(apiKey, ctx, requirements, architecture, backendFiles, group, recoveryCoordinator, fileBudget);
	} catch (error) {
		const splittable =
			((error instanceof AiGenerationError && error.reason === "truncated") ||
				(error instanceof StructuredOutputValidationError && error.oversized)) &&
			depth < 3 &&
			!ctx.signal?.aborted;
		if (splittable) {
			const pair = splitModuleGroup(group);
			if (pair) {
				await onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
				ctx.onActivity?.({
					kind: "plan",
					message: `Splitting ${group.groupKey} into smaller planning batches (${pair[0].groupKey}, ${pair[1].groupKey}).`,
				});
				const splitBudget = fileBudget
					? { remainingFiles: fileBudget.remainingFiles, remainingGroups: fileBudget.remainingGroups + 1 }
					: undefined;
				const [left, right] = await Promise.all([
					planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[0], onSplit, depth + 1, recoveryCoordinator, splitBudget),
					planFileGroupAdaptive(apiKey, ctx, requirements, architecture, backendFiles, pair[1], onSplit, depth + 1, recoveryCoordinator, splitBudget),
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

export function resolvePlannedImport(fromPath: string, specifier: string, knownPaths: Set<string>): string | null {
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

export function detectPlannedFileCycles(
	files: z.infer<typeof detailedPlannedFileSchema>[],
	knownPaths: Set<string>,
): string[] | null {
	const writeSet = new Set(files.filter((f) => f.action !== "delete").map((f) => f.path));
	const graph = new Map<string, string[]>();
	for (const file of files) {
		if (file.action === "delete") continue;
		const deps = file.imports
			.map((spec) => resolvePlannedImport(file.path, spec, knownPaths))
			.filter((dep): dep is string => Boolean(dep && dep !== file.path && writeSet.has(dep)));
		graph.set(file.path, [...new Set(deps)]);
	}
	return detectCycleInGraph(graph);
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

	const usedMigrationNumbers = new Set<number>();
	let nextSeq = nextMigrationNumberFromPaths(input.existingPaths);
	for (const p of input.existingPaths) {
		const m = /^migrations\/(\d+)_/.exec(p);
		if (m) usedMigrationNumbers.add(Number.parseInt(m[1], 10));
	}

	for (const raw of input.files) {
		let safePath: string;
		try {
			safePath = assertSafeProjectFilePath(raw.path);
		} catch {
			throw new AiGenerationError(`The plan names an invalid file path: ${raw.path}`, "validation_failed");
		}
		if (protectedSet.has(safePath)) continue;
		// Never allow editing or deleting/removing an existing migration file.
		if (safePath.startsWith("migrations/") && existingSet.has(safePath) && (raw.action === "edit" || raw.action === "delete")) {
			continue;
		}
		if (safePath.startsWith("migrations/") && raw.action === "create") {
			const baseName = safePath.split("/").pop() || "migration.sql";
			const parsedNumMatch = /^(\d+)_(.*)$/.exec(baseName);
			let num = parsedNumMatch ? Number.parseInt(parsedNumMatch[1], 10) : nextSeq;
			const suffix = (parsedNumMatch ? parsedNumMatch[2] : baseName) || "schema.sql";
			if (!Number.isFinite(num) || usedMigrationNumbers.has(num) || num < nextSeq) {
				while (usedMigrationNumbers.has(nextSeq)) nextSeq++;
				num = nextSeq++;
			}
			usedMigrationNumbers.add(num);
			safePath = `migrations/${String(num).padStart(4, "0")}_${suffix}`;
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
	const cycle = detectPlannedFileCycles(writeFiles, knownPaths);
	if (cycle) {
		throw new AiGenerationError(`Planned files contain circular dependencies: ${cycle.join(" -> ")}.`, "validation_failed");
	}
	const waveMap = new Map<string, number>();
	for (const file of allFiles) {
		waveMap.set(file.path, file.action === "delete" ? 4 : defaultWaveForPath(file.path));
	}
	// If multiple SQL migrations are planned in one build (e.g. 0003 schema + 0004 seed), stagger later
	// migrations into sequential waves and shift consumers after them so seed migrations see finalized schemas.
	const plannedMigrations = writeFiles
		.filter((f) => f.path.startsWith("migrations/") && f.path.endsWith(".sql"))
		.map((f) => f.path)
		.sort((a, b) => a.localeCompare(b));
	if (plannedMigrations.length > 1) {
		const extraMigShift = Math.min(plannedMigrations.length - 1, 3);
		for (let i = 1; i < plannedMigrations.length; i++) {
			waveMap.set(plannedMigrations[i], Math.min(i, 3));
		}
		for (const file of writeFiles) {
			if (file.path.startsWith("migrations/")) continue;
			const baseW = waveMap.get(file.path) ?? 0;
			if (baseW > 0) {
				waveMap.set(file.path, Math.min(baseW + extraMigShift, 8));
			}
		}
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
	const isMigrationTarget = target.path.startsWith("migrations/");
	const isServerTarget = target.path.startsWith("src/server/") || target.path === "src/index.ts";
	const isApiClientTarget = target.path === "src/lib/api.ts";

	const relevant = allFiles.filter((file) => {
		if (file.action === "delete") return false;
		if (file.path === target.path || directDeps.has(file.path)) return true;
		if (isMigrationTarget) {
			return file.path.startsWith("migrations/");
		}
		if (file.wave === 0 && !file.path.startsWith("migrations/")) return true;
		if (isServerTarget) {
			return file.path === "src/server/routes.ts";
		}
		if (isApiClientTarget) {
			return file.path === "src/server/routes.ts" || file.path.startsWith("src/types/");
		}
		return file.path === "src/lib/api.ts";
	});
	return {
		summary,
		files: (relevant.length > 0 ? relevant : allFiles.slice(0, 12)).map((f) => ({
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
