import {
	type AiFailureReason,
	type GenerationRunStatus,
	type GenerationRunSummary,
	type GenerationStage,
	generationRunSummarySchema,
} from "@hambuilder/shared-types";
import { sha256Hex } from "@hambuilder/virtual-fs";
import { and, desc, eq, gte, lte, ne, sql } from "drizzle-orm";
import {
	aiBudgetReservation,
	generationFile,
	generationPhase,
	generationRun,
	projectGenerationLock,
	projectVersion,
	usageRecord,
} from "../db/schema";
import { putDeduplicatedBlob, r2Keys } from "../storage/r2";
import type { StarterTemplateId } from "../templates/registry";
import { AiGenerationError, type GenerationMode, type ImageInput } from "./anthropic";
import {
	AI_BUDGET_RESERVATION_TTL_MS,
	GENERATION_CHECKPOINT_TTL_MS,
	GENERATION_LOCK_RENEW_INTERVAL_MS,
	GENERATION_LOCK_TTL_MS,
	MAX_BUILD_INPUT_TOKENS,
	MAX_BUILD_OUTPUT_TOKENS,
	MAX_BUILD_WALL_MS,
	MAX_ORG_DAILY_AI_TOKENS,
	MAX_PHASE_SPLITS,
	MAX_PROJECT_DAILY_AI_TOKENS,
	MAX_REPAIR_PASSES_PER_BUILD,
	MAX_RETRIES_PER_BUILD,
} from "./limits";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export type GenerationComplexity = "simple" | "standard" | "complex";

export type PersistedGenerationRequest = {
	prompt: string;
	approvedPlan?: string;
	images?: ImageInput[];
	imagePreviews?: ImageInput[];
	requestedTemplate: StarterTemplateId | "auto";
	cloudTier?: "normal" | "pro";
};

export class GenerationConflictError extends Error {
	constructor(
		message: string,
		readonly activeRunId?: string,
	) {
		super(message);
		this.name = "GenerationConflictError";
	}
}

export class StaleGenerationExecutionError extends Error {
	constructor(message = "This build session is no longer active. Reload or resume from the latest checkpoint.") {
		super(message);
		this.name = "StaleGenerationExecutionError";
	}
}

export class GenerationCancelledError extends Error {
	constructor(message = "Build cancelled.") {
		super(message);
		this.name = "GenerationCancelledError";
	}
}

export class CheckpointIncompatibleError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CheckpointIncompatibleError";
	}
}

export const DAILY_QUOTA_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export function isDailyQuotaBudgetError(error: unknown): boolean {
	return (
		error instanceof AiGenerationError &&
		error.reason === "budget_exceeded" &&
		/\bdaily AI token budget exceeded\b/i.test(error.message)
	);
}

export function isResumableStatus(status: GenerationRunStatus): boolean {
	return status === "failed" || status === "paused" || status === "cancelled";
}

export type GenerationRunTiming = {
	accumulatedActiveMs: number;
	activeSegmentStartedAt: number | null;
	lastPausedAt: number | null;
	pausedMs: number;
	lastCompletedStage: GenerationStage | null;
	stageDurationsMs: Record<string, number>;
	activeStageKey: GenerationStage | null;
	activeStageStartedAt: number | null;
	resumeAfterAt?: number | null;
};

type ParsedRunConfig = Record<string, unknown> & { timing?: Partial<GenerationRunTiming> };

function parseRunConfig(configJson: string): ParsedRunConfig {
	try {
		const parsed = JSON.parse(configJson);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ParsedRunConfig) : {};
	} catch {
		return {};
	}
}

function normalizeStageDurations(raw: unknown): Record<string, number> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, number> = {};
	for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
			out[key] = Math.floor(val);
		}
	}
	return out;
}

export function getGenerationRunTiming(
	row: typeof generationRun.$inferSelect,
	nowMs = Date.now(),
): GenerationRunTiming {
	const parsed = parseRunConfig(row.configJson);
	const raw = parsed.timing;
	if (raw && typeof raw === "object") {
		return {
			accumulatedActiveMs:
				typeof raw.accumulatedActiveMs === "number" && Number.isFinite(raw.accumulatedActiveMs)
					? Math.max(0, raw.accumulatedActiveMs)
					: 0,
			activeSegmentStartedAt:
				typeof raw.activeSegmentStartedAt === "number" && Number.isFinite(raw.activeSegmentStartedAt)
					? raw.activeSegmentStartedAt
					: null,
			lastPausedAt:
				typeof raw.lastPausedAt === "number" && Number.isFinite(raw.lastPausedAt) ? raw.lastPausedAt : null,
			pausedMs: typeof raw.pausedMs === "number" && Number.isFinite(raw.pausedMs) ? Math.max(0, raw.pausedMs) : 0,
			lastCompletedStage: (raw.lastCompletedStage as GenerationStage | null | undefined) ?? null,
			stageDurationsMs: normalizeStageDurations(raw.stageDurationsMs),
			activeStageKey: (raw.activeStageKey as GenerationStage | null | undefined) ?? null,
			activeStageStartedAt:
				typeof raw.activeStageStartedAt === "number" && Number.isFinite(raw.activeStageStartedAt)
					? raw.activeStageStartedAt
					: null,
			resumeAfterAt:
				typeof raw.resumeAfterAt === "number" && Number.isFinite(raw.resumeAfterAt) ? raw.resumeAfterAt : null,
		};
	}
	// Legacy run rows created before timing tracking: never infer multi-minute idle gaps as active AI time.
	const createdMs = row.createdAt.getTime();
	const updatedMs = row.updatedAt.getTime();
	const span = Math.max(0, updatedMs - createdMs);
	const safeLegacyActive = span <= MAX_BUILD_WALL_MS ? span : 0;
	const inferredPausedMs = span > MAX_BUILD_WALL_MS ? span : 0;
	if (row.status === "running") {
		return {
			accumulatedActiveMs: 0,
			activeSegmentStartedAt: span <= MAX_BUILD_WALL_MS ? createdMs : updatedMs,
			lastPausedAt: null,
			pausedMs: inferredPausedMs,
			lastCompletedStage: null,
			stageDurationsMs: {},
			activeStageKey: (row.currentStage as GenerationStage) ?? null,
			activeStageStartedAt: span <= MAX_BUILD_WALL_MS ? createdMs : updatedMs,
		};
	}
	return {
		accumulatedActiveMs: safeLegacyActive,
		activeSegmentStartedAt: null,
		lastPausedAt: row.status === "completed" ? null : updatedMs,
		pausedMs: row.status === "completed" ? inferredPausedMs : Math.max(0, nowMs - updatedMs) + inferredPausedMs,
		lastCompletedStage: row.status === "completed" ? "completed" : null,
		stageDurationsMs: {},
		activeStageKey: null,
		activeStageStartedAt: null,
	};
}

function freezeActiveTiming(
	timing: GenerationRunTiming,
	freezeAtMs: number,
	nextStatus: GenerationRunStatus,
): GenerationRunTiming {
	const addedActive =
		timing.activeSegmentStartedAt !== null ? Math.max(0, freezeAtMs - timing.activeSegmentStartedAt) : 0;
	const stageDurationsMs = { ...timing.stageDurationsMs };
	if (timing.activeStageKey && timing.activeStageStartedAt !== null) {
		const stageDelta = Math.max(0, freezeAtMs - timing.activeStageStartedAt);
		stageDurationsMs[timing.activeStageKey] = (stageDurationsMs[timing.activeStageKey] ?? 0) + stageDelta;
	}
	const lastPausedAt = nextStatus === "completed" ? null : (timing.lastPausedAt ?? freezeAtMs);
	return {
		...timing,
		accumulatedActiveMs: timing.accumulatedActiveMs + addedActive,
		activeSegmentStartedAt: null,
		stageDurationsMs,
		activeStageKey:
			nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled"
				? null
				: timing.activeStageKey,
		activeStageStartedAt: null,
		lastPausedAt,
	};
}

