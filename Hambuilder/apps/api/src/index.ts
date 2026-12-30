import { zValidator } from "@hono/zod-validator";
import { drizzle } from "drizzle-orm/d1";
import { and, desc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { createMiddleware } from "hono/factory";
import type { z } from "zod";
import {
	apiErrorResponseSchema,
	byokSaveRequestSchema,
	byokStatusSchema,
	byokToggleRequestSchema,
	DependencyError,
	dependencySyncRequestSchema,
	commitRevisionRequestSchema,
	deploymentCreateRequestSchema,
	deploymentRollbackRequestSchema,
	healthResponseSchema,
	projectAiBatchJobResponseSchema,
	projectAiBatchRequestSchema,
	projectAiBatchResultsResponseSchema,
	projectAiRequestSchema,
	projectCreateRequestSchema,
	projectMemberRequestSchema,
	projectMemberResponseSchema,
	projectResponseSchema,
	projectUpdateRequestSchema,
	restoreVersionRequestSchema,
	databaseBackupRequestSchema,
	databaseRestoreRequestSchema,
	projectDatabaseSchema,
	projectDatabaseRowResponseSchema,
	projectDatabaseRowSchema,
	projectDatabaseTableSchema,
	projectBackendSchema,
	projectSecretListSchema,
	projectSecretUpsertSchema,
	projectStorageBucketSchema,
	previewAuthRequestSchema,
	previewAuthResponseSchema,
	projectDatabaseAskRequestSchema,
	projectDatabaseAskResultSchema,
	projectPlanRequestSchema,
	projectPlanResponseSchema,
	projectSqlRequestSchema,
	projectMigrationRequestSchema,
	projectMigrationResultSchema,
	projectSqlResultSchema,
	sandboxBuildRequestSchema,
	structuredGenerateRequestSchema,
	databaseAskPlanRequestSchema,
	databaseAskPlanResponseSchema,
	databaseAskAnswerRequestSchema,
	databaseAskAnswerResponseSchema,
	projectEnvironmentsSchema,
	type ProjectAiBatchItem,
} from "@hambuilder/shared-types";
import { InvalidProjectPathError } from "@hambuilder/virtual-fs";
import { AuthConfigurationError, createAuth } from "./auth";
import { aiBatchJob, auditLog, member, project, projectMember, usageRecord } from "./db/schema";
import {
	AiGenerationError,
	answerDatabaseQuestion,
	fetchAppCodeBatchResults,
	generateAppCode,
	generateAppCodeBatch,
	generateProjectPlan,
	generateStructuredAppChanges,
	planDatabaseQuery,
	retrieveAppCodeBatch,
	submitAppCodeBatch,
} from "./ai/anthropic";
import { findSyntaxErrors } from "./ai/code-validation";
import { cachedMetadataLookup, fetchPackageMetadata, r2MetadataCache, syncDependencies } from "./build/dependency-sync";
import { syncSavedDependencies } from "./build/revision-dependencies";
import {
	handleBuildQueue,
	handleCancelGeneration,
	handleGenerateProject,
	handleGenerateProjectStream,
	handleGetGeneration,
	handleGetGenerationEvents,
	handleListGenerations,
	handleResumeGeneration,
	runAiBudgetCheck,
	trackAiTokenUsage,
} from "./ai/routes";
import { GenerationRunnerDO } from "./ai/runner-do";
import {
	CheckpointIncompatibleError,
	GenerationCancelledError,
	GenerationConflictError,
	reserveAiCallBudget,
	settleAiCallBudget,
	StaleGenerationExecutionError,
} from "./ai/checkpoint-store";
import { revisionMessage } from "./ai/build-record";
import { createBuildRecorder } from "./ai/build-record";
import { nextMigrationPath } from "./database/migrations";
import {
	DeploymentBuildError,
	DeploymentConfigError,
	DeploymentFailedError,
	deployProjectVersion,
	listDeployments,
	rollbackDeployment,
} from "./deploy/cloudflare";
import {
	DatabaseRecoveryError,
	createDatabaseBackup,
	listDatabaseBackups,
	restoreDatabaseFromBackup,
} from "./cloudflare/database-recovery";
import { PreviewAuthError, runPreviewAuth } from "./cloudflare/preview-auth";
import { ensureProjectBucket, findProjectBucket } from "./cloudflare/r2";
import {
	type CloudflareCredentials,
	D1ProvisioningError,
	applyD1Migrations,
	restoreD1Bookmark,
	assertReadOnlySelect,
	deleteD1Row,
	D1ReadOnlyError,
	D1RowError,
	ensureProjectDatabase,
	executeD1Statement,
	findProjectDatabase,
	insertD1Row,
	isTransactionControlStatement,
	listD1Tables,
	readD1Row,
	readD1TableRows,
	splitSqlStatements,
	updateD1Row,
} from "./cloudflare/d1";
import {
	BuildSandboxContainer,
	SandboxUnavailableError,
	runSandboxBuild,
} from "./sandbox/runner";
import { recordAuditLog, recordUsage } from "./security/audit";
import {
	deleteUserByokKey,
	getUserByokStatus,
	resolveEffectiveAnthropicKey,
	saveUserByokKey,
	setUserByokEnabled,
} from "./secrets/byok";
import {
	deleteProjectSecret,
	listProjectSecrets,
	saveProjectSecret,
	SecretError,
} from "./secrets/service";
import {
	StorageQuotaExceededError,
	StorageUnavailableError,
	requireStorageBucket,
} from "./storage/r2";
import {
	STARTER_TEMPLATES,
	FULLSTACK_PROTECTED_PATHS,
	FULLSTACK_AUTH_CONTRACTS,
	enforceAuthContracts,
	selectStackForPrompt,
	templateShellPaths,
	type StarterTemplateId,
} from "./templates/registry";
import {
	VersionNotFoundError,
	commitRevision,
	diffVersions,
	exportProjectBundle,
	getCurrentHead,
	RevisionConflictError,
	getFileContent,
	getVersionFiles,
	initProjectFromTemplate,
	listVersions,
	restoreVersion,
} from "./vcs/service";

type AppEnvironment = {
	Bindings: Env;
	Variables: {
		requestId: string;
		userId: string;
	};
};

const app = new Hono<AppEnvironment>();

app.use("/api/*", async (context, next) => {
	const requestId = crypto.randomUUID();
	context.set("requestId", requestId);
	context.header("X-Request-ID", requestId);
	context.header("X-Content-Type-Options", "nosniff");
	context.header("Referrer-Policy", "strict-origin-when-cross-origin");
	context.header("X-Frame-Options", "DENY");
	context.header("Cache-Control", "no-store");
	await next();
});

// Each limit returns a JSON error that says what to change, instead of a plain-text 413.
function requestBodyLimit(maxBytes: number, message: string) {
	return bodyLimit({
		maxSize: maxBytes,
		onError: (context) => context.json(apiErrorResponseSchema.parse({ error: message }), 413),
	});
}

// Chat screenshots travel as base64 inside the generate request (up to 4 images of 5 MB each),
// so the generate routes allow a larger body. A batch of MAX_AI_BATCH_PROMPTS long prompts can reach
// about 800 KB of UTF-8, so batches get 1 MB. Every other API route keeps the 512 KB limit.
const defaultBodyLimit = requestBodyLimit(512 * 1024, "This request is too large. Send less than 512 KB.");
const promptBatchBodyLimit = requestBodyLimit(
	1024 * 1024,
	"This batch is too large. Shorten the prompts or send fewer of them.",
);
const generateBodyLimit = requestBodyLimit(
	30 * 1024 * 1024,
	"This build is too large. Attach fewer or smaller images.",
);
app.use("/api/*", (context, next) => {
	const path = context.req.path;
	const limit = /\/generate(\/stream)?$/.test(path)
		? generateBodyLimit
		: /\/ai\/batch(-jobs)?$/.test(path)
			? promptBatchBodyLimit
			: defaultBodyLimit;
	return limit(context, next);
});

app.get("/api/health", (context) => {
	const response = healthResponseSchema.parse({
		status: "ok",
		service: "builder-api",
		timestamp: new Date().toISOString(),
	});

	return context.json(response);
});

app.on(["GET", "POST"], "/api/auth/*", async (context) => {
	try {
		return await createAuth(context.env).handler(context.req.raw);
	} catch (error) {
		if (error instanceof AuthConfigurationError) {
			return context.json(
				apiErrorResponseSchema.parse({
					error: "Authentication is not configured.",
				}),
				503,
			);
		}

		throw error;
	}
});

function createSessionMiddleware(disableCookieCache: boolean) {
	return createMiddleware<AppEnvironment>(async (context, next) => {
		let auth: ReturnType<typeof createAuth>;
		try {
			auth = createAuth(context.env);
		} catch (error) {
			if (error instanceof AuthConfigurationError) {
				return context.json(
					apiErrorResponseSchema.parse({
						error: "Authentication is not configured.",
					}),
					503,
				);
			}

			throw error;
		}

		const session = await auth.api.getSession({
			headers: context.req.raw.headers,
			...(disableCookieCache ? { query: { disableCookieCache: true } } : {}),
		});
		if (!session) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Authentication required." }),
				401,
			);
		}

		context.set("userId", session.user.id);
		await next();
	});
}

