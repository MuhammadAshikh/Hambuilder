import { env, runInDurableObject, SELF } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { assertCumulativeAiBudgets, reserveAiCallBudget } from "../src/ai/checkpoint-store";
import { parseOptionalDailyTokenLimit, resolveDailyTokenLimits } from "../src/ai/limits";
import { prepareOrchestratedGeneration } from "../src/ai/orchestrator";
import { createDoRunStore } from "../src/ai/run-store";
import { handleBuildQueue } from "../src/ai/routes";
import { aiBudgetReservation, generationFile, generationPhase, generationRun, project, projectGenerationLock, usageRecord, userAiKey } from "../src/db/schema";

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextIp = 40;

async function createUserProject(name = "Runner DO Project") {
	const email = `runner-${crypto.randomUUID()}@example.test`;
	const signUp = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `198.51.105.${nextIp++}`,
		},
		body: JSON.stringify({ name: "Runner Tester", email, password: "strong-test-password-2026" }),
	});
	expect(signUp.status).toBe(200);
	const cookie = signUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";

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
		body: JSON.stringify({ organizationId: orgId, name }),
	});
	expect(projRes.status).toBe(201);
	const proj = (await projRes.json()) as { id: string };
	return { cookie, orgId, projectId: proj.id };
}

function parseSseBlocks(raw: string) {
	return raw
		.split("\n\n")
		.map((b) => b.trim())
		.filter(Boolean)
		.map((block) => {
			let id: string | null = null;
			let event = "message";
			const dataLines: string[] = [];
			for (const line of block.split("\n")) {
				if (line.startsWith("id:")) id = line.slice(3).trim();
				else if (line.startsWith("event:")) event = line.slice(6).trim();
				else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
			}
			return { id, event, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown> };
		});
}

