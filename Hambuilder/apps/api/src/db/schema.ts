import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { ProjectAiBatchItem } from "@hambuilder/shared-types";

export const user = sqliteTable("user", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	email: text("email").notNull().unique(),
	emailVerified: integer("emailVerified", { mode: "boolean" })
		.notNull()
		.default(false),
	image: text("image"),
	createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
	updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
});

export const session = sqliteTable(
	"session",
	{
		id: text("id").primaryKey(),
		expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
		token: text("token").notNull().unique(),
		createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
		ipAddress: text("ipAddress"),
		userAgent: text("userAgent"),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		activeOrganizationId: text("activeOrganizationId"),
	},
	(table) => [index("session_user_id_idx").on(table.userId)],
);

export const account = sqliteTable(
	"account",
	{
		id: text("id").primaryKey(),
		accountId: text("accountId").notNull(),
		providerId: text("providerId").notNull(),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: text("accessToken"),
		refreshToken: text("refreshToken"),
		idToken: text("idToken"),
		accessTokenExpiresAt: integer("accessTokenExpiresAt", {
			mode: "timestamp_ms",
		}),
		refreshTokenExpiresAt: integer("refreshTokenExpiresAt", {
			mode: "timestamp_ms",
		}),
		scope: text("scope"),
		password: text("password"),
		createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updatedAt", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [index("account_user_id_idx").on(table.userId)],
);

export const verification = sqliteTable(
	"verification",
	{
		id: text("id").primaryKey(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
		createdAt: integer("createdAt", { mode: "timestamp_ms" }),
		updatedAt: integer("updatedAt", { mode: "timestamp_ms" }),
	},
	(table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const rateLimit = sqliteTable("rateLimit", {
	id: text("id").primaryKey(),
	key: text("key").notNull(),
	count: integer("count").notNull(),
	lastRequest: integer("lastRequest").notNull(),
});

export const organization = sqliteTable("organization", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	slug: text("slug").notNull().unique(),
	logo: text("logo"),
	createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
	metadata: text("metadata"),
});

export const member = sqliteTable(
	"member",
	{
		id: text("id").primaryKey(),
		organizationId: text("organizationId")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("userId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		role: text("role").notNull(),
		createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("member_user_id_idx").on(table.userId),
		uniqueIndex("member_org_user_unique").on(
			table.organizationId,
			table.userId,
		),
	],
);

export const invitation = sqliteTable(
	"invitation",
	{
		id: text("id").primaryKey(),
		organizationId: text("organizationId")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		role: text("role").notNull(),
		status: text("status").notNull(),
		expiresAt: integer("expiresAt", { mode: "timestamp_ms" }).notNull(),
		createdAt: integer("createdAt", { mode: "timestamp_ms" }).notNull(),
		inviterId: text("inviterId")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("invitation_organization_id_idx").on(table.organizationId),
		index("invitation_email_idx").on(table.email),
	],
);

export const project = sqliteTable(
	"project",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		createdBy: text("created_by")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("project_organization_id_idx").on(table.organizationId),
		uniqueIndex("project_org_slug_unique").on(
			table.organizationId,
			table.slug,
		),
	],
);

export const projectMember = sqliteTable(
	"project_member",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		role: text("role", { enum: ["owner", "editor", "viewer"] }).notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("project_member_user_id_idx").on(table.userId),
		uniqueIndex("project_member_project_user_unique").on(
			table.projectId,
			table.userId,
		),
	],
);

export const aiBatchJob = sqliteTable(
	"ai_batch_job",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		createdBy: text("created_by")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		providerBatchId: text("provider_batch_id").notNull(),
		status: text("status", { enum: ["processing", "completed"] }).notNull(),
		promptCount: integer("prompt_count").notNull(),
		results: text("results", { mode: "json" }).$type<ProjectAiBatchItem[]>(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [index("ai_batch_job_project_id_idx").on(table.projectId)],
);

export const projectVersion = sqliteTable(
	"project_version",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		parentVersionId: text("parent_version_id"),
		revisionNumber: integer("revision_number").notNull(),
		checkpointType: text("checkpoint_type", {
			enum: ["init", "pre_ai", "post_ai", "manual", "restore"],
		}).notNull(),
		message: text("message").notNull(),
		manifestHash: text("manifest_hash").notNull(),
		manifestR2Key: text("manifest_r2_key").notNull(),
		fileCount: integer("file_count").notNull(),
		totalBytes: integer("total_bytes").notNull(),
		// JSON BuildRecord for AI builds (prompt, steps, summary); null for other checkpoints.
		buildJson: text("build_json"),
		createdBy: text("created_by")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("project_version_project_id_idx").on(table.projectId),
		uniqueIndex("project_version_project_rev_unique").on(
			table.projectId,
			table.revisionNumber,
		),
	],
);

export const projectFile = sqliteTable(
	"project_file",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		versionId: text("version_id")
			.notNull()
			.references(() => projectVersion.id, { onDelete: "cascade" }),
		path: text("path").notNull(),
		sha256: text("sha256").notNull(),
		sizeBytes: integer("size_bytes").notNull(),
		blobR2Key: text("blob_r2_key").notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("project_file_version_id_idx").on(table.versionId),
		uniqueIndex("project_file_version_path_unique").on(
			table.versionId,
			table.path,
		),
	],
);

export const projectHead = sqliteTable("project_head", {
	projectId: text("project_id")
		.primaryKey()
		.references(() => project.id, { onDelete: "cascade" }),
	currentVersionId: text("current_version_id")
		.notNull()
		.references(() => projectVersion.id, { onDelete: "restrict" }),
	undoVersionId: text("undo_version_id"),
	redoVersionId: text("redo_version_id"),
	updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const projectDeployment = sqliteTable(
	"project_deployment",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		versionId: text("version_id")
			.notNull()
			.references(() => projectVersion.id, { onDelete: "restrict" }),
		environment: text("environment", {
			enum: ["preview", "production"],
		}).notNull(),
		status: text("status", {
			enum: ["queued", "building", "validating", "live", "failed", "rolled_back"],
		}).notNull(),
		url: text("url"),
		cfDeploymentId: text("cf_deployment_id"),
		workerName: text("worker_name").notNull(),
		// Set only for custom-domain deployments, which run from a Workers for Platforms dispatch namespace.
		customDomain: text("custom_domain"),
		dispatchNamespace: text("dispatch_namespace"),
		errorMessage: text("error_message"),
		// D1 Time Travel bookmark of the database state after this deployment's migrations.
		dbBookmark: text("db_bookmark"),
		deployedBy: text("deployed_by")
			.notNull()
			.references(() => user.id, { onDelete: "restrict" }),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [index("project_deployment_project_id_idx").on(table.projectId)],
);

export const projectResource = sqliteTable(
	"project_resource",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		environment: text("environment", {
			enum: ["preview", "production"],
		}).notNull(),
		resourceType: text("resource_type", {
			enum: ["worker", "d1", "r2", "kv", "queue", "hyperdrive"],
		}).notNull(),
		resourceName: text("resource_name").notNull(),
		externalId: text("external_id"),
		configJson: text("config_json"),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [index("project_resource_project_id_idx").on(table.projectId)],
);

// Values are AES-GCM encrypted; the key lives in the SECRETS_ENCRYPTION_KEY Worker secret.
export const projectSecret = sqliteTable(
	"project_secret",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		ciphertext: text("ciphertext").notNull(),
		iv: text("iv").notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [uniqueIndex("project_secret_project_name_idx").on(table.projectId, table.name)],
);

// Per-user BYOK API key encrypted at rest via AES-GCM (SECRETS_ENCRYPTION_KEY).
export const userAiKey = sqliteTable("user_ai_key", {
	userId: text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	provider: text("provider", { enum: ["anthropic"] }).notNull().default("anthropic"),
	ciphertext: text("ciphertext").notNull(),
	iv: text("iv").notNull(),
	maskedHint: text("masked_hint").notNull(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const usageRecord = sqliteTable(
	"usage_record",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		projectId: text("project_id").references(() => project.id, {
			onDelete: "set null",
		}),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		kind: text("kind", {
			enum: ["ai_tokens", "storage_bytes", "deployment", "build_ms"],
		}).notNull(),
		quantity: integer("quantity").notNull(),
		metadataJson: text("metadata_json"),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("usage_record_org_id_idx").on(table.organizationId),
		index("usage_record_project_id_idx").on(table.projectId),
	],
);

export const auditLog = sqliteTable(
	"audit_log",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		projectId: text("project_id"),
		userId: text("user_id").notNull(),
		action: text("action").notNull(),
		resourceType: text("resource_type").notNull(),
		resourceId: text("resource_id").notNull(),
		ipAddress: text("ip_address"),
		metadataJson: text("metadata_json"),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("audit_log_org_id_idx").on(table.organizationId),
		index("audit_log_project_id_idx").on(table.projectId),
	],
);

export const authSchema = {
	account,
	invitation,
	member,
	organization,
	rateLimit,
	session,
	user,
	verification,
};

export const generationRun = sqliteTable(
	"generation_run",
	{
		id: text("id").primaryKey(),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		promptSha256: text("prompt_sha256").notNull(),
		baseVersionId: text("base_version_id"),
		mode: text("mode", { enum: ["frontend", "fullstack"] }).notNull(),
		complexity: text("complexity", { enum: ["simple", "standard", "complex"] }).notNull(),
		templateId: text("template_id", {
			enum: ["react-vite-tailwind", "fullstack-cloudflare", "hono-api"],
		}).notNull(),
		configJson: text("config_json").notNull(),
		status: text("status", {
			enum: ["queued", "running", "paused", "failed", "completed", "cancelled"],
		}).notNull(),
		currentStage: text("current_stage").notNull(),
		failureReason: text("failure_reason"),
		failedPhase: text("failed_phase"),
		errorMessage: text("error_message"),
		inputTokens: integer("input_tokens").notNull().default(0),
		outputTokens: integer("output_tokens").notNull().default(0),
		retryCount: integer("retry_count").notNull().default(0),
		reservedInputTokens: integer("reserved_input_tokens").notNull().default(0),
		reservedOutputTokens: integer("reserved_output_tokens").notNull().default(0),
		reservedRetries: integer("reserved_retries").notNull().default(0),
		splitCount: integer("split_count").notNull().default(0),
		repairCount: integer("repair_count").notNull().default(0),
		totalPlannedFiles: integer("total_planned_files").notNull().default(0),
		completedFiles: integer("completed_files").notNull().default(0),
		checkpointR2Key: text("checkpoint_r2_key").notNull(),
		resultVersionId: text("result_version_id"),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("generation_run_project_id_idx").on(table.projectId, table.createdAt),
		index("generation_run_status_idx").on(table.projectId, table.status),
	],
);

export const generationPhase = sqliteTable(
	"generation_phase",
	{
		id: text("id").primaryKey(),
		runId: text("run_id")
			.notNull()
			.references(() => generationRun.id, { onDelete: "cascade" }),
		phaseKey: text("phase_key").notNull(),
		phaseOrder: integer("phase_order").notNull(),
		status: text("status", {
			enum: ["pending", "running", "completed", "failed", "split"],
		}).notNull(),
		attempt: integer("attempt").notNull().default(0),
		artifactR2Key: text("artifact_r2_key"),
		errorReason: text("error_reason"),
		errorMessage: text("error_message"),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [uniqueIndex("generation_phase_run_key_unique").on(table.runId, table.phaseKey)],
);

export const generationFile = sqliteTable(
	"generation_file",
	{
		id: text("id").primaryKey(),
		runId: text("run_id")
			.notNull()
			.references(() => generationRun.id, { onDelete: "cascade" }),
		projectId: text("project_id")
			.notNull()
			.references(() => project.id, { onDelete: "cascade" }),
		path: text("path").notNull(),
		wave: integer("wave").notNull().default(0),
		action: text("action", { enum: ["create", "edit", "delete"] }).notNull(),
		status: text("status", { enum: ["pending", "generating", "completed", "failed"] }).notNull(),
		sha256: text("sha256"),
		blobR2Key: text("blob_r2_key"),
		attempt: integer("attempt").notNull().default(0),
		errorMessage: text("error_message"),
		updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [uniqueIndex("generation_file_run_path_unique").on(table.runId, table.path)],
);

export const projectGenerationLock = sqliteTable("project_generation_lock", {
	projectId: text("project_id")
		.primaryKey()
		.references(() => project.id, { onDelete: "cascade" }),
	runId: text("run_id").notNull(),
	fencingToken: integer("fencing_token").notNull().default(1),
	lockedBy: text("locked_by").notNull(),
	lockedUntil: integer("locked_until", { mode: "timestamp_ms" }).notNull(),
	updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

export const aiBudgetReservation = sqliteTable(
	"ai_budget_reservation",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		projectId: text("project_id").notNull(),
		reservedTokens: integer("reserved_tokens").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
	},
	(table) => [
		index("ai_budget_reservation_org_idx").on(table.organizationId, table.expiresAt),
		index("ai_budget_reservation_proj_idx").on(table.projectId, table.expiresAt),
	],
);
