import {
	apiErrorResponseSchema,
	type GenerationActivity,
	type GenerationProgressEvent,
	generationRunListSchema,
	generationRunSummarySchema,
	structuredGenerateRequestSchema,
} from "@hambuilder/shared-types";
import { and, eq, gt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";
import { cachedMetadataLookup, fetchPackageMetadata, r2MetadataCache } from "../build/dependency-sync";
import { generationRun, projectGenerationLock } from "../db/schema";
import { recordAuditLog } from "../security/audit";
import { resolveEffectiveAnthropicKey } from "../secrets/byok";
import { requireStorageBucket } from "../storage/r2";
import { AiGenerationError } from "./anthropic";
import {
	assertCumulativeAiBudgets,
	cancelGenerationRun,
	getGenerationRun,
	getGenerationRunTiming,
	getReconciledGenerationSummary,
	inferStageFromRun,
	listReconciledGenerationSummaries,
	recordAiUsageAndRetries,
	toGenerationRunSummary,
} from "./checkpoint-store";
import { buildUnexpectedGenerationErrorPayload, resolveKnownGenerationHttpError } from "./error-mapping";
import {
	GENERATION_LOCK_TTL_MS,
	isBackgroundDoEnabled,
	isQueueDispatchEnabled,
	resolveDailyTokenLimits,
	resolveMaxConcurrentSharedBuilds,
} from "./limits";
import {
	prepareOrchestratedGeneration,
	prepareResumeOrchestratedGeneration,
	resumeOrchestratedGeneration,
	startOrchestratedGeneration,
} from "./orchestrator";

export type ProjectRole = "owner" | "editor" | "viewer";
export type ProjectAccess = {
	role: ProjectRole;
	project: { id: string; organizationId: string };
};

export type RouteContext = Context<{
	Bindings: Env;
	Variables: { requestId: string; userId: string };
}>;

export type ProjectGenerationRequest = z.infer<typeof structuredGenerateRequestSchema>;

export type RouteHelpers = {
	findProjectWithRole: (d1: D1Database, projectId: string, userId: string) => Promise<ProjectAccess | undefined>;
	handleSubsystemError: (context: RouteContext, error: unknown) => Response;
};

// Isolate-local registry of AbortControllers keyed by active runId so /cancel interrupts in-flight AI calls immediately.
const activeRunControllers = new Map<string, Set<AbortController>>();

function registerRunController(runId: string, controller: AbortController): () => void {
	let set = activeRunControllers.get(runId);
	if (!set) {
		set = new Set();
		activeRunControllers.set(runId, set);
	}
	set.add(controller);
	return () => {
		const current = activeRunControllers.get(runId);
		if (!current) return;
		current.delete(controller);
		if (current.size === 0) activeRunControllers.delete(runId);
	};
}

function abortActiveRunControllers(runId: string): void {
	const set = activeRunControllers.get(runId);
	if (!set) return;
	for (const controller of set) {
		controller.abort();
	}
}

export async function runAiBudgetCheck(
	context: RouteContext,
	organizationId: string,
	projectId: string,
	isByok = false,
): Promise<Response | null> {
	if (isByok) return null;
	try {
		const { orgDailyLimit, projectDailyLimit } = resolveDailyTokenLimits(context.env);
		await assertCumulativeAiBudgets(drizzle(context.env.DB), {
			organizationId,
			projectId,
			orgDailyLimit,
			projectDailyLimit,
		});
		return null;
	} catch (error) {
		if (error instanceof AiGenerationError && error.reason === "budget_exceeded") {
			return context.json(apiErrorResponseSchema.parse({ error: error.message }), 429);
		}
		throw error;
	}
}

export async function trackAiTokenUsage(
	context: RouteContext,
	input: { organizationId: string; projectId: string; label: string; inputTokens: number; outputTokens: number },
): Promise<void> {
	await recordAiUsageAndRetries(drizzle(context.env.DB), {
		organizationId: input.organizationId,
		projectId: input.projectId,
		userId: context.get("userId"),
		inputTokens: input.inputTokens,
		outputTokens: input.outputTokens,
		label: input.label,
	});
}

async function mapGenerationErrorResponse(
	context: RouteContext,
	helpers: RouteHelpers,
	error: unknown,
	extra?: { runId?: string },
): Promise<Response> {
	const projectId = context.req.param("projectId") ?? "";
	const known = await resolveKnownGenerationHttpError(drizzle(context.env.DB), projectId, extra?.runId, error);
	if (known) {
		return context.json(known.body, known.status as 409 | 422 | 429 | 502);
	}
	try {
		const base = helpers.handleSubsystemError(context, error);
		return base;
	} catch {
		const unexpected = buildUnexpectedGenerationErrorPayload(projectId, extra?.runId, error);
		return context.json(unexpected.body, 500);
	}
}

export async function handleGenerateProject(
	context: RouteContext,
	helpers: RouteHelpers,
	body: ProjectGenerationRequest,
	callbacks?: {
		onRun?: (runId: string) => void;
		onFile?: (path: string, action: "edit" | "create") => void;
		onStage?: (progress: GenerationProgressEvent) => void;
		onActivity?: (activity: GenerationActivity) => void;
	},
	externalSignal?: AbortSignal,
): Promise<Response> {
	const projectId = context.req.param("projectId") ?? "";
	let activeRunId: string | undefined;
	const executionController = new AbortController();
	const rawSignal = context.req.raw.signal;
	const relayRaw = () => executionController.abort();
	const relayExt = () => executionController.abort();
	if (rawSignal?.aborted || externalSignal?.aborted) {
		executionController.abort();
	} else {
		rawSignal?.addEventListener("abort", relayRaw, { once: true });
		externalSignal?.addEventListener("abort", relayExt, { once: true });
	}
	let unregisterController: (() => void) | undefined;
	try {
		const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
		if (!access) {
			return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
		}
		if (access.role !== "owner" && access.role !== "editor") {
			return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
		}
		const db = drizzle(context.env.DB);
		const { apiKey, isByok } = await resolveEffectiveAnthropicKey(db, context.env, context.get("userId"));
		if (!apiKey) {
			return context.json(apiErrorResponseSchema.parse({ error: "AI generation is not configured." }), 503);
		}
		const bucket = requireStorageBucket(context.env.STORAGE);
		const envLimits = resolveDailyTokenLimits(context.env);
		const orgDailyLimit = isByok ? null : envLimits.orgDailyLimit;
		const projectDailyLimit = isByok ? null : envLimits.projectDailyLimit;
		const result = await startOrchestratedGeneration(db, bucket, {
			apiKey,
			orgId: access.project.organizationId,
			projectId,
			userId: context.get("userId"),
			prompt: body.prompt,
			approvedPlan: body.plan,
			requestedTemplate: body.templateId,
			images: body.images,
			imagePreviews: body.imagePreviews,
			phasedGenerationEnabled: context.env.PHASED_GENERATION_ENABLED,
			orgDailyLimit,
			projectDailyLimit,
			lookupPackage: cachedMetadataLookup(fetchPackageMetadata, r2MetadataCache(bucket)),
			ipAddress: context.req.header("cf-connecting-ip"),
			signal: executionController.signal,
			callbacks: {
				onRun: (runId) => {
					activeRunId = runId;
					unregisterController = registerRunController(runId, executionController);
					callbacks?.onRun?.(runId);
				},
				onStage: callbacks?.onStage,
				onFile: callbacks?.onFile,
				onActivity: callbacks?.onActivity,
			},
		});
		return context.json(result, 201);
	} catch (error) {
		return mapGenerationErrorResponse(context, helpers, error, { runId: activeRunId });
	} finally {
		unregisterController?.();
		rawSignal?.removeEventListener("abort", relayRaw);
		externalSignal?.removeEventListener("abort", relayExt);
	}
}

async function countActiveSharedRunningBuilds(
	db: ReturnType<typeof drizzle>,
	nowMs = Date.now(),
): Promise<number> {
	const row = await db.get<{ cnt: number }>(sql`
		SELECT COUNT(*) AS cnt
		FROM generation_run r
		LEFT JOIN project_generation_lock l ON l.run_id = r.id
		WHERE r.status = 'running'
			AND (
				(l.run_id IS NOT NULL AND l.locked_until > ${nowMs})
				OR (l.run_id IS NULL AND r.updated_at > ${nowMs - GENERATION_LOCK_TTL_MS})
			)
	`);
	return Number(row?.cnt ?? 0);
}

async function shouldQueueBuild(
	db: ReturnType<typeof drizzle>,
	env: Env,
	isByok: boolean,
): Promise<boolean> {
	if (isByok) return false;
	if (!isQueueDispatchEnabled(env) || !env.BUILD_QUEUE) return false;
	const activeRunning = await countActiveSharedRunningBuilds(db);
	return activeRunning >= resolveMaxConcurrentSharedBuilds(env);
}

async function dispatchRunViaDo(
	context: RouteContext,
	input: {
		runId: string;
		projectId: string;
		orgId: string;
		resumed: boolean;
		useQueue: boolean;
		initialProgress?: Partial<GenerationProgressEvent>;
	},
): Promise<Response> {
	const runnerNamespace = context.env.GENERATION_RUNNER;
	if (!runnerNamespace) {
		throw new Error("Background generation runner is not bound.");
	}
	const useQueue = input.useQueue && Boolean(context.env.BUILD_QUEUE);
	const runner = runnerNamespace.get(runnerNamespace.idFromName(input.runId));
	const ipAddress = context.req.header("cf-connecting-ip") ?? null;
	const initRes = await runner.fetch("https://runner.internal/init", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			runId: input.runId,
			projectId: input.projectId,
			orgId: input.orgId,
			userId: context.get("userId"),
			phasedEnabled: context.env.PHASED_GENERATION_ENABLED ?? null,
			resumed: input.resumed,
			status: useQueue ? "queued" : "running",
			ipAddress,
			executeNow: !useQueue,
			...(input.initialProgress ? { initialProgress: input.initialProgress } : {}),
		}),
	});
	if (!initRes.ok) {
		throw new Error("Failed to initialize background build runner.");
	}
	if (useQueue && context.env.BUILD_QUEUE) {
		await context.env.BUILD_QUEUE.send({
			type: "execute",
			runId: input.runId,
			projectId: input.projectId,
			orgId: input.orgId,
			userId: context.get("userId"),
			phasedEnabled: context.env.PHASED_GENERATION_ENABLED,
			resumed: input.resumed,
			ipAddress: ipAddress ?? undefined,
		});
	}
	return runner.fetch("https://runner.internal/events?after=0", {
		headers: { Accept: "text/event-stream" },
	});
}