const requireSession = createSessionMiddleware(false);
// Security-sensitive credential/key routes bypass short-TTL cookieCache to ensure immediate D1 session revocation checks.
const requireStrictSession = createSessionMiddleware(true);

const requireSameOrigin = createMiddleware<AppEnvironment>(async (context, next) => {
	const requestOrigin = context.req.header("origin");
	const appOrigin = context.env.APP_ORIGIN;

	let expectedOrigin: string;
	try {
		expectedOrigin = new URL(appOrigin).origin;
	} catch {
		return context.json(
			apiErrorResponseSchema.parse({
				error: "Authentication is not configured.",
			}),
			503,
		);
	}

	if (!requestOrigin || requestOrigin !== expectedOrigin) {
		return context.json(
			apiErrorResponseSchema.parse({ error: "Request origin is not allowed." }),
			403,
		);
	}

	await next();
});

function projectPayload(row: typeof project.$inferSelect) {
	return projectResponseSchema.parse({
		id: row.id,
		organizationId: row.organizationId,
		name: row.name,
		slug: row.slug,
		description: row.description,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	});
}

// Names the first field that failed and why, e.g. "prompts[2]: Describe the app you want to build."
type ValidationIssue = { code: string; message: string; path: ReadonlyArray<PropertyKey>; keys?: string[] };

function describeInvalidBody(error: { issues: ReadonlyArray<ValidationIssue> } | undefined): string {
	const issue = error?.issues[0];
	if (!issue) return "Invalid request body.";
	if (issue.code === "unrecognized_keys") {
		const keys = issue.keys ?? [];
		return `Unrecognized field${keys.length > 1 ? "s" : ""}: ${keys.join(", ")}.`;
	}
	let field = "";
	for (const part of issue.path) {
		field += typeof part === "number" ? `[${part}]` : field ? `.${String(part)}` : String(part);
	}
	return field ? `${field}: ${issue.message}` : issue.message;
}

function invalidBodyResponse(context: Context, error?: { issues: ReadonlyArray<ValidationIssue> }) {
	return context.json(
		apiErrorResponseSchema.parse({ error: describeInvalidBody(error) }),
		400,
	);
}

app.get("/api/projects", requireSession, async (context) => {
	const db = drizzle(context.env.DB);
	const rows = await db
		.select({ project })
		.from(projectMember)
		.innerJoin(project, eq(projectMember.projectId, project.id))
		.innerJoin(
			member,
			and(
				eq(member.organizationId, project.organizationId),
				eq(member.userId, projectMember.userId),
			),
		)
		.where(eq(projectMember.userId, context.get("userId")))
		.orderBy(desc(project.updatedAt))
		.limit(100);

	return context.json(rows.map(({ project: row }) => projectPayload(row)));
});

app.post(
	"/api/projects",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectCreateRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const userId = context.get("userId");
		const body = context.req.valid("json");
		const db = drizzle(context.env.DB);
		const organizationMembership = await db
			.select({ role: member.role })
			.from(member)
			.where(
				and(
					eq(member.organizationId, body.organizationId),
					eq(member.userId, userId),
				),
			)
			.get();

		if (!organizationMembership) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Organization not found." }),
				404,
			);
		}
		if (
			organizationMembership.role !== "owner" &&
			organizationMembership.role !== "admin"
		) {
			return context.json(
				apiErrorResponseSchema.parse({
					error: "Organization administrator access is required.",
				}),
				403,
			);
		}

		const now = new Date();
		const nameSlug =
			body.name
				.toLowerCase()
				.normalize("NFKD")
				.replace(/[\u0300-\u036f]/gu, "")
				.replace(/[^a-z0-9]+/gu, "-")
				.replace(/^-|-$/gu, "")
				.slice(0, 48) || "project";
		const projectId = crypto.randomUUID();
		const created = {
			id: projectId,
			organizationId: body.organizationId,
			name: body.name,
			slug: `${nameSlug}-${crypto.randomUUID().slice(0, 8)}`,
			description: body.description ?? null,
			createdBy: userId,
			createdAt: now,
			updatedAt: now,
		};

		await db.batch([
			db.insert(project).values(created),
			db.insert(projectMember).values({
				id: crypto.randomUUID(),
				projectId,
				userId,
				role: "owner",
				createdAt: now,
			}),
		]);

		return context.json(projectPayload(created), 201);
	},
);

app.get("/api/projects/:projectId", requireSession, async (context) => {
	const db = drizzle(context.env.DB);
	const row = await db
		.select({ project })
		.from(projectMember)
		.innerJoin(project, eq(projectMember.projectId, project.id))
		.innerJoin(
			member,
			and(
				eq(member.organizationId, project.organizationId),
				eq(member.userId, projectMember.userId),
			),
		)
		.where(
			and(
				eq(project.id, context.req.param("projectId")),
				eq(projectMember.userId, context.get("userId")),
			),
		)
		.get();

	if (!row) {
		return context.json(
			apiErrorResponseSchema.parse({ error: "Project not found." }),
			404,
		);
	}

	return context.json(projectPayload(row.project));
});

app.post(
	"/api/projects/:projectId/ai",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectAiRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const denied = await editorAccessError(context, context.req.param("projectId"));
		if (denied) {
			return denied;
		}
		try {
			const aiDb = drizzle(context.env.DB);
			const { apiKey, isByok } = await resolveEffectiveAnthropicKey(aiDb, context.env, context.get("userId"));
			if (!apiKey) {
				return context.json(
					apiErrorResponseSchema.parse({ error: "AI generation is not configured." }),
					503,
				);
			}
			const aiAccess = await findProjectWithRole(context.env.DB, context.req.param("projectId"), context.get("userId"));
			if (!aiAccess) return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
			const budgetBlocked = await runAiBudgetCheck(context, aiAccess.project.organizationId, aiAccess.project.id, isByok);
			if (budgetBlocked) return budgetBlocked;
			const generated = await generateAppCode(apiKey, context.req.valid("json").prompt, (usage) =>
				trackAiTokenUsage(context, {
					organizationId: aiAccess.project.organizationId,
					projectId: aiAccess.project.id,
					label: "ai",
					inputTokens: usage.inputTokens,
					outputTokens: usage.outputTokens,
				}),
			);
			return context.json(generated);
		} catch (error) {
			if (error instanceof AiGenerationError) {
				return context.json(
					apiErrorResponseSchema.parse({
						error: error.reason === "budget_exceeded" ? error.message : "AI generation failed.",
					}),
					error.reason === "budget_exceeded" ? 429 : 502,
				);
			}
			if (error instanceof SecretError) {
				return handleSubsystemError(context, error);
			}
			throw error;
		}
	},
);

async function findProjectRole(d1: D1Database, projectId: string, userId: string) {
	const access = await drizzle(d1)
		.select({ role: projectMember.role })
		.from(projectMember)
		.innerJoin(project, eq(projectMember.projectId, project.id))
		.innerJoin(
			member,
			and(
				eq(member.organizationId, project.organizationId),
				eq(member.userId, projectMember.userId),
			),
		)
		.where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, userId)))
		.get();
	return access?.role;
}

async function editorAccessError(context: Context<AppEnvironment>, projectId: string) {
	const role = await findProjectRole(context.env.DB, projectId, context.get("userId"));
	if (!role) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	if (role !== "owner" && role !== "editor") {
		return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
	}
	return null;
}

function aiBatchJobPayload(job: {
	id: string;
	status: "processing" | "completed";
	promptCount: number;
	results: ProjectAiBatchItem[] | null;
}) {
	return projectAiBatchJobResponseSchema.parse({
		id: job.id,
		status: job.status,
		promptCount: job.promptCount,
		results: job.results,
	});
}