describe("GenerationRunnerDO, queue dispatch, and configurable daily quotas", () => {
	beforeEach(async () => {
		const db = drizzle(env.DB);
		await db.delete(projectGenerationLock);
		await db.update(generationRun).set({ status: "cancelled", updatedAt: new Date() }).where(eq(generationRun.status, "running"));
		await db.update(generationRun).set({ status: "cancelled", updatedAt: new Date() }).where(eq(generationRun.status, "queued"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("supports disabling org/project daily token caps via env while preserving per-build runaway caps", async () => {
		expect(parseOptionalDailyTokenLimit("0", 10_000_000)).toBeNull();
		expect(parseOptionalDailyTokenLimit("unlimited", 4_000_000)).toBeNull();
		expect(parseOptionalDailyTokenLimit(undefined, 4_000_000)).toBe(4_000_000);
		expect(resolveDailyTokenLimits({ ORG_DAILY_AI_TOKENS: "0", PROJECT_DAILY_AI_TOKENS: "off" })).toEqual({
			orgDailyLimit: null,
			projectDailyLimit: null,
		});

		const db = drizzle(env.DB);
		const { orgId, projectId } = await createUserProject("No Daily Limit App");
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));

		const prepared = await prepareOrchestratedGeneration(db, env.STORAGE, {
			orgId,
			projectId,
			userId: projRow.createdBy,
			prompt: "Simple dashboard",
			requestedTemplate: "react-vite-tailwind",
			orgDailyLimit: null,
			projectDailyLimit: null,
		});

		// Exceed old 10M org / 4M project daily limits heavily in usage_record.
		await db.insert(usageRecord).values({
			id: `heavy-usage-${crypto.randomUUID()}`,
			organizationId: orgId,
			projectId,
			userId: prepared.run.userId,
			kind: "ai_tokens",
			quantity: 25_000_000,
			metadataJson: "{}",
			createdAt: new Date(),
		});

		// With daily limits disabled (`null`), budgets succeed cleanly.
		await expect(
			assertCumulativeAiBudgets(db, {
				organizationId: orgId,
				projectId,
				runId: prepared.run.id,
				orgDailyLimit: null,
				projectDailyLimit: null,
			}),
		).resolves.toBeUndefined();

		const reservation = await reserveAiCallBudget(db, {
			organizationId: orgId,
			projectId,
			runId: prepared.run.id,
			reserveInputTokens: 500,
			reserveOutputTokens: 500,
			orgDailyLimit: null,
			projectDailyLimit: null,
		});
		expect(reservation.reservationId).toBeTruthy();

		// Per-build runaway limit remains strictly enforced even when daily caps are null.
		await expect(
			reserveAiCallBudget(db, {
				organizationId: orgId,
				projectId,
				runId: prepared.run.id,
				reserveInputTokens: 2_000_000,
				reserveOutputTokens: 100,
				orgDailyLimit: null,
				projectDailyLimit: null,
			}),
		).rejects.toMatchObject({ reason: "budget_exceeded" });
	});

	it("replays events on reconnect, preserves queued wait isolation, and cancels queued builds via DO", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const { cookie, orgId, projectId } = await createUserProject("Queued DO App");
		const outsider = await createUserProject("Other Tenant App");
		const db = drizzle(env.DB);
		const doEnv: Env = {
			...env,
			ANTHROPIC_API_KEY: "test-key",
			BACKGROUND_DO_EXECUTION: "true",
			ORG_DAILY_AI_TOKENS: "0",
			PROJECT_DAILY_AI_TOKENS: "0",
		};

		const [projRow] = await db
			.select()
			.from((await import("../src/db/schema")).project)
			.where(eq((await import("../src/db/schema")).project.id, projectId));

		const prepared = await prepareOrchestratedGeneration(db, env.STORAGE, {
			orgId,
			projectId,
			userId: projRow.createdBy,
			prompt: "Build an internal analytics workspace",
			requestedTemplate: "react-vite-tailwind",
			orgDailyLimit: null,
			projectDailyLimit: null,
			initialStatus: "queued",
		});

		// Duplicate build on the same project while queued must return 409 immediately.
		const dupRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: "Second overlapping build" }),
			},
			doEnv,
		);
		expect(dupRes.status).toBe(409);

		// Initialize DO in queued state.
		const runner = env.GENERATION_RUNNER!.get(env.GENERATION_RUNNER!.idFromName(prepared.run.id));
		const initRes = await runner.fetch("https://runner.internal/init", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				runId: prepared.run.id,
				projectId,
				orgId,
				userId: projRow.createdBy,
				resumed: false,
				status: "queued",
				executeNow: false,
			}),
		});
		expect(initRes.status).toBe(200);

		// Outsider cannot attach to another tenant's live event stream.
		const outsiderRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${prepared.run.id}/events`,
			{ method: "GET", headers: { Cookie: outsider.cookie, Accept: "text/event-stream" } },
			doEnv,
		);
		expect(outsiderRes.status).toBe(404);

		// Cancel while queued -> /cancel persists D1 cancel and finalizes DO stream immediately.
		const cancelRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${prepared.run.id}/cancel`,
			{ method: "POST", headers: { Origin: APP_ORIGIN, Cookie: cookie } },
			doEnv,
		);
		expect(cancelRes.status).toBe(200);

		// Queue consumer wakes later for the cancelled run -> acks immediately without making AI calls.
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const ack = vi.fn();
		const retry = vi.fn();
		await handleBuildQueue(
			{
				queue: "hambuilder-build-jobs",
				messages: [
					{
						id: "msg-cancelled-1",
						timestamp: new Date(),
						attempts: 1,
						body: {
							type: "execute",
							runId: prepared.run.id,
							projectId,
							orgId,
							userId: projRow.createdBy,
							resumed: false,
						},
						ack,
						retry,
					},
				],
				ackAll: vi.fn(),
				retryAll: vi.fn(),
			} as unknown as MessageBatch<BuildQueueMessage>,
			doEnv,
		);
		expect(ack).toHaveBeenCalledTimes(1);
		expect(retry).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();

		// Authorized user attaching after terminal state replays stored SSE run + cancelled + result events cleanly.
		const eventsRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${prepared.run.id}/events`,
			{ method: "GET", headers: { Cookie: cookie, Accept: "text/event-stream" } },
			doEnv,
		);
		expect(eventsRes.status).toBe(200);
		expect(eventsRes.headers.get("content-type")).toContain("text/event-stream");
		const events = parseSseBlocks(await eventsRes.text());
		expect(events.some((e) => e.event === "run" && e.data.runId === prepared.run.id)).toBe(true);
		expect(events.some((e) => e.event === "progress" && e.data.phaseStatus === "cancelled")).toBe(true);
		expect(events.some((e) => e.event === "result" && (e.data.status as number) === 409)).toBe(true);

		// Incremental delta replay with `after=1` skips seq 1 cleanly.
		const deltaRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${prepared.run.id}/events?after=1`,
			{ method: "GET", headers: { Cookie: cookie, Accept: "text/event-stream" } },
			doEnv,
		);
		const deltaEvents = parseSseBlocks(await deltaRes.text());
		expect(deltaEvents.some((e) => e.event === "run")).toBe(false);
		expect(deltaEvents.some((e) => e.event === "result")).toBe(true);
	});

	it("survives SSE client disconnect under queue dispatch, throttles overflow non-blockingly, and replays completion on reconnect", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const { cookie, orgId, projectId } = await createUserProject("Queue Disconnect Survival");
		const blocker = await createUserProject("Active Slot Blocker");
		const db = drizzle(env.DB);
		const [blockerProj] = await db.select().from(project).where(eq(project.id, blocker.projectId));

		// Occupy the single concurrent slot (`MAX_CONCURRENT_SHARED_BUILDS: "1"`) with an active running build + lock.
		const blockerPrepared = await prepareOrchestratedGeneration(db, env.STORAGE, {
			orgId: blocker.orgId,
			projectId: blocker.projectId,
			userId: blockerProj.createdBy,
			prompt: "Running build occupying slot 1",
			requestedTemplate: "react-vite-tailwind",
			orgDailyLimit: null,
			projectDailyLimit: null,
			initialStatus: "running",
		});

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				const text = JSON.stringify({
					summary: "Updated simple header",
					upserts: [
						{
							path: "src/App.tsx",
							content:
								'export function App() { return <main className="p-6"><h1>Queue Built</h1></main>; }\nexport default App;\n',
						},
					],
					deletePaths: [],
				});
				const sse = [
					`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 120, output_tokens: 1 } } })}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 90 } })}\n\n`,
					`event: message_stop\ndata: {"type":"message_stop"}\n\n`,
				].join("");
				return new Response(sse, {
					status: 200,
					headers: { "Content-Type": "text/event-stream; charset=utf-8" },
				});
			}),
		);

		const queuedMessages: BuildQueueMessage[] = [];
		const mockQueue = {
			send: vi.fn(async (msg: BuildQueueMessage) => {
				queuedMessages.push(msg);
			}),
			sendBatch: vi.fn(),
		} as unknown as Queue<BuildQueueMessage>;

		const queuedEnv: Env = {
			...env,
			ANTHROPIC_API_KEY: "test-key",
			BACKGROUND_DO_EXECUTION: "true",
			QUEUE_DISPATCH_ENABLED: "true",
			MAX_CONCURRENT_SHARED_BUILDS: "1",
			BUILD_QUEUE: mockQueue,
			ORG_DAILY_AI_TOKENS: "0",
			PROJECT_DAILY_AI_TOKENS: "0",
		};

		const streamRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({
					prompt: "Change the heading to Queue Built",
					templateId: "react-vite-tailwind",
				}),
			},
			queuedEnv,
		);
		expect(streamRes.status).toBe(200);
		expect(queuedMessages).toHaveLength(1);
		const queuedMsg = queuedMessages[0];

		// Simulate client closing the browser tab right after receiving the initial queued event.
		const reader = streamRes.body!.getReader();
		const firstChunk = await reader.read();
		expect(firstChunk.done).toBe(false);
		await reader.cancel();

		// Configure test-only ANTHROPIC_API_KEY & quota env on the DO instance in Miniflare (restored cleanly in finally).
		const runnerStub = env.GENERATION_RUNNER!.get(env.GENERATION_RUNNER!.idFromName(queuedMsg.runId));
		let prevEnv: { key?: unknown; org?: unknown; proj?: unknown } = {};
		await runInDurableObject(runnerStub, (instance) => {
			const mutableEnv = (instance as unknown as { env: Record<string, unknown> }).env;
			prevEnv = {
				key: mutableEnv.ANTHROPIC_API_KEY,
				org: mutableEnv.ORG_DAILY_AI_TOKENS,
				proj: mutableEnv.PROJECT_DAILY_AI_TOKENS,
			};
			mutableEnv.ANTHROPIC_API_KEY = "test-key";
			mutableEnv.ORG_DAILY_AI_TOKENS = "0";
			mutableEnv.PROJECT_DAILY_AI_TOKENS = "0";
		});

		try {
			// While slot 1 is still active, queue consumer retries non-blockingly with delay without starting DO execution.
			const ackBlocked = vi.fn();
			const retryBlocked = vi.fn();
			await handleBuildQueue(
				{
					queue: "hambuilder-build-jobs",
					messages: [
						{
							id: "msg-exec-1",
							timestamp: new Date(),
							attempts: 1,
							body: queuedMsg,
							ack: ackBlocked,
							retry: retryBlocked,
						},
					],
					ackAll: vi.fn(),
					retryAll: vi.fn(),
				} as unknown as MessageBatch<BuildQueueMessage>,
				queuedEnv,
			);
			expect(retryBlocked).toHaveBeenCalledWith({ delaySeconds: 12 });
			expect(ackBlocked).not.toHaveBeenCalled();

			// Free slot 1 by marking blocker completed.
			await db
				.update(generationRun)
				.set({ status: "completed", updatedAt: new Date() })
				.where(eq(generationRun.id, blockerPrepared.run.id));

			// Queue consumer starts the queued run asynchronously in DO (returns/acks without blocking) even with no SSE client attached.
			const ack = vi.fn();
			const retry = vi.fn();
			await handleBuildQueue(
				{
					queue: "hambuilder-build-jobs",
					messages: [
						{
							id: "msg-exec-1",
							timestamp: new Date(),
							attempts: 2,
							body: queuedMsg,
							ack,
							retry,
						},
					],
					ackAll: vi.fn(),
					retryAll: vi.fn(),
				} as unknown as MessageBatch<BuildQueueMessage>,
				queuedEnv,
			);
			expect(ack).toHaveBeenCalledTimes(1);
			expect(retry).not.toHaveBeenCalled();

			// Reconnecting after refresh streams remaining events or replays terminal completion and saved version.
			const reconnectRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/generations/${queuedMsg.runId}/events`,
				{ method: "GET", headers: { Cookie: cookie, Accept: "text/event-stream" } },
				queuedEnv,
			);
			expect(reconnectRes.status).toBe(200);
			const replayed = parseSseBlocks(await reconnectRes.text());
			const resultEvent = replayed.find((e) => e.event === "result");
			expect(resultEvent).toBeTruthy();
			expect(resultEvent?.data.status).toBe(201);
		} finally {
			await runInDurableObject(runnerStub, (instance) => {
				const mutableEnv = (instance as unknown as { env: Record<string, unknown> }).env;
				if (prevEnv.key === undefined) delete mutableEnv.ANTHROPIC_API_KEY;
				else mutableEnv.ANTHROPIC_API_KEY = prevEnv.key;
				if (prevEnv.org === undefined) delete mutableEnv.ORG_DAILY_AI_TOKENS;
				else mutableEnv.ORG_DAILY_AI_TOKENS = prevEnv.org;
				if (prevEnv.proj === undefined) delete mutableEnv.PROJECT_DAILY_AI_TOKENS;
				else mutableEnv.PROJECT_DAILY_AI_TOKENS = prevEnv.proj;
			});
		}

		const versionsRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
			headers: { Cookie: cookie },
		});
		const versions = ((await versionsRes.json()) as { versions: unknown[] }).versions;
		expect(versions).toHaveLength(1);

		// Verify DO-isolated state bypassed shared D1 intermediate file/reservation churn on completion.
		const phaseRows = await db.select().from(generationPhase).where(eq(generationPhase.runId, queuedMsg.runId));
		const fileRows = await db.select().from(generationFile).where(eq(generationFile.runId, queuedMsg.runId));
		const reservationRows = await db
			.select()
			.from(aiBudgetReservation)
			.where(eq(aiBudgetReservation.projectId, projectId));
		const usageRows = await db.select().from(usageRecord).where(eq(usageRecord.projectId, projectId));
		expect(phaseRows).toHaveLength(0);
		expect(fileRows).toHaveLength(0);
		expect(reservationRows).toHaveLength(0);
		expect(usageRows.length).toBeGreaterThanOrEqual(1);
	});

	it("starts multiple concurrent builds directly in independent DOs without queuing below the shared slot limit", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const projA = await createUserProject("Concurrent App A");
		const projB = await createUserProject("Concurrent App B");
		const queuedMessages: BuildQueueMessage[] = [];
		const mockQueue = {
			send: vi.fn(async (msg: BuildQueueMessage) => {
				queuedMessages.push(msg);
			}),
			sendBatch: vi.fn(),
		} as unknown as Queue<BuildQueueMessage>;

		const concurrentEnv: Env = {
			...env,
			ANTHROPIC_API_KEY: "test-key",
			BACKGROUND_DO_EXECUTION: "true",
			QUEUE_DISPATCH_ENABLED: "true",
			BUILD_QUEUE: mockQueue,
			ORG_DAILY_AI_TOKENS: "0",
			PROJECT_DAILY_AI_TOKENS: "0",
		};

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				const text = JSON.stringify({
					summary: "Simple app",
					upserts: [{ path: "src/App.tsx", content: "export default function App() { return <h1>OK</h1>; }\n" }],
					deletePaths: [],
				});
				const sse = [
					`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 50, output_tokens: 1 } } })}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 30 } })}\n\n`,
					`event: message_stop\ndata: {"type":"message_stop"}\n\n`,
				].join("");
				return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
			}),
		);

		const [resA, resB] = await Promise.all([
			app.request(
				`${API_ORIGIN}/api/projects/${projA.projectId}/generate/stream`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: projA.cookie },
					body: JSON.stringify({ prompt: "Simple heading A", templateId: "react-vite-tailwind" }),
				},
				concurrentEnv,
			),
			app.request(
				`${API_ORIGIN}/api/projects/${projB.projectId}/generate/stream`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: projB.cookie },
					body: JSON.stringify({ prompt: "Simple heading B", templateId: "react-vite-tailwind" }),
				},
				concurrentEnv,
			),
		]);
		expect(resA.status).toBe(200);
		expect(resB.status).toBe(200);
		expect(queuedMessages).toHaveLength(0);
		await Promise.all([resA.body?.cancel(), resB.body?.cancel()]);
	});

	it("flushes DO phase and file checkpoints to D1 only when stopping incomplete", async () => {
		const { orgId, projectId } = await createUserProject("DO Incomplete Flush");
		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const prepared = await prepareOrchestratedGeneration(db, env.STORAGE, {
			orgId,
			projectId,
			userId: projRow.createdBy,
			prompt: "Complex app checkpoint flush test",
			requestedTemplate: "react-vite-tailwind",
			orgDailyLimit: null,
			projectDailyLimit: null,
		});

		const stub = env.GENERATION_RUNNER!.get(env.GENERATION_RUNNER!.idFromName(prepared.run.id));
		await runInDurableObject(stub, async (_instance, state) => {
			const store = createDoRunStore(state.storage.sql, db, env.STORAGE, {
				run: prepared.run,
				fencingToken: 1,
				orgDailyLimit: null,
				projectDailyLimit: null,
				isCancelled: () => false,
			});
			await store.savePhase({
				phaseKey: "requirements",
				phaseOrder: 1,
				status: "completed",
				artifact: { appTitle: "Flush App" },
			});
			await store.saveFile({
				path: "src/App.tsx",
				wave: 1,
				action: "create",
				content: "export default function App() { return null; }\n",
			});
			const res = await store.reserveCallBudget({ reserveInputTokens: 200, reserveOutputTokens: 100 });
			await store.settleCallBudget(res, {
				inputTokens: 150,
				outputTokens: 80,
				usageSource: "provider",
				label: "req",
			});

			// Before flush, shared D1 has zero intermediate rows.
			expect(await db.select().from(generationPhase).where(eq(generationPhase.runId, prepared.run.id))).toHaveLength(0);
			expect(await db.select().from(generationFile).where(eq(generationFile.runId, prepared.run.id))).toHaveLength(0);

			// Incomplete flush promotes DO checkpoints into D1 so resume continues cleanly.
			await store.flushToD1("incomplete");
		});

		expect(await db.select().from(generationPhase).where(eq(generationPhase.runId, prepared.run.id))).toHaveLength(1);
		expect(await db.select().from(generationFile).where(eq(generationFile.runId, prepared.run.id))).toHaveLength(1);
	});

	it("encrypts user BYOK keys, isolates users, bypasses shared queue & platform daily limits, and enforces key CRUD", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const encKey = btoa("0123456789abcdef0123456789abcdef");
		const { cookie, orgId, projectId } = await createUserProject("BYOK App");
		const userB = await createUserProject("Non-BYOK User");
		const byokEnv: Env = {
			...env,
			SECRETS_ENCRYPTION_KEY: encKey,
			// Intentionally omit platform ANTHROPIC_API_KEY and enable BUILD_QUEUE + strict daily cap to prove BYOK bypasses both.
			ANTHROPIC_API_KEY: undefined,
			BACKGROUND_DO_EXECUTION: "false",
			QUEUE_DISPATCH_ENABLED: "true",
			ORG_DAILY_AI_TOKENS: "100",
			PROJECT_DAILY_AI_TOKENS: "100",
		};

		// Reject invalid format.
		const badRes = await app.request(
			`${API_ORIGIN}/api/ai/byok`,
			{
				method: "PUT",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ apiKey: "invalid-not-anthropic" }),
			},
			byokEnv,
		);
		expect(badRes.status).toBe(400);

		const userSecretKey = "sk-ant-api03-testbyoksecretkey9876";
		const saveRes = await app.request(
			`${API_ORIGIN}/api/ai/byok`,
			{
				method: "PUT",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ apiKey: userSecretKey, enabled: true }),
			},
			byokEnv,
		);
		expect(saveRes.status).toBe(200);
		const savedStatus = (await saveRes.json()) as {
			configured: boolean;
			enabled: boolean;
			maskedHint: string | null;
		};
		expect(savedStatus.configured).toBe(true);
		expect(savedStatus.enabled).toBe(true);
		expect(savedStatus.maskedHint).toBe("sk-ant-...9876");
		expect(JSON.stringify(savedStatus)).not.toContain(userSecretKey);

		// Raw key must not appear in D1 plaintext.
		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const [storedRow] = await db.select().from(userAiKey).where(eq(userAiKey.userId, projRow.createdBy));
		expect(storedRow.ciphertext).not.toContain(userSecretKey);

		// User B cannot see or use User A's key.
		const bStatus = await app.request(`${API_ORIGIN}/api/ai/byok`, { headers: { Cookie: userB.cookie } }, byokEnv);
		expect(((await bStatus.json()) as { configured: boolean }).configured).toBe(false);
		const bGen = await app.request(
			`${API_ORIGIN}/api/projects/${userB.projectId}/generate`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: userB.cookie },
				body: JSON.stringify({ prompt: "Should fail without platform or user B key" }),
			},
			byokEnv,
		);
		expect(bGen.status).toBe(503);

		// Exceed platform org/project daily caps heavily; User A's BYOK still runs without 429 and sends User A's key.
		await db.insert(usageRecord).values({
			id: `platform-cap-${crypto.randomUUID()}`,
			organizationId: orgId,
			projectId,
			userId: projRow.createdBy,
			kind: "ai_tokens",
			quantity: 999_999,
			metadataJson: "{}",
			createdAt: new Date(),
		});

		const seenHeaders: Array<string | null> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const h = new Headers(init?.headers);
				seenHeaders.push(h.get("x-api-key"));
				const text = JSON.stringify({
					summary: "BYOK updated header",
					upserts: [
						{
							path: "src/App.tsx",
							content: 'export function App() { return <main><h1>BYOK Built</h1></main>; }\nexport default App;\n',
						},
					],
					deletePaths: [],
				});
				const sse = [
					`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } })}\n\n`,
					`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text } })}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 60 } })}\n\n`,
					`event: message_stop\ndata: {"type":"message_stop"}\n\n`,
				].join("");
				return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
			}),
		);

		const aGen = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: "Update header to BYOK Built", templateId: "react-vite-tailwind" }),
			},
			byokEnv,
		);
		expect(aGen.status).toBe(201);
		expect(seenHeaders).toContain(userSecretKey);

		// Also verify DO + BUILD_QUEUE bypasses queue for BYOK builds.
		const queueSendSpy = vi.fn();
		const aStream = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: "Second change using BYOK", templateId: "react-vite-tailwind" }),
			},
			{
				...byokEnv,
				BACKGROUND_DO_EXECUTION: "true",
				BUILD_QUEUE: { send: queueSendSpy, sendBatch: vi.fn() } as unknown as Queue<BuildQueueMessage>,
			},
		);
		expect(aStream.status).toBe(200);
		expect(queueSendSpy).not.toHaveBeenCalled();

		// Toggle off & delete.
		const toggleOff = await app.request(
			`${API_ORIGIN}/api/ai/byok`,
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ enabled: false }),
			},
			byokEnv,
		);
		expect(((await toggleOff.json()) as { enabled: boolean }).enabled).toBe(false);

		const delRes = await app.request(
			`${API_ORIGIN}/api/ai/byok`,
			{ method: "DELETE", headers: { Origin: APP_ORIGIN, Cookie: cookie } },
			byokEnv,
		);
		expect(((await delRes.json()) as { configured: boolean }).configured).toBe(false);
		expect(await db.select().from(userAiKey).where(and(eq(userAiKey.userId, projRow.createdBy)))).toHaveLength(0);
	});
});