export function inferStageFromRun(
	row: Pick<typeof generationRun.$inferSelect, "currentStage" | "failedPhase">,
	timing?: Pick<GenerationRunTiming, "activeStageKey" | "stageDurationsMs"> | null,
): GenerationStage {
	const directStages: GenerationStage[] = [
		"analyzing_requirements",
		"planning_architecture",
		"planning_backend",
		"planning_files",
		"generating_files",
		"validating_dependencies",
		"checking_integration",
		"repairing_errors",
		"saving_app",
	];
	if (directStages.includes(row.currentStage as GenerationStage)) {
		return row.currentStage as GenerationStage;
	}
	if (row.failedPhase) {
		if (directStages.includes(row.failedPhase as GenerationStage)) {
			return row.failedPhase as GenerationStage;
		}
		const p = row.failedPhase.toLowerCase();
		if (p.startsWith("req") || p === "requirements") return "analyzing_requirements";
		if (p.startsWith("arch") || p === "architecture") return "planning_architecture";
		if (p.startsWith("backend") || p.startsWith("routes") || p.startsWith("db_")) return "planning_backend";
		if (p.startsWith("files") || p === "ordered_plan" || p === "legacy_plan") return "planning_files";
		if (p.startsWith("repair")) return "repairing_errors";
	}
	if (timing?.activeStageKey && directStages.includes(timing.activeStageKey)) {
		return timing.activeStageKey;
	}
	if (timing?.stageDurationsMs) {
		let latest: GenerationStage | null = null;
		for (const s of directStages) {
			if (Object.prototype.hasOwnProperty.call(timing.stageDurationsMs, s)) {
				latest = s;
			}
		}
		if (latest) return latest;
	}
	return "analyzing_requirements";
}

export function snapshotStageDurations(
	timing: GenerationRunTiming,
	status: GenerationRunStatus,
	nowMs = Date.now(),
): Record<string, number> {
	const out = { ...timing.stageDurationsMs };
	if (status === "running" && timing.activeStageKey && timing.activeStageStartedAt !== null) {
		out[timing.activeStageKey] = (out[timing.activeStageKey] ?? 0) + Math.max(0, nowMs - timing.activeStageStartedAt);
	}
	return out;
}

export type GenerationSummaryContext = {
	nowMs?: number;
	currentVersionId?: string | null;
	checkBaseVersion?: boolean;
	lock?: { runId: string; lockedUntil: Date } | null;
};

export function toGenerationRunSummary(
	row: typeof generationRun.$inferSelect,
	nowMsOrContext: number | GenerationSummaryContext = Date.now(),
): GenerationRunSummary {
	const ctx: GenerationSummaryContext =
		typeof nowMsOrContext === "number" ? { nowMs: nowMsOrContext } : nowMsOrContext;
	const nowMs = ctx.nowMs ?? Date.now();
	const checkpointExpired = row.expiresAt.getTime() <= nowMs;
	const baseVersionCompatible = ctx.checkBaseVersion
		? row.baseVersionId === (ctx.currentVersionId ?? null)
		: true;
	const lockHeld =
		row.status === "running" &&
		Boolean(ctx.lock && ctx.lock.runId === row.id && ctx.lock.lockedUntil.getTime() > nowMs);
	const timing = getGenerationRunTiming(row, nowMs);
	const parsedRawTiming = Boolean(parseRunConfig(row.configJson).timing);
	const currentSegmentMs =
		row.status === "running" && timing.activeSegmentStartedAt !== null
			? Math.max(0, nowMs - timing.activeSegmentStartedAt)
			: 0;
	const ongoingPauseMs =
		parsedRawTiming && row.status !== "running" && row.status !== "completed" && timing.lastPausedAt !== null
			? Math.max(0, nowMs - timing.lastPausedAt)
			: 0;

	const irreversiblePerBuildBudgetMessage =
		typeof row.errorMessage === "string" &&
		/\bBuild reached its cumulative (?:input|output) token budget\b|\bBuild reached its retry budget\b/i.test(
			row.errorMessage,
		);
	const globalBudgetExhausted =
		row.failureReason === "budget_exceeded" &&
		(irreversiblePerBuildBudgetMessage ||
			row.inputTokens >= MAX_BUILD_INPUT_TOKENS ||
			row.outputTokens >= MAX_BUILD_OUTPUT_TOKENS ||
			row.retryCount >= MAX_RETRIES_PER_BUILD ||
			row.splitCount >= MAX_PHASE_SPLITS);

	return generationRunSummarySchema.parse({
		id: row.id,
		projectId: row.projectId,
		baseVersionId: row.baseVersionId,
		status: row.status,
		currentStage: row.currentStage as GenerationStage,
		complexity: row.complexity,
		mode: row.mode,
		templateId: row.templateId,
		failureReason: (row.failureReason as AiFailureReason | null) ?? null,
		failedPhase: row.failedPhase,
		errorMessage: row.errorMessage,
		totalPlannedFiles: row.totalPlannedFiles,
		completedFiles: row.completedFiles,
		inputTokens: row.inputTokens,
		outputTokens: row.outputTokens,
		retryCount: row.retryCount,
		splitCount: row.splitCount,
		repairCount: row.repairCount,
		resultVersionId: row.resultVersionId,
		resumable: !checkpointExpired && baseVersionCompatible && !globalBudgetExhausted && isResumableStatus(row.status),
		activeElapsedMs: timing.accumulatedActiveMs + currentSegmentMs,
		pausedDurationMs: timing.pausedMs + ongoingPauseMs,
		activeSegmentStartedAt: row.status === "running" ? timing.activeSegmentStartedAt : null,
		lastCompletedStage: timing.lastCompletedStage,
		baseVersionCompatible,
		checkpointExpired,
		lockHeld,
		stageDurationsMs: snapshotStageDurations(timing, row.status, nowMs),
		resumeAfterAt: timing.resumeAfterAt ? new Date(timing.resumeAfterAt).toISOString() : null,
		expiresAt: row.expiresAt.toISOString(),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	});
}

// Acquires an exclusive generation lock with a monotonic fencing token. Expired locks can be taken over atomically.
export async function acquireGenerationLock(
	db: Database,
	input: {
		projectId: string;
		runId: string;
		userId: string;
		nowMs?: number;
		ttlMs?: number;
	},
): Promise<{ fencingToken: number }> {
	const nowMs = input.nowMs ?? Date.now();
	const ttlMs = input.ttlMs ?? GENERATION_LOCK_TTL_MS;
	const lockedUntil = nowMs + ttlMs;

	const acquired = await db.get<{ fencing_token: number }>(sql`
		INSERT INTO project_generation_lock (project_id, run_id, fencing_token, locked_by, locked_until, updated_at)
		VALUES (${input.projectId}, ${input.runId}, 1, ${input.userId}, ${lockedUntil}, ${nowMs})
		ON CONFLICT(project_id) DO UPDATE SET
			run_id = excluded.run_id,
			fencing_token = project_generation_lock.fencing_token + 1,
			locked_by = excluded.locked_by,
			locked_until = excluded.locked_until,
			updated_at = excluded.updated_at
		WHERE project_generation_lock.locked_until <= ${nowMs} OR project_generation_lock.run_id = ${input.runId}
		RETURNING fencing_token
	`);

	if (!acquired) {
		const [active] = await db
			.select({ runId: projectGenerationLock.runId })
			.from(projectGenerationLock)
			.where(eq(projectGenerationLock.projectId, input.projectId))
			.limit(1);
		throw new GenerationConflictError(
			"A build is already running for this project. Wait for it to finish or stop it first.",
			active?.runId,
		);
	}

	// Mark any abandoned running builds for this project as timed out and release stale reservations cleanly.
	await db
		.update(generationRun)
		.set({
			status: "failed",
			currentStage: "failed",
			failureReason: "timeout",
			errorMessage: "Previous build lock expired before completion.",
			reservedInputTokens: 0,
			reservedOutputTokens: 0,
			reservedRetries: 0,
			updatedAt: new Date(nowMs),
		})
		.where(
			and(
				eq(generationRun.projectId, input.projectId),
				eq(generationRun.status, "running"),
				ne(generationRun.id, input.runId),
			),
		);

	return { fencingToken: acquired.fencing_token };
}