app.post(
	"/api/projects/:projectId/ai/batch",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectAiBatchRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const denied = await editorAccessError(context, context.req.param("projectId"));
		if (denied) {
			return denied;
		}
		const batchDb = drizzle(context.env.DB);
		const { apiKey, isByok } = await resolveEffectiveAnthropicKey(batchDb, context.env, context.get("userId")).catch(
			() => ({ apiKey: undefined, isByok: false }),
		);
		if (!apiKey) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "AI generation is not configured." }),
				503,
			);
		}

		const batchAccess = await findProjectWithRole(context.env.DB, context.req.param("projectId"), context.get("userId"));
		if (!batchAccess) return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		const budgetBlocked = await runAiBudgetCheck(
			context,
			batchAccess.project.organizationId,
			batchAccess.project.id,
			isByok,
		);
		if (budgetBlocked) return budgetBlocked;
		const results = await generateAppCodeBatch(apiKey, context.req.valid("json").prompts, {
			reserveCall: async (info) => {
				const reservation = await reserveAiCallBudget(batchDb, {
					organizationId: batchAccess.project.organizationId,
					projectId: batchAccess.project.id,
					reserveInputTokens: info.estimatedInputTokens,
					reserveOutputTokens: Math.min(info.maxOutputTokens, 16_000),
					isRetry: info.isRetry,
					...(isByok ? { orgDailyLimit: null, projectDailyLimit: null } : {}),
				});
				return async (outcome) => {
					await settleAiCallBudget(batchDb, reservation, {
						userId: context.get("userId"),
						inputTokens: outcome.inputTokens,
						outputTokens: outcome.outputTokens,
						usageSource: outcome.usageSource,
						estimatedInputTokens: outcome.estimatedInputTokens,
						consumedRetry: outcome.consumedRetry,
						label: outcome.label ?? "ai_batch",
					});
				};
			},
		});
		return context.json(projectAiBatchResultsResponseSchema.parse({ results }));
	},
);

app.post(
	"/api/projects/:projectId/ai/batch-jobs",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectAiBatchRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const denied = await editorAccessError(context, projectId);
		if (denied) {
			return denied;
		}
		const batchJobDb = drizzle(context.env.DB);
		const { apiKey, isByok } = await resolveEffectiveAnthropicKey(batchJobDb, context.env, context.get("userId")).catch(
			() => ({ apiKey: undefined, isByok: false }),
		);
		if (!apiKey) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "AI generation is not configured." }),
				503,
			);
		}

		const { prompts } = context.req.valid("json");
		try {
			const batchJobAccess = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
			if (!batchJobAccess) return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
			const budgetBlocked = await runAiBudgetCheck(context, batchJobAccess.project.organizationId, projectId, isByok);
			if (budgetBlocked) return budgetBlocked;
			const submitted = await submitAppCodeBatch(apiKey, prompts);
			const now = new Date();
			const job = {
				id: crypto.randomUUID(),
				projectId,
				createdBy: context.get("userId"),
				providerBatchId: submitted.id,
				status: "processing" as const,
				promptCount: prompts.length,
				results: null,
				createdAt: now,
				updatedAt: now,
			};
			await drizzle(context.env.DB).insert(aiBatchJob).values(job);
			return context.json(aiBatchJobPayload(job), 202);
		} catch (error) {
			if (error instanceof AiGenerationError) {
				return context.json(
					apiErrorResponseSchema.parse({
						error: error.reason === "budget_exceeded" ? error.message : "AI generation failed.",
					}),
					error.reason === "budget_exceeded" ? 429 : 502,
				);
			}
			throw error;
		}
	},
);

app.get(
	"/api/projects/:projectId/ai/batch-jobs/:jobId",
	requireSession,
	async (context) => {
		const projectId = context.req.param("projectId");
		const role = await findProjectRole(context.env.DB, projectId, context.get("userId"));
		if (!role) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}

		const db = drizzle(context.env.DB);
		const job = await db
			.select()
			.from(aiBatchJob)
			.where(
				and(
					eq(aiBatchJob.id, context.req.param("jobId")),
					eq(aiBatchJob.projectId, projectId),
				),
			)
			.get();
		if (!job) {
			return context.json(apiErrorResponseSchema.parse({ error: "AI batch job not found." }), 404);
		}
		if (job.status === "completed") {
			return context.json(aiBatchJobPayload(job));
		}

		const { apiKey } = await resolveEffectiveAnthropicKey(db, context.env, context.get("userId")).catch(() => ({
			apiKey: undefined,
		}));
		if (!apiKey) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "AI generation is not configured." }),
				503,
			);
		}

		try {
			const remote = await retrieveAppCodeBatch(apiKey, job.providerBatchId);
			if (remote.processing_status !== "ended") {
				return context.json(aiBatchJobPayload(job));
			}
			if (!remote.results_url) {
				throw new AiGenerationError("Batch ended without a results URL.");
			}

			const jobAccess = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
			const results = await fetchAppCodeBatchResults(apiKey, remote.results_url, (usage) =>
				jobAccess
					? trackAiTokenUsage(context, {
							organizationId: jobAccess.project.organizationId,
							projectId,
							label: "ai_batch_job",
							inputTokens: usage.inputTokens,
							outputTokens: usage.outputTokens,
						})
					: Promise.resolve(),
			);
			const updatedAt = new Date();
			await db
				.update(aiBatchJob)
				.set({ status: "completed", results, updatedAt })
				.where(eq(aiBatchJob.id, job.id));
			return context.json(aiBatchJobPayload({ ...job, status: "completed", results }));
		} catch (error) {
			if (error instanceof AiGenerationError) {
				return context.json(
					apiErrorResponseSchema.parse({ error: "AI generation failed." }),
					502,
				);
			}
			throw error;
		}
	},
);

app.patch(
	"/api/projects/:projectId",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectUpdateRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const userId = context.get("userId");
		const projectId = context.req.param("projectId");
		const db = drizzle(context.env.DB);
		const access = await db
			.select({ role: projectMember.role })
			.from(projectMember)
			.innerJoin(project, eq(projectMember.projectId, project.id))
			.innerJoin(
				member,
				and(
					eq(member.organizationId, project.organizationId),
					eq(member.userId, projectMember.userId),
				),
			)
			.where(
				and(
					eq(projectMember.projectId, projectId),
					eq(projectMember.userId, userId),
				),
			)
			.get();

		if (!access) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Project not found." }),
				404,
			);
		}
		if (access.role === "viewer") {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }),
				403,
			);
		}

		const body = context.req.valid("json");
		const values: Partial<typeof project.$inferInsert> = {
			updatedAt: new Date(),
		};
		if (body.name !== undefined) {
			values.name = body.name;
		}
		if (body.description !== undefined) {
			values.description = body.description;
		}

		const [updated] = await db
			.update(project)
			.set(values)
			.where(eq(project.id, projectId))
			.returning();

		return context.json(projectPayload(updated));
	},
);

app.put(
	"/api/projects/:projectId/members",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectMemberRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const userId = context.get("userId");
		const projectId = context.req.param("projectId");
		const body = context.req.valid("json");
		const db = drizzle(context.env.DB);
		const owner = await db
			.select({ role: projectMember.role })
			.from(projectMember)
			.innerJoin(project, eq(projectMember.projectId, project.id))
			.innerJoin(
				member,
				and(
					eq(member.organizationId, project.organizationId),
					eq(member.userId, projectMember.userId),
				),
			)
			.where(
				and(
					eq(projectMember.projectId, projectId),
					eq(projectMember.userId, userId),
				),
			)
			.get();

		if (!owner) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Project not found." }),
				404,
			);
		}
		if (owner.role !== "owner" || body.userId === userId) {
			return context.json(
				apiErrorResponseSchema.parse({
					error: "Only a project owner can manage other project members.",
				}),
				403,
			);
		}

		const organizationMembership = await db
			.select({ id: member.id })
			.from(project)
			.innerJoin(member, eq(member.organizationId, project.organizationId))
			.where(
				and(
					eq(project.id, projectId),
					eq(member.userId, body.userId),
				),
			)
			.get();

		if (!organizationMembership) {
			return context.json(
				apiErrorResponseSchema.parse({
					error: "Organization member not found.",
				}),
				404,
			);
		}

		await db
			.insert(projectMember)
			.values({
				id: crypto.randomUUID(),
				projectId,
				userId: body.userId,
				role: body.role,
				createdAt: new Date(),
			})
			.onConflictDoUpdate({
				target: [projectMember.projectId, projectMember.userId],
				set: { role: body.role },
			});

		return context.json(
			projectMemberResponseSchema.parse({
				userId: body.userId,
				role: body.role,
			}),
		);
	},
);