export async function handleGenerateProjectStream(
	context: RouteContext,
	helpers: RouteHelpers,
	body: ProjectGenerationRequest,
) {
	if (isBackgroundDoEnabled(context.env) && context.env.GENERATION_RUNNER) {
		const projectId = context.req.param("projectId") ?? "";
		let preparedRunId: string | undefined;
		try {
			const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
			if (!access) {
				return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
			}
			if (access.role !== "owner" && access.role !== "editor") {
				return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
			}
			const db = drizzle(context.env.DB);
			const { apiKey, isByok } = await resolveEffectiveAnthropicKey(db, context.env, context.get("userId"));
			if (!apiKey) {
				return context.json(apiErrorResponseSchema.parse({ error: "AI generation is not configured." }), 503);
			}
			const bucket = requireStorageBucket(context.env.STORAGE);
			const useQueue = await shouldQueueBuild(db, context.env, isByok);
			const envLimits = resolveDailyTokenLimits(context.env);
			const orgDailyLimit = isByok ? null : envLimits.orgDailyLimit;
			const projectDailyLimit = isByok ? null : envLimits.projectDailyLimit;
			const prepared = await prepareOrchestratedGeneration(db, bucket, {
				orgId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				prompt: body.prompt,
				approvedPlan: body.plan,
				requestedTemplate: body.templateId,
				images: body.images,
				imagePreviews: body.imagePreviews,
				phasedGenerationEnabled: context.env.PHASED_GENERATION_ENABLED,
				orgDailyLimit,
				projectDailyLimit,
				initialStatus: useQueue ? "queued" : "running",
			});
			preparedRunId = prepared.run.id;
			return await dispatchRunViaDo(context, {
				runId: prepared.run.id,
				projectId,
				orgId: access.project.organizationId,
				resumed: false,
				useQueue,
			});
		} catch (error) {
			return mapGenerationErrorResponse(context, helpers, error, { runId: preparedRunId });
		}
	}
	return streamSseOperation(context, (callbacks, signal) => handleGenerateProject(context, helpers, body, callbacks, signal));
}