export async function renewGenerationLock(
	db: Database,
	input: {
		projectId: string;
		runId: string;
		fencingToken: number;
		userId?: string;
		nowMs?: number;
		ttlMs?: number;
	},
): Promise<void> {
	const nowMs = input.nowMs ?? Date.now();
	const lockedUntil = nowMs + (input.ttlMs ?? GENERATION_LOCK_TTL_MS);
	const renewed = await db.get<{ fencing_token: number }>(sql`
		UPDATE project_generation_lock
		SET locked_until = ${lockedUntil}, updated_at = ${nowMs}
		WHERE project_id = ${input.projectId}
			AND run_id = ${input.runId}
			AND fencing_token = ${input.fencingToken}
			AND locked_until > ${nowMs}
			${input.userId ? sql`AND locked_by = ${input.userId}` : sql``}
			AND EXISTS (
				SELECT 1 FROM generation_run r
				WHERE r.id = ${input.runId}
					AND r.project_id = ${input.projectId}
					AND r.status = 'running'
					AND r.expires_at > ${nowMs}
			)
		RETURNING fencing_token
	`);
	if (!renewed) {
		const [run] = await db
			.select({ status: generationRun.status, expiresAt: generationRun.expiresAt })
			.from(generationRun)
			.where(and(eq(generationRun.id, input.runId), eq(generationRun.projectId, input.projectId)))
			.limit(1);
		if (run?.status === "cancelled") {
			throw new GenerationCancelledError();
		}
		if (run && run.expiresAt.getTime() <= nowMs) {
			throw new CheckpointIncompatibleError("This build checkpoint has expired. Start a new build.");
		}
		throw new StaleGenerationExecutionError();
	}
	await db
		.update(generationRun)
		.set({ updatedAt: new Date(nowMs) })
		.where(
			and(
				eq(generationRun.id, input.runId),
				eq(generationRun.projectId, input.projectId),
				eq(generationRun.status, "running"),
			),
		);
}

export type GenerationLockLease = {
	signal: AbortSignal;
	getLostError: () => Error | null;
	renewIfNeeded: (nowMs?: number) => Promise<void>;
	stop: () => void;
};

// Maintains a bounded periodic lock lease during slow AI requests, aborting execution immediately if
// lock ownership is lost, expired, or cancelled.
export function createGenerationLockLease(
	db: Database,
	input: {
		projectId: string;
		runId: string;
		userId: string;
		fencingToken: number;
		ttlMs?: number;
		renewIntervalMs?: number;
		parentSignal?: AbortSignal;
	},
): GenerationLockLease {
	const leaseController = new AbortController();
	const renewIntervalMs = input.renewIntervalMs ?? GENERATION_LOCK_RENEW_INTERVAL_MS;
	const minRenewGapMs = Math.max(1, Math.floor(renewIntervalMs / 2));
	let stopped = false;
	let inFlight: Promise<void> | null = null;
	let lastRenewedAt = Date.now();
	let lostError: Error | null = null;

	const stop = () => {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		input.parentSignal?.removeEventListener("abort", onParentAbort);
	};

	const onParentAbort = () => {
		stop();
		leaseController.abort();
	};

	if (input.parentSignal?.aborted) {
		stopped = true;
		leaseController.abort();
	} else {
		input.parentSignal?.addEventListener("abort", onParentAbort, { once: true });
	}

	const performRenew = async (nowMs: number): Promise<void> => {
		if (stopped) return;
		try {
			await renewGenerationLock(db, {
				projectId: input.projectId,
				runId: input.runId,
				userId: input.userId,
				fencingToken: input.fencingToken,
				nowMs,
				ttlMs: input.ttlMs,
			});
			lastRenewedAt = nowMs;
		} catch (error) {
			if (
				error instanceof GenerationCancelledError ||
				error instanceof StaleGenerationExecutionError ||
				error instanceof CheckpointIncompatibleError
			) {
				lostError = error;
				stop();
				leaseController.abort();
				return;
			}
			// Transient DB errors leave the remaining TTL intact so the next tick can retry.
			console.warn(
				JSON.stringify({
					event: "generation_lock_renew_warning",
					runId: input.runId,
					projectId: input.projectId,
					message: error instanceof Error ? error.message.slice(0, 200) : "Unknown error",
				}),
			);
		}
	};

	const timer = setInterval(() => {
		if (stopped || inFlight) return;
		const runRenew = performRenew(Date.now()).finally(() => {
			inFlight = null;
		});
		inFlight = runRenew;
	}, renewIntervalMs);

	if (stopped) {
		clearInterval(timer);
	}

	return {
		signal: leaseController.signal,
		getLostError: () => lostError,
		renewIfNeeded: async (nowMs = Date.now()) => {
			if (stopped) {
				if (lostError) throw lostError;
				return;
			}
			if (nowMs - lastRenewedAt < minRenewGapMs) return;
			if (inFlight) {
				await inFlight;
				if (lostError) throw lostError;
				return;
			}
			const p = renewGenerationLock(db, {
				projectId: input.projectId,
				runId: input.runId,
				userId: input.userId,
				fencingToken: input.fencingToken,
				nowMs,
				ttlMs: input.ttlMs,
			}).then(() => {
				lastRenewedAt = nowMs;
			});
			inFlight = p.catch(() => undefined);
			try {
				await p;
			} finally {
				inFlight = null;
			}
		},
		stop,
	};
}

export async function releaseGenerationLock(
	db: Database,
	input: { projectId: string; runId: string; fencingToken: number; nowMs?: number },
): Promise<void> {
	const nowMs = input.nowMs ?? Date.now();
	await db.run(sql`
		UPDATE project_generation_lock
		SET locked_until = 0, fencing_token = fencing_token + 1, updated_at = ${nowMs}
		WHERE project_id = ${input.projectId}
			AND run_id = ${input.runId}
			AND fencing_token = ${input.fencingToken}
	`);
}

export async function invalidateProjectGenerationLock(
	db: Database,
	input: { projectId: string; runId: string; nowMs?: number },
): Promise<void> {
	const nowMs = input.nowMs ?? Date.now();
	await db.run(sql`
		UPDATE project_generation_lock
		SET locked_until = 0, fencing_token = fencing_token + 1, updated_at = ${nowMs}
		WHERE project_id = ${input.projectId}
			AND run_id = ${input.runId}
	`);
}

// Verifies both lock ownership/fencing token and that the run was not cancelled or expired.
export async function assertGenerationLockActive(
	db: Database,
	input: { projectId: string; runId: string; fencingToken: number; nowMs?: number },
): Promise<typeof generationRun.$inferSelect> {
	const nowMs = input.nowMs ?? Date.now();
	const [run] = await db
		.select()
		.from(generationRun)
		.where(and(eq(generationRun.id, input.runId), eq(generationRun.projectId, input.projectId)))
		.limit(1);
	if (!run) {
		throw new StaleGenerationExecutionError("Generation run not found.");
	}
	if (run.status === "cancelled") {
		throw new GenerationCancelledError();
	}
	if (run.status === "completed") {
		throw new StaleGenerationExecutionError("This build has already completed.");
	}
	if (run.expiresAt.getTime() <= nowMs) {
		throw new CheckpointIncompatibleError("This build checkpoint has expired. Start a new build.");
	}

	const [lock] = await db
		.select()
		.from(projectGenerationLock)
		.where(
			and(
				eq(projectGenerationLock.projectId, input.projectId),
				eq(projectGenerationLock.runId, input.runId),
				eq(projectGenerationLock.fencingToken, input.fencingToken),
			),
		)
		.limit(1);
	if (!lock || lock.lockedUntil.getTime() <= nowMs) {
		throw new StaleGenerationExecutionError();
	}
	return run;
}

export async function createGenerationRun(
	db: Database,
	bucket: R2Bucket,
	input: {
		runId: string;
		orgId: string;
		projectId: string;
		userId: string;
		baseVersionId: string | null;
		mode: GenerationMode;
		complexity: GenerationComplexity;
		templateId: StarterTemplateId;
		config: Record<string, unknown>;
		request: PersistedGenerationRequest;
		initialStatus?: "running" | "queued";
		nowMs?: number;
		ttlMs?: number;
	},
): Promise<typeof generationRun.$inferSelect> {
	const nowMs = input.nowMs ?? Date.now();
	const now = new Date(nowMs);
	const expiresAt = new Date(nowMs + (input.ttlMs ?? GENERATION_CHECKPOINT_TTL_MS));
	const promptSha256 = await sha256Hex(input.request.prompt);
	const checkpointR2Key = r2Keys.generationRequest(input.orgId, input.projectId, input.runId);
	const initialStatus = input.initialStatus ?? "running";

	await bucket.put(checkpointR2Key, JSON.stringify(input.request), {
		httpMetadata: { contentType: "application/json; charset=utf-8" },
		customMetadata: { orgId: input.orgId, projectId: input.projectId, runId: input.runId },
	});

	const row: typeof generationRun.$inferInsert = {
		id: input.runId,
		projectId: input.projectId,
		organizationId: input.orgId,
		userId: input.userId,
		promptSha256,
		baseVersionId: input.baseVersionId,
		mode: input.mode,
		complexity: input.complexity,
		templateId: input.templateId,
		configJson: JSON.stringify({
			...input.config,
			timing: {
				accumulatedActiveMs: 0,
				activeSegmentStartedAt: initialStatus === "running" ? nowMs : null,
				lastPausedAt: null,
				pausedMs: 0,
				lastCompletedStage: null,
				stageDurationsMs: {},
				activeStageKey: "analyzing_requirements",
				activeStageStartedAt: initialStatus === "running" ? nowMs : null,
			} satisfies GenerationRunTiming,
		}),
		status: initialStatus,
		currentStage: "analyzing_requirements",
		failureReason: null,
		failedPhase: null,
		errorMessage: null,
		inputTokens: 0,
		outputTokens: 0,
		retryCount: 0,
		splitCount: 0,
		repairCount: 0,
		totalPlannedFiles: 0,
		completedFiles: 0,
		checkpointR2Key,
		resultVersionId: null,
		expiresAt,
		createdAt: now,
		updatedAt: now,
	};

	try {
		await db.insert(generationRun).values(row);
	} catch (error) {
		await bucket.delete(checkpointR2Key).catch(() => undefined);
		throw error;
	}

	const [created] = await db.select().from(generationRun).where(eq(generationRun.id, input.runId)).limit(1);
	return created;
}

