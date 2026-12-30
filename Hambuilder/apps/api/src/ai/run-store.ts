import {
	type AiFailureReason,
	type GenerationRunStatus,
	type GenerationStage,
} from "@hambuilder/shared-types";
import { sha256Hex } from "@hambuilder/virtual-fs";
import { and, eq, sql } from "drizzle-orm";
import { generationFile, generationPhase, generationRun, usageRecord } from "../db/schema";
import { putDeduplicatedBlob, r2Keys } from "../storage/r2";
import { AiGenerationError } from "./anthropic";
import {
	type AiBudgetReservation,
	type AiUsageSource,
	assertCumulativeAiBudgets,
	assertGenerationLockActive,
	GenerationCancelledError,
	loadCompletedCheckpointFiles,
	loadCompletedPhaseArtifact,
	markFileCheckpointFailed,
	recordAiUsageAndRetries,
	registerPlannedFiles,
	reserveAiCallBudget,
	resolveBudgetTokenAccounting,
	saveFileCheckpoint,
	savePhaseCheckpoint,
	settleAiCallBudget,
	updateGenerationRunState,
} from "./checkpoint-store";
import {
	MAX_BUILD_INPUT_TOKENS,
	MAX_BUILD_OUTPUT_TOKENS,
	MAX_RETRIES_PER_BUILD,
} from "./limits";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export type RunStateUpdateInput = {
	status?: GenerationRunStatus;
	currentStage?: GenerationStage;
	lastCompletedStage?: GenerationStage | null;
	resumed?: boolean;
	resumeAfterAt?: number | null;
	failureReason?: AiFailureReason | null;
	failedPhase?: string | null;
	errorMessage?: string | null;
	splitCountDelta?: number;
	repairCountDelta?: number;
	resultVersionId?: string | null;
	expiresAt?: number;
	nowMs?: number;
};

export interface RunCheckpointStore {
	assertLockActive(): Promise<void>;
	assertBudgets(input?: {
		runSplitLimit?: number;
		runRepairLimit?: number;
		runInputLimit?: number;
		runOutputLimit?: number;
		runRetryLimit?: number;
	}): Promise<void>;
	reserveCallBudget(input: {
		reserveInputTokens: number;
		reserveOutputTokens: number;
		isRetry?: boolean;
		runInputLimit?: number;
		runOutputLimit?: number;
		runRetryLimit?: number;
	}): Promise<AiBudgetReservation>;
	settleCallBudget(
		reservation: AiBudgetReservation,
		outcome: {
			inputTokens?: number;
			outputTokens?: number;
			usageSource: AiUsageSource;
			estimatedInputTokens?: number;
			consumedRetry?: boolean;
			label?: string;
		},
	): Promise<void>;
	recordUsageAndRetries(input: {
		inputTokens: number;
		outputTokens: number;
		retryCountDelta?: number;
		label?: string;
	}): Promise<void>;
	updateRunState(input: RunStateUpdateInput): Promise<void>;
	savePhase(input: {
		phaseKey: string;
		phaseOrder: number;
		status: "pending" | "running" | "completed" | "failed" | "split";
		attempt?: number;
		artifact?: unknown;
	}): Promise<string | null>;
	loadPhase<T>(phaseKey: string): Promise<T | null>;
	registerFiles(files: Array<{ path: string; wave: number; action: "create" | "edit" | "delete" }>): Promise<void>;
	loadCompletedFiles(): Promise<Map<string, string>>;
	saveFile(input: { path: string; wave: number; action: "create" | "edit"; content: string }): Promise<{
		sha256: string;
		blobR2Key: string;
	}>;
	markFileFailed(input: { path: string; errorMessage: string }): Promise<void>;
	flushToD1(outcome: "completed" | "incomplete"): Promise<void>;
}

