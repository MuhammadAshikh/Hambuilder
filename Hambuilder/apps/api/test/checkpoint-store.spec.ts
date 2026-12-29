import { env, SELF } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it, vi } from "vitest";
import {
	acquireGenerationLock,
	assertCumulativeAiBudgets,
	assertGenerationLockActive,
	cancelGenerationRun,
	cleanupExpiredGenerationCheckpoints,
	createGenerationLockLease,
	createGenerationRun,
	GenerationCancelledError,
	GenerationConflictError,
	getGenerationRun,
	listReconciledGenerationSummaries,
	loadCompletedCheckpointFiles,
	loadCompletedPhaseArtifact,
	recordAiUsageAndRetries,
	releaseGenerationLock,
	renewGenerationLock,
	reserveAiCallBudget,
	saveFileCheckpoint,
	savePhaseCheckpoint,
	settleAiCallBudget,
	StaleGenerationExecutionError,
		updateGenerationRunState,
} from "../src/ai/checkpoint-store";
import { generationRun, usageRecord } from "../src/db/schema";
import { commitRevision, getCurrentHead, listVersions } from "../src/vcs/service";
import { AiGenerationError } from "../src/ai/anthropic";

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextIp = 50;

async function createTestProject() {
	const email = `ckpt-${crypto.randomUUID()}@example.test`;
	const signUp = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `198.51.101.${nextIp++}`,
		},
		body: JSON.stringify({ name: "Checkpoint Tester", email, password: "strong-test-password-2026" }),
	});
	expect(signUp.status).toBe(200);
	const cookie = signUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
	const userId = ((await signUp.json()) as { user: { id: string } }).user.id;

	const orgRes = await SELF.fetch(`${API_ORIGIN}/api/auth/organization/create`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
		body: JSON.stringify({ name: `Org ${crypto.randomUUID().slice(0, 8)}`, slug: `org-${crypto.randomUUID().slice(0, 8)}` }),
	});
	expect(orgRes.status).toBe(200);
	const orgId = ((await orgRes.json()) as { id: string }).id;

	const projRes = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
		body: JSON.stringify({ organizationId: orgId, name: "Checkpoint Project" }),
	});
	expect(projRes.status).toBe(201);
	const projectId = ((await projRes.json()) as { id: string }).id;

	return { orgId, projectId, userId };
}

