import {
	apiErrorResponseSchema,
	type GenerationActivity,
	type GenerationProgressEvent,
	generationRunListSchema,
	generationRunSummarySchema,
	structuredGenerateRequestSchema,
} from "@hambuilder/shared-types";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";
import { cachedMetadataLookup, fetchPackageMetadata, r2MetadataCache } from "../build/dependency-sync";
import { recordAuditLog } from "../security/audit";
import { requireStorageBucket } from "../storage/r2";
import { AiGenerationError } from "./anthropic";
import {
	assertCumulativeAiBudgets,
	cancelGenerationRun,
	CheckpointIncompatibleError,
	GenerationCancelledError,
	GenerationConflictError,
	getGenerationRun,
	getGenerationRunTiming,
	getReconciledGenerationSummary,
	inferStageFromRun,
	listReconciledGenerationSummaries,
	recordAiUsageAndRetries,
	StaleGenerationExecutionError,
	toGenerationRunSummary,
} from "./checkpoint-store";
import { classifyFailure } from "./file-generation";
import { resumeOrchestratedGeneration, startOrchestratedGeneration } from "./orchestrator";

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
): Promise<Response | null> {
	try {
		await assertCumulativeAiBudgets(drizzle(context.env.DB), { organizationId, projectId });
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
	if (error instanceof DOMException && error.name === "AbortError") {
		return context.json(
			{
				error: "Build interrupted. Completed progress was saved.",
				reason: "cancelled",
				...(extra?.runId ? { runId: extra.runId, resumable: true } : {}),
			},
			409,
		);
	}
	if (
		error instanceof GenerationConflictError ||
		error instanceof CheckpointIncompatibleError ||
		error instanceof StaleGenerationExecutionError ||
		error instanceof GenerationCancelledError
	) {
		return context.json(
			{
				error: error.message,
				reason: error instanceof GenerationCancelledError ? "cancelled" : "conflict",
				...(error instanceof GenerationCancelledError && extra?.runId ? { resumable: true } : {}),
				...(error instanceof GenerationConflictError && error.activeRunId ? { activeRunId: error.activeRunId } : {}),
				...(extra?.runId ? { runId: extra.runId } : {}),
			},
			409,
		);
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
		let resumable = error.reason !== "budget_exceeded";
		let resumeAfterAt: string | null = null;
		if (extra?.runId && error.reason === "budget_exceeded") {
			const projectId = context.req.param("projectId") ?? "";
			const runRow = projectId
				? await getGenerationRun(drizzle(context.env.DB), projectId, extra.runId).catch(() => null)
				: null;
			if (runRow) {
				const summary = toGenerationRunSummary(runRow);
				resumable = summary.resumable;
				resumeAfterAt = summary.resumeAfterAt ?? null;
			}
		}
		return context.json(
			{
				error: error.message,
				reason: error.reason,
				...(extra?.runId ? { runId: extra.runId, resumable } : {}),
				...(resumeAfterAt ? { resumeAfterAt } : {}),
			},
			status,
		);
	}
	try {
		const base = helpers.handleSubsystemError(context, error);
		return base;
	} catch {
		const reference = crypto.randomUUID().slice(0, 8);
		console.error(
			JSON.stringify({
				event: "project_generation_unexpected_failure",
				projectId: context.req.param("projectId"),
				runId: extra?.runId,
				reference,
				reason: classifyFailure(error),
				errorName: error instanceof Error ? error.name : "UnknownError",
				errorMessage: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
			}),
		);
		return context.json(
			{
				error: `Generation failed unexpectedly. Please retry or resume. Reference ${reference}.`,
				...(extra?.runId ? { runId: extra.runId, resumable: true } : {}),
			},
			500,
		);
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
		const apiKey = context.env.ANTHROPIC_API_KEY;
		if (!apiKey) {
			return context.json(apiErrorResponseSchema.parse({ error: "AI generation is not configured." }), 503);
		}
		const bucket = requireStorageBucket(context.env.STORAGE);
		const db = drizzle(context.env.DB);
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

export async function handleGenerateProjectStream(
	context: RouteContext,
	helpers: RouteHelpers,
	body: ProjectGenerationRequest,
) {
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

export async function handleResumeGeneration(context: RouteContext, helpers: RouteHelpers): Promise<Response> {
	const wantsStream = context.req.header("accept")?.includes("text/event-stream") ?? false;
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
			const apiKey = context.env.ANTHROPIC_API_KEY;
			if (!apiKey) {
				return context.json(apiErrorResponseSchema.parse({ error: "AI generation is not configured." }), 503);
			}
			const bucket = requireStorageBucket(context.env.STORAGE);
			const db = drizzle(context.env.DB);
			const result = await resumeOrchestratedGeneration(db, bucket, {
				apiKey,
				orgId: access.project.organizationId,
				projectId,
				userId: context.get("userId"),
				runId,
				phasedGenerationEnabled: context.env.PHASED_GENERATION_ENABLED,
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