export async function loadGenerationRequest(
	bucket: R2Bucket,
	run: typeof generationRun.$inferSelect,
): Promise<PersistedGenerationRequest> {
	const object = await bucket.get(run.checkpointR2Key);
	if (!object) {
		throw new CheckpointIncompatibleError("Saved build request data is missing from storage. Start a new build.");
	}
	try {
		return JSON.parse(await object.text()) as PersistedGenerationRequest;
	} catch {
		throw new CheckpointIncompatibleError("Saved build request data is corrupted. Start a new build.");
	}
}

export async function updateGenerationRunState(
	db: Database,
	input: {
		projectId: string;
		runId: string;
		fencingToken?: number;
		status?: GenerationRunStatus;
		resumed?: boolean;
		lastCompletedStage?: GenerationStage | null;
		currentStage?: GenerationStage;
		failureReason?: AiFailureReason | null;
		failedPhase?: string | null;
		errorMessage?: string | null;
		totalPlannedFiles?: number;
		completedFiles?: number;
		splitCountDelta?: number;
		repairCountDelta?: number;
		resultVersionId?: string | null;
		resumeAfterAt?: number | null;
		expiresAt?: number;
		nowMs?: number;
	},
): Promise<void> {
	const nowMs = input.nowMs ?? Date.now();
	if (input.fencingToken !== undefined) {
		if (input.resumed && input.status === "running") {
			// Resuming a paused, failed, or user-cancelled run must validate lock ownership without rejecting prior status='cancelled'.
			const [existingRun] = await db
				.select()
				.from(generationRun)
				.where(and(eq(generationRun.id, input.runId), eq(generationRun.projectId, input.projectId)))
				.limit(1);
			if (!existingRun) {
				throw new StaleGenerationExecutionError("Generation run not found.");
			}
			if (existingRun.status === "completed") {
				throw new StaleGenerationExecutionError("This build has already completed.");
			}
			if (existingRun.expiresAt.getTime() <= nowMs) {
				throw new CheckpointIncompatibleError("This build checkpoint has expired. Start a new build.");
			}
			const [lock] = await db
				.select()
				.from(projectGenerationLock)
				.where(
					and(
						eq(projectGenerationLock.projectId, input.projectId),
						eq(projectGenerationLock.runId, input.runId),
						eq(projectGenerationLock.fencingToken, input.fencingToken),
					),
				)
				.limit(1);
			if (!lock || lock.lockedUntil.getTime() <= nowMs) {
				throw new StaleGenerationExecutionError();
			}
		} else {
			await assertGenerationLockActive(db, {
				projectId: input.projectId,
				runId: input.runId,
				fencingToken: input.fencingToken,
				nowMs,
			});
		}
	}

	let nextConfigJson: string | undefined;
	if (
		input.status !== undefined ||
		input.resumed ||
		input.lastCompletedStage !== undefined ||
		input.currentStage !== undefined ||
		input.resumeAfterAt !== undefined
	) {
		const existing = await getGenerationRun(db, input.projectId, input.runId);
		if (existing) {
			const parsed = parseRunConfig(existing.configJson);
			let timing = getGenerationRunTiming(existing, nowMs);
			if (input.resumed && input.status === "running") {
				const addedPause =
					timing.lastPausedAt !== null ? Math.max(0, nowMs - timing.lastPausedAt) : 0;
				const hasInProgressStage =
					existing.currentStage !== "failed" &&
					existing.currentStage !== "cancelled" &&
					existing.currentStage !== "completed";
				const resumeStage =
					input.currentStage ?? (hasInProgressStage ? (existing.currentStage as GenerationStage) : null);
				timing = {
					...timing,
					pausedMs: timing.pausedMs + addedPause,
					lastPausedAt: null,
					activeSegmentStartedAt: nowMs,
					activeStageKey: resumeStage,
					activeStageStartedAt: resumeStage ? nowMs : null,
					resumeAfterAt: input.resumeAfterAt !== undefined ? input.resumeAfterAt : null,
				};
			} else if (input.status === "queued") {
				timing = {
					...timing,
					activeSegmentStartedAt: null,
					activeStageStartedAt: null,
					resumeAfterAt: input.resumeAfterAt !== undefined ? input.resumeAfterAt : timing.resumeAfterAt,
				};
			} else if (
				input.status === "paused" ||
				input.status === "failed" ||
				input.status === "cancelled" ||
				input.status === "completed"
			) {
				timing = freezeActiveTiming(timing, nowMs, input.status);
			} else if (
				input.currentStage &&
				input.currentStage !== "failed" &&
				input.currentStage !== "cancelled" &&
				input.currentStage !== timing.activeStageKey
			) {
				const stageDurationsMs = { ...timing.stageDurationsMs };
				if (timing.activeStageKey && timing.activeStageStartedAt !== null) {
					stageDurationsMs[timing.activeStageKey] =
						(stageDurationsMs[timing.activeStageKey] ?? 0) + Math.max(0, nowMs - timing.activeStageStartedAt);
				}
				timing = {
					...timing,
					stageDurationsMs,
					activeStageKey: input.currentStage === "completed" ? null : input.currentStage,
					activeStageStartedAt: input.currentStage === "completed" ? null : nowMs,
				};
			}
			if (input.lastCompletedStage !== undefined) {
				timing = { ...timing, lastCompletedStage: input.lastCompletedStage };
			}
			if (input.resumeAfterAt !== undefined) {
				timing = { ...timing, resumeAfterAt: input.resumeAfterAt };
			}
			nextConfigJson = JSON.stringify({ ...parsed, timing });
		}
	}

	await db
		.update(generationRun)
		.set({
			...(input.status !== undefined ? { status: input.status } : {}),
			...(input.currentStage !== undefined ? { currentStage: input.currentStage } : {}),
			...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
			...(input.failedPhase !== undefined ? { failedPhase: input.failedPhase } : {}),
			...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
			...(input.totalPlannedFiles !== undefined ? { totalPlannedFiles: input.totalPlannedFiles } : {}),
			...(input.completedFiles !== undefined ? { completedFiles: input.completedFiles } : {}),
			...(input.splitCountDelta
				? { splitCount: sql`${generationRun.splitCount} + ${input.splitCountDelta}` }
				: {}),
			...(input.repairCountDelta
				? { repairCount: sql`${generationRun.repairCount} + ${input.repairCountDelta}` }
				: {}),
			...(input.resultVersionId !== undefined ? { resultVersionId: input.resultVersionId } : {}),
			...(input.expiresAt !== undefined ? { expiresAt: new Date(input.expiresAt) } : {}),
			...(nextConfigJson !== undefined ? { configJson: nextConfigJson } : {}),
			...(input.status === "paused" || input.status === "failed" || input.status === "cancelled"
				? { reservedInputTokens: 0, reservedOutputTokens: 0, reservedRetries: 0 }
				: {}),
			updatedAt: new Date(nowMs),
		})
		.where(and(eq(generationRun.id, input.runId), eq(generationRun.projectId, input.projectId)));
}