export async function handleListGenerations(context: RouteContext, helpers: RouteHelpers): Promise<Response> {
	const projectId = context.req.param("projectId") ?? "";
	const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const runs = await listReconciledGenerationSummaries(drizzle(context.env.DB), projectId);
	return context.json(generationRunListSchema.parse({ runs }));
}

export async function handleGetGeneration(context: RouteContext, helpers: RouteHelpers): Promise<Response> {
	const projectId = context.req.param("projectId") ?? "";
	const runId = context.req.param("runId") ?? "";
	const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const run = await getReconciledGenerationSummary(drizzle(context.env.DB), projectId, runId);
	if (!run) {
		return context.json(apiErrorResponseSchema.parse({ error: "Build checkpoint not found." }), 404);
	}
	return context.json(generationRunSummarySchema.parse(run));
}

export async function handleGetGenerationEvents(context: RouteContext, helpers: RouteHelpers): Promise<Response> {
	const projectId = context.req.param("projectId") ?? "";
	const runId = context.req.param("runId") ?? "";
	const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	const run = await getGenerationRun(drizzle(context.env.DB), projectId, runId);
	if (!run) {
		return context.json(apiErrorResponseSchema.parse({ error: "Build checkpoint not found." }), 404);
	}
	if (!isBackgroundDoEnabled(context.env) || !context.env.GENERATION_RUNNER) {
		return context.json(apiErrorResponseSchema.parse({ error: "Live background event stream is unavailable for this build." }), 404);
	}
	const after = context.req.query("after") ?? context.req.header("last-event-id") ?? "0";
	const runner = context.env.GENERATION_RUNNER.get(context.env.GENERATION_RUNNER.idFromName(runId));
	return runner.fetch(`https://runner.internal/events?after=${encodeURIComponent(after)}`, {
		headers: { Accept: "text/event-stream" },
	});
}