app.delete(
	"/api/projects/:projectId/members/:memberUserId",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const userId = context.get("userId");
		const projectId = context.req.param("projectId");
		const memberUserId = context.req.param("memberUserId");
		const db = drizzle(context.env.DB);
		const access = await db
			.select({ role: projectMember.role })
			.from(projectMember)
			.innerJoin(project, eq(projectMember.projectId, project.id))
			.innerJoin(
				member,
				and(
					eq(member.organizationId, project.organizationId),
					eq(member.userId, projectMember.userId),
				),
			)
			.where(
				and(
					eq(projectMember.projectId, projectId),
					eq(projectMember.userId, userId),
				),
			)
			.get();

		if (!access) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Project not found." }),
				404,
			);
		}
		if (access.role !== "owner" || memberUserId === userId) {
			return context.json(
				apiErrorResponseSchema.parse({
					error: "Only a project owner can remove other project members.",
				}),
				403,
			);
		}

		const target = await db
			.select({ role: projectMember.role })
			.from(projectMember)
			.where(
				and(
					eq(projectMember.projectId, projectId),
					eq(projectMember.userId, memberUserId),
				),
			)
			.get();

		if (!target) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Project member not found." }),
				404,
			);
		}
		if (target.role === "owner") {
			return context.json(
				apiErrorResponseSchema.parse({
					error: "Project ownership cannot be removed.",
				}),
				409,
			);
		}

		await db
			.delete(projectMember)
			.where(
				and(
					eq(projectMember.projectId, projectId),
					eq(projectMember.userId, memberUserId),
				),
			);

		return context.body(null, 204);
	},
);

app.delete(
	"/api/projects/:projectId",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const userId = context.get("userId");
		const projectId = context.req.param("projectId");
		const db = drizzle(context.env.DB);
		const access = await db
			.select({ role: projectMember.role })
			.from(projectMember)
			.innerJoin(project, eq(projectMember.projectId, project.id))
			.innerJoin(
				member,
				and(
					eq(member.organizationId, project.organizationId),
					eq(member.userId, projectMember.userId),
				),
			)
			.where(
				and(
					eq(projectMember.projectId, projectId),
					eq(projectMember.userId, userId),
				),
			)
			.get();

		if (!access) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "Project not found." }),
				404,
			);
		}
		if (access.role !== "owner") {
			return context.json(
				apiErrorResponseSchema.parse({
					error: "Only a project owner can delete a project.",
				}),
				403,
			);
		}
		await db.delete(project).where(eq(project.id, projectId));
		return context.body(null, 204);
	},
);

async function findProjectWithRole(d1: D1Database, projectId: string, userId: string) {
	return drizzle(d1)
		.select({ role: projectMember.role, project })
		.from(projectMember)
		.innerJoin(project, eq(projectMember.projectId, project.id))
		.innerJoin(
			member,
			and(
				eq(member.organizationId, project.organizationId),
				eq(member.userId, projectMember.userId),
			),
		)
		.where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, userId)))
		.get();
}

function requireCloudflareCredentials(env: {
	CLOUDFLARE_ACCOUNT_ID?: string;
	CLOUDFLARE_API_TOKEN?: string;
}): CloudflareCredentials {
	if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN) {
		throw new DeploymentConfigError("Cloudflare credentials are not configured for this Worker.");
	}
	return { accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN };
}

function handleSubsystemError(context: Context<AppEnvironment>, error: unknown) {
	if (
		error instanceof RevisionConflictError ||
		error instanceof GenerationConflictError ||
		error instanceof CheckpointIncompatibleError ||
		error instanceof StaleGenerationExecutionError ||
		error instanceof GenerationCancelledError
	) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 409);
	}
	if (error instanceof DependencyError) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 422);
	}
	if (error instanceof DeploymentBuildError) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 422);
	}
	if (
		error instanceof StorageUnavailableError ||
		error instanceof DeploymentConfigError ||
		error instanceof SandboxUnavailableError
	) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 503);
	}
	if (error instanceof InvalidProjectPathError || error instanceof StorageQuotaExceededError) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 400);
	}
	if (error instanceof VersionNotFoundError) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 404);
	}
	if (error instanceof AiGenerationError) {
		const status =
			error.reason === "budget_exceeded" || error.reason === "rate_limited"
				? 429
				: error.reason === "validation_failed"
					? 422
					: error.reason === "conflict" || error.reason === "cancelled"
						? 409
						: 502;
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), status);
	}
	if (error instanceof DeploymentFailedError || error instanceof D1ProvisioningError) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 502);
	}
	if (error instanceof SecretError) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), error.status);
	}
	if (error instanceof DatabaseRecoveryError) {
		return context.json(apiErrorResponseSchema.parse({ error: error.message }), 404);
	}
	throw error;
}

app.get("/api/templates", requireSession, (context) => {
	const templates = Object.values(STARTER_TEMPLATES).map((t) => ({
		id: t.id,
		version: t.version,
		name: t.name,
		description: t.description,
		fileCount: t.files.length,
	}));
	return context.json({ templates });
});

app.post(
	"/api/projects/:projectId/init",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
		}

		const body = (await context.req.json().catch(() => ({}))) as { templateId?: StarterTemplateId };
		const templateId: StarterTemplateId =
			body.templateId && body.templateId in STARTER_TEMPLATES
				? body.templateId
				: "react-vite-tailwind";

		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const result = await initProjectFromTemplate(db, bucket, {
				orgId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				templateId,
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "project.init_template",
				resourceType: "project_version",
				resourceId: result.version.id,
				ipAddress: context.req.header("cf-connecting-ip"),
				metadata: { templateId },
			});
			return context.json(result.version, 201);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.get("/api/projects/:projectId/versions", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const db = drizzle(context.env.DB);
	const [versions, head] = await Promise.all([
		listVersions(db, projectId),
		getCurrentHead(db, projectId),
	]);
	return context.json({
		currentVersionId: head?.currentVersionId ?? null,
		versions,
	});
});

app.post(
	"/api/projects/:projectId/versions",
	requireSession,
	requireSameOrigin,
	zValidator("json", commitRevisionRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
		}

		const body = context.req.valid("json");
		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const headVersionId = (await getCurrentHead(db, projectId))?.currentVersionId ?? null;
			// The save was edited against expectedVersionId. A save from an older version is refused before any work is
			// done; the commit repeats the check atomically, so a save that races another one still fails.
			const expectedVersionId = body.expectedVersionId === undefined ? headVersionId : body.expectedVersionId;
			if (expectedVersionId !== headVersionId) throw new RevisionConflictError();
			// Keeps package.json in step with the imports of the source being saved. Fails with 422 on a manifest or
			// import the builder cannot satisfy, rather than saving a revision that cannot build.
			const synced = await syncSavedDependencies({
				db,
				bucket,
				projectId,
				baseVersionId: headVersionId,
				upsertFiles: body.upsertFiles,
				deletePaths: body.deletePaths,
				lookup: cachedMetadataLookup(fetchPackageMetadata, r2MetadataCache(bucket)),
			});
			const result = await commitRevision(db, bucket, {
				orgId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				checkpointType: body.checkpointType,
				message: body.message,
				upsertFiles: synced.upsertFiles,
				deletePaths: body.deletePaths,
				expectedVersionId,
			});
			await recordUsage(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				kind: "storage_bytes",
				quantity: result.version.totalBytes,
			});
			return context.json(
				{ ...result, dependencies: { added: synced.added, packageJson: synced.packageJson } },
				201,
			);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.get("/api/projects/:projectId/versions/diff", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const from = context.req.query("from");
	const to = context.req.query("to");
	if (!from || !to) {
		return context.json(
			apiErrorResponseSchema.parse({ error: "Query parameters 'from' and 'to' are required." }),
			400,
		);
	}
	const diff = await diffVersions(drizzle(context.env.DB), projectId, from, to);
	return context.json(diff);
});

app.get("/api/projects/:projectId/versions/:versionId/files", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const files = await getVersionFiles(
		drizzle(context.env.DB),
		projectId,
		context.req.param("versionId"),
	);
	return context.json({ files });
});