// Writes the phase artifact to R2 first, then upserts D1 idempotently after verifying the fencing token.
export async function savePhaseCheckpoint(
	db: Database,
	bucket: R2Bucket,
	input: {
		orgId: string;
		projectId: string;
		runId: string;
		fencingToken: number;
		phaseKey: string;
		phaseOrder: number;
		status: "pending" | "running" | "completed" | "failed" | "split";
		attempt?: number;
		artifact?: unknown;
		errorReason?: AiFailureReason | null;
		errorMessage?: string | null;
		nowMs?: number;
	},
): Promise<string | null> {
	const nowMs = input.nowMs ?? Date.now();
	await assertGenerationLockActive(db, {
		projectId: input.projectId,
		runId: input.runId,
		fencingToken: input.fencingToken,
		nowMs,
	});

	let artifactR2Key: string | null = null;
	if (input.artifact !== undefined) {
		artifactR2Key = r2Keys.generationPhase(input.orgId, input.projectId, input.runId, input.phaseKey);
		await bucket.put(artifactR2Key, JSON.stringify(input.artifact), {
			httpMetadata: { contentType: "application/json; charset=utf-8" },
			customMetadata: {
				orgId: input.orgId,
				projectId: input.projectId,
				runId: input.runId,
				phaseKey: input.phaseKey,
			},
		});
	}

	const now = new Date(nowMs);
	await db
		.insert(generationPhase)
		.values({
			id: crypto.randomUUID(),
			runId: input.runId,
			phaseKey: input.phaseKey,
			phaseOrder: input.phaseOrder,
			status: input.status,
			attempt: input.attempt ?? 1,
			artifactR2Key,
			errorReason: input.errorReason ?? null,
			errorMessage: input.errorMessage ?? null,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [generationPhase.runId, generationPhase.phaseKey],
			set: {
				phaseOrder: input.phaseOrder,
				status: input.status,
				attempt: input.attempt ?? sql`${generationPhase.attempt} + 1`,
				...(artifactR2Key !== null ? { artifactR2Key } : {}),
				errorReason: input.errorReason ?? null,
				errorMessage: input.errorMessage ?? null,
				updatedAt: now,
			},
		});

	return artifactR2Key;
}

export async function loadCompletedPhaseArtifact<T>(
	db: Database,
	bucket: R2Bucket,
	runId: string,
	phaseKey: string,
): Promise<T | null> {
	const [row] = await db
		.select()
		.from(generationPhase)
		.where(and(eq(generationPhase.runId, runId), eq(generationPhase.phaseKey, phaseKey)))
		.limit(1);
	if (!row || row.status !== "completed" || !row.artifactR2Key) return null;
	const object = await bucket.get(row.artifactR2Key);
	if (!object) return null;
	try {
		return JSON.parse(await object.text()) as T;
	} catch {
		return null;
	}
}

export async function registerPlannedFiles(
	db: Database,
	input: {
		projectId: string;
		runId: string;
		fencingToken: number;
		files: Array<{ path: string; wave: number; action: "create" | "edit" | "delete" }>;
		nowMs?: number;
	},
): Promise<void> {
	const nowMs = input.nowMs ?? Date.now();
	await assertGenerationLockActive(db, {
		projectId: input.projectId,
		runId: input.runId,
		fencingToken: input.fencingToken,
		nowMs,
	});
	const now = new Date(nowMs);
	for (const file of input.files) {
		await db
			.insert(generationFile)
			.values({
				id: crypto.randomUUID(),
				runId: input.runId,
				projectId: input.projectId,
				path: file.path,
				wave: file.wave,
				action: file.action,
				status: "pending",
				sha256: null,
				blobR2Key: null,
				attempt: 0,
				errorMessage: null,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: [generationFile.runId, generationFile.path],
				set: {
					wave: file.wave,
					action: file.action,
					updatedAt: now,
				},
			});
	}
	await db
		.update(generationRun)
		.set({
			totalPlannedFiles: input.files.filter((f) => f.action !== "delete").length,
			updatedAt: now,
		})
		.where(
			and(
				eq(generationRun.id, input.runId),
				eq(generationRun.projectId, input.projectId),
				eq(generationRun.status, "running"),
				sql`EXISTS (
					SELECT 1 FROM project_generation_lock l
					WHERE l.project_id = ${input.projectId}
						AND l.run_id = ${input.runId}
						AND l.fencing_token = ${input.fencingToken}
						AND l.locked_until > ${nowMs}
				)`,
			),
		);
}

// Stores generated file content in R2 first (content-addressed), then updates D1 idempotently.
export async function saveFileCheckpoint(
	db: Database,
	bucket: R2Bucket,
	input: {
		orgId: string;
		projectId: string;
		runId: string;
		fencingToken: number;
		path: string;
		wave: number;
		action: "create" | "edit";
		content: string;
		nowMs?: number;
	},
): Promise<{ sha256: string; blobR2Key: string }> {
	const nowMs = input.nowMs ?? Date.now();
	await assertGenerationLockActive(db, {
		projectId: input.projectId,
		runId: input.runId,
		fencingToken: input.fencingToken,
		nowMs,
	});

	const sha256 = await sha256Hex(input.content);
	const stored = await putDeduplicatedBlob(bucket, input.orgId, input.projectId, sha256, input.content);
	const now = new Date(nowMs);

	await assertGenerationLockActive(db, {
		projectId: input.projectId,
		runId: input.runId,
		fencingToken: input.fencingToken,
		nowMs: Date.now(),
	});

	await db
		.insert(generationFile)
		.values({
			id: crypto.randomUUID(),
			runId: input.runId,
			projectId: input.projectId,
			path: input.path,
			wave: input.wave,
			action: input.action,
			status: "completed",
			sha256,
			blobR2Key: stored.key,
			attempt: 1,
			errorMessage: null,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [generationFile.runId, generationFile.path],
			set: {
				wave: input.wave,
				action: input.action,
				status: "completed",
				sha256,
				blobR2Key: stored.key,
				attempt: sql`${generationFile.attempt} + 1`,
				errorMessage: null,
				updatedAt: now,
			},
		});

	const completed = await db
		.select({ id: generationFile.id })
		.from(generationFile)
		.where(and(eq(generationFile.runId, input.runId), eq(generationFile.status, "completed")));

	await db
		.update(generationRun)
		.set({ completedFiles: completed.length, updatedAt: now })
		.where(
			and(
				eq(generationRun.id, input.runId),
				eq(generationRun.projectId, input.projectId),
				eq(generationRun.status, "running"),
			),
		);

	return { sha256, blobR2Key: stored.key };
}

export async function markFileCheckpointFailed(
	db: Database,
	input: {
		projectId: string;
		runId: string;
		path: string;
		errorMessage: string;
		nowMs?: number;
	},
): Promise<void> {
	const now = new Date(input.nowMs ?? Date.now());
	await db
		.update(generationFile)
		.set({
			status: "failed",
			attempt: sql`${generationFile.attempt} + 1`,
			errorMessage: input.errorMessage.slice(0, 500),
			updatedAt: now,
		})
		.where(and(eq(generationFile.runId, input.runId), eq(generationFile.path, input.path)));
}

// Loads previously completed generated files, validating that each R2 blob exists and matches its SHA-256.
export async function loadCompletedCheckpointFiles(
	db: Database,
	bucket: R2Bucket,
	runId: string,
): Promise<Map<string, string>> {
	const rows = await db
		.select()
		.from(generationFile)
		.where(and(eq(generationFile.runId, runId), eq(generationFile.status, "completed")));
	const files = new Map<string, string>();
	for (const row of rows) {
		if (!row.blobR2Key || !row.sha256) continue;
		const object = await bucket.get(row.blobR2Key);
		if (!object) continue;
		const content = await object.text();
		if ((await sha256Hex(content)) !== row.sha256) continue;
		files.set(row.path, content);
	}
	return files;
}

export type AiUsageSource = "provider" | "partial_stream" | "unavailable";

export type AiBudgetReservation = {
	reservationId: string;
	organizationId: string;
	projectId: string;
	runId?: string;
	reserveInputTokens: number;
	reserveOutputTokens: number;
	reserveRetry: number;
};

export function resolveBudgetTokenAccounting(input: {
	usageSource: AiUsageSource;
	inputTokens?: number;
	outputTokens?: number;
	estimatedInputTokens?: number;
}) {
	const confirmed = input.usageSource === "provider" || input.usageSource === "partial_stream";
	const estimatedIn = Math.max(0, Math.round(input.estimatedInputTokens ?? 0));
	const confirmedIn = confirmed ? Math.max(0, Math.round(input.inputTokens ?? 0)) : 0;
	const confirmedOut = confirmed ? Math.max(0, Math.round(input.outputTokens ?? 0)) : 0;
	// Charge estimated input tokens whenever provider usage is unavailable or omitted input counts
	// so interrupted, timed-out, cancelled, or HTTP-failed requests cannot bypass cumulative budgets.
	const accountedIn = confirmedIn > 0 ? confirmedIn : estimatedIn;
	const accountedOut = confirmedOut;
	return {
		confirmed,
		confirmedIn,
		confirmedOut,
		estimatedIn,
		accountedIn,
		accountedOut,
		totalAccounted: accountedIn + accountedOut,
	};
}