export async function handleResumeGeneration(context: RouteContext, helpers: RouteHelpers): Promise<Response> {
	const wantsStream = context.req.header("accept")?.includes("text/event-stream") ?? false;
	if (wantsStream && isBackgroundDoEnabled(context.env) && context.env.GENERATION_RUNNER) {
		const projectId = context.req.param("projectId") ?? "";
		const runId = context.req.param("runId") ?? "";
		try {
			const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
			if (!access) {
				return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
			}
			if (access.role !== "owner" && access.role !== "editor") {
				return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
			}
			const db = drizzle(context.env.DB);
			const { apiKey, isByok } = await resolveEffectiveAnthropicKey(db, context.env, context.get("userId"));
			if (!apiKey) {
				return context.json(apiErrorResponseSchema.parse({ error: "AI generation is not configured." }), 503);
			}
			const bucket = requireStorageBucket(context.env.STORAGE);
			const useQueue = await shouldQueueBuild(db, context.env, isByok);
			const envLimits = resolveDailyTokenLimits(context.env);
			const orgDailyLimit = isByok ? null : envLimits.orgDailyLimit;
			const projectDailyLimit = isByok ? null : envLimits.projectDailyLimit;
			const prepared = await prepareResumeOrchestratedGeneration(db, bucket, {
				orgId: access.project.organizationId,
				projectId,
				runId,
				phasedGenerationEnabled: context.env.PHASED_GENERATION_ENABLED,
				orgDailyLimit,
				projectDailyLimit,
				initialStatus: useQueue ? "queued" : "running",
			});
			const timing = getGenerationRunTiming(prepared.run);
			const initialStage = inferStageFromRun(prepared.run, timing);
			return await dispatchRunViaDo(context, {
				runId,
				projectId,
				orgId: access.project.organizationId,
				resumed: true,
				useQueue,
				initialProgress: {
					stage: initialStage,
					priorActiveMs: timing.accumulatedActiveMs,
					lastCompletedStage: timing.lastCompletedStage,
					stageDurationsMs: timing.stageDurationsMs,
				},
			});
		} catch (error) {
			return mapGenerationErrorResponse(context, helpers, error, { runId });
		}
	}

	const execute = async (
		callbacks?: {
			onRun?: (runId: string) => void;
			onFile?: (path: string, action: "edit" | "create") => void;
			onStage?: (progress: GenerationProgressEvent) => void;
			onActivity?: (activity: GenerationActivity) => void;
		},
		externalSignal?: AbortSignal,
	): Promise<Response> => {
		const projectId = context.req.param("projectId") ?? "";
		const runId = context.req.param("runId") ?? "";
		const executionController = new AbortController();
		const rawSignal = context.req.raw.signal;
		const relayRaw = () => executionController.abort();
		const relayExt = () => executionController.abort();
		if (rawSignal?.aborted || externalSignal?.aborted) {
			executionController.abort();
		} else {
			rawSignal?.addEventListener("abort", relayRaw, { once: true });
			externalSignal?.addEventListener("abort", relayExt, { once: true });
		}
		const unregisterController = runId ? registerRunController(runId, executionController) : undefined;
		try {
			const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
			if (!access) {
				return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
			}
			if (access.role !== "owner" && access.role !== "editor") {
				return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
			}
			const db = drizzle(context.env.DB);
			const { apiKey, isByok } = await resolveEffectiveAnthropicKey(db, context.env, context.get("userId"));
			if (!apiKey) {
				return context.json(apiErrorResponseSchema.parse({ error: "AI generation is not configured." }), 503);
			}
			const bucket = requireStorageBucket(context.env.STORAGE);
			const envLimits = resolveDailyTokenLimits(context.env);
			const orgDailyLimit = isByok ? null : envLimits.orgDailyLimit;
			const projectDailyLimit = isByok ? null : envLimits.projectDailyLimit;
			const result = await resumeOrchestratedGeneration(db, bucket, {
				apiKey,
				orgId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				runId,
				phasedGenerationEnabled: context.env.PHASED_GENERATION_ENABLED,
				orgDailyLimit,
				projectDailyLimit,
				lookupPackage: cachedMetadataLookup(fetchPackageMetadata, r2MetadataCache(bucket)),
				ipAddress: context.req.header("cf-connecting-ip"),
				signal: executionController.signal,
				callbacks,
			});
			return context.json(result, 200);
		} catch (error) {
			return mapGenerationErrorResponse(context, helpers, error, { runId });
		} finally {
			unregisterController?.();
			rawSignal?.removeEventListener("abort", relayRaw);
			externalSignal?.removeEventListener("abort", relayExt);
		}
	};

	if (wantsStream) {
		const projectId = context.req.param("projectId") ?? "";
		const runId = context.req.param("runId") ?? "";
		const existingRun =
			projectId && runId
				? await getGenerationRun(drizzle(context.env.DB), projectId, runId).catch(() => null)
				: null;
		const existingTiming = existingRun ? getGenerationRunTiming(existingRun) : null;
		const initialStage = existingRun ? inferStageFromRun(existingRun, existingTiming) : "analyzing_requirements";
		return streamSseOperation(context, execute, {
			stage: initialStage,
			...(existingTiming
				? {
						priorActiveMs: existingTiming.accumulatedActiveMs,
						lastCompletedStage: existingTiming.lastCompletedStage,
						stageDurationsMs: existingTiming.stageDurationsMs,
					}
				: {}),
		});
	}
	return execute();
}