app.get("/api/projects/:projectId/versions/:versionId/file", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const path = context.req.query("path");
	if (!path) {
		return context.json(apiErrorResponseSchema.parse({ error: "Query parameter 'path' is required." }), 400);
	}
	try {
		const bucket = requireStorageBucket(context.env.STORAGE);
		const file = await getFileContent(
			drizzle(context.env.DB),
			bucket,
			projectId,
			context.req.param("versionId"),
			path,
		);
		return context.json(file);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.post(
	"/api/projects/:projectId/versions/restore",
	requireSession,
	requireSameOrigin,
	zValidator("json", restoreVersionRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
		}
		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const version = await restoreVersion(db, bucket, {
				orgId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				targetVersionId: context.req.valid("json").targetVersionId,
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "version.restore",
				resourceType: "project_version",
				resourceId: version.id,
				ipAddress: context.req.header("cf-connecting-ip"),
				metadata: { targetVersionId: context.req.valid("json").targetVersionId },
			});
			return context.json(version, 201);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.get("/api/projects/:projectId/export", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const bucket = requireStorageBucket(context.env.STORAGE);
		const bundle = await exportProjectBundle(
			drizzle(context.env.DB),
			bucket,
			projectId,
			context.req.query("versionId"),
		);
		return context.json(bundle);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

const generateRequestValidator = zValidator("json", structuredGenerateRequestSchema, (result, context) =>
	result.success ? undefined : invalidBodyResponse(context, result.error),
);

app.post(
	"/api/projects/:projectId/generate",
	requireSession,
	requireSameOrigin,
	generateRequestValidator,
	(context) => handleGenerateProject(context, { findProjectWithRole, handleSubsystemError }, context.req.valid("json")),
);

app.post(
	"/api/projects/:projectId/generate/stream",
	requireSession,
	requireSameOrigin,
	generateRequestValidator,
	(context) => handleGenerateProjectStream(context, { findProjectWithRole, handleSubsystemError }, context.req.valid("json")),
);

app.get("/api/projects/:projectId/generations", requireSession, (context) =>
	handleListGenerations(context, { findProjectWithRole, handleSubsystemError }),
);

app.get("/api/projects/:projectId/generations/:runId", requireSession, (context) =>
	handleGetGeneration(context, { findProjectWithRole, handleSubsystemError }),
);

app.get("/api/projects/:projectId/generations/:runId/events", requireSession, (context) =>
	handleGetGenerationEvents(context, { findProjectWithRole, handleSubsystemError }),
);

app.post("/api/projects/:projectId/generations/:runId/resume", requireSession, requireSameOrigin, (context) =>
	handleResumeGeneration(context, { findProjectWithRole, handleSubsystemError }),
);

app.post("/api/projects/:projectId/generations/:runId/cancel", requireSession, requireSameOrigin, (context) =>
	handleCancelGeneration(context, { findProjectWithRole, handleSubsystemError }),
);

app.post(
	"/api/projects/:projectId/plan",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectPlanRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
		}
		try {
			const { apiKey, isByok } = await resolveEffectiveAnthropicKey(
				drizzle(context.env.DB),
				context.env,
				context.get("userId"),
			);
			if (!apiKey) {
				return context.json(apiErrorResponseSchema.parse({ error: "AI generation is not configured." }), 503);
			}
			const budgetBlocked = await runAiBudgetCheck(context, access.project.organizationId, projectId, isByok);
			if (budgetBlocked) return budgetBlocked;
			const plan = await generateProjectPlan(
				apiKey,
				context.req.valid("json").prompt,
				context.req.raw.signal,
				(usage) =>
					trackAiTokenUsage(context, {
						organizationId: access.project.organizationId,
						projectId,
						label: "plan",
						inputTokens: usage.inputTokens,
						outputTokens: usage.outputTokens,
					}),
			);
			return context.json(projectPlanResponseSchema.parse({ plan }));
		} catch (error) {
			if (error instanceof AiGenerationError) {
				return context.json(
					apiErrorResponseSchema.parse({ error: error.message }),
					error.reason === "budget_exceeded" || error.reason === "rate_limited" ? 429 : 502,
				);
			}
			throw error;
		}
	},
);

// Declares the packages the project code imports but package.json does not list, and checks React peers. Nothing is
// saved here: the client applies the returned package.json to its draft, and the next save or build keeps it.
app.post(
	"/api/projects/:projectId/dependencies/sync",
	requireSession,
	requireSameOrigin,
	zValidator("json", dependencySyncRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
		}
		const body = context.req.valid("json");
		const bucket = context.env.STORAGE;
		try {
			const synced = await syncDependencies(body.files, {
				lookup: cachedMetadataLookup(fetchPackageMetadata, bucket ? r2MetadataCache(bucket) : undefined),
			});
			return context.json({
				changed: synced.changed,
				added: synced.added,
				upsertFiles: synced.packageJson === null ? [] : [{ path: "package.json", content: synced.packageJson }],
			});
		} catch (error) {
			if (error instanceof DependencyError) {
				return context.json(apiErrorResponseSchema.parse({ error: error.message }), 422);
			}
			return handleSubsystemError(context, error);
		}
	},
);

app.get("/api/projects/:projectId/deployments", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const deployments = await listDeployments(drizzle(context.env.DB), projectId);
	return context.json({ deployments });
});