describe("generation checkpoint store and locking", () => {
	it("enforces exclusive locks, monotonic fencing tokens, renewal, and expired lock takeover", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const t0 = 1_700_000_000_000;

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-1",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: {},
			request: { prompt: "Build a CRM", requestedTemplate: "auto" },
			nowMs: t0,
		});

		const lock1 = await acquireGenerationLock(db, { projectId, runId: "run-1", userId, nowMs: t0, ttlMs: 30_000 });
		expect(lock1.fencingToken).toBe(1);

		await expect(
			acquireGenerationLock(db, { projectId, runId: "run-2", userId, nowMs: t0 + 10_000, ttlMs: 30_000 }),
		).rejects.toBeInstanceOf(GenerationConflictError);

		await renewGenerationLock(db, {
			projectId,
			runId: "run-1",
			fencingToken: lock1.fencingToken,
			nowMs: t0 + 20_000,
			ttlMs: 30_000,
		});

		// Still active at t0 + 40_000 because it was renewed to t0 + 50_000.
		await expect(
			acquireGenerationLock(db, { projectId, runId: "run-2", userId, nowMs: t0 + 40_000, ttlMs: 30_000 }),
		).rejects.toBeInstanceOf(GenerationConflictError);

		// Expired at t0 + 50_001 -> run-2 takes over with higher fencing token.
		await createGenerationRun(db, env.STORAGE, {
			runId: "run-2",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: {},
			request: { prompt: "Build a CRM", requestedTemplate: "auto" },
			nowMs: t0 + 50_001,
		});
		const lock2 = await acquireGenerationLock(db, { projectId, runId: "run-2", userId, nowMs: t0 + 50_001, ttlMs: 30_000 });
		expect(lock2.fencingToken).toBe(2);

		// Old worker with stale fencing token is fenced out before any checkpoint write.
		await expect(
			assertGenerationLockActive(db, { projectId, runId: "run-1", fencingToken: 1, nowMs: t0 + 50_002 }),
		).rejects.toBeInstanceOf(StaleGenerationExecutionError);

		await releaseGenerationLock(db, { projectId, runId: "run-2", fencingToken: lock2.fencingToken, nowMs: t0 + 55_000 });
	});

	it("prevents cancelled runs from writing checkpoints and persists R2+D1 idempotently", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const now = Date.now();

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-cancel",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "frontend",
			complexity: "standard",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Build a calendar", requestedTemplate: "auto" },
			nowMs: now,
		});
		const { fencingToken } = await acquireGenerationLock(db, { projectId, runId: "run-cancel", userId, nowMs: now });

		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId,
			projectId,
			runId: "run-cancel",
			fencingToken,
			phaseKey: "architecture",
			phaseOrder: 1,
			status: "completed",
			artifact: { summary: "Calendar architecture" },
			nowMs: now + 100,
		});
		await saveFileCheckpoint(db, env.STORAGE, {
			orgId,
			projectId,
			runId: "run-cancel",
			fencingToken,
			path: "src/App.tsx",
			wave: 4,
			action: "create",
			content: "export default function App() { return <main>Calendar</main>; }\n",
			nowMs: now + 200,
		});

		expect(await loadCompletedPhaseArtifact<{ summary: string }>(db, env.STORAGE, "run-cancel", "architecture")).toEqual({
			summary: "Calendar architecture",
		});

		await cancelGenerationRun(db, { projectId, runId: "run-cancel", nowMs: now + 300 });
		await expect(
			saveFileCheckpoint(db, env.STORAGE, {
				orgId,
				projectId,
				runId: "run-cancel",
				fencingToken,
				path: "src/Extra.tsx",
				wave: 2,
				action: "create",
				content: "export const Extra = () => null;",
				nowMs: now + 400,
			}),
		).rejects.toBeInstanceOf(GenerationCancelledError);
	});

	it("recovers cleanly from partial R2 blob loss and handles R2 write failures safely", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const now = Date.now();

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-partial",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "frontend",
			complexity: "standard",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Build a dashboard", requestedTemplate: "auto" },
			nowMs: now,
		});
		const { fencingToken } = await acquireGenerationLock(db, { projectId, runId: "run-partial", userId, nowMs: now });

		const saved = await saveFileCheckpoint(db, env.STORAGE, {
			orgId,
			projectId,
			runId: "run-partial",
			fencingToken,
			path: "src/App.tsx",
			wave: 4,
			action: "create",
			content: "export default function App() { return <h1>Hi</h1>; }\n",
			nowMs: now + 10,
		});
		// Simulate missing R2 blob -> loadCompletedCheckpointFiles omits it so resume regenerates it.
		await env.STORAGE.delete(saved.blobR2Key);
		const loaded = await loadCompletedCheckpointFiles(db, env.STORAGE, "run-partial");
		expect(loaded.has("src/App.tsx")).toBe(false);

		// Simulate transient R2 put failure -> D1 row is not falsely marked completed.
		const putSpy = vi.spyOn(env.STORAGE, "put").mockRejectedValueOnce(new Error("R2 unavailable"));
		try {
			await expect(
				saveFileCheckpoint(db, env.STORAGE, {
					orgId,
					projectId,
					runId: "run-partial",
					fencingToken,
					path: "src/Broken.tsx",
					wave: 2,
					action: "create",
					content: "export const Broken = () => null;\n",
					nowMs: now + 20,
				}),
			).rejects.toThrow("R2 unavailable");
		} finally {
			putSpy.mockRestore();
		}
		const afterError = await loadCompletedCheckpointFiles(db, env.STORAGE, "run-partial");
		expect(afterError.has("src/Broken.tsx")).toBe(false);
	});

	it("tracks cumulative AI usage budgets and cleans up expired checkpoints", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const now = Date.now();

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-budget",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "frontend",
			complexity: "simple",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Build a timer", requestedTemplate: "auto" },
			nowMs: now,
			ttlMs: 1000,
		});

		await recordAiUsageAndRetries(db, {
			organizationId: orgId,
			projectId,
			userId,
			runId: "run-budget",
			inputTokens: 5000,
			outputTokens: 2000,
			retryCountDelta: 2,
			label: "plan",
		});

		await expect(
			assertCumulativeAiBudgets(db, {
				organizationId: orgId,
				projectId,
				runId: "run-budget",
				nowMs: now,
				runOutputLimit: 2000,
			}),
		).rejects.toMatchObject({ reason: "budget_exceeded" } satisfies Partial<AiGenerationError>);

		await cancelGenerationRun(db, { projectId, runId: "run-budget", nowMs: now + 500 });
		const cleaned = await cleanupExpiredGenerationCheckpoints(db, env.STORAGE, {
			orgId,
			projectId,
			nowMs: now + 2000,
		});
		expect(cleaned).toBe(1);
	});

	it("renews generation locks past 90s TTL under mocked timers, stops on loss/cancel, and verifies ownership", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		try {
			const db = drizzle(env.DB);
			const { orgId, projectId, userId } = await createTestProject();
			vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
			const now = Date.now();

			await createGenerationRun(db, env.STORAGE, {
				runId: "run-lease",
				orgId,
				projectId,
				userId,
				baseVersionId: null,
				mode: "frontend",
				complexity: "complex",
				templateId: "react-vite-tailwind",
				config: {},
				request: { prompt: "Slow architecture", requestedTemplate: "auto" },
				nowMs: now,
			});

			const { fencingToken } = await acquireGenerationLock(db, {
				projectId,
				runId: "run-lease",
				userId,
				nowMs: now,
				ttlMs: 90_000,
			});

			// Wrong owner cannot renew lock.
			await expect(
				renewGenerationLock(db, {
					projectId,
					runId: "run-lease",
					userId: "other-user",
					fencingToken,
					nowMs: now + 10_000,
				}),
			).rejects.toBeInstanceOf(StaleGenerationExecutionError);

			const lease = createGenerationLockLease(db, {
				projectId,
				runId: "run-lease",
				userId,
				fencingToken,
				ttlMs: 90_000,
				renewIntervalMs: 30_000,
			});

			try {
				// Advance past the original 90s TTL (to 125s): periodic renewals at 30s/60s/90s/120s keep ownership alive.
				await vi.advanceTimersByTimeAsync(125_000);
				expect(lease.signal.aborted).toBe(false);
				expect(lease.getLostError()).toBeNull();

				// Competing build at t = 125s is still rejected because the lock was renewed.
				await expect(
					acquireGenerationLock(db, {
						projectId,
						runId: "run-competing",
						userId,
						nowMs: Date.now(),
					}),
				).rejects.toBeInstanceOf(GenerationConflictError);

				// Simulate cross-isolate cancellation: next periodic renewal observes cancelled run and aborts lease signal.
				await cancelGenerationRun(db, { projectId, runId: "run-lease", nowMs: Date.now() });
				await vi.advanceTimersByTimeAsync(31_000);
				expect(lease.signal.aborted).toBe(true);
				expect(lease.getLostError()).toBeInstanceOf(GenerationCancelledError);
			} finally {
				lease.stop();
			}

			// Expired lock cannot be renewed even before another build takes over.
			await createGenerationRun(db, env.STORAGE, {
				runId: "run-expired-lock",
				orgId,
				projectId,
				userId,
				baseVersionId: null,
				mode: "frontend",
				complexity: "complex",
				templateId: "react-vite-tailwind",
				config: {},
				request: { prompt: "Expired lock test", requestedTemplate: "auto" },
				nowMs: Date.now(),
			});
			const expired = await acquireGenerationLock(db, {
				projectId,
				runId: "run-expired-lock",
				userId,
				nowMs: Date.now(),
				ttlMs: 1_000,
			});
			await expect(
				renewGenerationLock(db, {
					projectId,
					runId: "run-expired-lock",
					userId,
					fencingToken: expired.fencingToken,
					nowMs: Date.now() + 2_000,
				}),
			).rejects.toBeInstanceOf(StaleGenerationExecutionError);
		} finally {
			vi.useRealTimers();
		}
	});

	it("enforces atomic budget reservations under parallel contention and separates confirmed vs unavailable usage", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const now = Date.now();

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-parallel-res",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "frontend",
			complexity: "complex",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Parallel budget race", requestedTemplate: "auto" },
			nowMs: now,
		});

		// Pre-seed confirmed usage near caps: 20_000 output headroom remaining and 1 retry remaining.
		await recordAiUsageAndRetries(db, {
			organizationId: orgId,
			projectId,
			userId,
			runId: "run-parallel-res",
			inputTokens: 1_000,
			outputTokens: 380_000,
			retryCountDelta: 19,
			label: "seed",
		});

		// 6 parallel retry reservations contend for 1 remaining retry slot & 20k output headroom -> only 1 wins.
		const attempts = await Promise.allSettled(
			Array.from({ length: 6 }, () =>
				reserveAiCallBudget(db, {
					organizationId: orgId,
					projectId,
					runId: "run-parallel-res",
					reserveInputTokens: 500,
					reserveOutputTokens: 16_000,
					isRetry: true,
					nowMs: now,
				}),
			),
		);
		const fulfilled = attempts.filter((a): a is PromiseFulfilledResult<Awaited<ReturnType<typeof reserveAiCallBudget>>> => a.status === "fulfilled");
		const rejected = attempts.filter((a) => a.status === "rejected");
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(5);

		// Settle the winner with unavailable provider usage (interrupted): releases reservations, records retry,
		// and charges estimated input tokens (with confirmed: false) so unavailable usage cannot bypass budgets.
		await settleAiCallBudget(db, fulfilled[0].value, {
			userId,
			usageSource: "unavailable",
			estimatedInputTokens: 450,
			consumedRetry: true,
			label: "src/App.tsx",
		});

		const [runAfterUnavailable] = await db.select().from(generationRun).where(eq(generationRun.id, "run-parallel-res"));
		expect(runAfterUnavailable.reservedInputTokens).toBe(0);
		expect(runAfterUnavailable.reservedOutputTokens).toBe(0);
		expect(runAfterUnavailable.reservedRetries).toBe(0);
		expect(runAfterUnavailable.retryCount).toBe(20);
		expect(runAfterUnavailable.inputTokens).toBe(1_450);
		expect(runAfterUnavailable.outputTokens).toBe(380_000);

		const unconfirmedRecords = await db.select().from(usageRecord).where(eq(usageRecord.projectId, projectId));
		expect(
			unconfirmedRecords.some(
				(r) => r.metadataJson?.includes('"usageSource":"unavailable"') && r.metadataJson?.includes('"confirmed":false') && r.quantity === 450,
			),
		).toBe(true);

		// Provider-confirmed settlement writes usage_record with usageSource: "provider".
		const normalRes = await reserveAiCallBudget(db, {
			organizationId: orgId,
			projectId,
			runId: "run-parallel-res",
			reserveInputTokens: 200,
			reserveOutputTokens: 4_000,
			isRetry: false,
			nowMs: now,
		});
		await settleAiCallBudget(db, normalRes, {
			userId,
			inputTokens: 150,
			outputTokens: 600,
			usageSource: "provider",
			consumedRetry: false,
			label: "src/Home.tsx",
		});
		const records = await db.select().from(usageRecord).where(eq(usageRecord.projectId, projectId));
		expect(records.some((r) => r.metadataJson?.includes('"usageSource":"provider"') && r.quantity === 750)).toBe(true);
	});

	it("counts unavailable and interrupted AI calls toward cumulative build and daily budgets", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const now = Date.now();

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-unavailable-cap",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "frontend",
			complexity: "complex",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Interrupted loop budget guard", requestedTemplate: "auto" },
			nowMs: now,
		});

		// Repeated aborted/interrupted non-retry calls with unavailable provider usage must still exhaust the build input budget.
		for (let i = 0; i < 3; i++) {
			const res = await reserveAiCallBudget(db, {
				organizationId: orgId,
				projectId,
				runId: "run-unavailable-cap",
				reserveInputTokens: 400,
				reserveOutputTokens: 1_000,
				runInputLimit: 1_000,
				projectDailyLimit: 5_000,
				orgDailyLimit: 5_000,
				isRetry: false,
				nowMs: now + i * 10,
			});
			await settleAiCallBudget(db, res, {
				userId,
				usageSource: "unavailable",
				estimatedInputTokens: 400,
				consumedRetry: false,
				label: `interrupted-${i}`,
			});
			if (i === 1) {
				// After two 400-token unavailable calls (800 accounted), reserving another 400 must fail cumulatively.
				await expect(
					reserveAiCallBudget(db, {
						organizationId: orgId,
						projectId,
						runId: "run-unavailable-cap",
						reserveInputTokens: 400,
						reserveOutputTokens: 1_000,
						runInputLimit: 1_000,
						projectDailyLimit: 5_000,
						orgDailyLimit: 5_000,
						isRetry: false,
						nowMs: now + 25,
					}),
				).rejects.toMatchObject({ reason: "budget_exceeded" });
				break;
			}
		}

		// A fresh run on the same project also sees the unconfirmed daily usage in cumulative daily budgets.
		await expect(
			assertCumulativeAiBudgets(db, {
				organizationId: orgId,
				projectId,
				projectDailyLimit: 801,
				nowMs: now + 50,
			}),
		).resolves.toBeUndefined();
		await expect(
			assertCumulativeAiBudgets(db, {
				organizationId: orgId,
				projectId,
				projectDailyLimit: 800,
				nowMs: now + 50,
			}),
		).rejects.toMatchObject({ reason: "budget_exceeded" });
	});

	it("rejects commitRevision atomically if generation run is cancelled right before head advance", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const now = Date.now();

		const baseline = await commitRevision(db, env.STORAGE, {
			orgId,
			projectId,
			userId,
			checkpointType: "init",
			message: "Working baseline",
			upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return <main>Safe</main>; }\n" }],
			deletePaths: [],
		});

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-atomic-cancel",
			orgId,
			projectId,
			userId,
			baseVersionId: baseline.version.id,
			mode: "frontend",
			complexity: "complex",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Atomic commit race", requestedTemplate: "auto" },
			nowMs: now,
		});
		const { fencingToken } = await acquireGenerationLock(db, { projectId, runId: "run-atomic-cancel", userId, nowMs: now });
		await cancelGenerationRun(db, { projectId, runId: "run-atomic-cancel", nowMs: now + 10 });

		await expect(
			commitRevision(db, env.STORAGE, {
				orgId,
				projectId,
				userId,
				checkpointType: "post_ai",
				message: "Stale cancelled commit",
				upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return <main>Stale</main>; }\n" }],
				deletePaths: [],
				expectedVersionId: baseline.version.id,
				generationLock: { runId: "run-atomic-cancel", fencingToken },
			}),
		).rejects.toBeInstanceOf(GenerationCancelledError);

		const head = await getCurrentHead(db, projectId);
		expect(head?.currentVersionId).toBe(baseline.version.id);
		expect(await listVersions(db, projectId)).toHaveLength(1);
	});

	it("tracks active vs paused durations across interrupts and resumes, reconciles stale running locks, and validates UI restoration state", async () => {
		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const t0 = 1_798_000_000_000;

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-timing",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: {},
			request: { prompt: "Timer test", requestedTemplate: "auto" },
			nowMs: t0,
		});
		const lock1 = await acquireGenerationLock(db, { projectId, runId: "run-timing", userId, nowMs: t0, ttlMs: 90_000 });
		await updateGenerationRunState(db, {
			projectId,
			runId: "run-timing",
			fencingToken: lock1.fencingToken,
			currentStage: "planning_architecture",
			lastCompletedStage: "analyzing_requirements",
			nowMs: t0 + 80_000,
		});

		// Simulate lock expiring after worker crash while status stayed 'running' in D1.
		// Listing 51 minutes later must reconcile it to 'paused', freeze activeElapsedMs at 80s (NOT 51m!), and track pausedDurationMs.
		const tReconcile = t0 + 80_000 + 51 * 60 * 1000;
		const summariesPaused = await listReconciledGenerationSummaries(db, projectId, tReconcile);
		expect(summariesPaused).toHaveLength(1);
		expect(summariesPaused[0].status).toBe("paused");
		expect(summariesPaused[0].resumable).toBe(true);
		expect(summariesPaused[0].currentStage).toBe("planning_architecture");
		expect(summariesPaused[0].lastCompletedStage).toBe("analyzing_requirements");
		expect(summariesPaused[0].activeElapsedMs).toBe(80_000);
		expect(summariesPaused[0].pausedDurationMs).toBe(51 * 60 * 1000);
		expect(summariesPaused[0].stageDurationsMs).toEqual({
			analyzing_requirements: 80_000,
			planning_architecture: 0,
		});

		// Resume at tReconcile + 60s, run for 30s, then complete.
		const tResume = tReconcile + 60_000;
		const lock2 = await acquireGenerationLock(db, { projectId, runId: "run-timing", userId, nowMs: tResume });
		await updateGenerationRunState(db, {
			projectId,
			runId: "run-timing",
			fencingToken: lock2.fencingToken,
			status: "running",
			resumed: true,
			nowMs: tResume,
		});
		const duringResume = await listReconciledGenerationSummaries(db, projectId, tResume + 10_000);
		expect(duringResume[0].status).toBe("running");
		expect(duringResume[0].lockHeld).toBe(true);
		expect(duringResume[0].activeElapsedMs).toBe(90_000);
		expect(duringResume[0].stageDurationsMs).toEqual({
			analyzing_requirements: 80_000,
			planning_architecture: 10_000,
		});

		await updateGenerationRunState(db, {
			projectId,
			runId: "run-timing",
			fencingToken: lock2.fencingToken,
			status: "completed",
			currentStage: "completed",
			lastCompletedStage: "completed",
			nowMs: tResume + 30_000,
		});
		const finished = await getGenerationRun(db, projectId, "run-timing");
		expect(finished?.status).toBe("completed");
		const afterFinish = await listReconciledGenerationSummaries(db, projectId, tResume + 120_000);
		// Active elapsed stays frozen at 80s + 30s = 110s even 90s later; 52m paused time is excluded!
		expect(afterFinish[0].activeElapsedMs).toBe(110_000);
		expect(afterFinish[0].pausedDurationMs).toBe(52 * 60 * 1000);
		expect(afterFinish[0].stageDurationsMs).toEqual({
			analyzing_requirements: 80_000,
			planning_architecture: 30_000,
		});

		// Renewed lock timestamp must prevent reconciled active time from snapping backwards.
		const tStale = tResume + 200_000;
		await createGenerationRun(db, env.STORAGE, {
			runId: "run-renewed-stale",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: {},
			request: { prompt: "Renewed before disconnect", requestedTemplate: "auto" },
			nowMs: tStale,
		});
		const lockStale = await acquireGenerationLock(db, { projectId, runId: "run-renewed-stale", userId, nowMs: tStale, ttlMs: 30_000 });
		await updateGenerationRunState(db, {
			projectId,
			runId: "run-renewed-stale",
			fencingToken: lockStale.fencingToken,
			currentStage: "analyzing_requirements",
			nowMs: tStale + 5_000,
		});
		await renewGenerationLock(db, {
			projectId,
			runId: "run-renewed-stale",
			userId,
			fencingToken: lockStale.fencingToken,
			nowMs: tStale + 25_000,
			ttlMs: 30_000,
		});
		const reconciledRenewed = await listReconciledGenerationSummaries(db, projectId, tStale + 60_000);
		const staleSummary = reconciledRenewed.find((s) => s.id === "run-renewed-stale")!;
		expect(staleSummary.status).toBe("paused");
		expect(staleSummary.activeElapsedMs).toBe(25_000);

		// Verify expired checkpoint flags and frontend selection/timer helpers across multiple generation records.
		await createGenerationRun(db, env.STORAGE, {
			runId: "run-expired",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "frontend",
			complexity: "standard",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Expired run", requestedTemplate: "auto" },
			nowMs: t0,
			ttlMs: 1_000,
		});
		const withExpired = await listReconciledGenerationSummaries(db, projectId, t0 + 10_000);
		const expSummary = withExpired.find((s) => s.id === "run-expired")!;
		expect(expSummary.checkpointExpired).toBe(true);
		expect(expSummary.resumable).toBe(false);

		const { selectRestoredGenerationRun, computeActiveElapsedMs, computePausedDurationMs } = await import(
			"../../web/src/components/live-build-state"
		);
		expect(
			selectRestoredGenerationRun([expSummary, { ...summariesPaused[0], id: "run-paused-compat" }], null)?.id,
		).toBe("run-paused-compat");
		expect(selectRestoredGenerationRun([afterFinish[0]], null)).toBeNull();
		expect(
			computeActiveElapsedMs({
				isActive: false,
				baseActiveMs: 95_000,
				segmentClientStartedAt: t0,
				frozenActiveMs: 95_000,
				nowMs: t0 + 5_000_000,
			}),
		).toBe(95_000);
		expect(
			computeActiveElapsedMs({
				isActive: true,
				baseActiveMs: 95_000,
				segmentClientStartedAt: tResume,
				frozenActiveMs: null,
				nowMs: tResume + 12_000,
			}),
		).toBe(107_000);
		expect(
			computePausedDurationMs({
				status: "paused",
				basePausedMs: 3_060_000,
				pausedClientAt: tReconcile,
				nowMs: tReconcile + 4_000,
			}),
		).toBe(3_064_000);

		// Stage split limit failure (splitCount=4 < MAX_PHASE_SPLITS=6) remains resumable once domain budgets allow recovery,
		// whereas true global exhaustion (splitCount=6 or outputTokens>=400k) is NOT resumable.
		const stageSplitRun = {
			...finished!,
			status: "failed" as const,
			failureReason: "budget_exceeded" as const,
			splitCount: 4,
			outputTokens: 87_299,
		};
		const globalExhaustedRun = {
			...finished!,
			status: "failed" as const,
			failureReason: "budget_exceeded" as const,
			splitCount: 6,
			outputTokens: 87_299,
		};
		const preflightReservedOutputExhaustedRun = {
			...finished!,
			status: "failed" as const,
			failureReason: "budget_exceeded" as const,
			splitCount: 2,
			outputTokens: 397_500,
			errorMessage: "Build reached its cumulative output token budget. (generating_files)",
		};
		const { toGenerationRunSummary } = await import("../src/ai/checkpoint-store");
		expect(toGenerationRunSummary(stageSplitRun, tResume).resumable).toBe(true);
		expect(toGenerationRunSummary(globalExhaustedRun, tResume).resumable).toBe(false);
		expect(toGenerationRunSummary(preflightReservedOutputExhaustedRun, tResume).resumable).toBe(false);
	});

	it("persists resumeAfterAt and extended expiresAt on daily quota pause and clears resumeAfterAt on resume", async () => {
		const { DAILY_QUOTA_COOLDOWN_MS, isDailyQuotaBudgetError, toGenerationRunSummary } = await import(
			"../src/ai/checkpoint-store"
		);
		expect(isDailyQuotaBudgetError(new AiGenerationError("Project daily AI token budget exceeded.", "budget_exceeded"))).toBe(
			true,
		);
		expect(
			isDailyQuotaBudgetError(new AiGenerationError("Organization daily AI token budget exceeded.", "budget_exceeded")),
		).toBe(true);
		expect(isDailyQuotaBudgetError(new AiGenerationError("Build reached its cumulative input token budget.", "budget_exceeded"))).toBe(
			false,
		);

		const db = drizzle(env.DB);
		const { orgId, projectId, userId } = await createTestProject();
		const t0 = 1_700_000_000_000;
		const resumeAfterMs = t0 + DAILY_QUOTA_COOLDOWN_MS;
		const extendedExpiresMs = t0 + 2 * DAILY_QUOTA_COOLDOWN_MS;

		await createGenerationRun(db, env.STORAGE, {
			runId: "run-daily-stop",
			orgId,
			projectId,
			userId,
			baseVersionId: null,
			mode: "frontend",
			complexity: "standard",
			templateId: "react-vite-tailwind",
			config: {},
			request: { prompt: "Daily limit stop test", requestedTemplate: "auto" },
			nowMs: t0,
		});
		const lock = await acquireGenerationLock(db, {
			projectId,
			runId: "run-daily-stop",
			userId,
			nowMs: t0,
			ttlMs: 30_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId: "run-daily-stop",
			fencingToken: lock.fencingToken,
			status: "paused",
			currentStage: "planning_architecture",
			lastCompletedStage: "analyzing_requirements",
			failureReason: "budget_exceeded",
			failedPhase: "architecture",
			errorMessage: "Daily AI token limit reached. Build stopped safely — resume after 24 hrs (completed phases and files are preserved).",
			resumeAfterAt: resumeAfterMs,
			expiresAt: extendedExpiresMs,
			nowMs: t0 + 5_000,
		});
		await releaseGenerationLock(db, { projectId, runId: "run-daily-stop", fencingToken: lock.fencingToken });

		const pausedRow = await getGenerationRun(db, projectId, "run-daily-stop");
		expect(pausedRow).not.toBeNull();
		const summaryBefore = toGenerationRunSummary(pausedRow!, t0 + 60_000);
		expect(summaryBefore.status).toBe("paused");
		expect(summaryBefore.resumable).toBe(true);
		expect(summaryBefore.checkpointExpired).toBe(false);
		expect(summaryBefore.resumeAfterAt).toBe(new Date(resumeAfterMs).toISOString());
		expect(new Date(summaryBefore.expiresAt).getTime()).toBe(extendedExpiresMs);

		// Even 25 hours later (after cooldown passes), checkpoint has NOT expired thanks to 48h extension.
		const tAfterCooldown = resumeAfterMs + 60_000;
		const summaryAfterCooldown = toGenerationRunSummary(pausedRow!, tAfterCooldown);
		expect(summaryAfterCooldown.checkpointExpired).toBe(false);
		expect(summaryAfterCooldown.resumable).toBe(true);

		const resumedLock = await acquireGenerationLock(db, {
			projectId,
			runId: "run-daily-stop",
			userId,
			nowMs: tAfterCooldown,
			ttlMs: 30_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId: "run-daily-stop",
			fencingToken: resumedLock.fencingToken,
			status: "running",
			resumed: true,
			resumeAfterAt: null,
			failureReason: null,
			failedPhase: null,
			errorMessage: null,
			nowMs: tAfterCooldown,
		});
		const resumedRow = await getGenerationRun(db, projectId, "run-daily-stop");
		expect(toGenerationRunSummary(resumedRow!, tAfterCooldown).resumeAfterAt).toBeNull();
	});
});