export function createD1RunStore(
	db: Database,
	bucket: R2Bucket,
	ctx: {
		run: typeof generationRun.$inferSelect;
		fencingToken: number;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
	},
): RunCheckpointStore {
	const { run, fencingToken, orgDailyLimit, projectDailyLimit } = ctx;
	return {
		async assertLockActive() {
			await assertGenerationLockActive(db, { projectId: run.projectId, runId: run.id, fencingToken });
		},
		async assertBudgets(limits) {
			await assertCumulativeAiBudgets(db, {
				organizationId: run.organizationId,
				projectId: run.projectId,
				runId: run.id,
				orgDailyLimit,
				projectDailyLimit,
				...limits,
			});
		},
		async reserveCallBudget(info) {
			return reserveAiCallBudget(db, {
				organizationId: run.organizationId,
				projectId: run.projectId,
				runId: run.id,
				orgDailyLimit,
				projectDailyLimit,
				...info,
			});
		},
		async settleCallBudget(reservation, outcome) {
			await settleAiCallBudget(db, reservation, {
				userId: run.userId,
				...outcome,
			});
		},
		async recordUsageAndRetries(input) {
			await recordAiUsageAndRetries(db, {
				organizationId: run.organizationId,
				projectId: run.projectId,
				userId: run.userId,
				runId: run.id,
				...input,
			});
		},
		async updateRunState(input) {
			await updateGenerationRunState(db, {
				projectId: run.projectId,
				runId: run.id,
				fencingToken,
				...input,
			});
		},
		async savePhase(input) {
			return savePhaseCheckpoint(db, bucket, {
				orgId: run.organizationId,
				projectId: run.projectId,
				runId: run.id,
				fencingToken,
				...input,
			});
		},
		async loadPhase<T>(phaseKey: string) {
			return loadCompletedPhaseArtifact<T>(db, bucket, run.id, phaseKey);
		},
		async registerFiles(files) {
			await registerPlannedFiles(db, {
				projectId: run.projectId,
				runId: run.id,
				fencingToken,
				files,
			});
		},
		async loadCompletedFiles() {
			return loadCompletedCheckpointFiles(db, bucket, run.id);
		},
		async saveFile(input) {
			return saveFileCheckpoint(db, bucket, {
				orgId: run.organizationId,
				projectId: run.projectId,
				runId: run.id,
				fencingToken,
				...input,
			});
		},
		async markFileFailed(input) {
			await markFileCheckpointFailed(db, {
				projectId: run.projectId,
				runId: run.id,
				...input,
			});
		},
		async flushToD1() {
			// Default D1 store persists eagerly at each step.
		},
	};
}

type DoCounterRow = {
	input_tokens: number;
	output_tokens: number;
	retry_count: number;
	reserved_input_tokens: number;
	reserved_output_tokens: number;
	reserved_retries: number;
	split_count: number;
	repair_count: number;
	completed_files: number;
	total_planned_files: number;
	pending_usage_tokens: number;
	last_d1_stage: string | null;
};

type DoPhaseRow = {
	phase_key: string;
	phase_order: number;
	status: "pending" | "running" | "completed" | "failed" | "split";
	attempt: number;
	artifact_r2_key: string | null;
	updated_at: number;
};

type DoFileRow = {
	path: string;
	wave: number;
	action: "create" | "edit" | "delete";
	status: "pending" | "generating" | "completed" | "failed";
	sha256: string | null;
	blob_r2_key: string | null;
	attempt: number;
	error_message: string | null;
	updated_at: number;
};

