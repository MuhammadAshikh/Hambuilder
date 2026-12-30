import { DurableObject } from "cloudflare:workers";
import type { GenerationActivity, GenerationProgressEvent } from "@hambuilder/shared-types";
import { drizzle } from "drizzle-orm/d1";
import { InvalidProjectPathError } from "@hambuilder/virtual-fs";
import { cachedMetadataLookup, fetchPackageMetadata, r2MetadataCache } from "../build/dependency-sync";
import { StorageQuotaExceededError, StorageUnavailableError } from "../storage/r2";
import { resolveEffectiveAnthropicKey } from "../secrets/byok";
import { SecretError } from "../secrets/service";
import {
	GenerationCancelledError,
	getGenerationRun,
	loadGenerationRequest,
	toGenerationRunSummary,
} from "./checkpoint-store";
import { buildUnexpectedGenerationErrorPayload, resolveKnownGenerationHttpError } from "./error-mapping";
import { isPhasedGenerationEnabled, resolveDailyTokenLimits } from "./limits";
import { executePreparedGeneration } from "./orchestrator";
import { createDoRunStore } from "./run-store";

type RunnerRunStateRow = {
	run_id: string;
	project_id: string;
	org_id: string;
	user_id: string;
	phased_enabled: string | null;
	resumed: number;
	status: string;
	ip_address: string | null;
	cancelled: number;
	terminal_status: number | null;
	terminal_body: string | null;
	updated_at: number;
};

type RunnerEventRow = {
	seq: number;
	event: string;
	data: string;
	created_at: number;
};

type Subscriber = {
	id: number;
	controller: ReadableStreamDefaultController<Uint8Array>;
};

const MAX_STORED_EVENTS = 250;
const HEARTBEAT_INTERVAL_MS = 5_000;
const CLEANUP_AFTER_TERMINAL_MS = 30 * 60 * 1000;
const encoder = new TextEncoder();

function encodeSseFrame(seq: number | null, event: string, data: string): Uint8Array {
	const prefix = seq !== null ? `id: ${seq}\n` : "";
	return encoder.encode(`${prefix}event: ${event}\ndata: ${data}\n\n`);
}