export async function recordAiUsageAndRetries(
	db: Database,
	input: {
		organizationId: string;
		projectId: string;
		userId: string;
		runId?: string;
		inputTokens: number;
		outputTokens: number;
		retryCountDelta?: number;
		label?: string;
		usageSource?: AiUsageSource;
		estimatedInputTokens?: number;
	},
): Promise<void> {
	const retryDelta = Math.max(0, Math.round(input.retryCountDelta ?? 0));
	const usageSource: AiUsageSource = input.usageSource ?? "provider";
	const accounting = resolveBudgetTokenAccounting({
		usageSource,
		inputTokens: input.inputTokens,
		outputTokens: input.outputTokens,
		estimatedInputTokens: input.estimatedInputTokens,
	});

	if (input.runId && (accounting.accountedIn > 0 || accounting.accountedOut > 0 || retryDelta > 0)) {
		await db
			.update(generationRun)
			.set({
				inputTokens: sql`${generationRun.inputTokens} + ${accounting.accountedIn}`,
				outputTokens: sql`${generationRun.outputTokens} + ${accounting.accountedOut}`,
				retryCount: sql`${generationRun.retryCount} + ${retryDelta}`,
				updatedAt: new Date(),
			})
			.where(eq(generationRun.id, input.runId));
	}

	if (accounting.totalAccounted > 0) {
		await db.insert(usageRecord).values({
			id: crypto.randomUUID(),
			organizationId: input.organizationId,
			projectId: input.projectId,
			userId: input.userId,
			kind: "ai_tokens",
			quantity: accounting.totalAccounted,
			metadataJson: JSON.stringify({
				...(input.runId ? { runId: input.runId } : {}),
				...(input.label ? { label: input.label } : {}),
				inputTokens: accounting.confirmedIn,
				outputTokens: accounting.confirmedOut,
				...(accounting.confirmed ? {} : { accountedInputTokens: accounting.accountedIn }),
				usageSource,
				confirmed: accounting.confirmed,
				...(accounting.estimatedIn > 0 ? { estimatedInputTokens: accounting.estimatedIn } : {}),
			}),
			createdAt: new Date(),
		});
	}
	if (!accounting.confirmed && accounting.estimatedIn > 0) {
		console.info(
			JSON.stringify({
				event: "ai_usage_unconfirmed",
				projectId: input.projectId,
				runId: input.runId,
				label: input.label,
				usageSource,
				estimatedInputTokens: accounting.estimatedIn,
				accountedInputTokens: accounting.accountedIn,
			}),
		);
	}
}

// Atomically reserves daily org/project token quota and (for generation runs) input, output, and retry headroom
// before dispatching parallel or sequential AI calls, preventing concurrent pre-request budget races.
export async function reserveAiCallBudget(
	db: Database,
	input: {
		organizationId: string;
		projectId: string;
		runId?: string;
		reserveInputTokens?: number;
		reserveOutputTokens?: number;
		isRetry?: boolean;
		nowMs?: number;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		runInputLimit?: number;
		runOutputLimit?: number;
		runRetryLimit?: number;
	},
): Promise<AiBudgetReservation> {
	const nowMs = input.nowMs ?? Date.now();
	const reserveInputTokens = Math.max(0, Math.round(input.reserveInputTokens ?? 0));
	const reserveOutputTokens = Math.max(0, Math.round(input.reserveOutputTokens ?? 0));
	const reserveRetry = input.isRetry ? 1 : 0;
	const totalReserve = reserveInputTokens + reserveOutputTokens;
	const orgDailyLimit = input.orgDailyLimit === undefined ? MAX_ORG_DAILY_AI_TOKENS : input.orgDailyLimit;
	const projectDailyLimit = input.projectDailyLimit === undefined ? MAX_PROJECT_DAILY_AI_TOKENS : input.projectDailyLimit;
	const runInputLimit = input.runInputLimit ?? MAX_BUILD_INPUT_TOKENS;
	const runOutputLimit = input.runOutputLimit ?? MAX_BUILD_OUTPUT_TOKENS;
	const runRetryLimit = input.runRetryLimit ?? MAX_RETRIES_PER_BUILD;

	const dayStartMs = nowMs - 24 * 60 * 60 * 1000;
	const expiresAtMs = nowMs + AI_BUDGET_RESERVATION_TTL_MS;
	const reservationId = crypto.randomUUID();

	await db.delete(aiBudgetReservation).where(lte(aiBudgetReservation.expiresAt, new Date(nowMs)));

	if (orgDailyLimit === null && projectDailyLimit === null) {
		await db.insert(aiBudgetReservation).values({
			id: reservationId,
			organizationId: input.organizationId,
			projectId: input.projectId,
			reservedTokens: totalReserve,
			expiresAt: new Date(expiresAtMs),
			createdAt: new Date(nowMs),
		});
	} else {
		const orgCheck =
			orgDailyLimit === null
				? sql`1`
				: sql`(
					COALESCE((SELECT SUM(quantity) FROM usage_record WHERE organization_id = ${input.organizationId} AND kind = 'ai_tokens' AND created_at >= ${dayStartMs}), 0)
					+ COALESCE((SELECT SUM(reserved_tokens) FROM ai_budget_reservation WHERE organization_id = ${input.organizationId} AND expires_at > ${nowMs}), 0)
					+ ${totalReserve}
				) <= ${orgDailyLimit}`;
		const projCheck =
			projectDailyLimit === null
				? sql`1`
				: sql`(
					COALESCE((SELECT SUM(quantity) FROM usage_record WHERE project_id = ${input.projectId} AND kind = 'ai_tokens' AND created_at >= ${dayStartMs}), 0)
					+ COALESCE((SELECT SUM(reserved_tokens) FROM ai_budget_reservation WHERE project_id = ${input.projectId} AND expires_at > ${nowMs}), 0)
					+ ${totalReserve}
				) <= ${projectDailyLimit}`;

		const inserted = await db.get<{ id: string }>(sql`
			INSERT INTO ai_budget_reservation (id, organization_id, project_id, reserved_tokens, expires_at, created_at)
			SELECT ${reservationId}, ${input.organizationId}, ${input.projectId}, ${totalReserve}, ${expiresAtMs}, ${nowMs}
			WHERE ${orgCheck} AND ${projCheck}
			RETURNING id
		`);

		if (!inserted) {
			if (orgDailyLimit !== null) {
				const [orgRow] = await db
					.select({ total: sql<number>`COALESCE(SUM(${usageRecord.quantity}), 0)` })
					.from(usageRecord)
					.where(
						and(
							eq(usageRecord.organizationId, input.organizationId),
							eq(usageRecord.kind, "ai_tokens"),
							gte(usageRecord.createdAt, new Date(dayStartMs)),
						),
					);
				const [orgResRow] = await db
					.select({ total: sql<number>`COALESCE(SUM(${aiBudgetReservation.reservedTokens}), 0)` })
					.from(aiBudgetReservation)
					.where(
						and(
							eq(aiBudgetReservation.organizationId, input.organizationId),
							sql`${aiBudgetReservation.expiresAt} > ${nowMs}`,
						),
					);
				if (Number(orgRow?.total ?? 0) + Number(orgResRow?.total ?? 0) + totalReserve > orgDailyLimit) {
					throw new AiGenerationError("Organization daily AI token budget exceeded.", "budget_exceeded");
				}
			}
			throw new AiGenerationError("Project daily AI token budget exceeded.", "budget_exceeded");
		}
	}

	if (input.runId) {
		const updated = await db.get<{ id: string }>(sql`
			UPDATE generation_run
			SET
				reserved_input_tokens = reserved_input_tokens + ${reserveInputTokens},
				reserved_output_tokens = reserved_output_tokens + ${reserveOutputTokens},
				reserved_retries = reserved_retries + ${reserveRetry},
				updated_at = ${nowMs}
			WHERE id = ${input.runId}
				AND project_id = ${input.projectId}
				AND status = 'running'
				AND (input_tokens + reserved_input_tokens + ${reserveInputTokens}) <= ${runInputLimit}
				AND (output_tokens + reserved_output_tokens + ${reserveOutputTokens}) <= ${runOutputLimit}
				AND (retry_count + reserved_retries + ${reserveRetry}) <= ${runRetryLimit}
			RETURNING id
		`);

		if (!updated) {
			await db.delete(aiBudgetReservation).where(eq(aiBudgetReservation.id, reservationId)).catch(() => undefined);
			const [run] = await db
				.select()
				.from(generationRun)
				.where(and(eq(generationRun.id, input.runId), eq(generationRun.projectId, input.projectId)))
				.limit(1);
			if (!run) throw new StaleGenerationExecutionError("Generation run not found.");
			if (run.status === "cancelled") throw new GenerationCancelledError();
			if (run.status !== "running") throw new StaleGenerationExecutionError();
			if (run.retryCount + run.reservedRetries + reserveRetry > runRetryLimit) {
				throw new AiGenerationError("Build reached its retry budget.", "budget_exceeded");
			}
			if (run.inputTokens + run.reservedInputTokens + reserveInputTokens > runInputLimit) {
				throw new AiGenerationError("Build reached its cumulative input token budget.", "budget_exceeded");
			}
			throw new AiGenerationError("Build reached its cumulative output token budget.", "budget_exceeded");
		}
	}

	return {
		reservationId,
		organizationId: input.organizationId,
		projectId: input.projectId,
		runId: input.runId,
		reserveInputTokens,
		reserveOutputTokens,
		reserveRetry,
	};
}

