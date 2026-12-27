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
	ARCH_DOMAIN_MAX_TOKENS,
	ARCH_PLAN_MAX_TOKENS,
	MAX_ARCH_SPLIT_DEPTH,
	MAX_BACKEND_SPLIT_DEPTH,
	MAX_FILES_PER_BUILD,
	MAX_FILES_PER_PLAN_PHASE,
	MAX_FILES_PER_PROJECT,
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
import type { GenerationComplexity } from "./checkpoint-store";
import { RESERVED_TABLE_NAMES, type StarterTemplateId } from "../templates/registry";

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
	.union([z.string(), z.undefined()])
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
	capability: z.string().trim().min(1).max(160),
	reason: z.string().trim().min(1).max(400),
	workaround: z.string().trim().max(300).optional(),
});

export type UnsupportedCapability = z.infer<typeof unsupportedCapabilitySchema>;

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
		.max(40)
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
		.max(80)
		.default([]),
	authAndSecurity: z
		.object({
			authRequired: z.boolean().default(false),
			rules: z.array(z.string().trim().max(300)).max(30).default([]),
			secretNames: z.array(z.string().trim().max(120)).max(25).default([]),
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
		.max(20)
		.default([]),
	moduleGroups: z
		.array(
			z.object({
				groupKey: z.string().trim().min(1).max(80),
				layer: z.enum(["shared", "ui", "pages", "entry"]).default("ui"),
				description: z.string().trim().max(600).default(""),
				targetPaths: z.array(z.string().trim().min(1).max(1024)).max(40).default([]),
				dependsOn: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
				requirementIds: z.array(z.string().trim().min(1).max(24)).max(40).optional(),
			}),
		)
		.min(1)
		.max(16),
	integrationRules: z.array(z.string().trim().max(300)).max(30).optional(),
	unsupportedCapabilities: z.array(unsupportedCapabilitySchema).max(20).optional(),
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
	let authRequired = false;
	let storageRequired = false;

	for (const { spec, data } of groups) {
		if (data.authRequired) authRequired = true;
		if (data.storageRequired) storageRequired = true;
		rolesRaw.push(...data.userRoles);
		entitiesRaw.push(...data.dataEntities);
		visualRaw.push(...data.visualRequirements);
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

class InvalidRequirementsOutputError extends AiGenerationError {
	constructor(
		message: string,
		readonly category: "no_json" | "malformed_json" | "unexpected_shape" | "schema_mismatch",
		readonly issues: Array<{ path: string; code: string; message: string }>,
		readonly oversized = false,
	) {
		super(message, "invalid_output");
		this.name = "InvalidRequirementsOutputError";
	}
}

function extractJsonObjectCandidate(text: string): string | null {
	const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(text);
	if (fenced?.[1]) {
		const s = fenced[1].indexOf("{");
		const e = fenced[1].lastIndexOf("}");
		if (s !== -1 && e > s) return fenced[1].slice(s, e + 1);
	}
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	return text.slice(start, end + 1);
}

function logInvalidRequirementsDiagnostic(
	groupKey: string,
	category: InvalidRequirementsOutputError["category"],
	issues: Array<{ path: string; code: string; message: string }>,
	extra?: { responseChars?: number; oversized?: boolean },
) {
	console.error(
		JSON.stringify({
			event: "ai_phase_invalid_output",
			label: `analyze_requirements:${groupKey}`,
			groupKey,
			category,
			issueCount: issues.length,
			issues: issues.slice(0, 6),
			...(extra ?? {}),
		}),
	);
}

function parseGroupOrLegacyResponse(text: string, group: RequirementChunkSpec, chunkText = ""): RequirementsGroupArtifact {
	const candidate = extractJsonObjectCandidate(text);
	if (!candidate) {
		logInvalidRequirementsDiagnostic(group.groupKey, "no_json", [], { responseChars: text.length });
		throw new InvalidRequirementsOutputError(
			`AI did not return a JSON object for requirements group ${group.groupKey}.`,
			"no_json",
			[],
		);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(candidate);
	} catch {
		logInvalidRequirementsDiagnostic(group.groupKey, "malformed_json", [], { responseChars: candidate.length });
		throw new InvalidRequirementsOutputError(
			`AI returned malformed JSON for requirements group ${group.groupKey}.`,
			"malformed_json",
			[],
		);
	}

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		logInvalidRequirementsDiagnostic(group.groupKey, "unexpected_shape", [
			{ path: "(root)", code: "invalid_type", message: Array.isArray(raw) ? "Received array instead of object" : "Received non-object" },
		]);
		throw new InvalidRequirementsOutputError(
			`AI returned an unexpected structure for requirements group ${group.groupKey}.`,
			"unexpected_shape",
			[{ path: "(root)", code: "invalid_type", message: "Expected JSON object" }],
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
			logInvalidRequirementsDiagnostic(group.groupKey, "unexpected_shape", issues, { responseChars: candidate.length });
			throw new InvalidRequirementsOutputError(
				`Requirements group ${group.groupKey} omitted requirements for a substantive prompt section.`,
				"unexpected_shape",
				issues,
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
			crossGroupDependencies: legacy.data.crossGroupDependencies ?? [],
			globalConstraints: legacy.data.globalConstraints ?? legacy.data.constraints,
		};
	}

	const issues: Array<{ path: string; code: string; message: string }> = (
		compact.success ? (legacy.error?.issues ?? []) : compact.error.issues
	)
		.slice(0, 6)
		.map((issue) => ({
			path: issue.path.join(".") || "(root)",
			code: issue.code,
			message: issue.message.slice(0, 140),
		}));
	if (!hasCompactKey && !("mustPreserveRequirements" in rawRecord)) {
		issues.unshift({
			path: "requirements",
			code: "missing_required_key",
			message: 'Missing "requirements" array or legacy "mustPreserveRequirements" array',
		});
	}
	const itemLengthOverflow = issues.some((i) => i.code === "too_big");
	const category = hasCompactKey || "mustPreserveRequirements" in rawRecord ? "schema_mismatch" : "unexpected_shape";
	logInvalidRequirementsDiagnostic(group.groupKey, category, issues, {
		responseChars: candidate.length,
		oversized: oversized || itemLengthOverflow,
	});
	const issueSummary = issues
		.slice(0, 3)
		.map((i) => `${i.path} (${i.code})`)
		.join(", ");
	throw new InvalidRequirementsOutputError(
		`Requirements group ${group.groupKey} failed schema validation${issueSummary ? `: ${issueSummary}` : "."}`,
		category,
		issues,
		oversized || itemLengthOverflow,
	);
}

async function extractRequirementsGroupOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	group: RequirementChunkSpec,
	index: number,
	totalGroups: number,
	outline: string,
	globalHint: string,
	correctionNote?: string,
): Promise<RequirementsGroupArtifact> {
	const chunkText = ctx.prompt.slice(group.startOffset, group.endOffset);
	const singleChunk = totalGroups === 1;
	const system = [
		"You are Hambuilder's requirements analyst. Extract every explicit requirement and constraint from the supplied prompt section in compact form without repeating items across multiple lists.",
		`Target mode: ${ctx.mode}. Target template: ${ctx.templateName}.`,
		singleChunk
			? "Analyze the full prompt concisely. Keep each requirement to one clear sentence (<= 220 chars)."
			: `Analyze ONLY group ${index + 1} of ${totalGroups} (${group.title}). Do NOT duplicate other groups unless explicitly referenced as a cross-group dependency.`,
		"Capture every functional rule, security control, business rule, backend/data rule, and negative constraint ('never'/'do not').",
		"Allowed category values ONLY: functional, security, business, backend, ui, constraint.",
		"If screenshots or mockups are attached, capture their layout, color palette, navigation, and components in visualRequirements.",
		'Respond ONLY with valid JSON: {"appTitle": string, "groupSummary": string, "requirements": [{"category": "functional"|"security"|"business"|"backend"|"ui"|"constraint", "text": string, "dependsOn": string[]}], "userRoles": string[], "dataEntities": string[], "authRequired": boolean, "storageRequired": boolean, "visualRequirements": string[], "crossGroupDependencies": string[], "globalConstraints": string[]}.',
	].join("\n");

	const userText = [
		singleChunk ? "" : outline ? `Application section outline (context only): ${outline}` : "",
		singleChunk ? "" : globalHint ? `Previously identified constraints/entities (context only): ${globalHint}` : "",
		singleChunk ? chunkText : `Target section (${group.title}, group ${index + 1}/${totalGroups}):\n${chunkText}`,
		correctionNote ?? "",
	]
		.filter(Boolean)
		.join("\n\n");

	const { text, truncated } = await callModel(apiKey, {
		model: PLANNER_MODEL,
		label: singleChunk ? "analyze_requirements" : `analyze_requirements:${group.groupKey}`,
		system,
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
	if (truncated) {
		throw new AiGenerationError("Requirements analysis ran out of output space.", "truncated");
	}
	return parseGroupOrLegacyResponse(text, group, chunkText);
}

const MAX_INVALID_OUTPUT_RECOVERIES_PER_RUN = 4;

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

	const outline = extractPromptOutline(ctx.prompt);
	const completed: Array<{ spec: RequirementChunkSpec; data: RequirementsGroupArtifact }> = [];
	const priorHints: string[] = [];
	const retriedInvalidGroups = new Set<string>(manifest.retriedGroupKeys ?? []);

	let idx = 0;
	while (idx < manifest.groups.length) {
		if (ctx.signal?.aborted) {
			throw new AiGenerationError("Build cancelled.", "cancelled");
		}
		const group = manifest.groups[idx];
		const phaseKey = `req_${group.groupKey}`;
		const saved = await options.loadPhase?.<RequirementsGroupArtifact>(phaseKey);
		if (saved) {
			completed.push({ spec: group, data: saved });
			if (saved.globalConstraints.length || saved.dataEntities.length) {
				priorHints.push(...saved.globalConstraints.slice(0, 3), ...saved.dataEntities.slice(0, 3));
			}
			ctx.onActivity?.({
				kind: "checkpoint",
				message: `Reused requirements checkpoint: ${group.title} (${idx + 1}/${manifest.groups.length})`,
			});
			await options.onProgress?.({
				currentItem: group.title,
				requestLabel: `Reusing requirements checkpoint (${idx + 1}/${manifest.groups.length}): ${group.title}`,
				completedSteps: idx + 1,
				totalSteps: manifest.groups.length,
			});
			idx++;
			continue;
		}

		await options.onProgress?.({
			currentItem: group.title,
			requestLabel:
				manifest.groups.length > 1
					? `Extracting requirements group ${idx + 1}/${manifest.groups.length}: ${group.title}`
					: "Analyzing user requirements and constraints",
			completedSteps: idx,
			totalSteps: manifest.groups.length,
		});

		const globalHint = dedupeStrings(priorHints, 12).join("; ").slice(0, 600);
		try {
			const groupArtifact = await extractRequirementsGroupOnce(
				apiKey,
				ctx,
				group,
				idx,
				manifest.groups.length,
				outline,
				globalHint,
			);
			await options.savePhase?.({
				phaseKey,
				phaseOrder: 1,
				status: "completed",
				artifact: groupArtifact,
			});
			completed.push({ spec: group, data: groupArtifact });
			if (groupArtifact.globalConstraints.length || groupArtifact.dataEntities.length) {
				priorHints.push(...groupArtifact.globalConstraints.slice(0, 3), ...groupArtifact.dataEntities.slice(0, 3));
			}
			await options.onProgress?.({
				currentItem: group.title,
				requestLabel:
					manifest.groups.length > 1
						? `Completed requirements group ${idx + 1}/${manifest.groups.length}: ${group.title}`
						: "Analyzed user requirements",
				completedSteps: idx + 1,
				totalSteps: manifest.groups.length,
			});
			if (manifest.groups.length > 1) {
				ctx.onActivity?.({
					kind: "checkpoint",
					message: `Checkpoint saved: requirements group ${idx + 1}/${manifest.groups.length} (${groupArtifact.requirements.length} items)`,
				});
			}
			idx++;
		} catch (error) {
			if (error instanceof AiGenerationError && error.reason === "truncated") {
				const pair = splitRequirementChunk(ctx.prompt, group);
				if (pair) {
					await options.onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
					manifest.groups.splice(idx, 1, pair[0], pair[1]);
					await options.savePhase?.({
						phaseKey,
						phaseOrder: 1,
						status: "split",
					});
					await options.savePhase?.({
						phaseKey: "req_manifest",
						phaseOrder: 0,
						status: "completed",
						artifact: manifest,
					});
					ctx.onActivity?.({
						kind: "plan",
						message: `Requirements group "${group.title}" exceeded output budget; split into 2 smaller groups (${pair[0].title}, ${pair[1].title}).`,
					});
					continue;
				}
			}

			if (error instanceof InvalidRequirementsOutputError && !ctx.signal?.aborted) {
				if (error.oversized) {
					const pair = splitRequirementChunk(ctx.prompt, group);
					if (pair) {
						await options.onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
						manifest.groups.splice(idx, 1, pair[0], pair[1]);
						await options.savePhase?.({ phaseKey, phaseOrder: 1, status: "split" });
						await options.savePhase?.({ phaseKey: "req_manifest", phaseOrder: 0, status: "completed", artifact: manifest });
						ctx.onActivity?.({
							kind: "plan",
							message: `Requirements group "${group.title}" produced an oversized response; split into ${pair[0].title} and ${pair[1].title}.`,
						});
						continue;
					}
				}

				const usedRecoveries = manifest.invalidRecoveriesUsed ?? 0;
				if (!retriedInvalidGroups.has(group.groupKey) && usedRecoveries < MAX_INVALID_OUTPUT_RECOVERIES_PER_RUN) {
					retriedInvalidGroups.add(group.groupKey);
					manifest.invalidRecoveriesUsed = usedRecoveries + 1;
					manifest.retriedGroupKeys = [...retriedInvalidGroups];
					// Persist recovery attempt counter BEFORE dispatching retry so disconnects/resumes enforce the cap of 4.
					await options.savePhase?.({
						phaseKey: "req_manifest",
						phaseOrder: 0,
						status: "completed",
						artifact: manifest,
					});
					const fieldDetail = error.issues.length
						? error.issues.map((i) => `${i.path}: ${i.message}`).join("; ")
						: error.category;
					ctx.onActivity?.({
						kind: "retry",
						attempt: 1,
						maxAttempts: 2,
						message: `Requirements group ${group.groupKey} returned ${error.category}; requesting structured correction.`,
					});
					const correctionNote = [
						`CORRECTION REQUIRED: Your previous output failed (${error.category}: ${fieldDetail}).`,
						'Return ONLY one valid JSON object matching the exact schema: {"appTitle": string, "groupSummary": string, "requirements": [{"category": "functional"|"security"|"business"|"backend"|"ui"|"constraint", "text": string, "dependsOn": string[]}], "userRoles": string[], "dataEntities": string[], "authRequired": boolean, "storageRequired": boolean, "visualRequirements": string[], "crossGroupDependencies": string[], "globalConstraints": string[]}.',
						"Use string arrays only (no nulls/objects inside string arrays) and keep requirements focused on this group.",
					].join("\n");
					try {
						const corrected = await extractRequirementsGroupOnce(
							apiKey,
							ctx,
							group,
							idx,
							manifest.groups.length,
							outline,
							globalHint,
							correctionNote,
						);
						await options.savePhase?.({
							phaseKey,
							phaseOrder: 1,
							status: "completed",
							artifact: corrected,
						});
						completed.push({ spec: group, data: corrected });
						if (corrected.globalConstraints.length || corrected.dataEntities.length) {
							priorHints.push(...corrected.globalConstraints.slice(0, 3), ...corrected.dataEntities.slice(0, 3));
						}
						await options.onProgress?.({
							currentItem: group.title,
							requestLabel:
								manifest.groups.length > 1
									? `Recovered requirements group ${idx + 1}/${manifest.groups.length}: ${group.title}`
									: "Recovered structured requirements",
							completedSteps: idx + 1,
							totalSteps: manifest.groups.length,
						});
						idx++;
						continue;
					} catch (retryErr) {
						if (
							retryErr instanceof AiGenerationError &&
							(retryErr.reason === "truncated" ||
								(retryErr instanceof InvalidRequirementsOutputError && retryErr.oversized))
						) {
							const pair = splitRequirementChunk(ctx.prompt, group);
							if (pair) {
								await options.onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
								manifest.groups.splice(idx, 1, pair[0], pair[1]);
								await options.savePhase?.({ phaseKey, phaseOrder: 1, status: "split" });
								await options.savePhase?.({
									phaseKey: "req_manifest",
									phaseOrder: 0,
									status: "completed",
									artifact: manifest,
								});
								ctx.onActivity?.({
									kind: "plan",
									message: `Splitting requirements group "${group.title}" after oversized correction attempt.`,
								});
								continue;
							}
						}
						throw retryErr;
					}
				}
			}
			throw error;
		}
	}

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
	title: z.string().trim().min(1).max(120),
	layer: z.enum(["shared", "ui", "pages", "entry"]).default("pages"),
	description: z.string().trim().max(400).default(""),
	requirementIds: z.array(z.string().trim().min(1).max(24)).max(50).default([]),
	dependsOn: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
	targetPaths: z.array(z.string().trim().min(1).max(1024)).max(30).default([]),
	depth: z.number().int().nonnegative().default(0).optional(),
});

export type ArchitectureDomainSpec = z.infer<typeof architectureDomainSpecSchema> & { depth: number };

const architectureBlueprintSchema = z.object({
	summary: z.string().trim().min(1).max(MAX_SUMMARY_CHARS),
	designTokens: z.string().trim().max(1500).default(""),
	authAndSecurity: z
		.object({
			authRequired: z.boolean().default(false),
			rules: z.array(z.string().trim().max(300)).max(30).default([]),
			secretNames: z.array(z.string().trim().max(120)).max(25).default([]),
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
		.max(20)
		.default([]),
	integrationRules: z.array(z.string().trim().max(300)).max(30).default([]),
	unsupportedCapabilities: z.array(unsupportedCapabilitySchema).max(20).default([]),
	domains: z.array(architectureDomainSpecSchema).min(1).max(12),
});

type ArchitectureBlueprint = z.infer<typeof architectureBlueprintSchema>;

const architectureDomainDetailSchema = z.object({
	dataModel: z
		.array(
			z.object({
				table: z.string().trim().min(1).max(120),
				columns: z.array(z.string().trim().min(1).max(120)).max(40),
				relations: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
			}),
		)
		.max(25)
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
		.max(40)
		.default([]),
	moduleGroups: z
		.array(
			z.object({
				groupKey: z.string().trim().min(1).max(80),
				layer: z.enum(["shared", "ui", "pages", "entry"]).default("ui"),
				description: z.string().trim().max(600).default(""),
				targetPaths: z.array(z.string().trim().min(1).max(1024)).max(40).default([]),
				dependsOn: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
				requirementIds: z.array(z.string().trim().min(1).max(24)).max(40).optional(),
			}),
		)
		.min(1)
		.max(8),
	unsupportedCapabilities: z.array(unsupportedCapabilitySchema).max(10).optional(),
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

export function validateArchitecturePlanConsistency(
	plan: ArchitecturePlan,
	requirements: RequirementsRecord,
): ArchitecturePlan {
	const reservedLower = new Set(RESERVED_TABLE_NAMES.map((t) => t.toLowerCase()));
	const tableColumns = new Map<string, Set<string>>();
	const tableRelations = new Map<string, Set<string>>();
	const mergedTables: ArchitecturePlan["dataModel"] = [];

	for (const tableSpec of plan.dataModel) {
		const normName = tableSpec.table.trim().toLowerCase();
		if (reservedLower.has(normName)) {
			throw new AiGenerationError(
				`Architecture data model cannot redefine reserved table "${tableSpec.table}".`,
				"validation_failed",
			);
		}
		const existingCols = tableColumns.get(normName);
		if (!existingCols) {
			tableColumns.set(normName, new Set(tableSpec.columns.map((c) => c.trim())));
			tableRelations.set(normName, new Set(tableSpec.relations.map((r) => r.trim())));
			mergedTables.push({
				table: tableSpec.table.trim(),
				columns: [...new Set(tableSpec.columns.map((c) => c.trim()))],
				relations: [...new Set(tableSpec.relations.map((r) => r.trim()))],
			});
		} else {
			const target = mergedTables.find((t) => t.table.toLowerCase() === normName)!;
			for (const col of tableSpec.columns) {
				const cTrim = col.trim();
				const cName = cTrim.split(/\s+/)[0]?.toLowerCase() ?? cTrim.toLowerCase();
				const conflict = [...existingCols].find((e) => {
					const eName = e.split(/\s+/)[0]?.toLowerCase() ?? e.toLowerCase();
					return eName === cName && e.toLowerCase() !== cTrim.toLowerCase() && /\bprimary\s+key\b/i.test(e + " " + cTrim);
				});
				if (conflict) {
					throw new AiGenerationError(
						`Architecture defines conflicting primary key schemas for table "${tableSpec.table}".`,
						"validation_failed",
					);
				}
				if (!existingCols.has(cTrim)) {
					existingCols.add(cTrim);
					target.columns.push(cTrim);
				}
			}
			const relSet = tableRelations.get(normName)!;
			for (const rel of tableSpec.relations) {
				const rTrim = rel.trim();
				if (!relSet.has(rTrim)) {
					relSet.add(rTrim);
					target.relations.push(rTrim);
				}
			}
		}
	}

	const routeMap = new Map<string, ArchitecturePlan["apiContracts"][number]>();
	for (const route of plan.apiContracts) {
		const routeKey = `${route.method} ${route.path.replace(/\/+$/, "") || "/"}`;
		const existing = routeMap.get(routeKey);
		if (existing) {
			if (existing.authRequired !== route.authRequired) {
				throw new AiGenerationError(
					`Conflicting authorization rules defined for ${routeKey}.`,
					"validation_failed",
				);
			}
			continue;
		}
		routeMap.set(routeKey, route);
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
		dataModel: mergedTables.slice(0, 40),
		apiContracts: [...routeMap.values()].slice(0, 80),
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
	const items = (requirements.requirementItems ?? [])
		.map((r) => `[${r.id}|${r.category}] ${r.text}`)
		.join("\n");
	const fallback = requirements.mustPreserveRequirements.join("\n");
	return JSON.stringify({
		appTitle: requirements.appTitle,
		summary: requirements.summary.slice(0, 1200),
		authRequired: requirements.authRequired,
		storageRequired: requirements.storageRequired,
		userRoles: requirements.userRoles,
		dataEntities: requirements.dataEntities,
		globalConstraints: requirements.globalConstraints ?? requirements.constraints,
		crossGroupDependencies: requirements.crossGroupDependencies ?? [],
		requirementsList: (items || fallback).slice(0, 9000),
	});
}

async function planArchitectureDomainOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	blueprint: ArchitectureBlueprint,
	domain: ArchitectureDomainSpec,
	index: number,
	total: number,
): Promise<ArchitectureDomainDetail> {
	const domainReqSet = new Set(domain.requirementIds);
	const scopedItems = (requirements.requirementItems ?? []).filter((r) => domainReqSet.has(r.id));
	const system = [
		"You are Hambuilder's software architect. Produce detailed dataModel, apiContracts, and moduleGroups ONLY for the requested domain.",
		`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
		`Protected files (never touch): ${ctx.protectedPaths.join(", ") || "none"}.`,
		`Keep each moduleGroup at or below ${MAX_FILES_PER_PLAN_PHASE} files so file planning never truncates.`,
		"Preserve exact table names, shared types, auth rules, and integration rules from the global blueprint. Flag unsupported runtime capabilities explicitly instead of inventing fake implementations.",
		...generationRules(ctx.mode),
		'Respond ONLY with compact valid JSON: {"dataModel": [{"table": string, "columns": string[], "relations": string[]}], "apiContracts": [{"method": "GET"|"POST"|"PATCH"|"PUT"|"DELETE", "path": string, "authRequired": boolean, "summary": string, "requestShape": string, "responseShape": string}], "moduleGroups": [{"groupKey": string, "layer": "shared"|"ui"|"pages"|"entry", "description": string, "targetPaths": string[], "dependsOn": string[], "requirementIds": string[]}], "unsupportedCapabilities": [{"capability": string, "reason": string, "workaround": string}]}.',
	].join("\n");

	const user = [
		`Global architecture blueprint:\n${JSON.stringify({
			summary: blueprint.summary,
			designTokens: blueprint.designTokens,
			authAndSecurity: blueprint.authAndSecurity,
			sharedTypes: blueprint.sharedTypes,
			integrationRules: blueprint.integrationRules,
		})}`,
		`Target domain (${index + 1}/${total}): ${JSON.stringify(domain)}`,
		`Domain requirements:\n${JSON.stringify(
			scopedItems.length > 0 ? scopedItems : requirements.mustPreserveRequirements.slice(0, 25),
		)}`,
		`Global constraints:\n${JSON.stringify(requirements.globalConstraints ?? requirements.constraints)}`,
	].join("\n\n");

	const { text, truncated } = await callModel(apiKey, {
		model: PLANNER_MODEL,
		label: `plan_architecture:${domain.domainKey}`,
		system,
		user: userContent(user, domain.layer === "ui" || domain.layer === "pages" ? ctx.images : undefined),
		maxTokens: ARCH_DOMAIN_MAX_TOKENS,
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
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying architecture domain "${domain.title}" (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (truncated) {
		throw new AiGenerationError(`Architecture domain "${domain.title}" ran out of output space.`, "truncated");
	}
	return parseJsonObject(text, architectureDomainDetailSchema, `architecture domain (${domain.domainKey})`);
}

async function generateArchitectureBlueprint(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	options: PhasedStageOptions,
): Promise<{ fullPlan?: ArchitecturePlan; blueprint?: ArchitectureBlueprint }> {
	const reqCount = requirements.requirementItems?.length ?? requirements.mustPreserveRequirements.length;
	const preferDirect =
		options.complexity !== "complex" && reqCount <= 15 && ctx.prompt.length <= 3000;

	const callBlueprint = async (mode: "direct" | "skeleton" | "minimal", reqSubset?: string): Promise<{ text: string; truncated: boolean }> => {
		const system =
			mode === "direct"
				? [
						"You are Hambuilder's software architect. Produce a compact, high-precision architecture plan before detailed file planning.",
						`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
						`Existing project files: ${ctx.existingPaths.join(", ") || "none"}.`,
						`Protected files (never modify or delete): ${ctx.protectedPaths.join(", ") || "none"}.`,
						`Keep each moduleGroup at or below ${MAX_FILES_PER_PLAN_PHASE} files so downstream file planning never truncates.`,
						...generationRules(ctx.mode),
						'Respond ONLY with valid JSON: {"summary": string, "designTokens": string, "dataModel": [{"table": string, "columns": string[], "relations": string[]}], "apiContracts": [{"method": "GET"|"POST"|"PATCH"|"PUT"|"DELETE", "path": string, "authRequired": boolean, "summary": string, "requestShape": string, "responseShape": string}], "authAndSecurity": {"authRequired": boolean, "rules": string[], "secretNames": string[]}, "sharedTypes": [{"path": string, "exports": string[], "description": string}], "moduleGroups": [{"groupKey": string, "layer": "shared"|"ui"|"pages"|"entry", "description": string, "targetPaths": string[]}]} OR compact domains blueprint.',
					].join("\n")
				: [
						"You are Hambuilder's software architect. Create ONLY a compact global architecture blueprint and partition the app into bounded domain groups (2-6 domains). Do NOT emit tables or API contracts yet.",
						`Target template: ${ctx.templateName}. Mode: ${ctx.mode}.`,
						`Protected files (never modify or delete): ${ctx.protectedPaths.join(", ") || "none"}.`,
						"Assign all REQ-xxx IDs across domains cleanly with zero circular dependsOn references.",
						'Respond ONLY with compact valid JSON: {"summary": string, "designTokens": string, "authAndSecurity": {"authRequired": boolean, "rules": string[], "secretNames": string[]}, "sharedTypes": [{"path": string, "exports": string[], "description": string}], "integrationRules": string[], "unsupportedCapabilities": [{"capability": string, "reason": string, "workaround": string}], "domains": [{"domainKey": string, "title": string, "layer": "shared"|"ui"|"pages"|"entry", "description": string, "requirementIds": string[], "dependsOn": string[], "targetPaths": string[]}]}.',
					].join("\n");

		const user =
			mode === "minimal"
				? `Compact requirements digest:\n${reqSubset ?? buildCompactRequirementsDigest(requirements)}`
				: mode === "skeleton"
					? `Structured requirements digest:\n${buildCompactRequirementsDigest(requirements)}`
					: [`Full user prompt:\n${ctx.prompt}`, `Structured requirements record:\n${JSON.stringify(requirements)}`].join("\n\n");

		return callModel(apiKey, {
			model: PLANNER_MODEL,
			label: mode === "direct" ? "plan_architecture" : "plan_architecture_blueprint",
			system,
			user: userContent(user, mode === "direct" ? ctx.images : undefined),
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
					message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying architecture blueprint (${info.attempt}/${info.maxAttempts - 1}).`,
				}),
		});
	};

	let res: { text: string; truncated: boolean };
	if (preferDirect) {
		res = await callBlueprint("direct");
		if (res.truncated) {
			await options.onSplit?.("arch_direct", ["arch_blueprint", "arch_domains"]);
			ctx.onActivity?.({
				kind: "plan",
				message: "Architecture response exceeded output space; switching to compact global blueprint and domain planning.",
			});
			res = await callBlueprint("skeleton");
		}
	} else {
		res = await callBlueprint("skeleton");
	}

	if (res.truncated) {
		// Split requirement digest into core & UI halves and recover blueprint safely within split budget.
		await options.onSplit?.("arch_blueprint", ["arch_blueprint_a", "arch_blueprint_b"]);
		ctx.onActivity?.({
			kind: "plan",
			message: "Global architecture blueprint truncated; splitting blueprint generation into two domain halves.",
		});
		const allIds = (requirements.requirementItems ?? []).map((r) => r.id);
		const mid = Math.ceil(allIds.length / 2);
		const leftItems = (requirements.requirementItems ?? []).slice(0, mid);
		const rightItems = (requirements.requirementItems ?? []).slice(mid);
		const [leftRes, rightRes] = await Promise.all([
			callBlueprint("minimal", JSON.stringify({ appTitle: requirements.appTitle, scope: "core_backend_shared", items: leftItems })),
			callBlueprint("minimal", JSON.stringify({ appTitle: requirements.appTitle, scope: "ui_pages_workflows", items: rightItems })),
		]);
		if (leftRes.truncated || rightRes.truncated) {
			throw new AiGenerationError("Architecture planning ran out of output space.", "truncated");
		}
		const leftBp = parseJsonObject(leftRes.text, architectureBlueprintSchema, "architecture blueprint (part A)");
		const rightBp = parseJsonObject(rightRes.text, architectureBlueprintSchema, "architecture blueprint (part B)");
		const seenDomains = new Set<string>();
		const combinedDomains = [...leftBp.domains, ...rightBp.domains].map((d) => {
			let key = d.domainKey;
			while (seenDomains.has(key)) key = `${key}_2`;
			seenDomains.add(key);
			return { ...d, domainKey: key };
		});
		return {
			blueprint: {
				summary: `${leftBp.summary} ${rightBp.summary}`.slice(0, MAX_SUMMARY_CHARS),
				designTokens: leftBp.designTokens || rightBp.designTokens,
				authAndSecurity: {
					authRequired: leftBp.authAndSecurity.authRequired || rightBp.authAndSecurity.authRequired,
					rules: dedupeStrings([...leftBp.authAndSecurity.rules, ...rightBp.authAndSecurity.rules], 30),
					secretNames: dedupeStrings([...leftBp.authAndSecurity.secretNames, ...rightBp.authAndSecurity.secretNames], 25),
				},
				sharedTypes: [...leftBp.sharedTypes, ...rightBp.sharedTypes].slice(0, 20),
				integrationRules: dedupeStrings([...leftBp.integrationRules, ...rightBp.integrationRules], 30),
				unsupportedCapabilities: [...leftBp.unsupportedCapabilities, ...rightBp.unsupportedCapabilities].slice(0, 20),
				domains: combinedDomains.slice(0, 12),
			},
		};
	}

	const start = res.text.indexOf("{");
	const end = res.text.lastIndexOf("}");
	if (start === -1 || end <= start) {
		throw new AiGenerationError("AI returned no architecture plan. Try again.", "invalid_output");
	}
	let raw: unknown;
	try {
		raw = JSON.parse(res.text.slice(start, end + 1));
	} catch {
		throw new AiGenerationError("AI returned invalid architecture plan JSON. Try again.", "invalid_output");
	}
	if (raw && typeof raw === "object" && "domains" in (raw as Record<string, unknown>)) {
		const bp = architectureBlueprintSchema.safeParse(raw);
		if (bp.success) {
			return { blueprint: bp.data };
		}
	}
	const full = architecturePlanSchema.safeParse(raw);
	if (full.success) {
		return { fullPlan: full.data };
	}
	throw new AiGenerationError("AI returned an unexpected architecture plan. Try again.", "invalid_output");
}

export async function planArchitecture(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	options: PhasedStageOptions = {},
): Promise<ArchitecturePlan> {
	let blueprint = await options.loadPhase?.<ArchitectureBlueprint>("arch_blueprint");
	if (!blueprint) {
		await options.onProgress?.({
			currentItem: "Global architecture blueprint",
			requestLabel: "Designing global architecture blueprint and shared contracts",
			completedSteps: 0,
			totalSteps: 1,
		});
		const initial = await generateArchitectureBlueprint(apiKey, ctx, requirements, options);
		if (initial.fullPlan) {
			const validated = validateArchitecturePlanConsistency(initial.fullPlan, requirements);
			const detected = analyzeBackendCapabilities(requirements, validated, ctx.prompt);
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
		manifest = {
			domains: blueprint.domains.map((d) => ({ ...d, depth: d.depth ?? 0 })),
		};
		await options.savePhase?.({
			phaseKey: "arch_manifest",
			phaseOrder: 2,
			status: "completed",
			artifact: manifest,
		});
	}

	const collectedDetails: ArchitectureDomainDetail[] = [];
	let idx = 0;
	while (idx < manifest.domains.length) {
		if (ctx.signal?.aborted) {
			throw new AiGenerationError("Build cancelled.", "cancelled");
		}
		const domain = manifest.domains[idx];
		const phaseKey = `arch_${domain.domainKey}`;
		const saved = await options.loadPhase?.<ArchitectureDomainDetail>(phaseKey);
		if (saved) {
			collectedDetails.push(saved);
			ctx.onActivity?.({
				kind: "checkpoint",
				message: `Reused architecture domain checkpoint: ${domain.title} (${idx + 1}/${manifest.domains.length})`,
			});
			await options.onProgress?.({
				currentItem: domain.title,
				requestLabel: `Reusing architecture group (${idx + 1}/${manifest.domains.length}): ${domain.title}`,
				completedSteps: idx + 1,
				totalSteps: manifest.domains.length,
			});
			idx++;
			continue;
		}

		await options.onProgress?.({
			currentItem: domain.title,
			requestLabel: `Designing architecture group ${idx + 1}/${manifest.domains.length}: ${domain.title}`,
			completedSteps: idx,
			totalSteps: manifest.domains.length,
		});

		try {
			const detail = await planArchitectureDomainOnce(
				apiKey,
				ctx,
				requirements,
				blueprint,
				domain,
				idx,
				manifest.domains.length,
			);
			await options.savePhase?.({
				phaseKey,
				phaseOrder: 2,
				status: "completed",
				artifact: detail,
			});
			collectedDetails.push(detail);
			await options.onProgress?.({
				currentItem: domain.title,
				requestLabel: `Completed architecture group ${idx + 1}/${manifest.domains.length}: ${domain.title}`,
				completedSteps: idx + 1,
				totalSteps: manifest.domains.length,
			});
			ctx.onActivity?.({
				kind: "checkpoint",
				message: `Checkpoint saved: architecture group ${domain.title} (${detail.moduleGroups.length} module group(s))`,
			});
			idx++;
		} catch (error) {
			if (error instanceof AiGenerationError && error.reason === "truncated") {
				const pair = splitArchitectureDomain(domain);
				if (pair) {
					await options.onSplit?.(domain.domainKey, [pair[0].domainKey, pair[1].domainKey]);
					manifest.domains.splice(idx, 1, pair[0], pair[1]);
					await options.savePhase?.({ phaseKey, phaseOrder: 2, status: "split" });
					await options.savePhase?.({
						phaseKey: "arch_manifest",
						phaseOrder: 2,
						status: "completed",
						artifact: manifest,
					});
					ctx.onActivity?.({
						kind: "plan",
						message: `Architecture group "${domain.title}" exceeded output budget; split into ${pair[0].title} and ${pair[1].title}.`,
					});
					continue;
				}
			}
			throw error;
		}
	}

	const mergedPlan = validateArchitecturePlanConsistency(
		{
			summary: blueprint.summary,
			designTokens: blueprint.designTokens,
			dataModel: collectedDetails.flatMap((d) => d.dataModel),
			apiContracts: collectedDetails.flatMap((d) => d.apiContracts),
			authAndSecurity: blueprint.authAndSecurity,
			sharedTypes: blueprint.sharedTypes,
			moduleGroups: collectedDetails.flatMap((d) => d.moduleGroups),
			integrationRules: blueprint.integrationRules,
			unsupportedCapabilities: analyzeBackendCapabilities(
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
	if (group.depth >= MAX_BACKEND_SPLIT_DEPTH) return null;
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

async function planBackendGroupOnce(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
	group: BackendPlanGroupSpec,
	manifest: BackendManifest,
	priorBackendFiles: z.infer<typeof detailedPlannedFileSchema>[],
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
	const existingBackend = ctx.existingPaths.filter(
		(p) => p.startsWith("migrations/") || p.startsWith("src/server/") || p === "src/index.ts",
	);
	const migrationFiles = priorBackendFiles.filter((f) => f.path.startsWith("migrations/"));
	const routeModules = priorBackendFiles.filter((f) => f.path.startsWith("src/server/") && f.path !== "src/server/routes.ts");

	const roleRule =
		group.kind === "migrations"
			? `Plan ONLY SQL migration files (migrations/${String(manifest.nextMigrationNumber).padStart(4, "0")}_*.sql or additional numbered migrations). Include indexes, foreign keys, and realistic seed rows.`
			: group.kind === "routes"
				? "Plan ONLY modular server route/validation files under src/server/ (e.g. src/server/<domain>.ts or src/server/validators.ts). Enforce zod validation, requireUser, owner scoping, and D1 .bind() parameters."
				: group.kind === "entry"
					? `Plan ONLY src/server/routes.ts (or src/index.ts for API-only) wiring the modular backend sub-routers cleanly without circular imports.`
					: "Plan ONLY backend files (new migrations/NNNN_*.sql, src/server/*, or src/index.ts for API-only).";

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
		`Return at most ${MAX_FILES_PER_PLAN_PHASE} backend files.`,
		'Respond ONLY with valid JSON: {"files": [{"path": string, "action": "create"|"edit"|"delete", "purpose": string, "interface": string, "imports": string[]}]}.',
	]
		.filter(Boolean)
		.join("\n");

	const user = [
		`Group: ${group.groupKey} (${group.kind})`,
		`Shared types:\n${JSON.stringify(architecture.sharedTypes)}`,
		`Auth & security:\n${JSON.stringify(architecture.authAndSecurity)}`,
		group.tables.length ? `Assigned data model:\n${JSON.stringify(group.tables)}` : "",
		group.routes.length ? `Assigned API contracts:\n${JSON.stringify(group.routes)}` : "",
		migrationFiles.length
			? `Finalized migration files:\n${migrationFiles.map((f) => `- ${f.path}: ${f.interface || f.purpose}`).join("\n")}`
			: "",
		routeModules.length
			? `Planned backend sub-modules:\n${routeModules.map((f) => `- ${f.path}: ${f.interface || f.purpose}`).join("\n")}`
			: "",
		`Requirements & security constraints:\n${JSON.stringify(
			(requirements.globalConstraints ?? requirements.constraints).slice(0, 30),
		)}`,
	]
		.filter(Boolean)
		.join("\n\n");

	const { text, truncated } = await callModel(apiKey, {
		model: PLANNER_MODEL,
		label: group.kind === "combined" ? "plan_backend" : `plan_backend:${group.groupKey}`,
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
				message: `AI service busy${info.status ? ` (HTTP ${info.status})` : ""}. Retrying backend group "${group.title}" (${info.attempt}/${info.maxAttempts - 1}).`,
			}),
	});
	if (truncated) {
		throw new AiGenerationError(`Backend file planning for ${group.title} ran out of output space.`, "truncated");
	}
	return parseJsonObject(text, phaseFilePlanSchema, `backend plan (${group.groupKey})`).files;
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
		if (safePath.startsWith("migrations/") && existingSet.has(safePath) && raw.action === "edit") continue;

		if (safePath.startsWith("migrations/") && raw.action === "create") {
			// Guarantee unique sequential migration numbering across split backend groups.
			const suffixMatch = /^migrations\/\d+_(.*)$/.exec(safePath);
			const suffix = suffixMatch ? suffixMatch[1] : safePath.slice("migrations/".length);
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

export async function planBackendFiles(
	apiKey: string,
	ctx: PlannerCallContext,
	requirements: RequirementsRecord,
	architecture: ArchitecturePlan,
	options: PhasedStageOptions = {},
): Promise<z.infer<typeof detailedPlannedFileSchema>[]> {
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

	const allFiles: z.infer<typeof detailedPlannedFileSchema>[] = [];
	let idx = 0;
	while (idx < manifest.groups.length) {
		if (ctx.signal?.aborted) {
			throw new AiGenerationError("Build cancelled.", "cancelled");
		}
		const group = manifest.groups[idx];
		const phaseKey = `backend_${group.groupKey}`;
		const saved = await options.loadPhase?.<z.infer<typeof detailedPlannedFileSchema>[]>(phaseKey);
		if (saved) {
			allFiles.push(...saved);
			ctx.onActivity?.({
				kind: "checkpoint",
				message: `Reused backend checkpoint: ${group.title} (${idx + 1}/${manifest.groups.length})`,
			});
			await options.onProgress?.({
				currentItem: group.title,
				requestLabel: `Reusing backend group (${idx + 1}/${manifest.groups.length}): ${group.title}`,
				completedSteps: idx + 1,
				totalSteps: manifest.groups.length,
			});
			idx++;
			continue;
		}

		await options.onProgress?.({
			currentItem: group.title,
			requestLabel:
				manifest.groups.length > 1
					? `Planning backend group ${idx + 1}/${manifest.groups.length}: ${group.title}`
					: "Designing backend and database structure",
			completedSteps: idx,
			totalSteps: manifest.groups.length,
		});

		try {
			const planned = await planBackendGroupOnce(
				apiKey,
				ctx,
				requirements,
				architecture,
				group,
				manifest,
				allFiles,
			);
			await options.savePhase?.({
				phaseKey,
				phaseOrder: 3,
				status: "completed",
				artifact: planned,
			});
			allFiles.push(...planned);
			await options.onProgress?.({
				currentItem: group.title,
				requestLabel:
					manifest.groups.length > 1
						? `Completed backend group ${idx + 1}/${manifest.groups.length}: ${group.title}`
						: "Planned backend routes and migrations",
				completedSteps: idx + 1,
				totalSteps: manifest.groups.length,
			});
			if (manifest.groups.length > 1) {
				ctx.onActivity?.({
					kind: "checkpoint",
					message: `Checkpoint saved: backend group ${group.title} (${planned.length} file(s))`,
				});
			}
			idx++;
		} catch (error) {
			if (error instanceof AiGenerationError && error.reason === "truncated") {
				const pair = splitBackendGroup(group);
				if (pair) {
					await options.onSplit?.(group.groupKey, [pair[0].groupKey, pair[1].groupKey]);
					manifest.groups.splice(idx, 1, pair[0], pair[1]);
					await options.savePhase?.({ phaseKey, phaseOrder: 3, status: "split" });
					await options.savePhase?.({
						phaseKey: "backend_manifest",
						phaseOrder: 3,
						status: "completed",
						artifact: manifest,
					});
					ctx.onActivity?.({
						kind: "plan",
						message: `Backend group "${group.title}" exceeded output budget; split into ${pair[0].title} and ${pair[1].title}.`,
					});
					continue;
				}
			}
			throw error;
		}
	}

	return validateAndOrderBackendFiles(allFiles, ctx.existingPaths, ctx.protectedPaths, manifest.nextMigrationNumber);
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
	const cycle = detectPlannedFileCycles(writeFiles, knownPaths);
	if (cycle) {
		throw new AiGenerationError(`Planned files contain circular dependencies: ${cycle.join(" -> ")}.`, "validation_failed");
	}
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
