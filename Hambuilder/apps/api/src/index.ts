import { zValidator } from "@hono/zod-validator";
import { drizzle } from "drizzle-orm/d1";
import { and, desc, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import {
	apiErrorResponseSchema,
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
	type ProjectAiBatchItem,
} from "@hambuilder/shared-types";
import { AuthConfigurationError, createAuth } from "./auth";
import { aiBatchJob, member, project, projectMember } from "./db/schema";
import {
	AiGenerationError,
	fetchAppCodeBatchResults,
	generateAppCode,
	generateAppCodeBatch,
	retrieveAppCodeBatch,
	submitAppCodeBatch,
} from "./ai/anthropic";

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

app.use("/api/*", bodyLimit({ maxSize: 64 * 1024 }));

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

const requireSession = createMiddleware<AppEnvironment>(async (context, next) => {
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

function invalidBodyResponse(context: Context) {
	return context.json(
		apiErrorResponseSchema.parse({ error: "Invalid request body." }),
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
		result.success ? undefined : invalidBodyResponse(context),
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
		result.success ? undefined : invalidBodyResponse(context),
	),
	async (context) => {
		const denied = await editorAccessError(context, context.req.param("projectId"));
		if (denied) {
			return denied;
		}
		const apiKey = context.env.ANTHROPIC_API_KEY;
		if (!apiKey) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "AI generation is not configured." }),
				503,
			);
		}

		try {
			const generated = await generateAppCode(apiKey, context.req.valid("json").prompt);
			return context.json(generated);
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
		result.success ? undefined : invalidBodyResponse(context),
	),
	async (context) => {
		const denied = await editorAccessError(context, context.req.param("projectId"));
		if (denied) {
			return denied;
		}
		const apiKey = context.env.ANTHROPIC_API_KEY;
		if (!apiKey) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "AI generation is not configured." }),
				503,
			);
		}

		const results = await generateAppCodeBatch(apiKey, context.req.valid("json").prompts);
		return context.json(projectAiBatchResultsResponseSchema.parse({ results }));
	},
);

app.post(
	"/api/projects/:projectId/ai/batch-jobs",
	requireSession,
	requireSameOrigin,
	zValidator("json", projectAiBatchRequestSchema, (result, context) =>
		result.success ? undefined : invalidBodyResponse(context),
	),
	async (context) => {
		const projectId = context.req.param("projectId");
		const denied = await editorAccessError(context, projectId);
		if (denied) {
			return denied;
		}
		const apiKey = context.env.ANTHROPIC_API_KEY;
		if (!apiKey) {
			return context.json(
				apiErrorResponseSchema.parse({ error: "AI generation is not configured." }),
				503,
			);
		}

		const { prompts } = context.req.valid("json");
		try {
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
					apiErrorResponseSchema.parse({ error: "AI generation failed." }),
					502,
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

		const apiKey = context.env.ANTHROPIC_API_KEY;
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

			const results = await fetchAppCodeBatchResults(apiKey, remote.results_url);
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
		result.success ? undefined : invalidBodyResponse(context),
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
		result.success ? undefined : invalidBodyResponse(context),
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

app.notFound((context) =>
	context.json(apiErrorResponseSchema.parse({ error: "Not found." }), 404),
);

app.onError((error, context) => {
	console.error(
		JSON.stringify({
			event: "api_request_failed",
			requestId: context.get("requestId") ?? "unavailable",
			path: new URL(context.req.url).pathname,
			errorName: error.name,
		}),
	);

	return context.json(
		apiErrorResponseSchema.parse({ error: "Internal server error." }),
		500,
	);
});

export default app;