export async function handleCancelGeneration(context: RouteContext, helpers: RouteHelpers): Promise<Response> {
	const projectId = context.req.param("projectId") ?? "";
	const runId = context.req.param("runId") ?? "";
	const access = await helpers.findProjectWithRole(context.env.DB, projectId, context.get("userId"));
	if (!access) {
		return context.json(apiErrorResponseSchema.parse({ error: "Project not found." }), 404);
	}
	if (access.role !== "owner" && access.role !== "editor") {
		return context.json(apiErrorResponseSchema.parse({ error: "Project editing is forbidden." }), 403);
	}
	try {
		const db = drizzle(context.env.DB);
		const cancelled = await cancelGenerationRun(db, { projectId, runId });
		if (!cancelled) {
			return context.json(apiErrorResponseSchema.parse({ error: "Build checkpoint not found." }), 404);
		}
		abortActiveRunControllers(runId);
		if (context.env.GENERATION_RUNNER) {
			const runner = context.env.GENERATION_RUNNER.get(context.env.GENERATION_RUNNER.idFromName(runId));
			await runner.fetch("https://runner.internal/cancel", { method: "POST" }).catch(() => undefined);
		}
		await recordAuditLog(db, {
			organizationId: access.project.organizationId,
			projectId,
			userId: context.get("userId"),
			action: "ai.cancel",
			resourceType: "generation_run",
			resourceId: runId,
			ipAddress: context.req.header("cf-connecting-ip"),
		}).catch(() => undefined);
		return context.json(generationRunSummarySchema.parse(toGenerationRunSummary(cancelled)));
	} catch (error) {
		return mapGenerationErrorResponse(context, helpers, error, { runId });
	}
}