export async function settleAiCallBudget(
	db: Database,
	reservation: AiBudgetReservation,
	outcome: {
		userId: string;
		inputTokens?: number;
		outputTokens?: number;
		usageSource: AiUsageSource;
		estimatedInputTokens?: number;
		consumedRetry?: boolean;
		label?: string;
	},
): Promise<void> {
	const retryDelta = outcome.consumedRetry ? 1 : 0;
	const accounting = resolveBudgetTokenAccounting({
		usageSource: outcome.usageSource,
		inputTokens: outcome.inputTokens,
		outputTokens: outcome.outputTokens,
		estimatedInputTokens: outcome.estimatedInputTokens,
	});

	await db.delete(aiBudgetReservation).where(eq(aiBudgetReservation.id, reservation.reservationId)).catch(() => undefined);

	if (reservation.runId) {
		await db
			.update(generationRun)
			.set({
				reservedInputTokens: sql`MAX(0, ${generationRun.reservedInputTokens} - ${reservation.reserveInputTokens})`,
				reservedOutputTokens: sql`MAX(0, ${generationRun.reservedOutputTokens} - ${reservation.reserveOutputTokens})`,
				reservedRetries: sql`MAX(0, ${generationRun.reservedRetries} - ${reservation.reserveRetry})`,
				inputTokens: sql`${generationRun.inputTokens} + ${accounting.accountedIn}`,
				outputTokens: sql`${generationRun.outputTokens} + ${accounting.accountedOut}`,
				retryCount: sql`${generationRun.retryCount} + ${retryDelta}`,
				updatedAt: new Date(),
			})
			.where(eq(generationRun.id, reservation.runId));
	}

	if (accounting.totalAccounted > 0) {
		await db.insert(usageRecord).values({
			id: crypto.randomUUID(),
			organizationId: reservation.organizationId,
			projectId: reservation.projectId,
			userId: outcome.userId,
			kind: "ai_tokens",
			quantity: accounting.totalAccounted,
			metadataJson: JSON.stringify({
				...(reservation.runId ? { runId: reservation.runId } : {}),
				...(outcome.label ? { label: outcome.label } : {}),
				inputTokens: accounting.confirmedIn,
				outputTokens: accounting.confirmedOut,
				...(accounting.confirmed ? {} : { accountedInputTokens: accounting.accountedIn }),
				usageSource: outcome.usageSource,
				confirmed: accounting.confirmed,
				...(accounting.estimatedIn > 0 ? { estimatedInputTokens: accounting.estimatedIn } : {}),
			}),
			createdAt: new Date(),
		});
	}
	if (!accounting.confirmed && accounting.estimatedIn > 0) {
		console.info(
			JSON.stringify({
				event: "ai_usage_unconfirmed",
				projectId: reservation.projectId,
				runId: reservation.runId,
				label: outcome.label,
				usageSource: outcome.usageSource,
				estimatedInputTokens: accounting.estimatedIn,
				accountedInputTokens: accounting.accountedIn,
			}),
		);
	}
}

export async function assertCumulativeAiBudgets(
	db: Database,
	input: {
		organizationId: string;
		projectId: string;
		runId?: string;
		nowMs?: number;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		runInputLimit?: number;
		runOutputLimit?: number;
		runRetryLimit?: number;
		runSplitLimit?: number;
		runRepairLimit?: number;
	},
): Promise<void> {
	const nowMs = input.nowMs ?? Date.now();
	const orgDailyLimit = input.orgDailyLimit === undefined ? MAX_ORG_DAILY_AI_TOKENS : input.orgDailyLimit;
	const projectDailyLimit = input.projectDailyLimit === undefined ? MAX_PROJECT_DAILY_AI_TOKENS : input.projectDailyLimit;
	if (input.runId) {
		const [run] = await db
			.select()
			.from(generationRun)
			.where(eq(generationRun.id, input.runId))
			.limit(1);
		if (run) {
			if (run.inputTokens + run.reservedInputTokens >= (input.runInputLimit ?? MAX_BUILD_INPUT_TOKENS)) {
				throw new AiGenerationError("Build reached its cumulative input token budget.", "budget_exceeded");
			}
			if (run.outputTokens + run.reservedOutputTokens >= (input.runOutputLimit ?? MAX_BUILD_OUTPUT_TOKENS)) {
				throw new AiGenerationError("Build reached its cumulative output token budget.", "budget_exceeded");
			}
			if (run.retryCount + run.reservedRetries >= (input.runRetryLimit ?? MAX_RETRIES_PER_BUILD)) {
				throw new AiGenerationError("Build reached its retry budget.", "budget_exceeded");
			}
			// Split and repair counts cap *further splits* and *further AI repairs* when those paths run,
			// rather than blocking resume or unrelated stages when prior splits already finished.
			if (input.runSplitLimit !== undefined && run.splitCount >= input.runSplitLimit) {
				throw new AiGenerationError("Build reached its adaptive phase-split budget.", "budget_exceeded");
			}
			if (input.runRepairLimit !== undefined && run.repairCount >= input.runRepairLimit) {
				throw new AiGenerationError("Build reached its repair budget.", "budget_exceeded");
			}
		}
	}

	if (orgDailyLimit === null && projectDailyLimit === null) {
		return;
	}

	const dayStart = new Date(nowMs - 24 * 60 * 60 * 1000);
	if (orgDailyLimit !== null) {
		const [orgRow] = await db
			.select({ total: sql<number>`COALESCE(SUM(${usageRecord.quantity}), 0)` })
			.from(usageRecord)
			.where(
				and(
					eq(usageRecord.organizationId, input.organizationId),
					eq(usageRecord.kind, "ai_tokens"),
					gte(usageRecord.createdAt, dayStart),
				),
			);
		const [orgRes] = await db
			.select({ total: sql<number>`COALESCE(SUM(${aiBudgetReservation.reservedTokens}), 0)` })
			.from(aiBudgetReservation)
			.where(
				and(
					eq(aiBudgetReservation.organizationId, input.organizationId),
					sql`${aiBudgetReservation.expiresAt} > ${nowMs}`,
				),
			);
		if (Number(orgRow?.total ?? 0) + Number(orgRes?.total ?? 0) >= orgDailyLimit) {
			throw new AiGenerationError("Organization daily AI token budget exceeded.", "budget_exceeded");
		}
	}

	if (projectDailyLimit !== null) {
		const [projRow] = await db
			.select({ total: sql<number>`COALESCE(SUM(${usageRecord.quantity}), 0)` })
			.from(usageRecord)
			.where(
				and(
					eq(usageRecord.projectId, input.projectId),
					eq(usageRecord.kind, "ai_tokens"),
					gte(usageRecord.createdAt, dayStart),
				),
			);
		const [projRes] = await db
			.select({ total: sql<number>`COALESCE(SUM(${aiBudgetReservation.reservedTokens}), 0)` })
			.from(aiBudgetReservation)
			.where(
				and(
					eq(aiBudgetReservation.projectId, input.projectId),
					sql`${aiBudgetReservation.expiresAt} > ${nowMs}`,
				),
			);
		if (Number(projRow?.total ?? 0) + Number(projRes?.total ?? 0) >= projectDailyLimit) {
			throw new AiGenerationError("Project daily AI token budget exceeded.", "budget_exceeded");
		}
	}
}

export async function getGenerationRun(
	db: Database,
	projectId: string,
	runId: string,
): Promise<typeof generationRun.$inferSelect | null> {
	const [row] = await db
		.select()
		.from(generationRun)
		.where(and(eq(generationRun.id, runId), eq(generationRun.projectId, projectId)))
		.limit(1);
	return row ?? null;
}