export class GenerationRunnerDO extends DurableObject<Env> {
	private subscribers = new Map<number, Subscriber>();
	private nextSubId = 1;
	private activeController: AbortController | null = null;
	private executionPromise: Promise<void> | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private lastProgress: GenerationProgressEvent = {
		stage: "analyzing_requirements",
		phaseStatus: "started",
		stageStartedAt: Date.now(),
		runStartedAt: Date.now(),
	};

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		void this.ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS do_run_state (
					id INTEGER PRIMARY KEY CHECK (id = 1),
					run_id TEXT NOT NULL,
					project_id TEXT NOT NULL,
					org_id TEXT NOT NULL,
					user_id TEXT NOT NULL,
					phased_enabled TEXT,
					resumed INTEGER NOT NULL DEFAULT 0,
					status TEXT NOT NULL,
					ip_address TEXT,
					cancelled INTEGER NOT NULL DEFAULT 0,
					terminal_status INTEGER,
					terminal_body TEXT,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE IF NOT EXISTS do_run_events (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					event TEXT NOT NULL,
					data TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
			`);
		});
	}

	private getState(): RunnerRunStateRow | null {
		const rows = this.ctx.storage.sql.exec<RunnerRunStateRow>("SELECT * FROM do_run_state WHERE id = 1").toArray();
		return rows[0] ?? null;
	}

	private saveState(input: {
		runId: string;
		projectId: string;
		orgId: string;
		userId: string;
		phasedEnabled?: string | null;
		resumed: boolean;
		status: string;
		ipAddress?: string | null;
	}) {
		const now = Date.now();
		this.ctx.storage.sql.exec(
			`INSERT INTO do_run_state (
				id, run_id, project_id, org_id, user_id, phased_enabled, resumed, status, ip_address, cancelled, terminal_status, terminal_body, updated_at
			) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?)
			ON CONFLICT(id) DO UPDATE SET
				run_id = excluded.run_id,
				project_id = excluded.project_id,
				org_id = excluded.org_id,
				user_id = excluded.user_id,
				phased_enabled = excluded.phased_enabled,
				resumed = excluded.resumed,
				status = excluded.status,
				ip_address = excluded.ip_address,
				updated_at = excluded.updated_at`,
			input.runId,
			input.projectId,
			input.orgId,
			input.userId,
			input.phasedEnabled ?? null,
			input.resumed ? 1 : 0,
			input.status,
			input.ipAddress ?? null,
			now,
		);
	}

	private appendAndBroadcastEvent(event: string, payload: unknown, persist = true): number | null {
		const serialized = JSON.stringify(payload);
		let seq: number | null = null;
		if (persist) {
			const now = Date.now();
			const rows = this.ctx.storage.sql
				.exec<{ seq: number }>(
					"INSERT INTO do_run_events (event, data, created_at) VALUES (?, ?, ?) RETURNING seq",
					event,
					serialized,
					now,
				)
				.toArray();
			seq = rows[0]?.seq ?? null;
			this.ctx.storage.sql.exec(
				`DELETE FROM do_run_events WHERE seq > 1 AND seq NOT IN (
					SELECT seq FROM do_run_events ORDER BY seq DESC LIMIT ?
				)`,
				MAX_STORED_EVENTS,
			);
		}
		const frame = encodeSseFrame(seq, event, serialized);
		for (const [subId, sub] of this.subscribers.entries()) {
			try {
				sub.controller.enqueue(frame);
			} catch {
				this.subscribers.delete(subId);
			}
		}
		if (this.subscribers.size === 0) {
			this.stopHeartbeatTimer();
		}
		return seq;
	}

	private closeAllSubscribers() {
		this.stopHeartbeatTimer();
		for (const [subId, sub] of this.subscribers.entries()) {
			try {
				sub.controller.close();
			} catch {
				// Subscriber already closed.
			}
			this.subscribers.delete(subId);
		}
	}

	private startHeartbeatTimer() {
		if (this.heartbeatTimer !== null || this.subscribers.size === 0) return;
		const existing = this.getState();
		if (existing?.terminal_status !== null && existing?.terminal_status !== undefined) return;
		this.heartbeatTimer = setInterval(() => {
			if (this.subscribers.size === 0) {
				this.stopHeartbeatTimer();
				return;
			}
			const state = this.getState();
			if (state?.terminal_status !== null && state?.terminal_status !== undefined) {
				this.stopHeartbeatTimer();
				return;
			}
			this.appendAndBroadcastEvent(
				"progress",
				{
					...this.lastProgress,
					phaseStatus: "heartbeat",
					heartbeat: true,
				},
				false,
			);
		}, HEARTBEAT_INTERVAL_MS);
	}

	private stopHeartbeatTimer() {
		if (this.heartbeatTimer !== null) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	private finalizeTerminal(status: number, body: unknown) {
		const state = this.getState();
		if (state?.terminal_status !== null && state?.terminal_status !== undefined) {
			this.closeAllSubscribers();
			return;
		}
		const now = Date.now();
		const bodyJson = JSON.stringify(body);
		this.ctx.storage.sql.exec(
			"UPDATE do_run_state SET status = ?, terminal_status = ?, terminal_body = ?, updated_at = ? WHERE id = 1",
			status < 400 ? "completed" : "failed",
			status,
			bodyJson,
			now,
		);
		this.appendAndBroadcastEvent("result", { status, body }, true);
		this.closeAllSubscribers();
		void this.ctx.storage.setAlarm(now + CLEANUP_AFTER_TERMINAL_MS).catch(() => undefined);
	}

	private ensureExecutionStarted(): Promise<void> {
		if (this.executionPromise) return this.executionPromise;
		const p = this.runExecution().finally(() => {
			if (this.executionPromise === p) {
				this.executionPromise = null;
			}
			this.activeController = null;
			this.stopHeartbeatTimer();
		});
		this.executionPromise = p;
		this.ctx.waitUntil(p);
		return p;
	}

	private async runExecution(): Promise<void> {
		const state = this.getState();
		if (!state) return;
		if (state.terminal_status !== null) {
			this.closeAllSubscribers();
			return;
		}

		const db = drizzle(this.env.DB);
		const bucket = this.env.STORAGE;
		if (!bucket) {
			this.finalizeTerminal(503, { error: new StorageUnavailableError().message });
			return;
		}
		let apiKey: string | undefined;
		let isByok = false;
		try {
			const resolved = await resolveEffectiveAnthropicKey(db, this.env, state.user_id);
			apiKey = resolved.apiKey;
			isByok = resolved.isByok;
		} catch (err) {
			if (err instanceof SecretError) {
				this.finalizeTerminal(err.status, { error: err.message });
				return;
			}
			throw err;
		}
		if (!apiKey) {
			this.finalizeTerminal(503, { error: "AI generation is not configured." });
			return;
		}

		if (state.cancelled === 1) {
			const cancelledRow = await getGenerationRun(db, state.project_id, state.run_id).catch(() => null);
			const summary = cancelledRow ? toGenerationRunSummary(cancelledRow) : null;
			this.finalizeTerminal(409, {
				error: cancelledRow?.errorMessage ?? "Build cancelled by user. Completed phases and files are preserved.",
				reason: "cancelled",
				runId: state.run_id,
				resumable: summary ? summary.resumable : true,
			});
			return;
		}

		const controller = new AbortController();
		this.activeController = controller;
		const envLimits = resolveDailyTokenLimits(this.env);
		const orgDailyLimit = isByok ? null : envLimits.orgDailyLimit;
		const projectDailyLimit = isByok ? null : envLimits.projectDailyLimit;
		const phasedEnabled = isPhasedGenerationEnabled({
			PHASED_GENERATION_ENABLED: state.phased_enabled ?? this.env.PHASED_GENERATION_ENABLED,
		});

		try {
			const runRow = await getGenerationRun(db, state.project_id, state.run_id);
			if (!runRow) {
				throw new GenerationCancelledError("Build checkpoint not found.");
			}
			if (runRow.status === "cancelled") {
				throw new GenerationCancelledError();
			}
			const request = await loadGenerationRequest(bucket, runRow);
			const existingEvents = this.ctx.storage.sql
				.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM do_run_events WHERE event = 'run'")
				.toArray();
			let emittedRun = (existingEvents[0]?.cnt ?? 0) > 0;

			this.ctx.storage.sql.exec(
				"UPDATE do_run_state SET status = 'running', updated_at = ? WHERE id = 1",
				Date.now(),
			);

			let terminalSent = false;
			const result = await executePreparedGeneration(
				db,
				bucket,
				{
					run: runRow,
					request,
					phasedEnabled,
					orgDailyLimit,
					projectDailyLimit,
				},
				{
					apiKey,
					userId: state.user_id,
					resumed: state.resumed === 1,
					ipAddress: state.ip_address ?? undefined,
					lookupPackage: cachedMetadataLookup(fetchPackageMetadata, r2MetadataCache(bucket)),
					signal: controller.signal,
					createStore: ({ run, fencingToken }) =>
						createDoRunStore(this.ctx.storage.sql, db, bucket, {
							run,
							fencingToken,
							orgDailyLimit,
							projectDailyLimit,
							isCancelled: () => controller.signal.aborted,
						}),
					callbacks: {
						onRun: (runId) => {
							if (!emittedRun) {
								emittedRun = true;
								this.appendAndBroadcastEvent("run", { runId, startedAt: Date.now() }, true);
							}
						},
						onFile: (path, action) => {
							if (terminalSent) return;
							this.appendAndBroadcastEvent("file", { path, action }, true);
						},
						onStage: (progress) => {
							if (terminalSent) return;
							this.lastProgress = progress;
							const isTerminal =
								(progress.phaseStatus === "completed" && progress.stage === "completed") ||
								progress.phaseStatus === "cancelled" ||
								progress.phaseStatus === "failed";
							this.appendAndBroadcastEvent("progress", progress, true);
							if (isTerminal) terminalSent = true;
						},
						onActivity: (activity: GenerationActivity) => {
							if (terminalSent) return;
							this.appendAndBroadcastEvent("activity", activity, true);
						},
					},
				},
			);

			this.finalizeTerminal(state.resumed === 1 ? 200 : 201, result);
		} catch (error) {
			const known = await resolveKnownGenerationHttpError(db, state.project_id, state.run_id, error);
			if (known) {
				this.finalizeTerminal(known.status, known.body);
				return;
			}
			if (error instanceof StorageUnavailableError) {
				this.finalizeTerminal(503, { error: error.message });
				return;
			}
			if (error instanceof InvalidProjectPathError || error instanceof StorageQuotaExceededError) {
				this.finalizeTerminal(400, { error: error.message });
				return;
			}
			const unexpected = buildUnexpectedGenerationErrorPayload(state.project_id, state.run_id, error);
			this.finalizeTerminal(unexpected.status, unexpected.body);
		}
	}

	async alarm(): Promise<void> {
		if (this.executionPromise || this.subscribers.size > 0) return;
		const state = this.getState();
		if (!state || state.terminal_status !== null) {
			await this.ctx.storage.deleteAll().catch(() => undefined);
		}
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === "POST" && url.pathname === "/init") {
			const payload = (await request.json()) as {
				runId: string;
				projectId: string;
				orgId: string;
				userId: string;
				phasedEnabled?: string | null;
				resumed: boolean;
				status: "queued" | "running";
				ipAddress?: string | null;
				executeNow?: boolean;
				initialProgress?: Partial<GenerationProgressEvent>;
			};
			this.saveState(payload);
			const existingRunEvents = this.ctx.storage.sql
				.exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM do_run_events WHERE event = 'run'")
				.toArray();
			const now = Date.now();
			if ((existingRunEvents[0]?.cnt ?? 0) === 0) {
				this.appendAndBroadcastEvent("run", { runId: payload.runId, startedAt: now }, true);
			}
			this.lastProgress = {
				stage: payload.initialProgress?.stage ?? "analyzing_requirements",
				phaseStatus: "started",
				stageStartedAt: now,
				runStartedAt: now,
				requestLabel:
					payload.status === "queued"
						? "Queued — waiting for an available build worker…"
						: payload.initialProgress?.requestLabel,
				...payload.initialProgress,
			};
			this.appendAndBroadcastEvent("progress", this.lastProgress, true);

			if (payload.executeNow) {
				this.ensureExecutionStarted();
			}
			return Response.json({ ok: true });
		}

		if (request.method === "POST" && url.pathname === "/execute") {
			const rawBody = await request.text();
			if (rawBody.trim()) {
				const payload = JSON.parse(rawBody) as {
					runId: string;
					projectId: string;
					orgId: string;
					userId: string;
					phasedEnabled?: string | null;
					resumed?: boolean;
					ipAddress?: string | null;
				};
				if (!this.getState()) {
					this.saveState({
						runId: payload.runId,
						projectId: payload.projectId,
						orgId: payload.orgId,
						userId: payload.userId,
						phasedEnabled: payload.phasedEnabled,
						resumed: Boolean(payload.resumed),
						status: "running",
						ipAddress: payload.ipAddress,
					});
				}
			}
			const exec = this.ensureExecutionStarted();
			if (url.searchParams.get("await") === "1") {
				await exec;
				const state = this.getState();
				return Response.json({
					ok: true,
					status: state?.terminal_status ?? 200,
				});
			}
			return Response.json({ ok: true, started: true });
		}

		if (request.method === "POST" && url.pathname === "/cancel") {
			const state = this.getState();
			this.ctx.storage.sql.exec(
				"UPDATE do_run_state SET cancelled = 1, updated_at = ? WHERE id = 1",
				Date.now(),
			);
			this.activeController?.abort();
			if (!this.executionPromise && state && state.terminal_status === null) {
				this.appendAndBroadcastEvent(
					"progress",
					{
						stage: "cancelled",
						phaseStatus: "cancelled",
						resumable: true,
						errorMessage: "Build cancelled by user. Completed phases and files are preserved.",
					},
					true,
				);
				this.finalizeTerminal(409, {
					error: "Build cancelled by user. Completed phases and files are preserved.",
					reason: "cancelled",
					runId: state.run_id,
					resumable: true,
				});
			}
			return Response.json({ ok: true });
		}

		if (request.method === "GET" && url.pathname === "/events") {
			const state = this.getState();
			if (!state) {
				return Response.json({ error: "Build runner session not found." }, { status: 404 });
			}
			const afterRaw = url.searchParams.get("after") ?? request.headers.get("last-event-id") ?? "0";
			const afterSeq = Number.isFinite(Number(afterRaw)) ? Math.max(0, Math.floor(Number(afterRaw))) : 0;

			const replayRows = this.ctx.storage.sql
				.exec<RunnerEventRow>("SELECT seq, event, data, created_at FROM do_run_events WHERE seq > ? ORDER BY seq ASC", afterSeq)
				.toArray();
			const hasResultInReplay = replayRows.some((r) => r.event === "result");

			let subscriberId: number | null = null;
			const stream = new ReadableStream<Uint8Array>({
				start: (controller) => {
					for (const row of replayRows) {
						controller.enqueue(encodeSseFrame(row.seq, row.event, row.data));
					}
					if (state.terminal_status !== null) {
						if (!hasResultInReplay && state.terminal_body) {
							controller.enqueue(
								encodeSseFrame(
									null,
									"result",
									JSON.stringify({ status: state.terminal_status, body: JSON.parse(state.terminal_body) }),
								),
							);
						}
						controller.close();
						return;
					}
					subscriberId = this.nextSubId++;
					this.subscribers.set(subscriberId, { id: subscriberId, controller });
					this.startHeartbeatTimer();
				},
				cancel: () => {
					if (subscriberId !== null) {
						this.subscribers.delete(subscriberId);
						if (this.subscribers.size === 0) {
							this.stopHeartbeatTimer();
						}
					}
				},
			});

			return new Response(stream, {
				headers: {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
				},
			});
		}

		if (request.method === "GET" && url.pathname === "/status") {
			const state = this.getState();
			return Response.json(state ? { ok: true, state } : { ok: false }, { status: state ? 200 : 404 });
		}

		return Response.json({ error: "Not found" }, { status: 404 });
	}
}