export async function handleBuildQueue(batch: MessageBatch<BuildQueueMessage>, env: Env): Promise<void> {
	const runnerNamespace = env.GENERATION_RUNNER;
	if (!runnerNamespace) {
		for (const msg of batch.messages) {
			msg.retry({ delaySeconds: 10 });
		}
		return;
	}
	const db = drizzle(env.DB);
	const maxConcurrent = resolveMaxConcurrentSharedBuilds(env);
	for (const msg of batch.messages) {
		if (!msg.body || msg.body.type !== "execute") {
			msg.ack();
			continue;
		}
		try {
			const run = await getGenerationRun(db, msg.body.projectId, msg.body.runId);
			if (!run || run.status !== "queued") {
				msg.ack();
				continue;
			}
			const nowMs = Date.now();
			const activeRunning = await countActiveSharedRunningBuilds(db, nowMs);
			if (activeRunning >= maxConcurrent) {
				// Keep queued project lock alive while waiting for an execution slot; return fast without blocking worker/Queue scaling.
				await db
					.update(projectGenerationLock)
					.set({ lockedUntil: new Date(nowMs + GENERATION_LOCK_TTL_MS), updatedAt: new Date(nowMs) })
					.where(and(eq(projectGenerationLock.projectId, msg.body.projectId), eq(projectGenerationLock.runId, msg.body.runId)))
					.catch(() => undefined);
				msg.retry({ delaySeconds: 12 });
				continue;
			}
			await db
				.update(generationRun)
				.set({ status: "running", updatedAt: new Date(nowMs) })
				.where(and(eq(generationRun.id, msg.body.runId), eq(generationRun.status, "queued")));
			await db
				.update(projectGenerationLock)
				.set({ lockedUntil: new Date(nowMs + GENERATION_LOCK_TTL_MS), updatedAt: new Date(nowMs) })
				.where(and(eq(projectGenerationLock.projectId, msg.body.projectId), eq(projectGenerationLock.runId, msg.body.runId)))
				.catch(() => undefined);
			const runner = runnerNamespace.get(runnerNamespace.idFromName(msg.body.runId));
			const res = await runner.fetch("https://runner.internal/execute", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(msg.body),
			});
			if (!res.ok && res.status >= 500) {
				await db
					.update(generationRun)
					.set({ status: "queued", updatedAt: new Date() })
					.where(and(eq(generationRun.id, msg.body.runId), eq(generationRun.status, "running")))
					.catch(() => undefined);
				msg.retry({ delaySeconds: 5 });
				continue;
			}
			msg.ack();
		} catch {
			await db
				.update(generationRun)
				.set({ status: "queued", updatedAt: new Date() })
				.where(and(eq(generationRun.id, msg.body.runId), eq(generationRun.status, "running")))
				.catch(() => undefined);
			msg.retry({ delaySeconds: 5 });
		}
	}
}