export async function listGenerationRuns(
	db: Database,
	projectId: string,
	limit = 20,
): Promise<(typeof generationRun.$inferSelect)[]> {
	return db
		.select()
		.from(generationRun)
		.where(eq(generationRun.projectId, projectId))
		.orderBy(desc(generationRun.createdAt))
		.limit(limit);
}

// Reconciles any stale 'running' run whose worker lock is missing or expired into a resumable 'paused' state
// and returns summaries enriched with server-authoritative active/paused elapsed durations and head compatibility.
export async function listReconciledGenerationSummaries(
	db: Database,
	projectId: string,
	nowMs = Date.now(),
	limit = 20,
): Promise<GenerationRunSummary[]> {
	const [runs, lockRows, latestVersionRows] = await Promise.all([
		listGenerationRuns(db, projectId, limit),
		db
			.select({
				runId: projectGenerationLock.runId,
				lockedUntil: projectGenerationLock.lockedUntil,
				updatedAt: projectGenerationLock.updatedAt,
			})
			.from(projectGenerationLock)
			.where(eq(projectGenerationLock.projectId, projectId))
			.limit(1),
		db
			.select({ id: projectVersion.id })
			.from(projectVersion)
			.where(eq(projectVersion.projectId, projectId))
			.orderBy(desc(projectVersion.revisionNumber))
			.limit(1),
	]);

	const lock = lockRows[0] ?? null;
	const currentVersionId = latestVersionRows[0]?.id ?? null;

	const reconciled: (typeof generationRun.$inferSelect)[] = [];
	for (const row of runs) {
		const hasActiveLock =
			row.status === "running" &&
			Boolean(lock && lock.runId === row.id && lock.lockedUntil.getTime() > nowMs);
		if (row.status === "running" && !hasActiveLock) {
			const parsed = parseRunConfig(row.configJson);
			const timing = getGenerationRunTiming(row, nowMs);
			const segStart = timing.activeSegmentStartedAt ?? row.updatedAt.getTime();
			const matchingLockUpdatedMs = lock && lock.runId === row.id ? lock.updatedAt.getTime() : 0;
			const freezeAt = Math.min(nowMs, Math.max(row.updatedAt.getTime(), matchingLockUpdatedMs, segStart));
			const frozenTiming = freezeActiveTiming(timing, freezeAt, "paused");
			const nextConfigJson = JSON.stringify({ ...parsed, timing: frozenTiming });
			const errorMessage =
				row.errorMessage ??
				"Previous build session ended before completion. Completed phases and files are preserved — resume to continue.";
			await db
				.update(generationRun)
				.set({
					status: "paused",
					failureReason: row.failureReason ?? "cancelled",
					failedPhase: row.failedPhase ?? row.currentStage,
					errorMessage,
					configJson: nextConfigJson,
					reservedInputTokens: 0,
					reservedOutputTokens: 0,
					reservedRetries: 0,
					updatedAt: new Date(freezeAt),
				})
				.where(and(eq(generationRun.id, row.id), eq(generationRun.projectId, projectId), eq(generationRun.status, "running")));
			const updated = await getGenerationRun(db, projectId, row.id);
			reconciled.push(updated ?? row);
		} else {
			reconciled.push(row);
		}
	}

	return reconciled.map((row) =>
		toGenerationRunSummary(row, {
			nowMs,
			currentVersionId,
			checkBaseVersion: true,
			lock,
		}),
	);
}

export async function getReconciledGenerationSummary(
	db: Database,
	projectId: string,
	runId: string,
	nowMs = Date.now(),
): Promise<GenerationRunSummary | null> {
	const list = await listReconciledGenerationSummaries(db, projectId, nowMs, 30);
	const found = list.find((item) => item.id === runId);
	if (found) return found;
	const row = await getGenerationRun(db, projectId, runId);
	if (!row) return null;
	const [latestVersionRows, lockRows] = await Promise.all([
		db
			.select({ id: projectVersion.id })
			.from(projectVersion)
			.where(eq(projectVersion.projectId, projectId))
			.orderBy(desc(projectVersion.revisionNumber))
			.limit(1),
		db
			.select({ runId: projectGenerationLock.runId, lockedUntil: projectGenerationLock.lockedUntil })
			.from(projectGenerationLock)
			.where(eq(projectGenerationLock.projectId, projectId))
			.limit(1),
	]);
	return toGenerationRunSummary(row, {
		nowMs,
		currentVersionId: latestVersionRows[0]?.id ?? null,
		checkBaseVersion: true,
		lock: lockRows[0] ?? null,
	});
}

export async function cancelGenerationRun(
	db: Database,
	input: { projectId: string; runId: string; nowMs?: number },
): Promise<typeof generationRun.$inferSelect | null> {
	const nowMs = input.nowMs ?? Date.now();
	const cancelMessage = "Build cancelled by user. Completed phases and files are preserved.";
	const existingBefore = await getGenerationRun(db, input.projectId, input.runId);
	if (!existingBefore) return null;
	if (existingBefore.status === "completed") {
		throw new GenerationConflictError("A completed build cannot be cancelled.", existingBefore.id);
	}
	const parsed = parseRunConfig(existingBefore.configJson);
	const timingBefore = getGenerationRunTiming(existingBefore, nowMs);
	const stoppedStage =
		existingBefore.currentStage !== "failed" &&
		existingBefore.currentStage !== "cancelled" &&
		existingBefore.currentStage !== "completed"
			? existingBefore.currentStage
			: (existingBefore.failedPhase ?? timingBefore.activeStageKey ?? null);
	const frozenTiming = freezeActiveTiming(timingBefore, nowMs, "cancelled");
	const nextConfigJson = JSON.stringify({ ...parsed, timing: frozenTiming });

	// Atomically transition generation_run to 'cancelled' (only if not yet completed) and invalidate its lock
	// in a single D1 batch transaction so cancellation cannot race publication.
	const [cancelledRows] = await db.batch([
		db
			.update(generationRun)
			.set({
				status: "cancelled",
				currentStage: "cancelled",
				failureReason: "cancelled",
				failedPhase: stoppedStage,
				errorMessage: cancelMessage,
				configJson: nextConfigJson,
				reservedInputTokens: 0,
				reservedOutputTokens: 0,
				reservedRetries: 0,
				updatedAt: new Date(nowMs),
			})
			.where(
				and(
					eq(generationRun.id, input.runId),
					eq(generationRun.projectId, input.projectId),
					ne(generationRun.status, "completed"),
				),
			)
			.returning({ id: generationRun.id }),
		db
			.update(projectGenerationLock)
			.set({
				lockedUntil: new Date(0),
				fencingToken: sql`${projectGenerationLock.fencingToken} + 1`,
				updatedAt: new Date(nowMs),
			})
			.where(
				and(
					eq(projectGenerationLock.projectId, input.projectId),
					eq(projectGenerationLock.runId, input.runId),
					sql`EXISTS (
						SELECT 1 FROM generation_run r
						WHERE r.id = ${input.runId}
							AND r.project_id = ${input.projectId}
							AND r.status = 'cancelled'
					)`,
				),
			),
	]);

	if (cancelledRows.length > 0) {
		return getGenerationRun(db, input.projectId, input.runId);
	}

	const existing = await getGenerationRun(db, input.projectId, input.runId);
	if (!existing) return null;
	if (existing.status === "completed") {
		throw new GenerationConflictError("A completed build cannot be cancelled.", existing.id);
	}
	return existing;
}

// Removes expired checkpoint rows and their generation-scoped R2 artifacts (never project blobs).
export async function cleanupExpiredGenerationCheckpoints(
	db: Database,
	bucket: R2Bucket,
	input: { orgId: string; projectId: string; nowMs?: number },
): Promise<number> {
	const nowMs = input.nowMs ?? Date.now();
	const expired = await db
		.select({ id: generationRun.id })
		.from(generationRun)
		.where(
			and(
				eq(generationRun.projectId, input.projectId),
				lte(generationRun.expiresAt, new Date(nowMs)),
				ne(generationRun.status, "running"),
			),
		)
		.limit(20);

	for (const row of expired) {
		const prefix = `${r2Keys.generationPrefix(input.orgId, input.projectId, row.id)}/`;
		const listing = await bucket.list({ prefix }).catch(() => ({ objects: [] as R2Object[] }));
		if (listing.objects.length > 0) {
			await bucket.delete(listing.objects.map((o) => o.key)).catch(() => undefined);
		}
		await db.delete(generationRun).where(eq(generationRun.id, row.id));
	}
	return expired.length;
}