app.post(
	"/api/projects/:projectId/deployments",
	requireSession,
	requireSameOrigin,
	zValidator("json", deploymentCreateRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project deployment is forbidden." }), 403);
		}
		const body = context.req.valid("json");
		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const deployment = await deployProjectVersion(db, bucket, {
				accountId: context.env.CLOUDFLARE_ACCOUNT_ID,
				apiToken: context.env.CLOUDFLARE_API_TOKEN,
				projectId,
				projectSlug: access.project.slug,
				userId: context.get("userId"),
				environment: body.environment,
				versionId: body.versionId,
				secretsKey: context.env.SECRETS_ENCRYPTION_KEY,
				customDomain: body.customDomain,
				dispatchNamespace: context.env.CLOUDFLARE_DISPATCH_NAMESPACE,
				saasZoneId: context.env.CLOUDFLARE_SAAS_ZONE_ID,
			});
			await recordUsage(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				kind: "deployment",
				quantity: 1,
				metadata: {
					environment: body.environment,
					deploymentId: deployment.id,
					customDomain: deployment.customDomain ?? undefined,
				},
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "deployment.create",
				resourceType: "project_deployment",
				resourceId: deployment.id,
				ipAddress: context.req.header("cf-connecting-ip"),
				metadata: { environment: body.environment, status: deployment.status },
			});
			return context.json(deployment, 201);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.post(
	"/api/projects/:projectId/deployments/rollback",
	requireSession,
	requireSameOrigin,
	zValidator("json", deploymentRollbackRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project deployment is forbidden." }), 403);
		}
		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const body = context.req.valid("json");
			const deployment = await rollbackDeployment(db, bucket, {
				accountId: context.env.CLOUDFLARE_ACCOUNT_ID,
				apiToken: context.env.CLOUDFLARE_API_TOKEN,
				projectId,
				projectSlug: access.project.slug,
				userId: context.get("userId"),
				targetDeploymentId: body.targetDeploymentId,
				restoreDatabase: body.restoreDatabase,
				secretsKey: context.env.SECRETS_ENCRYPTION_KEY,
				dispatchNamespace: context.env.CLOUDFLARE_DISPATCH_NAMESPACE,
				saasZoneId: context.env.CLOUDFLARE_SAAS_ZONE_ID,
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "deployment.rollback",
				resourceType: "project_deployment",
				resourceId: deployment.id,
				ipAddress: context.req.header("cf-connecting-ip"),
				metadata: { restoreDatabase: body.restoreDatabase === true },
			});
			return context.json(deployment, 201);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

// Each project gets its own preview D1 database. GET only reads state; POST creates the
// database if needed and applies the head version's migrations.
app.get("/api/projects/:projectId/database", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const db = drizzle(context.env.DB);
		const database = await findProjectDatabase(db, { projectId, environment: "preview" });
		if (!database) {
			return context.json(projectDatabaseSchema.parse({ provisioned: false, databaseName: null, tables: [] }));
		}
		const credentials = requireCloudflareCredentials(context.env);
		const tables = await listD1Tables(credentials, database.databaseId);
		return context.json(
			projectDatabaseSchema.parse({ provisioned: true, databaseName: database.databaseName, tables }),
		);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.post(
	"/api/projects/:projectId/database/provision",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Database provisioning is forbidden." }), 403);
		}
		try {
			const db = drizzle(context.env.DB);
			const bucket = requireStorageBucket(context.env.STORAGE);
			const credentials = requireCloudflareCredentials(context.env);
			const bundle = await exportProjectBundle(db, bucket, projectId);
			const hasMigrations = bundle.files.some((f) => f.path.startsWith("migrations/") && f.path.endsWith(".sql"));
			const existing = await findProjectDatabase(db, { projectId, environment: "preview" });
			if (!existing && !hasMigrations) {
				return context.json(projectDatabaseSchema.parse({ provisioned: false, databaseName: null, tables: [] }));
			}
			const database = await ensureProjectDatabase(db, credentials, {
				projectId,
				projectSlug: access.project.slug,
				environment: "preview",
			});
			await applyD1Migrations(credentials, database.databaseId, bundle.files);
			const tables = await listD1Tables(credentials, database.databaseId);
			return context.json(
				projectDatabaseSchema.parse({ provisioned: true, databaseName: database.databaseName, tables }),
			);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

// Describes the head version's backend: its migrations and the REST routes declared in src/worker.ts.
// Static projects have no worker, so the Database panel stays hidden for them.
app.get("/api/projects/:projectId/backend", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const bundle = await exportProjectBundle(
			drizzle(context.env.DB),
			requireStorageBucket(context.env.STORAGE),
			projectId,
		).catch((error: unknown) => {
			if (error instanceof VersionNotFoundError) return null;
			throw error;
		});
		const files = bundle?.files ?? [];
		const worker = files.find((f) => f.path === "src/worker.ts");
		const serverFiles = files.filter((f) => f.path === "src/worker.ts" || f.path.startsWith("src/server/"));
		const routeMap = new Map<string, { method: string; path: string }>();
		for (const file of serverFiles) {
			for (const match of file.content.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/g)) {
				const entry = { method: match[1].toUpperCase(), path: match[2] };
				routeMap.set(`${entry.method} ${entry.path}`, entry);
			}
		}
		const routes = Array.from(routeMap.values());
		const hasRoute = (prefix: string) => routes.some((route) => route.path.startsWith(prefix));
		const storageBucket = await findProjectBucket(drizzle(context.env.DB), {
			projectId,
			environment: "preview",
		});
		return context.json(
			projectBackendSchema.parse({
				hasBackend: Boolean(worker),
				features: {
					auth: hasRoute("/api/auth/"),
					storage: hasRoute("/api/files"),
				},
				storageBucket,
				migrations: files
					.filter((f) => f.path.startsWith("migrations/") && f.path.endsWith(".sql"))
					.map((f) => f.path),
				routes,
			}),
		);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

// Secret values are write-only: responses carry names and timestamps, never the stored value.
app.get("/api/projects/:projectId/secrets", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const secrets = await listProjectSecrets(drizzle(context.env.DB), projectId);
		return context.json(projectSecretListSchema.parse({ secrets }));
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.get("/api/ai/byok", requireStrictSession, async (context) => {
	try {
		const status = await getUserByokStatus(drizzle(context.env.DB), context.get("userId"));
		return context.json(byokStatusSchema.parse(status));
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.put(
	"/api/ai/byok",
	requireStrictSession,
	requireSameOrigin,
	zValidator("json", byokSaveRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const body = context.req.valid("json");
		try {
			const db = drizzle(context.env.DB);
			const status = await saveUserByokKey(db, context.env.SECRETS_ENCRYPTION_KEY, {
				userId: context.get("userId"),
				apiKey: body.apiKey,
				enabled: body.enabled,
			});
			await recordAuditLog(db, {
				organizationId: "personal",
				userId: context.get("userId"),
				action: "ai.byok_save",
				resourceType: "user_ai_key",
				resourceId: context.get("userId"),
				ipAddress: context.req.header("cf-connecting-ip"),
			}).catch(() => undefined);
			return context.json(byokStatusSchema.parse(status));
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.patch(
	"/api/ai/byok",
	requireStrictSession,
	requireSameOrigin,
	zValidator("json", byokToggleRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		try {
			const db = drizzle(context.env.DB);
			const updated = await setUserByokEnabled(db, context.get("userId"), context.req.valid("json").enabled);
			if (!updated) {
				return context.json(apiErrorResponseSchema.parse({ error: "No BYOK API key is configured." }), 404);
			}
			return context.json(byokStatusSchema.parse(updated));
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.delete("/api/ai/byok", requireStrictSession, requireSameOrigin, async (context) => {
	try {
		const db = drizzle(context.env.DB);
		await deleteUserByokKey(db, context.get("userId"));
		await recordAuditLog(db, {
			organizationId: "personal",
			userId: context.get("userId"),
			action: "ai.byok_delete",
			resourceType: "user_ai_key",
			resourceId: context.get("userId"),
			ipAddress: context.req.header("cf-connecting-ip"),
		}).catch(() => undefined);
		return context.json(
			byokStatusSchema.parse({
				configured: false,
				enabled: false,
				provider: "anthropic",
				maskedHint: null,
				updatedAt: null,
			}),
		);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.put(
	"/api/projects/:projectId/secrets/:name",
	requireStrictSession,
	requireSameOrigin,
	zValidator("json", projectSecretUpsertSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Secret management is forbidden." }), 403);
		}
		const name = context.req.param("name");
		const body = context.req.valid("json");
		try {
			const db = drizzle(context.env.DB);
			const secret = await saveProjectSecret(db, context.env.SECRETS_ENCRYPTION_KEY, {
				projectId,
				name,
				value: body.value,
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "secret.save",
				resourceType: "project_secret",
				resourceId: name,
				ipAddress: context.req.header("cf-connecting-ip"),
			});
			return context.json(secret);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.delete("/api/projects/:projectId/secrets/:name", requireStrictSession, requireSameOrigin, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	if (access.role !== "owner" && access.role !== "editor") {
		return context.json(apiErrorResponseSchema.parse({ error: "Secret management is forbidden." }), 403);
	}
	const name = context.req.param("name");
	try {
		const db = drizzle(context.env.DB);
		const deleted = await deleteProjectSecret(db, projectId, name);
		if (!deleted) {
			return context.json(apiErrorResponseSchema.parse({ error: "Secret not found." }), 404);
		}
		await recordAuditLog(db, {
			organizationId: access.project.organizationId,
			projectId,
			userId: context.get("userId"),
			action: "secret.delete",
			resourceType: "project_secret",
			resourceId: name,
			ipAddress: context.req.header("cf-connecting-ip"),
		});
		return context.body(null, 204);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

// Creates the project's preview R2 bucket ahead of the first deploy. Deploys also create it on demand.
app.post(
	"/api/projects/:projectId/storage/provision",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Storage provisioning is forbidden." }), 403);
		}
		try {
			const bucketName = await ensureProjectBucket(drizzle(context.env.DB), requireCloudflareCredentials(context.env), {
				projectId,
				projectSlug: access.project.slug,
				environment: "preview",
			});
			return context.json(projectStorageBucketSchema.parse({ bucketName }));
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

// Signs users up, in, and out against the preview database, using the same rules as the deployed
// worker. The preview bridge keeps the returned token and sends it back with each request.
app.post("/api/projects/:projectId/database/auth", requireSession, requireSameOrigin, async (context) => {
	const parsed = previewAuthRequestSchema.safeParse(await context.req.json().catch(() => null));
	if (!parsed.success) {
		return context.json(apiErrorResponseSchema.parse({ error: "Invalid auth request." }), 400);
	}
	const target = await resolvePreviewRowTarget(context, parsed.data.action !== "me");
	if (target instanceof Response) return target;
	try {
		const result = await runPreviewAuth(target.credentials, target.databaseId, parsed.data);
		return context.json(previewAuthResponseSchema.parse(result), parsed.data.action === "signup" ? 201 : 200);
	} catch (error) {
		if (error instanceof PreviewAuthError) {
			return context.json(apiErrorResponseSchema.parse({ error: error.message }), error.status as 400 | 401 | 409);
		}
		return handleSubsystemError(context, error);
	}
});

// Runs SQL from the SQL editor against the preview database. Statements run in order and
// the last statement's rows are returned; a failure stops the run, leaving earlier statements applied.
app.post("/api/projects/:projectId/database/query", requireSession, requireSameOrigin, async (context) => {
	const parsed = projectSqlRequestSchema.safeParse(await context.req.json().catch(() => null));
	if (!parsed.success) {
		return context.json(apiErrorResponseSchema.parse({ error: "SQL is required." }), 400);
	}
	const target = await resolvePreviewRowTarget(context, true);
	if (target instanceof Response) return target;
	const statements = splitSqlStatements(parsed.data.sql);
	if (statements.some(isTransactionControlStatement)) {
		return context.json(apiErrorResponseSchema.parse({ error: "Transactions are not supported in the SQL editor." }), 400);
	}
	try {
		let rows: Record<string, unknown>[] = [];
		for (const statement of statements) {
			rows = await executeD1Statement(target.credentials, target.databaseId, statement);
		}
		return context.json(
			projectSqlResultSchema.parse({
				statements: statements.length,
				columns: rows[0] ? Object.keys(rows[0]) : [],
				rows: rows.slice(0, 100),
			}),
		);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

// Saves SQL as the project's next numbered migration. The migration is applied to the preview database
// first (a failing migration is rolled back and not saved), then committed as a new revision. If the
// commit fails, the database is restored to the bookmark taken before the migration ran, so the
// database never runs a migration that is missing from source.
app.post("/api/projects/:projectId/database/migrations", requireSession, requireSameOrigin, async (context) => {
	const parsed = projectMigrationRequestSchema.safeParse(await context.req.json().catch(() => null));
	if (!parsed.success) {
		return context.json(apiErrorResponseSchema.parse({ error: "Enter a migration name and SQL." }), 400);
	}
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	if (access.role !== "owner" && access.role !== "editor") {
		return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
	}
	const statements = splitSqlStatements(parsed.data.sql);
	if (statements.some(isTransactionControlStatement)) {
		return context.json(apiErrorResponseSchema.parse({ error: "Transactions are not supported in migrations." }), 400);
	}
	try {
		// The browser applies the migration to the preview database before saving it, so a broken migration is never committed.
		const db = drizzle(context.env.DB);
		const bucket = requireStorageBucket(context.env.STORAGE);
		const bundle = await exportProjectBundle(db, bucket, projectId);
		const path = nextMigrationPath(bundle.files.map((file) => file.path), parsed.data.name);
		const content = `${parsed.data.sql.trim()}\n`;
		const { version } = await commitRevision(db, bucket, {
			orgId: access.project.organizationId,
			projectId,
			userId: context.get("userId"),
			checkpointType: "manual",
			message: `Add ${path}`,
			upsertFiles: [{ path, content }],
			deletePaths: [],
		});
		return context.json(projectMigrationResultSchema.parse({ path, versionId: version.id }), 201);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

// Answers a natural-language question from the preview database: Haiku plans one read-only SELECT
// from the table schema, the query runs, and Haiku answers from the returned rows.
// Step one of a question: Haiku plans one read-only SELECT from the schema the browser sends.
app.post("/api/projects/:projectId/database/ask/plan", requireSession, requireSameOrigin, async (context) => {
	const parsed = databaseAskPlanRequestSchema.safeParse(await context.req.json().catch(() => null));
	if (!parsed.success) {
		return context.json(apiErrorResponseSchema.parse({ error: "A question and table schema are required." }), 400);
	}
	const { apiKey, isByok } = await resolveEffectiveAnthropicKey(
		drizzle(context.env.DB),
		context.env,
		context.get("userId"),
	).catch(() => ({ apiKey: undefined, isByok: false }));
	if (!apiKey) {
		return context.json(apiErrorResponseSchema.parse({ error: "AI is not configured." }), 503);
	}
	const access = await findProjectWithRole(context.env.DB, context.req.param("projectId"), context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const budgetBlocked = await runAiBudgetCheck(context, access.project.organizationId, access.project.id, isByok);
		if (budgetBlocked) return budgetBlocked;
		const plan = await planDatabaseQuery(apiKey, parsed.data.question, parsed.data.tables, {
			signal: context.req.raw.signal,
			onUsage: (usage) =>
				trackAiTokenUsage(context, {
					organizationId: access.project.organizationId,
					projectId: access.project.id,
					label: "database_ask_plan",
					inputTokens: usage.inputTokens,
					outputTokens: usage.outputTokens,
				}),
		});
		if (!plan.sql) {
			return context.json(databaseAskPlanResponseSchema.parse({ sql: null, reason: plan.reason ?? "I could not find a query that answers this question." }));
		}
		try {
			const sql = assertReadOnlySelect(plan.sql);
			return context.json(databaseAskPlanResponseSchema.parse({ sql, reason: plan.reason }));
		} catch (error) {
			if (error instanceof D1ReadOnlyError) {
				return context.json(databaseAskPlanResponseSchema.parse({ sql: null, reason: error.message }));
			}
			throw error;
		}
	} catch (error) {
		if (error instanceof AiGenerationError) {
			return context.json(apiErrorResponseSchema.parse({ error: error.message }), 502);
		}
		return handleSubsystemError(context, error);
	}
});

// Step two of a question: Haiku answers from the rows the browser ran the planned SELECT against.
app.post("/api/projects/:projectId/database/ask/answer", requireSession, requireSameOrigin, async (context) => {
	const parsed = databaseAskAnswerRequestSchema.safeParse(await context.req.json().catch(() => null));
	if (!parsed.success) {
		return context.json(apiErrorResponseSchema.parse({ error: "A question, SQL and rows are required." }), 400);
	}
	const { apiKey, isByok } = await resolveEffectiveAnthropicKey(
		drizzle(context.env.DB),
		context.env,
		context.get("userId"),
	).catch(() => ({ apiKey: undefined, isByok: false }));
	if (!apiKey) {
		return context.json(apiErrorResponseSchema.parse({ error: "AI is not configured." }), 503);
	}
	const access = await findProjectWithRole(context.env.DB, context.req.param("projectId"), context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const budgetBlocked = await runAiBudgetCheck(context, access.project.organizationId, access.project.id, isByok);
		if (budgetBlocked) return budgetBlocked;
		const answer = await answerDatabaseQuestion(
			apiKey,
			parsed.data.question,
			parsed.data.sql,
			parsed.data.columns,
			parsed.data.rows,
			{
				signal: context.req.raw.signal,
				onUsage: (usage) =>
					trackAiTokenUsage(context, {
						organizationId: access.project.organizationId,
						projectId: access.project.id,
						label: "database_ask_answer",
						inputTokens: usage.inputTokens,
						outputTokens: usage.outputTokens,
					}),
			},
		);
		return context.json(databaseAskAnswerResponseSchema.parse({ answer }));
	} catch (error) {
		if (error instanceof AiGenerationError) {
			return context.json(apiErrorResponseSchema.parse({ error: error.message }), 502);
		}
		return handleSubsystemError(context, error);
	}
});

// Cloud environments: the preview lives in the browser; production is a Cloudflare D1 database created on demand.
app.get("/api/projects/:projectId/environments", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const production = await findProjectDatabase(drizzle(context.env.DB), { projectId, environment: "production" });
		return context.json(
			projectEnvironmentsSchema.parse({
				preview: { location: "browser", storage: "indexeddb" },
				production: { provisioned: Boolean(production), databaseName: production?.databaseName ?? null },
			}),
		);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.post("/api/projects/:projectId/environments/production", requireSession, requireSameOrigin, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	if (access.role !== "owner" && access.role !== "editor") {
		return context.json(apiErrorResponseSchema.parse({ error: "Creating environments is forbidden." }), 403);
	}
	try {
		const database = await ensureProjectDatabase(drizzle(context.env.DB), requireCloudflareCredentials(context.env), {
			projectId,
			projectSlug: access.project.slug,
			environment: "production",
		});
		return context.json(
			projectEnvironmentsSchema.shape.production.parse({ provisioned: true, databaseName: database.databaseName }),
			201,
		);
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.get("/api/projects/:projectId/database/tables/:tableName", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const db = drizzle(context.env.DB);
		const database = await findProjectDatabase(db, { projectId, environment: "preview" });
		if (!database) {
			return context.json(apiErrorResponseSchema.parse({ error: "Database not found." }), 404);
		}
		const credentials = requireCloudflareCredentials(context.env);
		const limit = Number(context.req.query("limit") ?? "");
		const offset = Number(context.req.query("offset") ?? "");
		const direction = context.req.query("dir") === "desc" ? "desc" : "asc";
		const search = (context.req.query("q") ?? "").slice(0, 200);
		const sort = (context.req.query("sort") ?? "").slice(0, 128) || undefined;
		const table = await readD1TableRows(credentials, database.databaseId, context.req.param("tableName"), {
			limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
			offset: Number.isFinite(offset) && offset > 0 ? offset : undefined,
			search: search || undefined,
			sort,
			direction,
		});
		if (!table) {
			return context.json(apiErrorResponseSchema.parse({ error: "Table not found." }), 404);
		}
		return context.json(projectDatabaseTableSchema.parse(table));
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

type PreviewRowTarget = { credentials: CloudflareCredentials; databaseId: string };

// Resolves the caller's access and the project's preview database for the row routes.
// Writes require an owner or editor, matching the provision route.
async function resolvePreviewRowTarget(
	context: Context<AppEnvironment>,
	write: boolean,
): Promise<PreviewRowTarget | Response> {
	const projectId = context.req.param("projectId") ?? "";
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	if (write && access.role !== "owner" && access.role !== "editor") {
		return context.json(apiErrorResponseSchema.parse({ error: "Database writes are forbidden." }), 403);
	}
	try {
		const database = await findProjectDatabase(drizzle(context.env.DB), { projectId, environment: "preview" });
		if (!database) {
			return context.json(apiErrorResponseSchema.parse({ error: "Database not found." }), 404);
		}
		return { credentials: requireCloudflareCredentials(context.env), databaseId: database.databaseId };
	} catch (error) {
		return handleSubsystemError(context, error);
	}
}

async function readRowBody(context: Context<AppEnvironment>) {
	const parsed = projectDatabaseRowSchema.safeParse(await context.req.json().catch(() => null));
	return parsed.success ? parsed.data : null;
}

app.get(
	"/api/projects/:projectId/database/tables/:tableName/rows/:rowKey",
	requireSession,
	async (context) => {
		const target = await resolvePreviewRowTarget(context, false);
		if (target instanceof Response) return target;
		try {
			const row = await readD1Row(
				target.credentials,
				target.databaseId,
				context.req.param("tableName"),
				context.req.param("rowKey"),
			);
			if (!row) return context.json(apiErrorResponseSchema.parse({ error: "Row not found." }), 404);
			return context.json(projectDatabaseRowResponseSchema.parse({ row }));
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.post(
	"/api/projects/:projectId/database/tables/:tableName/rows",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const target = await resolvePreviewRowTarget(context, true);
		if (target instanceof Response) return target;
		const values = await readRowBody(context);
		if (!values) return context.json(apiErrorResponseSchema.parse({ error: "Row must be a JSON object." }), 400);
		try {
			const row = await insertD1Row(target.credentials, target.databaseId, context.req.param("tableName"), values);
			if (!row) return context.json(apiErrorResponseSchema.parse({ error: "Table not found." }), 404);
			return context.json(projectDatabaseRowResponseSchema.parse({ row }), 201);
		} catch (error) {
			if (error instanceof D1RowError) {
				return context.json(apiErrorResponseSchema.parse({ error: error.message }), 400);
			}
			return handleSubsystemError(context, error);
		}
	},
);

app.patch(
	"/api/projects/:projectId/database/tables/:tableName/rows/:rowKey",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const target = await resolvePreviewRowTarget(context, true);
		if (target instanceof Response) return target;
		const values = await readRowBody(context);
		if (!values) return context.json(apiErrorResponseSchema.parse({ error: "Row must be a JSON object." }), 400);
		try {
			const row = await updateD1Row(
				target.credentials,
				target.databaseId,
				context.req.param("tableName"),
				context.req.param("rowKey"),
				values,
			);
			if (!row) return context.json(apiErrorResponseSchema.parse({ error: "Row not found." }), 404);
			return context.json(projectDatabaseRowResponseSchema.parse({ row }));
		} catch (error) {
			if (error instanceof D1RowError) {
				return context.json(apiErrorResponseSchema.parse({ error: error.message }), 400);
			}
			return handleSubsystemError(context, error);
		}
	},
);

app.delete(
	"/api/projects/:projectId/database/tables/:tableName/rows/:rowKey",
	requireSession,
	requireSameOrigin,
	async (context) => {
		const target = await resolvePreviewRowTarget(context, true);
		if (target instanceof Response) return target;
		try {
			const row = await deleteD1Row(
				target.credentials,
				target.databaseId,
				context.req.param("tableName"),
				context.req.param("rowKey"),
			);
			if (!row) return context.json(apiErrorResponseSchema.parse({ error: "Row not found." }), 404);
			return context.json(projectDatabaseRowResponseSchema.parse({ row }));
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.get("/api/projects/:projectId/backups", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	try {
		const bucket = requireStorageBucket(context.env.STORAGE);
		const backups = await listDatabaseBackups(bucket, {
			orgId: access.project.organizationId,
			projectId,
		});
		return context.json({ backups });
	} catch (error) {
		return handleSubsystemError(context, error);
	}
});

app.post(
	"/api/projects/:projectId/backups",
	requireSession,
	requireSameOrigin,
	zValidator("json", databaseBackupRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Database backup is forbidden." }), 403);
		}
		const body = context.req.valid("json");
		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const backup = await createDatabaseBackup(db, bucket, {
				accountId: context.env.CLOUDFLARE_ACCOUNT_ID ?? "",
				apiToken: context.env.CLOUDFLARE_API_TOKEN ?? "",
			}, {
				orgId: access.project.organizationId,
				projectId,
				environment: body.environment,
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "database.backup",
				resourceType: "project_database",
				resourceId: backup.key,
				ipAddress: context.req.header("cf-connecting-ip"),
				metadata: { environment: body.environment },
			});
			return context.json(backup, 201);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.post(
	"/api/projects/:projectId/backups/restore",
	requireSession,
	requireSameOrigin,
	zValidator("json", databaseRestoreRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Database restore is forbidden." }), 403);
		}
		const body = context.req.valid("json");
		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const restored = await restoreDatabaseFromBackup(db, bucket, {
				accountId: context.env.CLOUDFLARE_ACCOUNT_ID ?? "",
				apiToken: context.env.CLOUDFLARE_API_TOKEN ?? "",
			}, {
				orgId: access.project.organizationId,
				projectId,
				backupKey: body.backupKey,
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "database.restore",
				resourceType: "project_database",
				resourceId: body.backupKey,
				ipAddress: context.req.header("cf-connecting-ip"),
				metadata: { environment: restored.environment, previousBookmark: restored.previousBookmark },
			});
			return context.json(restored);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.post(
	"/api/projects/:projectId/build",
	requireSession,
	requireSameOrigin,
	zValidator("json", sandboxBuildRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context, result.error),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project building is forbidden." }), 403);
		}
		try {
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const result = await runSandboxBuild(db, bucket, context.env.SANDBOX, {
				projectId,
				versionId: context.req.valid("json").versionId,
			});
			await recordUsage(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				kind: "build_ms",
				quantity: result.durationMs,
				metadata: { success: result.success, versionId: result.versionId },
			});
			await recordAuditLog(db, {
				organizationId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				action: "sandbox.build",
				resourceType: "project_version",
				resourceId: result.versionId,
				ipAddress: context.req.header("cf-connecting-ip"),
				metadata: { success: result.success, durationMs: result.durationMs },
			});
			return context.json(result);
		} catch (error) {
			return handleSubsystemError(context, error);
		}
	},
);

app.get("/api/projects/:projectId/audit", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const logs = await drizzle(context.env.DB)
		.select()
		.from(auditLog)
		.where(eq(auditLog.projectId, projectId))
		.orderBy(desc(auditLog.createdAt))
		.limit(50);
	return context.json({ logs });
});

app.get("/api/projects/:projectId/usage", requireSession, async (context) => {
	const projectId = context.req.param("projectId");
	const access = await findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const records = await drizzle(context.env.DB)
		.select()
		.from(usageRecord)
		.where(eq(usageRecord.projectId, projectId))
		.orderBy(desc(usageRecord.createdAt))
		.limit(50);
	return context.json({ records });
});

app.notFound((context) =>
	context.json(apiErrorResponseSchema.parse({ error: "Not found." }), 404),
);

app.onError((error, context) => {
	// Client errors thrown by Hono, such as a malformed JSON body, keep their 4xx status and message.
	if (error instanceof HTTPException && error.status >= 400 && error.status < 500) {
		const message = error.message.trim() || "Invalid request";
		return context.json(apiErrorResponseSchema.parse({ error: message.endsWith(".") ? message : `${message}.` }), error.status);
	}
	console.error(
		JSON.stringify({
			event: "api_request_failed",
			requestId: context.get("requestId") ?? "unavailable",
			path: new URL(context.req.url).pathname,
			errorName: error.name,
			errorMessage: error.message.slice(0, 300),
		}),
	);

	return context.json(
		apiErrorResponseSchema.parse({ error: "Internal server error." }),
		500,
	);
});

export { DirectoryBackupGateway, S3Gateway } from "@cloudflare/sandbox";
export { BuildSandboxContainer, GenerationRunnerDO };
export default {
	fetch: app.fetch,
	request: app.request.bind(app),
	queue: handleBuildQueue,
};