function streamSseOperation(
	context: RouteContext,
	operation: (
		callbacks: {
			onRun: (runId: string) => void;
			onFile: (path: string, action: "edit" | "create") => void;
			onStage: (progress: GenerationProgressEvent) => void;
			onActivity: (activity: GenerationActivity) => void;
		},
		signal: AbortSignal,
	) => Promise<Response>,
	initialProgress?: Partial<GenerationProgressEvent>,
) {
	return streamSSE(context, async (stream) => {
		const sseAbortController = new AbortController();
		const abortFromRequest = () => sseAbortController.abort();
		context.req.raw.signal?.addEventListener("abort", abortFromRequest, { once: true });
		stream.onAbort(() => sseAbortController.abort());

		let pendingWrites: Promise<void> = Promise.resolve();
		let terminalSent = false;
		const write = (event: string, data: unknown) => {
			if (terminalSent && event !== "result") return pendingWrites;
			pendingWrites = pendingWrites.then(() =>
				stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => undefined),
			);
			return pendingWrites;
		};

		const streamStart = Date.now();
		let lastProgress: GenerationProgressEvent = {
			stage: "analyzing_requirements",
			phaseStatus: "started",
			stageStartedAt: streamStart,
			runStartedAt: streamStart,
			...initialProgress,
		};
		await write("progress", lastProgress);

		let response: Response | undefined;
		let generationError: unknown;
		let settled = false;

		const generation = operation(
			{
				onRun: (runId) => {
					void write("run", { runId, startedAt: streamStart });
				},
				onFile: (path, action) => {
					void write("file", { path, action });
				},
				onStage: (progress) => {
					if (terminalSent) return;
					lastProgress = progress;
					const isTerminal =
						(progress.phaseStatus === "completed" && progress.stage === "completed") ||
						progress.phaseStatus === "cancelled" ||
						progress.phaseStatus === "failed";
					void write("progress", progress);
					if (isTerminal) terminalSent = true;
				},
				onActivity: (activity) => {
					void write("activity", activity);
				},
			},
			sseAbortController.signal,
		)
			.then(
				(res) => {
					response = res;
				},
				(err: unknown) => {
					generationError = err;
				},
			)
			.finally(() => {
				settled = true;
			});

		while (!settled) {
			await Promise.race([generation, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
			if (!settled && !terminalSent) {
				await write("progress", {
					...lastProgress,
					phaseStatus: "heartbeat",
					heartbeat: true,
				});
			}
		}

		await pendingWrites;
		if (generationError !== undefined || !response) {
			console.error(
				JSON.stringify({
					event: "project_generation_stream_failed",
					projectId: context.req.param("projectId"),
					errorName: generationError instanceof Error ? generationError.name : "UnknownError",
					errorMessage:
						generationError instanceof Error ? generationError.message.slice(0, 300) : "No response returned.",
				}),
			);
			await stream
				.writeSSE({
					event: "result",
					data: JSON.stringify({
						status: 500,
						body: { error: "App generation could not finish. Please retry or resume." },
					}),
				})
				.catch(() => undefined);
			return;
		}
		await stream
			.writeSSE({
				event: "result",
				data: JSON.stringify({ status: response.status, body: await response.json() }),
			})
			.catch(() => undefined);
	});
}