// Stores active checkpoints, per-call reservations, and progress counters in isolated DO SQLite
// to avoid saturating the single shared D1 primary under high build concurrency.
export function createDoRunStore(
	sqlStorage: SqlStorage,
	db: Database,
	bucket: R2Bucket,
	ctx: {
		run: typeof generationRun.$inferSelect;
		fencingToken: number;
		orgDailyLimit?: number | null;
		projectDailyLimit?: number | null;
		isCancelled: () => boolean;
	},
): RunCheckpointStore {
	const { run, fencingToken, orgDailyLimit, projectDailyLimit } = ctx;
	const hasDailyLimits = orgDailyLimit != null || projectDailyLimit != null;

	sqlStorage.exec(`
		CREATE TABLE IF NOT EXISTS do_counters (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			input_tokens INTEGER NOT NULL DEFAULT 0,
			output_tokens INTEGER NOT NULL DEFAULT 0,
			retry_count INTEGER NOT NULL DEFAULT 0,
			reserved_input_tokens INTEGER NOT NULL DEFAULT 0,
			reserved_output_tokens INTEGER NOT NULL DEFAULT 0,
			reserved_retries INTEGER NOT NULL DEFAULT 0,
			split_count INTEGER NOT NULL DEFAULT 0,
			repair_count INTEGER NOT NULL DEFAULT 0,
			completed_files INTEGER NOT NULL DEFAULT 0,
			total_planned_files INTEGER NOT NULL DEFAULT 0,
			pending_usage_tokens INTEGER NOT NULL DEFAULT 0,
			last_d1_stage TEXT
		);
		CREATE TABLE IF NOT EXISTS do_phases (
			phase_key TEXT PRIMARY KEY,
			phase_order INTEGER NOT NULL,
			status TEXT NOT NULL,
			attempt INTEGER NOT NULL DEFAULT 1,
			artifact_r2_key TEXT,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS do_files (
			path TEXT PRIMARY KEY,
			wave INTEGER NOT NULL DEFAULT 0,
			action TEXT NOT NULL,
			status TEXT NOT NULL,
			sha256 TEXT,
			blob_r2_key TEXT,
			attempt INTEGER NOT NULL DEFAULT 0,
			error_message TEXT,
			updated_at INTEGER NOT NULL
		);
	`);

	sqlStorage.exec(
		`INSERT OR IGNORE INTO do_counters (
			id, input_tokens, output_tokens, retry_count, reserved_input_tokens, reserved_output_tokens,
			reserved_retries, split_count, repair_count, completed_files, total_planned_files, pending_usage_tokens, last_d1_stage
		) VALUES (1, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, 0, ?)`,
		run.inputTokens,
		run.outputTokens,
		run.retryCount,
		run.splitCount,
		run.repairCount,
		run.completedFiles,
		run.totalPlannedFiles,
		run.currentStage,
	);

	const getCounters = (): DoCounterRow => {
		const rows = sqlStorage.exec<DoCounterRow>("SELECT * FROM do_counters WHERE id = 1").toArray();
		return rows[0];
	};

	const assertLocalActive = () => {
		if (ctx.isCancelled()) {
			throw new GenerationCancelledError();
		}
	};

	return {
		async assertLockActive() {
			assertLocalActive();
		},

		async assertBudgets(limits) {
			assertLocalActive();
			const c = getCounters();
			if (c.input_tokens + c.reserved_input_tokens >= (limits?.runInputLimit ?? MAX_BUILD_INPUT_TOKENS)) {
				throw new AiGenerationError("Build reached its cumulative input token budget.", "budget_exceeded");
			}
			if (c.output_tokens + c.reserved_output_tokens >= (limits?.runOutputLimit ?? MAX_BUILD_OUTPUT_TOKENS)) {
				throw new AiGenerationError("Build reached its cumulative output token budget.", "budget_exceeded");
			}
			if (c.retry_count + c.reserved_retries >= (limits?.runRetryLimit ?? MAX_RETRIES_PER_BUILD)) {
				throw new AiGenerationError("Build reached its retry budget.", "budget_exceeded");
			}
			if (limits?.runSplitLimit !== undefined && c.split_count >= limits.runSplitLimit) {
				throw new AiGenerationError("Build reached its adaptive phase-split budget.", "budget_exceeded");
			}
			if (limits?.runRepairLimit !== undefined && c.repair_count >= limits.runRepairLimit) {
				throw new AiGenerationError("Build reached its repair budget.", "budget_exceeded");
			}
			if (hasDailyLimits) {
				await assertCumulativeAiBudgets(db, {
					organizationId: run.organizationId,
					projectId: run.projectId,
					orgDailyLimit,
					projectDailyLimit,
				});
			}
		},

		async reserveCallBudget(info) {
			assertLocalActive();
			const reserveIn = Math.max(0, Math.round(info.reserveInputTokens ?? 0));
			const reserveOut = Math.max(0, Math.round(info.reserveOutputTokens ?? 0));
			const reserveRetry = info.isRetry ? 1 : 0;
			const runInLim = info.runInputLimit ?? MAX_BUILD_INPUT_TOKENS;
			const runOutLim = info.runOutputLimit ?? MAX_BUILD_OUTPUT_TOKENS;
			const runRetryLim = info.runRetryLimit ?? MAX_RETRIES_PER_BUILD;

			if (hasDailyLimits) {
				await reserveAiCallBudget(db, {
					organizationId: run.organizationId,
					projectId: run.projectId,
					reserveInputTokens: reserveIn,
					reserveOutputTokens: reserveOut,
					isRetry: info.isRetry,
					orgDailyLimit,
					projectDailyLimit,
				});
			}

			const updated = sqlStorage
				.exec<{ id: number }>(
					`UPDATE do_counters
					SET
						reserved_input_tokens = reserved_input_tokens + ?,
						reserved_output_tokens = reserved_output_tokens + ?,
						reserved_retries = reserved_retries + ?
					WHERE id = 1
						AND (input_tokens + reserved_input_tokens + ?) <= ?
						AND (output_tokens + reserved_output_tokens + ?) <= ?
						AND (retry_count + reserved_retries + ?) <= ?
					RETURNING id`,
					reserveIn,
					reserveOut,
					reserveRetry,
					reserveIn,
					runInLim,
					reserveOut,
					runOutLim,
					reserveRetry,
					runRetryLim,
				)
				.toArray();

			if (updated.length === 0) {
				const c = getCounters();
				if (c.retry_count + c.reserved_retries + reserveRetry > runRetryLim) {
					throw new AiGenerationError("Build reached its retry budget.", "budget_exceeded");
				}
				if (c.input_tokens + c.reserved_input_tokens + reserveIn > runInLim) {
					throw new AiGenerationError("Build reached its cumulative input token budget.", "budget_exceeded");
				}
				throw new AiGenerationError("Build reached its cumulative output token budget.", "budget_exceeded");
			}

			return {
				reservationId: crypto.randomUUID(),
				organizationId: run.organizationId,
				projectId: run.projectId,
				runId: run.id,
				reserveInputTokens: reserveIn,
				reserveOutputTokens: reserveOut,
				reserveRetry,
			};
		},

		async settleCallBudget(reservation, outcome) {
			const acc = resolveBudgetTokenAccounting({
				usageSource: outcome.usageSource,
				inputTokens: outcome.inputTokens,
				outputTokens: outcome.outputTokens,
				estimatedInputTokens: outcome.estimatedInputTokens,
			});
			const retryDelta = outcome.consumedRetry ? 1 : 0;

			sqlStorage.exec(
				`UPDATE do_counters
				SET
					input_tokens = input_tokens + ?,
					output_tokens = output_tokens + ?,
					retry_count = retry_count + ?,
					reserved_input_tokens = MAX(0, reserved_input_tokens - ?),
					reserved_output_tokens = MAX(0, reserved_output_tokens - ?),
					reserved_retries = MAX(0, reserved_retries - ?),
					pending_usage_tokens = pending_usage_tokens + ?
				WHERE id = 1`,
				acc.accountedIn,
				acc.accountedOut,
				retryDelta,
				reservation.reserveInputTokens,
				reservation.reserveOutputTokens,
				reservation.reserveRetry,
				acc.totalAccounted,
			);

			if (hasDailyLimits && acc.totalAccounted > 0) {
				await recordAiUsageAndRetries(db, {
					organizationId: run.organizationId,
					projectId: run.projectId,
					userId: run.userId,
					inputTokens: acc.accountedIn,
					outputTokens: acc.accountedOut,
					label: outcome.label ?? "do_build",
				}).catch(() => undefined);
			}
		},

		async recordUsageAndRetries(input) {
			const acc = resolveBudgetTokenAccounting({
				usageSource: "provider",
				inputTokens: input.inputTokens,
				outputTokens: input.outputTokens,
			});
			const retries = Math.max(0, Math.round(input.retryCountDelta ?? 0));
			sqlStorage.exec(
				`UPDATE do_counters
				SET
					input_tokens = input_tokens + ?,
					output_tokens = output_tokens + ?,
					retry_count = retry_count + ?,
					pending_usage_tokens = pending_usage_tokens + ?
				WHERE id = 1`,
				acc.accountedIn,
				acc.accountedOut,
				retries,
				acc.totalAccounted,
			);
			if (hasDailyLimits && acc.totalAccounted > 0) {
				await recordAiUsageAndRetries(db, {
					organizationId: run.organizationId,
					projectId: run.projectId,
					userId: run.userId,
					inputTokens: acc.accountedIn,
					outputTokens: acc.accountedOut,
					label: input.label,
				}).catch(() => undefined);
			}
		},

		async updateRunState(input) {
			if (input.splitCountDelta) {
				sqlStorage.exec("UPDATE do_counters SET split_count = split_count + ? WHERE id = 1", input.splitCountDelta);
			}
			if (input.repairCountDelta) {
				sqlStorage.exec("UPDATE do_counters SET repair_count = repair_count + ? WHERE id = 1", input.repairCountDelta);
			}
			const c = getCounters();
			const stageChanged = input.currentStage !== undefined && input.currentStage !== c.last_d1_stage;
			const shouldSyncD1 =
				input.status !== undefined ||
				stageChanged ||
				input.resumed === true ||
				input.resultVersionId !== undefined;

			if (!shouldSyncD1) return;

			if (input.currentStage) {
				sqlStorage.exec("UPDATE do_counters SET last_d1_stage = ? WHERE id = 1", input.currentStage);
			}
			await updateGenerationRunState(db, {
				projectId: run.projectId,
				runId: run.id,
				...(input.status === undefined || input.status === "running" || input.status === "completed"
					? { fencingToken }
					: {}),
				...input,
				totalPlannedFiles: c.total_planned_files > 0 ? c.total_planned_files : undefined,
				completedFiles: Math.max(c.completed_files, run.completedFiles),
				splitCountDelta: undefined,
				repairCountDelta: undefined,
			});
		},

		async savePhase(input) {
			assertLocalActive();
			let artifactR2Key: string | null = null;
			if (input.artifact !== undefined) {
				artifactR2Key = r2Keys.generationPhase(run.organizationId, run.projectId, run.id, input.phaseKey);
				await bucket.put(artifactR2Key, JSON.stringify(input.artifact), {
					httpMetadata: { contentType: "application/json; charset=utf-8" },
					customMetadata: {
						orgId: run.organizationId,
						projectId: run.projectId,
						runId: run.id,
						phaseKey: input.phaseKey,
					},
				});
			}
			const nowMs = Date.now();
			sqlStorage.exec(
				`INSERT INTO do_phases (phase_key, phase_order, status, attempt, artifact_r2_key, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(phase_key) DO UPDATE SET
					phase_order = excluded.phase_order,
					status = excluded.status,
					attempt = COALESCE(?, do_phases.attempt + 1),
					artifact_r2_key = COALESCE(excluded.artifact_r2_key, do_phases.artifact_r2_key),
					updated_at = excluded.updated_at`,
				input.phaseKey,
				input.phaseOrder,
				input.status,
				input.attempt ?? 1,
				artifactR2Key,
				nowMs,
				input.attempt ?? null,
			);
			return artifactR2Key;
		},

		async loadPhase<T>(phaseKey: string): Promise<T | null> {
			const rows = sqlStorage
				.exec<DoPhaseRow>("SELECT * FROM do_phases WHERE phase_key = ? LIMIT 1", phaseKey)
				.toArray();
			const local = rows[0];
			if (local) {
				if (local.status !== "completed" || !local.artifact_r2_key) return null;
				const obj = await bucket.get(local.artifact_r2_key);
				if (!obj) return null;
				try {
					return JSON.parse(await obj.text()) as T;
				} catch {
					return null;
				}
			}
			return loadCompletedPhaseArtifact<T>(db, bucket, run.id, phaseKey);
		},

		async registerFiles(files) {
			assertLocalActive();
			const nowMs = Date.now();
			for (const file of files) {
				sqlStorage.exec(
					`INSERT INTO do_files (path, wave, action, status, sha256, blob_r2_key, attempt, error_message, updated_at)
					VALUES (?, ?, ?, 'pending', NULL, NULL, 0, NULL, ?)
					ON CONFLICT(path) DO UPDATE SET
						wave = excluded.wave,
						action = excluded.action,
						updated_at = excluded.updated_at`,
					file.path,
					file.wave,
					file.action,
					nowMs,
				);
			}
			const plannedCount = files.filter((f) => f.action !== "delete").length;
			sqlStorage.exec("UPDATE do_counters SET total_planned_files = ? WHERE id = 1", plannedCount);
			await db
				.update(generationRun)
				.set({ totalPlannedFiles: plannedCount, updatedAt: new Date(nowMs) })
				.where(eq(generationRun.id, run.id))
				.catch(() => undefined);
		},

		async loadCompletedFiles() {
			const files = await loadCompletedCheckpointFiles(db, bucket, run.id);
			const localRows = sqlStorage
				.exec<DoFileRow>("SELECT * FROM do_files WHERE status = 'completed'")
				.toArray();
			for (const row of localRows) {
				if (!row.blob_r2_key || !row.sha256) continue;
				const obj = await bucket.get(row.blob_r2_key);
				if (!obj) continue;
				const content = await obj.text();
				if ((await sha256Hex(content)) !== row.sha256) continue;
				files.set(row.path, content);
			}
			return files;
		},

		async saveFile(input) {
			assertLocalActive();
			const sha256 = await sha256Hex(input.content);
			const stored = await putDeduplicatedBlob(bucket, run.organizationId, run.projectId, sha256, input.content);
			assertLocalActive();
			const nowMs = Date.now();
			sqlStorage.exec(
				`INSERT INTO do_files (path, wave, action, status, sha256, blob_r2_key, attempt, error_message, updated_at)
				VALUES (?, ?, ?, 'completed', ?, ?, 1, NULL, ?)
				ON CONFLICT(path) DO UPDATE SET
					wave = excluded.wave,
					action = excluded.action,
					status = 'completed',
					sha256 = excluded.sha256,
					blob_r2_key = excluded.blob_r2_key,
					attempt = do_files.attempt + 1,
					error_message = NULL,
					updated_at = excluded.updated_at`,
				input.path,
				input.wave,
				input.action,
				sha256,
				stored.key,
				nowMs,
			);
			const countRow = sqlStorage
				.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM do_files WHERE status = 'completed'")
				.toArray();
			const completedCount = countRow[0]?.cnt ?? 0;
			sqlStorage.exec("UPDATE do_counters SET completed_files = ? WHERE id = 1", completedCount);
			if (completedCount > 0 && completedCount % 5 === 0) {
				await db
					.update(generationRun)
					.set({ completedFiles: completedCount, updatedAt: new Date(nowMs) })
					.where(eq(generationRun.id, run.id))
					.catch(() => undefined);
			}
			return { sha256, blobR2Key: stored.key };
		},

		async markFileFailed(input) {
			sqlStorage.exec(
				`UPDATE do_files
				SET status = 'failed', attempt = attempt + 1, error_message = ?, updated_at = ?
				WHERE path = ?`,
				input.errorMessage.slice(0, 500),
				Date.now(),
				input.path,
			);
		},

		async flushToD1(outcome) {
			const c = getCounters();
			const nowMs = Date.now();
			const now = new Date(nowMs);

			if (!hasDailyLimits && c.pending_usage_tokens > 0) {
				await db.insert(usageRecord).values({
					id: crypto.randomUUID(),
					organizationId: run.organizationId,
					projectId: run.projectId,
					userId: run.userId,
					kind: "ai_tokens",
					quantity: c.pending_usage_tokens,
					metadataJson: JSON.stringify({
						runId: run.id,
						inputTokens: c.input_tokens,
						outputTokens: c.output_tokens,
						consolidated: true,
					}),
					createdAt: now,
				});
				sqlStorage.exec("UPDATE do_counters SET pending_usage_tokens = 0 WHERE id = 1");
			}

			await db
				.update(generationRun)
				.set({
					inputTokens: c.input_tokens,
					outputTokens: c.output_tokens,
					retryCount: c.retry_count,
					splitCount: c.split_count,
					repairCount: c.repair_count,
					totalPlannedFiles: c.total_planned_files > 0 ? c.total_planned_files : sql`${generationRun.totalPlannedFiles}`,
					completedFiles: Math.max(c.completed_files, run.completedFiles),
					reservedInputTokens: 0,
					reservedOutputTokens: 0,
					reservedRetries: 0,
					updatedAt: now,
				})
				.where(and(eq(generationRun.id, run.id), eq(generationRun.projectId, run.projectId)));

			if (outcome === "incomplete") {
				const phases = sqlStorage.exec<DoPhaseRow>("SELECT * FROM do_phases").toArray();
				const files = sqlStorage.exec<DoFileRow>("SELECT * FROM do_files").toArray();
				const ops: Promise<unknown>[] = [];

				for (const p of phases) {
					ops.push(
						db
							.insert(generationPhase)
							.values({
								id: crypto.randomUUID(),
								runId: run.id,
								phaseKey: p.phase_key,
								phaseOrder: p.phase_order,
								status: p.status,
								attempt: p.attempt,
								artifactR2Key: p.artifact_r2_key,
								errorReason: null,
								errorMessage: null,
								updatedAt: new Date(p.updated_at),
							})
							.onConflictDoUpdate({
								target: [generationPhase.runId, generationPhase.phaseKey],
								set: {
									phaseOrder: p.phase_order,
									status: p.status,
									attempt: p.attempt,
									...(p.artifact_r2_key ? { artifactR2Key: p.artifact_r2_key } : {}),
									updatedAt: new Date(p.updated_at),
								},
							}),
					);
				}

				for (const f of files) {
					ops.push(
						db
							.insert(generationFile)
							.values({
								id: crypto.randomUUID(),
								runId: run.id,
								projectId: run.projectId,
								path: f.path,
								wave: f.wave,
								action: f.action,
								status: f.status,
								sha256: f.sha256,
								blobR2Key: f.blob_r2_key,
								attempt: f.attempt,
								errorMessage: f.error_message,
								updatedAt: new Date(f.updated_at),
							})
							.onConflictDoUpdate({
								target: [generationFile.runId, generationFile.path],
								set: {
									wave: f.wave,
									action: f.action,
									status: f.status,
									...(f.sha256 ? { sha256: f.sha256 } : {}),
									...(f.blob_r2_key ? { blobR2Key: f.blob_r2_key } : {}),
									attempt: f.attempt,
									errorMessage: f.error_message,
									updatedAt: new Date(f.updated_at),
								},
							}),
					);
				}

				for (let i = 0; i < ops.length; i += 25) {
					await Promise.all(ops.slice(i, i + 25));
				}
			}
		},
	};
}
