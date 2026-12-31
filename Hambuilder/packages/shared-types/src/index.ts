import { z } from "zod";

export const healthResponseSchema = z.object({
	status: z.literal("ok"),
	service: z.literal("builder-api"),
	timestamp: z.iso.datetime(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const apiErrorResponseSchema = z.object({
	error: z.string().min(1),
});

export const authSessionResponseSchema = z
	.object({
		user: z.object({
			id: z.string().min(1),
			name: z.string(),
			email: z.string().email(),
		}),
	})
	.nullable();

export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;

export const organizationResponseSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	slug: z.string().min(1),
});

export type OrganizationResponse = z.infer<typeof organizationResponseSchema>;

export type ApiErrorResponse = z.infer<typeof apiErrorResponseSchema>;

const projectNameSchema = z
	.string()
	.trim()
	.min(1, "Enter a project name.")
	.max(80, "Project names can be up to 80 characters.");
const projectDescriptionSchema = z.string().trim().max(500);
const identifierSchema = z.string().trim().min(1).max(128);

// Prompt limits. Lengths are counted in Unicode code points, so an emoji or accented letter counts once.
// Prompts are never truncated: a prompt over the limit is rejected with the message below.
export const MAX_PROMPT_CHARACTERS = 20_000;
export const MAX_PLAN_CHARACTERS = 32_000;
export const PROJECT_TITLE_MAX_CHARACTERS = 60;
export const PROMPT_TOO_LONG_MESSAGE = `Prompts can be up to ${MAX_PROMPT_CHARACTERS.toLocaleString("en-US")} characters. Shorten the prompt or add the extra details in a follow-up message.`;

export function countCharacters(value: string): number {
	return [...value].length;
}

export const promptSchema = z
	.string()
	.trim()
	.min(1, "Describe the app you want to build.")
	.refine((value) => countCharacters(value) <= MAX_PROMPT_CHARACTERS, PROMPT_TOO_LONG_MESSAGE);

// A short project title taken from the prompt's first line with content. It never depends on the full prompt
// length, and the prompt itself is stored unchanged.
export function deriveProjectTitle(prompt: string): string {
	const firstLine = prompt
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => /[\p{L}\p{N}]/u.test(line));
	const plain = (firstLine ?? "")
		.replace(/^#{1,6}\s+/, "")
		.replace(/^(?:[-*+>]|\d+[.)])\s+/, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/[*_`~#]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!plain) return "New app";
	const characters = [...plain];
	if (characters.length <= PROJECT_TITLE_MAX_CHARACTERS) return plain;
	const cut = characters.slice(0, PROJECT_TITLE_MAX_CHARACTERS - 1).join("");
	const boundary = cut.lastIndexOf(" ");
	return `${(boundary > 20 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

export const cloudTierSchema = z.enum(["normal", "pro"]);

export type CloudTier = z.infer<typeof cloudTierSchema>;

export const projectCreateRequestSchema = z
	.object({
		organizationId: identifierSchema,
		name: projectNameSchema,
		description: projectDescriptionSchema.optional(),
		cloudTier: cloudTierSchema.optional(),
	})
	.strict();

export const projectUpdateRequestSchema = z
	.object({
		name: projectNameSchema.optional(),
		description: projectDescriptionSchema.nullable().optional(),
		cloudTier: cloudTierSchema.optional(),
	})
	.strict()
	.refine(
		(value) => value.name !== undefined || value.description !== undefined || value.cloudTier !== undefined,
		"At least one field must be provided.",
	);

export const projectResponseSchema = z.object({
	id: identifierSchema,
	organizationId: identifierSchema,
	name: projectNameSchema,
	slug: z.string().min(1),
	description: projectDescriptionSchema.nullable(),
	cloudTier: cloudTierSchema.default("normal"),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
});

export type ProjectResponse = z.infer<typeof projectResponseSchema>;

export const projectMemberRequestSchema = z
	.object({
		userId: identifierSchema,
		role: z.enum(["editor", "viewer"]),
	})
	.strict();

export const projectMemberResponseSchema = z.object({
	userId: identifierSchema,
	role: z.enum(["owner", "editor", "viewer"]),
});

export const projectAiRequestSchema = z.object({
	prompt: promptSchema,
}).strict();

export const projectAiResponseSchema = z.object({
	text: z.string().min(1).max(60000),
	finishReason: z.string().min(1).max(64),
});

export const MAX_AI_BATCH_PROMPTS = 10;

export const projectAiBatchRequestSchema = z.object({
	prompts: z
		.array(promptSchema)
		.min(1, "Add at least one prompt.")
		.max(MAX_AI_BATCH_PROMPTS, `A batch can have up to ${MAX_AI_BATCH_PROMPTS} prompts.`),
}).strict();

export const projectAiBatchItemSchema = z.discriminatedUnion("status", [
	projectAiResponseSchema.extend({
		index: z.number().int().nonnegative(),
		status: z.literal("succeeded"),
	}),
	z.object({
		index: z.number().int().nonnegative(),
		status: z.literal("failed"),
		error: z.string().min(1).max(200),
	}),
]);

export type ProjectAiBatchItem = z.infer<typeof projectAiBatchItemSchema>;

export const projectAiBatchResultsResponseSchema = z.object({
	results: z.array(projectAiBatchItemSchema),
});

export const projectAiBatchJobResponseSchema = z.object({
	id: identifierSchema,
	status: z.enum(["processing", "completed"]),
	promptCount: z.number().int().positive(),
	results: z.array(projectAiBatchItemSchema).nullable(),
});

export const stackSelectionSchema = z.object({
	templateId: z.enum(["react-vite-tailwind", "fullstack-cloudflare", "fullstack-postgres", "hono-api"]),
	frontend: z.boolean(),
	backend: z.boolean(),
	database: z.enum(["none", "d1", "hyperdrive-postgres"]),
	auth: z.boolean(),
	storage: z.enum(["none", "r2"]),
	optionalServices: z.array(
		z.enum(["queues", "durable-objects", "kv", "workflows", "containers"]),
	),
});

export type StackSelection = z.infer<typeof stackSelectionSchema>;

export const checkpointTypeSchema = z.enum([
	"init",
	"pre_ai",
	"post_ai",
	"manual",
	"restore",
]);

export type CheckpointType = z.infer<typeof checkpointTypeSchema>;

export const projectFileInputSchema = z.object({
	path: z.string().min(1).max(1024),
	content: z.string().max(512_000),
});

export const projectFileMetaSchema = z.object({
	path: z.string().min(1),
	sha256: z.string().length(64),
	sizeBytes: z.number().int().nonnegative(),
});

export type ProjectFileMeta = z.infer<typeof projectFileMetaSchema>;

export const buildStepSchema = z.object({
	action: z.enum(["planned", "read", "created", "edited", "fixed", "deleted", "note"]),
	path: z.string().max(1024).optional(),
	message: z.string().max(4000).optional(),
});

// Bounded image budget for version build records so D1 rows stay well below SQLite limits.
export const MAX_BUILD_RECORD_IMAGES_BASE64_CHARS = 400_000;

// A screenshot or mockup pasted into the build chat. Data is base64 without the data: prefix.
export const imageAttachmentSchema = z.object({
	mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
	data: z.string().min(1).max(7_000_000),
});

// What one build did: the user's request, each step the generator took, and its final summary.
export const buildRecordSchema = z.object({
	// The stored request is the trimmed prompt, so it is within the prompt limit. UTF-16 length is at most twice the code point count.
	prompt: z.string().max(MAX_PROMPT_CHARACTERS * 2),
	summary: z.string().max(4000),
	steps: z.array(buildStepSchema).max(600),
	images: z.array(imageAttachmentSchema).max(4).optional(),
});

export type BuildStep = z.infer<typeof buildStepSchema>;
export type BuildRecord = z.infer<typeof buildRecordSchema>;

export const projectVersionSchema = z.object({
	id: identifierSchema,
	projectId: identifierSchema,
	parentVersionId: identifierSchema.nullable(),
	revisionNumber: z.number().int().positive(),
	checkpointType: checkpointTypeSchema,
	message: z.string().min(1).max(240),
	manifestHash: z.string().length(64),
	build: buildRecordSchema.nullish(),
	fileCount: z.number().int().nonnegative(),
	totalBytes: z.number().int().nonnegative(),
	createdAt: z.iso.datetime(),
});

export type ProjectVersion = z.infer<typeof projectVersionSchema>;

export const commitRevisionRequestSchema = z
	.object({
		message: z.string().trim().min(1).max(240),
		checkpointType: checkpointTypeSchema.default("manual"),
		upsertFiles: z.array(projectFileInputSchema).max(100).default([]),
		deletePaths: z.array(z.string().min(1).max(1024)).max(100).default([]),
		// The version the edit was made on. Omitted by older clients; null means the project had no version yet.
		expectedVersionId: identifierSchema.nullable().optional(),
	})
	.strict();

export const dependencySyncRequestSchema = z
	.object({
		files: z.array(projectFileInputSchema).max(100),
	})
	.strict();

export const restoreVersionRequestSchema = z
	.object({
		targetVersionId: identifierSchema,
	})
	.strict();

export const versionDiffResponseSchema = z.object({
	fromVersionId: identifierSchema,
	toVersionId: identifierSchema,
	added: z.array(z.string()),
	modified: z.array(z.string()),
	deleted: z.array(z.string()),
});

export const structuredGenerateRequestSchema = z
	.object({
		prompt: promptSchema,
		templateId: z
			.enum(["auto", "react-vite-tailwind", "fullstack-cloudflare", "fullstack-postgres", "hono-api"])
			.default("auto"),
		cloudTier: cloudTierSchema.optional(),
		// The approved plan comes from the planner, so it may be longer than a typed prompt.
		plan: z
			.string()
			.trim()
			.min(1, "The approved plan is empty.")
			.refine((value) => countCharacters(value) <= MAX_PLAN_CHARACTERS, "The approved plan is too long.")
			.optional(),
		images: z.array(imageAttachmentSchema).max(4, "Attach up to 4 images.").optional(),
		imagePreviews: z.array(imageAttachmentSchema).max(4, "Attach up to 4 images.").optional(),
	})
	.strict();

export const projectPlanRequestSchema = z
	.object({
		prompt: promptSchema,
	})
	.strict();

export const projectPlanResponseSchema = z.object({
	plan: z.string().min(1),
});

export const deploymentEnvironmentSchema = z.enum(["preview", "production"]);

// Lowercase DNS hostname such as app.example.com. Apex and wildcard hostnames are not accepted.
const CUSTOM_DOMAIN_PATTERN = /^(?=.{4,253}$)(?!-)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/;

export const customDomainSchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(CUSTOM_DOMAIN_PATTERN, "Enter a hostname such as app.example.com.");

export const deploymentCreateRequestSchema = z
	.object({
		environment: deploymentEnvironmentSchema,
		versionId: identifierSchema.optional(),
		// Only production deployments can use a custom domain. Served from the generated-apps dispatch namespace.
		customDomain: customDomainSchema.optional(),
	})
	.strict()
	.refine((body) => body.customDomain === undefined || body.environment === "production", {
		message: "Custom domains are only available for production deployments.",
		path: ["customDomain"],
	});

export const deploymentRollbackRequestSchema = z
	.object({
		targetDeploymentId: identifierSchema,
		// Also restores the database to the snapshot taken after the target deployment's migrations.
		// Data written after that point is discarded, so this is opt-in.
		restoreDatabase: z.boolean().optional(),
	})
	.strict();

export const projectDeploymentListSchema = z.object({ deployments: z.array(z.lazy(() => projectDeploymentSchema)) });

export const projectDeploymentSchema = z.object({
	id: identifierSchema,
	projectId: identifierSchema,
	versionId: identifierSchema,
	environment: deploymentEnvironmentSchema,
	status: z.enum(["queued", "building", "validating", "live", "failed", "rolled_back"]),
	url: z.string().nullable(),
	customDomain: z.string().nullable(),
	workerName: z.string(),
	errorMessage: z.string().nullable(),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
});

export type ProjectDeployment = z.infer<typeof projectDeploymentSchema>;

export const databaseBackupRequestSchema = z
	.object({
		environment: deploymentEnvironmentSchema,
	})
	.strict();

export const databaseRestoreRequestSchema = z
	.object({
		backupKey: z.string().min(1).max(512),
	})
	.strict();

export const projectDatabaseSchema = z.object({
	provisioned: z.boolean(),
	databaseName: z.string().nullable(),
	tables: z.array(z.object({ name: z.string(), rowCount: z.number().int().nonnegative() })),
});

export type ProjectDatabase = z.infer<typeof projectDatabaseSchema>;

export const projectDatabaseTableSchema = z.object({
	name: z.string(),
	columns: z.array(z.string()),
	primaryKey: z.string().nullable(),
	rows: z.array(z.record(z.string(), z.unknown())),
	totalRows: z.number().int().nonnegative(),
});

export type ProjectDatabaseTable = z.infer<typeof projectDatabaseTableSchema>;

export const projectDatabaseRowSchema = z.record(z.string(), z.unknown());

export const projectDatabaseRowResponseSchema = z.object({ row: projectDatabaseRowSchema });

export const projectBackendSchema = z.object({
	hasBackend: z.boolean(),
	features: z.object({ auth: z.boolean(), storage: z.boolean() }),
	migrations: z.array(z.string()),
	routes: z.array(z.object({ method: z.string(), path: z.string() })),
	storageBucket: z.string().nullable(),
});

export type ProjectBackend = z.infer<typeof projectBackendSchema>;

export const projectSecretNamePattern = /^[A-Z][A-Z0-9_]{0,63}$/;

export const projectSecretSchema = z.object({
	name: z.string(),
	updatedAt: z.string(),
});

export const projectSecretListSchema = z.object({ secrets: z.array(projectSecretSchema) });

export const projectSecretUpsertSchema = z
	.object({ value: z.string().min(1).max(4096) })
	.strict();

export type ProjectSecret = z.infer<typeof projectSecretSchema>;

export const projectStorageBucketSchema = z.object({ bucketName: z.string() });

export const previewAuthRequestSchema = z
	.object({
		action: z.enum(["signup", "login", "logout", "me"]),
		email: z.string().max(320).optional(),
		password: z.string().max(200).optional(),
		name: z.string().max(80).optional(),
		token: z.string().max(200).optional(),
	})
	.strict();

export type PreviewAuthRequest = z.infer<typeof previewAuthRequestSchema>;

export const previewAuthResponseSchema = z.object({
	user: z.object({ id: z.string(), email: z.string(), name: z.string() }).nullable(),
	token: z.string().nullable(),
});

export type PreviewAuthResponse = z.infer<typeof previewAuthResponseSchema>;

export const projectSqlRequestSchema = z.object({ sql: z.string().min(1).max(20000) }).strict();

export const projectSqlResultSchema = z.object({
	statements: z.number().int().nonnegative(),
	columns: z.array(z.string()),
	rows: z.array(z.record(z.string(), z.unknown())),
});

export type ProjectSqlResult = z.infer<typeof projectSqlResultSchema>;

// Saves SQL as the next numbered migration (migrations/NNNN_name.sql) in the project's source.
export const projectMigrationRequestSchema = z
	.object({
		name: z
			.string()
			.trim()
			.regex(/^[a-z][a-z0-9_]{0,39}$/, "Use lowercase letters, numbers and underscores."),
		sql: z.string().trim().min(1).max(64000),
	})
	.strict();

export const projectMigrationResultSchema = z.object({
	path: z.string().min(1),
	versionId: z.string().min(1),
});

export type ProjectMigrationResult = z.infer<typeof projectMigrationResultSchema>;

export const projectDatabaseAskRequestSchema = z.object({ question: z.string().trim().min(1).max(1000) }).strict();

export const projectDatabaseAskResultSchema = z.object({
	answer: z.string(),
	sql: z.string().nullable(),
	columns: z.array(z.string()),
	rows: z.array(z.record(z.string(), z.unknown())),
});

export type ProjectDatabaseAskResult = z.infer<typeof projectDatabaseAskResultSchema>;

export type ProjectDatabaseRow = z.infer<typeof projectDatabaseRowSchema>;

// Where each environment lives. Preview data is stored in the browser; production is a Cloudflare D1 database
// (Normal Cloud) or a PostgreSQL database connected via Cloudflare Hyperdrive (Cloud Pro).
export const projectEnvironmentsSchema = z.object({
	cloudTier: cloudTierSchema.default("normal"),
	preview: z.object({
		location: z.literal("browser"),
		storage: z.enum(["indexeddb", "memory"]),
		databaseEngine: z.enum(["sqlite", "pglite"]).default("sqlite"),
	}),
	production: z.object({
		provisioned: z.boolean(),
		databaseName: z.string().nullable(),
		databaseEngine: z.enum(["d1", "postgres"]).default("d1"),
		hyperdriveConfigured: z.boolean().default(false),
	}),
});

export type ProjectEnvironments = z.infer<typeof projectEnvironmentsSchema>;

// Step one of "ask": the server plans a read-only SELECT from the schema. The browser runs it locally.
export const databaseAskPlanRequestSchema = z
	.object({
		question: z.string().trim().min(1).max(1000),
		tables: z
			.array(
				z.object({
					name: z.string().max(128),
					rowCount: z.number().int().nonnegative(),
					columns: z.array(z.string().max(128)).max(200),
				}),
			)
			.max(20),
	})
	.strict();

export const databaseAskPlanResponseSchema = z.object({
	sql: z.string().nullable(),
	reason: z.string().nullable(),
});

// Step two of "ask": the server writes the answer from the rows the browser returned.
export const databaseAskAnswerRequestSchema = z
	.object({
		question: z.string().trim().min(1).max(1000),
		sql: z.string().min(1).max(4000),
		columns: z.array(z.string().max(128)).max(200),
		rows: z.array(z.record(z.string(), z.unknown())).max(50),
	})
	.strict();

export const databaseAskAnswerResponseSchema = z.object({ answer: z.string() });

export const databaseBackupSchema = z.object({
	key: z.string(),
	environment: deploymentEnvironmentSchema,
	bytes: z.number().int().nonnegative(),
	createdAt: z.string(),
});

export const databaseBackupListSchema = z.object({ backups: z.array(databaseBackupSchema) });

export type DatabaseBackup = {
	key: string;
	environment: "preview" | "production";
	bytes: number;
	createdAt: string;
};

export const sandboxBuildRequestSchema = z
	.object({
		versionId: identifierSchema.optional(),
	})
	.strict();

export const sandboxBuildStepSchema = z.object({
	name: z.string(),
	ok: z.boolean(),
	output: z.string(),
});

export const sandboxBuildResponseSchema = z.object({
	success: z.boolean(),
	durationMs: z.number().int().nonnegative(),
	steps: z.array(sandboxBuildStepSchema),
});

export type SandboxBuildResponse = z.infer<typeof sandboxBuildResponseSchema>;

export const aiFailureReasonSchema = z.enum([
	"truncated",
	"timeout",
	"network",
	"http",
	"rate_limited",
	"invalid_output",
	"validation_failed",
	"budget_exceeded",
	"conflict",
	"cancelled",
	"unknown",
]);

export type AiFailureReason = z.infer<typeof aiFailureReasonSchema>;

export const generationStageSchema = z.enum([
	"analyzing_requirements",
	"planning_architecture",
	"planning_backend",
	"planning_files",
	"generating_files",
	"validating_dependencies",
	"checking_integration",
	"repairing_errors",
	"saving_app",
	"completed",
	"failed",
	"cancelled",
]);

export type GenerationStage = z.infer<typeof generationStageSchema>;

export const generationRunStatusSchema = z.enum([
	"queued",
	"running",
	"paused",
	"failed",
	"completed",
	"cancelled",
]);

export type GenerationRunStatus = z.infer<typeof generationRunStatusSchema>;

export const generationRunSummarySchema = z.object({
	id: identifierSchema,
	projectId: identifierSchema,
	baseVersionId: identifierSchema.nullable(),
	status: generationRunStatusSchema,
	currentStage: generationStageSchema,
	complexity: z.enum(["simple", "standard", "complex"]),
	mode: z.enum(["frontend", "fullstack"]),
	templateId: z.enum(["react-vite-tailwind", "fullstack-cloudflare", "fullstack-postgres", "hono-api"]),
	failureReason: aiFailureReasonSchema.nullable(),
	failedPhase: z.string().nullable(),
	errorMessage: z.string().nullable(),
	totalPlannedFiles: z.number().int().nonnegative(),
	completedFiles: z.number().int().nonnegative(),
	inputTokens: z.number().int().nonnegative(),
	outputTokens: z.number().int().nonnegative(),
	retryCount: z.number().int().nonnegative(),
	splitCount: z.number().int().nonnegative(),
	repairCount: z.number().int().nonnegative(),
	resultVersionId: identifierSchema.nullable(),
	resumable: z.boolean(),
	activeElapsedMs: z.number().int().nonnegative().default(0),
	pausedDurationMs: z.number().int().nonnegative().default(0),
	activeSegmentStartedAt: z.number().int().nonnegative().nullable().default(null),
	lastCompletedStage: generationStageSchema.nullable().default(null),
	baseVersionCompatible: z.boolean().default(true),
	checkpointExpired: z.boolean().default(false),
	lockHeld: z.boolean().default(false),
	stageDurationsMs: z.record(z.string(), z.number().int().nonnegative()).default({}),
	resumeAfterAt: z.iso.datetime().nullable().default(null),
	expiresAt: z.iso.datetime(),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
});

export type GenerationRunSummary = z.infer<typeof generationRunSummarySchema>;

export const generationRunListSchema = z.object({
	runs: z.array(generationRunSummarySchema),
});

export type GenerationPhaseStatus = "started" | "completed" | "heartbeat" | "paused" | "cancelled" | "failed";

export type GenerationProgressEvent = {
	stage: GenerationStage;
	phaseStatus?: GenerationPhaseStatus;
	stageStartedAt?: number;
	runStartedAt?: number;
	priorActiveMs?: number;
	pausedDurationMs?: number;
	lastCompletedStage?: GenerationStage | null;
	stageDurationsMs?: Record<string, number>;
	currentItem?: string;
	completedFiles?: number;
	totalPlannedFiles?: number;
	completedSteps?: number;
	totalSteps?: number;
	stepUnit?: string;
	activeFiles?: string[];
	waitingOnModel?: boolean;
	requestLabel?: string;
	heartbeat?: boolean;
	reason?: AiFailureReason;
	errorMessage?: string;
	resumable?: boolean;
	resumeAfterAt?: string | null;
	timestamp?: number;
};

export type GenerationActivity = {
	kind: "plan" | "read" | "write" | "repair" | "done" | "retry" | "checkpoint" | "validate";
	path?: string;
	message?: string;
	stage?: GenerationStage;
	attempt?: number;
	maxAttempts?: number;
	timestamp?: number;
};

export * from "./dependencies";

/** Strips infrastructure provider and runtime names from user-facing text. */
export function sanitizeUserFacingText(text: string): string {
	return text
		.replace(/\bcloudflare\s+d1\b/gi, "database")
		.replace(/\bd1\s+database\b/gi, "database")
		.replace(/\b(?:in|into|from|to|on|with|via|using)\s+d1\b/gi, (match) => {
			const idx = match.lastIndexOf(" ");
			return `${match.slice(0, idx)} the database`;
		})
		.replace(/\bd1\b/gi, "database")
		.replace(/\bcloudflare\b/gi, "")
		.replace(/\bhono\b/gi, "")
		.replace(/\bwrangler\b/gi, "")
		.replace(/\bworkers?\b/gi, "")
		.replace(/\(\s*\+/g, "(")
		.replace(/\+\s*\)/g, ")")
		.replace(/\+\s*\+/g, "+")
		.replace(/\(\s*\)/g, "")
		.replace(/[ \t]{2,}/g, " ")
		.replace(/ +([.,;:!?])/g, "$1")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
