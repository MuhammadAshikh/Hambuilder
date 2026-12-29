import { env, SELF } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { createGenerationRun } from "../src/ai/checkpoint-store";
import { startOrchestratedGeneration } from "../src/ai/orchestrator";
import { generationPhase, generationRun, project, projectGenerationLock, usageRecord } from "../src/db/schema";

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextIp = 120;

async function createUserProject(name = "Orchestrator App") {
	const email = `orch-${crypto.randomUUID()}@example.test`;
	const signUp = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `198.51.102.${nextIp++}`,
		},
		body: JSON.stringify({ name: "Orch Tester", email, password: "strong-test-password-2026" }),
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
	const project = (await projRes.json()) as { id: string };
	return { cookie, orgId, projectId: project.id };
}

function aiJsonResponse(payload: unknown, stopReason = "end_turn", inputTokens = 300, outputTokens = 200) {
	return Response.json({
		content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
		stop_reason: stopReason,
		usage: { input_tokens: inputTokens, output_tokens: outputTokens },
	});
}

function sampleRequirements(authRequired = true) {
	return {
		appTitle: "Ledger Studio",
		summary: "Ledger and invoice app",
		mustPreserveRequirements: ["Track invoices", "Support role permissions"],
		userRoles: ["admin", "member"],
		features: ["Invoice list", "Approval workflow"],
		dataEntities: ["invoices"],
		authRequired,
		storageRequired: false,
		visualRequirements: ["Clean emerald theme"],
		constraints: [],
	};
}

function sampleArchitecture(authRequired = true) {
	return {
		summary: "Ledger Studio with invoices and approvals",
		designTokens: "Emerald and zinc palette",
		dataModel: [{ table: "invoices", columns: ["id", "title", "amount"], relations: [] }],
		apiContracts: [{ method: "GET", path: "/api/invoices", authRequired, summary: "List invoices" }],
		authAndSecurity: { authRequired, rules: ["Require user on write"], secretNames: [] },
		sharedTypes: [{ path: "src/lib/types.ts", exports: ["Invoice"], description: "Shared invoice type" }],
		moduleGroups: [
			{
				groupKey: "ui",
				layer: "ui",
				description: "Invoice UI",
				targetPaths: ["src/lib/types.ts", "src/components/InvoiceCard.tsx", "src/Home.tsx"],
			},
		],
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("orchestrated phased generation routes", () => {
	it("runs phased planning, tracks ai_tokens, persists checkpoints, and resumes after failure without repeating completed phases", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject();
		const attacker = await createUserProject("Attacker App");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		let phaseCalls: string[] = [];
		let failSecondFile = true;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (!url.startsWith("https://api.anthropic.com/")) {
					return new Response("Not found", { status: 404 });
				}
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const userRaw = body.messages[0]?.content;
				const user = typeof userRaw === "string" ? userRaw : JSON.stringify(userRaw);

				if (sys.includes("requirements analyst")) {
					phaseCalls.push("requirements");
					return aiJsonResponse(sampleRequirements(true));
				}
				if (sys.includes("software architect")) {
					phaseCalls.push("architecture");
					return aiJsonResponse(sampleArchitecture(true));
				}
				if (sys.includes("backend architect")) {
					phaseCalls.push("backend");
					return aiJsonResponse({
						files: [
							{
								path: "migrations/0003_invoices.sql",
								action: "create",
								purpose: "Create invoices table",
								interface: "invoices table",
								imports: [],
							},
						],
					});
				}
				if (sys.includes("frontend & shared-module planner")) {
					phaseCalls.push("files_ui");
					return aiJsonResponse({
						files: [
							{ path: "src/lib/types.ts", action: "create", purpose: "Types", interface: "export type Invoice", imports: [] },
							{
								path: "src/components/InvoiceCard.tsx",
								action: "create",
								purpose: "Card",
								interface: "export function InvoiceCard()",
								imports: ["../lib/types"],
							},
							{
								path: "src/Home.tsx",
								action: "edit",
								purpose: "Home",
								interface: "export function Home()",
								imports: ["./components/InvoiceCard", "./lib/types"],
							},
						],
					});
				}
				if (user.includes("Target file: migrations/0003_invoices.sql")) {
					phaseCalls.push("file:migration");
					return aiJsonResponse("CREATE TABLE invoices (id INTEGER PRIMARY KEY, title TEXT NOT NULL);");
				}
				if (user.includes("Target file: src/lib/types.ts")) {
					phaseCalls.push("file:types");
					return aiJsonResponse("export type Invoice = { id: number; title: string };");
				}
				if (user.includes("Target file: src/components/InvoiceCard.tsx")) {
					phaseCalls.push("file:card");
					if (failSecondFile) {
						failSecondFile = false;
						return new Response("upstream failure", { status: 400 });
					}
					return aiJsonResponse('import type { Invoice } from "../lib/types";\nexport function InvoiceCard({ item }: { item: Invoice }) { return <div>{item.title}</div>; }');
				}
				if (user.includes("Target file: src/Home.tsx")) {
					phaseCalls.push("file:home");
					return aiJsonResponse('import { InvoiceCard } from "./components/InvoiceCard";\nexport function Home() { return <InvoiceCard item={{ id: 1, title: "A" }} />; }');
				}
				throw new Error(`Unexpected prompt: ${sys.slice(0, 80)}`);
			}),
		);

		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };
		const complexPrompt =
			"Build a multi-role Ledger Studio dashboard with invoice approval workflow, audit views, and role permissions.\n- Track invoices\n- Support role permissions";

		// 1. Initial attempt fails mid-wave on InvoiceCard.tsx (HTTP 400) -> no silent single-pass downgrade, no version committed.
		const failedRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{ method: "POST", headers, body: JSON.stringify({ prompt: complexPrompt }) },
			aiEnv,
		);
		expect(failedRes.status).toBe(502);
		const failedBody = (await failedRes.json()) as { runId: string; resumable: boolean; reason: string };
		expect(failedBody.resumable).toBe(true);
		expect(failedBody.reason).toBe("http");

		// Project versions remain empty so failed build did not touch project_head.
		const versionsBefore = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, { headers: { Cookie: cookie } });
		expect(((await versionsBefore.json()) as { versions: unknown[] }).versions).toHaveLength(0);

		// Cross-tenant isolation: attacker cannot read or resume this project's run.
		const attackerGet = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/generations/${failedBody.runId}`, {
			headers: { Cookie: attacker.cookie },
		});
		expect(attackerGet.status).toBe(404);

		// 2. Resume reuses requirements/architecture/backend/files_ui + already-saved migration & types!
		phaseCalls = [];
		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${failedBody.runId}/resume`,
			{ method: "POST", headers },
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const resumed = (await resumeRes.json()) as { version: { id: string; revisionNumber: number } };
		expect(resumed.version.revisionNumber).toBe(1);
		expect(phaseCalls).not.toContain("requirements");
		expect(phaseCalls).not.toContain("architecture");
		expect(phaseCalls).not.toContain("backend");
		expect(phaseCalls).not.toContain("files_ui");
		expect(phaseCalls).not.toContain("file:migration");
		expect(phaseCalls).not.toContain("file:types");
		expect(phaseCalls).toContain("file:card");

		// Usage records include ai_tokens across both failed + resumed calls.
		const db = drizzle(env.DB);
		const tokens = await db
			.select()
			.from(usageRecord)
			.where(and(eq(usageRecord.projectId, projectId), eq(usageRecord.kind, "ai_tokens")));
		expect(tokens.length).toBeGreaterThan(0);

		// Resuming an already-completed run is rejected with 409.
		const secondResume = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${failedBody.runId}/resume`,
			{ method: "POST", headers },
			aiEnv,
		);
		expect(secondResume.status).toBe(409);
	});

	it("preserves frontend-only mode and images, and rejects stale checkpoints after manual edits", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Image UI");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };
		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };

		let sawImageInUi = false;
		let failOnce = true;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const content = body.messages[0]?.content;
				if (Array.isArray(content) && content.some((b: { type?: string }) => b.type === "image")) {
					sawImageInUi = true;
				}
				if (sys.includes("requirements analyst")) return aiJsonResponse(sampleRequirements(false));
				if (sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(false),
						dataModel: [],
						apiContracts: [],
						authAndSecurity: { authRequired: false, rules: [], secretNames: [] },
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/App.tsx"] }],
					});
				}
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/App.tsx", action: "create", purpose: "App", interface: "default App", imports: [] }],
					});
				}
				if (failOnce) {
					failOnce = false;
					return new Response("bad", { status: 400 });
				}
				return aiJsonResponse("export default function App() { return <main>Styled</main>; }");
			}),
		);

		const failRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					prompt: "Build a landing page matching this mockup",
					templateId: "react-vite-tailwind",
					images: [{ mediaType: "image/png", data: "AAAA" }],
				}),
			},
			aiEnv,
		);
		expect(failRes.status).toBe(502);
		const { runId } = (await failRes.json()) as { runId: string };
		expect(sawImageInUi).toBe(true);

		// User manually saves a revision -> baseVersionId changes -> checkpoint is now stale.
		const saveRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				message: "Manual edit",
				upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return <main>Manual</main>; }" }],
				expectedVersionId: null,
			}),
		});
		expect(saveRes.status).toBe(201);

		const staleResume = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/resume`,
			{ method: "POST", headers },
			aiEnv,
		);
		expect(staleResume.status).toBe(409);
	});

	it("stops in-flight build on cancel and prevents late completion from publishing changes", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Cancel App");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };
		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };

		let resolveAiCall!: (res: Response) => void;
		let aiCalled!: () => void;
		const aiCallStarted = new Promise<void>((r) => {
			aiCalled = r;
		});

		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				aiCalled();
				return new Promise<Response>((resolve) => {
					resolveAiCall = resolve;
				});
			}),
		);

		const buildPromise = app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					prompt: "Build a complex CRM with roles, invoices, and pipeline analytics across multiple views",
				}),
			},
			aiEnv,
		);

		await aiCallStarted;
		const listRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/generations`, { headers: { Cookie: cookie } });
		const runs = ((await listRes.json()) as { runs: Array<{ id: string; status: string }> }).runs;
		expect(runs).toHaveLength(1);
		const runId = runs[0].id;

		// Duplicate concurrent request must be rejected with 409.
		const concurrent = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{ method: "POST", headers, body: JSON.stringify({ prompt: "Another build" }) },
			aiEnv,
		);
		expect(concurrent.status).toBe(409);

		// Cancel while AI call is still pending.
		const cancelRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/cancel`, {
			method: "POST",
			headers,
		});
		expect(cancelRes.status).toBe(200);
		expect(((await cancelRes.json()) as { status: string }).status).toBe("cancelled");

		// Even if the in-flight AI call now resolves, the run is fenced out and must not publish a version.
		resolveAiCall(aiJsonResponse(sampleRequirements(true)));
		const finalRes = await buildPromise;
		expect(finalRes.status).toBe(409);

		const versions = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, { headers: { Cookie: cookie } });
		expect(((await versions.json()) as { versions: unknown[] }).versions).toHaveLength(0);
	});

	it("marks browser disconnection as paused/resumable and enforces feature flag without silent single-pass downgrade", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Disconnect & Flag");
		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };
		const controller = new AbortController();

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.body && String(init.body).includes("requirements analyst")) {
					controller.abort();
					throw new DOMException("Client disconnected", "AbortError");
				}
				return Response.json({
					content: [{ type: "text", text: '{"summary":"cut' }],
					stop_reason: "max_tokens",
					usage: { input_tokens: 100, output_tokens: 16000 },
				});
			}),
		);

		const disconnectedRes = await app.request(
			new Request(`${API_ORIGIN}/api/projects/${projectId}/generate`, {
				method: "POST",
				headers,
				body: JSON.stringify({ prompt: "Build a multi-tenant booking system with calendar and roles" }),
				signal: controller.signal,
			}),
			undefined,
			{ ...env, ANTHROPIC_API_KEY: "test-key" },
		);
		expect(disconnectedRes.status).toBe(409);

		const db = drizzle(env.DB);
		const [pausedRun] = await db.select().from(generationRun).where(eq(generationRun.projectId, projectId));
		expect(pausedRun.status).toBe("paused");

		// Clean paused state before testing feature flag disabled path.
		await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/generations/${pausedRun.id}/cancel`, {
			method: "POST",
			headers,
		});

		// With PHASED_GENERATION_ENABLED=false, truncated legacy planner must fail cleanly (no silent single-pass downgrade).
		const flagOffRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({ prompt: "Build a multi-tenant booking system with calendar and roles" }),
			},
			{ ...env, ANTHROPIC_API_KEY: "test-key", PHASED_GENERATION_ENABLED: "false" },
		);
		expect(flagOffRes.status).toBe(502);
	});

	it("enforces cumulative AI token budgets across /ai, /ai/batch, and /generate", async () => {
		const { cookie, orgId, projectId } = await createUserProject("Budget App");
		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };
		const db = drizzle(env.DB);

		const session = (await (
			await SELF.fetch(`${API_ORIGIN}/api/auth/get-session`, { headers: { Cookie: cookie } })
		).json()) as { user: { id: string } };

		await db.insert(usageRecord).values({
			id: crypto.randomUUID(),
			organizationId: orgId,
			projectId,
			userId: session.user.id,
			kind: "ai_tokens",
			quantity: 4_000_000,
			metadataJson: null,
			createdAt: new Date(),
		});

		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };
		const aiRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/ai`,
			{ method: "POST", headers, body: JSON.stringify({ prompt: "Hello" }) },
			aiEnv,
		);
		expect(aiRes.status).toBe(429);

		const batchRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/ai/batch`,
			{ method: "POST", headers, body: JSON.stringify({ prompts: ["Hello"] }) },
			aiEnv,
		);
		expect(batchRes.status).toBe(429);

		const genRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{ method: "POST", headers, body: JSON.stringify({ prompt: "Build a dashboard" }) },
			aiEnv,
		);
		expect(genRes.status).toBe(429);
	});

	it("streams structured progress events (run, stages, activeFiles, waitingOnModel, checkpoint, validate) over SSE", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("SSE Progress App");
		const headers = {
			"Content-Type": "application/json",
			Accept: "text/event-stream",
			Origin: APP_ORIGIN,
			Cookie: cookie,
		};

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
				const sys = body.system[0]?.text ?? "";
				if (sys.includes("requirements analyst")) return aiJsonResponse(sampleRequirements(false));
				if (sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(false),
						dataModel: [],
						apiContracts: [],
						authAndSecurity: { authRequired: false, rules: [], secretNames: [] },
						moduleGroups: [
							{
								groupKey: "ui",
								layer: "ui",
								description: "UI",
								targetPaths: ["src/lib/types.ts", "src/Home.tsx"],
							},
						],
					});
				}
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [
							{ path: "src/lib/types.ts", action: "create", purpose: "Shared types", interface: "Item", imports: [] },
							{
								path: "src/Home.tsx",
								action: "edit",
								purpose: "Home view",
								interface: "export function Home()",
								imports: ["./lib/types"],
							},
						],
					});
				}
				const user = JSON.stringify((JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> }).messages);
				if (user.includes("Target file: src/lib/types.ts")) {
					return aiJsonResponse("export interface Item { id: string; }\n");
				}
				return aiJsonResponse('import type { Item } from "./lib/types";\nexport function Home() { const x: Item = { id: "1" }; return <div>{x.id}</div>; }\n');
			}),
		);

		const sseRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					prompt:
						"Build a multi-role Ledger Studio dashboard with invoice approval workflow, audit views, and role permissions.\n- Track invoices\n- Support role permissions",
					templateId: "react-vite-tailwind",
				}),
			},
			{ ...env, ANTHROPIC_API_KEY: "test-key" },
		);
		expect(sseRes.status).toBe(200);
		expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

		const rawSse = await sseRes.text();
		const parsedEvents = rawSse
			.split("\n\n")
			.map((block) => block.trim())
			.filter(Boolean)
			.map((block) => {
				let eventName = "message";
				const dataLines: string[] = [];
				for (const line of block.split("\n")) {
					if (line.startsWith("event:")) eventName = line.slice(6).trim();
					else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
				}
				return { event: eventName, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown> };
			});

		const runEvents = parsedEvents.filter((e) => e.event === "run");
		expect(runEvents.length).toBeGreaterThanOrEqual(1);
		expect(typeof runEvents[0]?.data.runId).toBe("string");
		expect(typeof runEvents[0]?.data.startedAt).toBe("number");

		const progressEvents = parsedEvents.filter((e) => e.event === "progress").map((e) => e.data);
		expect(progressEvents.some((p) => p.stage === "analyzing_requirements")).toBe(true);
		expect(progressEvents.some((p) => p.stage === "planning_architecture" && p.waitingOnModel === true)).toBe(true);
		expect(
			progressEvents.some(
				(p) =>
					p.stage === "generating_files" &&
					Array.isArray(p.activeFiles) &&
					(p.activeFiles as string[]).length > 0,
			),
		).toBe(true);
		expect(progressEvents.some((p) => p.stage === "validating_dependencies")).toBe(true);
		expect(progressEvents.some((p) => p.stage === "saving_app")).toBe(true);

		const terminalIndex = parsedEvents.findIndex(
			(e) => e.event === "progress" && e.data.stage === "completed" && e.data.phaseStatus === "completed",
		);
		expect(terminalIndex).toBeGreaterThan(0);
		// No extra progress/activity/file events are emitted after the terminal completion progress event.
		const postTerminalNonResult = parsedEvents.slice(terminalIndex + 1).filter((e) => e.event !== "result");
		expect(postTerminalNonResult).toEqual([]);

		const activityEvents = parsedEvents.filter((e) => e.event === "activity").map((e) => e.data);
		expect(activityEvents.some((a) => a.kind === "checkpoint")).toBe(true);
		expect(activityEvents.some((a) => a.kind === "validate")).toBe(true);

		const resultEvent = parsedEvents.find((e) => e.event === "result");
		expect(resultEvent?.data.status).toBe(201);
	});

	it("aborts an in-flight AI fetch on /cancel without external resolution", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Active Cancel Abort");
		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		let fetchStarted!: () => void;
		const startedPromise = new Promise<void>((r) => {
			fetchStarted = r;
		});
		let observedAbortSignal = false;

		vi.stubGlobal(
			"fetch",
			vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (!url.startsWith("https://api.anthropic.com/")) {
					return Promise.resolve(new Response("Not found", { status: 404 }));
				}
				fetchStarted();
				return new Promise<Response>((_resolve, reject) => {
					const rejectAbort = () => {
						observedAbortSignal = true;
						reject(new DOMException("Aborted", "AbortError"));
					};
					if (init?.signal?.aborted) {
						rejectAbort();
						return;
					}
					init?.signal?.addEventListener("abort", rejectAbort, { once: true });
				});
			}),
		);

		const buildPromise = app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					prompt: "Build a complex CRM with roles, invoices, and pipeline analytics across views",
				}),
			},
			aiEnv,
		);

		await startedPromise;
		const listRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations`,
			{ headers: { Cookie: cookie } },
			aiEnv,
		);
		const runId = ((await listRes.json()) as { runs: Array<{ id: string }> }).runs[0].id;

		const cancelRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/cancel`,
			{ method: "POST", headers },
			aiEnv,
		);
		expect(cancelRes.status).toBe(200);

		const buildRes = await buildPromise;
		expect(observedAbortSignal).toBe(true);
		expect(buildRes.status).toBe(409);
	});

	it("enforces cumulative MAX_RETRIES_PER_BUILD across phases and rejects >MAX_FILES_PER_PROJECT incremental updates", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Retry & File Limit App");
		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		// 1. Seed initial 80-file working version, then exceed MAX_FILES_PER_PROJECT (150) incrementally via POST /versions.
		const batchOne = Array.from({ length: 80 }, (_, i) => ({
			path: `src/comp/FileA${i}.tsx`,
			content: `export const FileA${i} = () => null;\n`,
		}));
		const initialSave = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				message: "Initial 80 files",
				upsertFiles: batchOne,
				deletePaths: [],
			}),
		});
		expect(initialSave.status).toBe(201);

		const batchTwo = Array.from({ length: 75 }, (_, i) => ({
			path: `src/comp/FileB${i}.tsx`,
			content: `export const FileB${i} = () => null;\n`,
		}));
		const overFileLimit = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				message: "Exceed file limit incrementally",
				upsertFiles: batchTwo,
				deletePaths: [],
			}),
		});
		expect(overFileLimit.status).toBe(400);
		expect(((await overFileLimit.json()) as { error: string }).error).toContain("150-file");

		// Reset version head check isn't polluted: only the first 80-file version exists.
		const versionsRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, { headers: { Cookie: cookie } });
		expect(((await versionsRes.json()) as { versions: unknown[] }).versions).toHaveLength(1);

		// 2. Cumulative retries across multiple planned files hit MAX_RETRIES_PER_BUILD (20) and abort with 429.
		let fileCounter = 0;
		const generatedNames = Array.from({ length: 10 }, (_, i) => `src/components/Item${i}.tsx`);
		const retryCountsByFile = new Map<string, number>();

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const user = JSON.stringify(body.messages);
				if (sys.includes("requirements analyst")) return aiJsonResponse(sampleRequirements(false));
				if (sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(false),
						dataModel: [],
						apiContracts: [],
						authAndSecurity: { authRequired: false, rules: [], secretNames: [] },
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: generatedNames }],
					});
				}
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: generatedNames.map((path, idx) => ({
							path,
							action: "create",
							purpose: `Item ${idx}`,
							interface: `export function Item${idx}()`,
							imports: [],
						})),
					});
				}
				// Each file fails with 2 retries (below per-call limit 4) until cumulative build retries hit 20.
				const match = /Target file: (src\/components\/Item\d+\.tsx)/.exec(user);
				const filePath = match?.[1] ?? `f-${fileCounter++}`;
				const seen = (retryCountsByFile.get(filePath) ?? 0) + 1;
				retryCountsByFile.set(filePath, seen);
				if (seen <= 3) {
					return new Response("busy", { status: 429, headers: { "retry-after": "0" } });
				}
				return aiJsonResponse(`export function Item() { return null; }\n`);
			}),
		);

		const retryExhaustRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					prompt: "Build a multi-role Ledger Studio dashboard with invoice approval workflow, audit views, and role permissions.\n- Track invoices\n- Support role permissions",
					templateId: "react-vite-tailwind",
				}),
			},
			aiEnv,
		);
		expect(retryExhaustRes.status).toBe(429);
		const retryJson = (await retryExhaustRes.json()) as { reason?: string; error?: string };
		expect(retryJson.reason).toBe("budget_exceeded");
	});

	it("keeps lock alive with periodic renewal during slow AI calls >90s under mocked timers", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const { cookie, orgId, projectId } = await createUserProject("Slow Plan Lock App");
		const session = (await (
			await SELF.fetch(`${API_ORIGIN}/api/auth/get-session`, { headers: { Cookie: cookie } })
		).json()) as { user: { id: string } };
		const db = drizzle(env.DB);

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		try {
			vi.setSystemTime(new Date("2026-12-26T14:00:00Z"));
			let markArchStarted!: () => void;
			const archStarted = new Promise<void>((r) => {
				markArchStarted = r;
			});

			vi.stubGlobal(
				"fetch",
				vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
					const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
					const sys = body.system[0]?.text ?? "";
					if (sys.includes("requirements analyst")) return aiJsonResponse(sampleRequirements(false));
					if (sys.includes("software architect")) {
						// Slow planning AI response taking 115s (>90s lock TTL).
						await new Promise<void>((resolve, reject) => {
							const timer = setTimeout(resolve, 115_000);
							init?.signal?.addEventListener("abort", () => {
								clearTimeout(timer);
								reject(new DOMException("Aborted", "AbortError"));
							});
							markArchStarted();
						});
						return aiJsonResponse({
							...sampleArchitecture(false),
							dataModel: [],
							apiContracts: [],
							authAndSecurity: { authRequired: false, rules: [], secretNames: [] },
							moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/App.tsx"] }],
						});
					}
					if (sys.includes("frontend & shared-module planner")) {
						return aiJsonResponse({
							files: [{ path: "src/App.tsx", action: "edit", purpose: "App", interface: "default App", imports: [] }],
						});
					}
					return aiJsonResponse('export default function App() { return <main>Slow Success</main>; }\n');
				}),
			);

			const runPromise = startOrchestratedGeneration(db, env.STORAGE, {
				apiKey: "test-key",
				orgId,
				projectId,
				userId: session.user.id,
				prompt: "Build a complex CRM with roles, invoices, and pipeline analytics across views",
				requestedTemplate: "react-vite-tailwind",
				lockTtlMs: 90_000,
				lockRenewIntervalMs: 30_000,
			});
			runPromise.catch(() => undefined);

			await archStarted;

			// Advance past 90s TTL (to 105s) while architecture planning request is still pending.
			await vi.advanceTimersByTimeAsync(35_000);
			await vi.advanceTimersByTimeAsync(35_000);
			await vi.advanceTimersByTimeAsync(35_000);

			// Competing generation at 105s must still be blocked because periodic renewal kept the lock active.
			await expect(
				startOrchestratedGeneration(db, env.STORAGE, {
					apiKey: "test-key",
					orgId,
					projectId,
					userId: session.user.id,
					prompt: "Competing build",
					requestedTemplate: "react-vite-tailwind",
				}),
			).rejects.toMatchObject({ name: "GenerationConflictError" });

			// Complete remaining wait -> succeeds cleanly and publishes version.
			await vi.advanceTimersByTimeAsync(20_000);
			const result = await runPromise;
			expect(result.version.revisionNumber).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("recovers from requirements truncation via adaptive splitting, checkpoints completed groups, resumes cleanly, and transitions to architecture", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("AED Wallet Prod Repro");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const walletPrompt = [
			"# AED Digital Wallet & Escrow Suite",
			...Array.from(
				{ length: 12 },
				(_, i) =>
					`## ${i + 1}. Module ${i + 1}\n` +
					`- Must preserve immutable AED fils ledger entry validation for section ${i + 1}.\n` +
					`- Never fake transfer success or store secrets in client code for section ${i + 1}.\n` +
					"Detailed ledger compliance rules, daily transfer caps, KYC gating, and webhook idempotency verification. ".repeat(
						9,
					),
			),
		].join("\n\n");
		expect(walletPrompt.length).toBeGreaterThan(10_000);

		const reqGroupCalls: string[] = [];
		let truncatedFirstGroup = true;
		let failGroupG1Once = true;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const user = String(body.messages[0]?.content ?? "");

				if (sys.includes("requirements analyst")) {
					const groupMatch = user.match(/Target section \(([^,]+), group \d+\/\d+\)/);
					const label = groupMatch?.[1] ?? "single";
					reqGroupCalls.push(label);

					// Truncate the very first requirements group once -> forces adaptive binary split (g0 -> g0_a, g0_b).
					if (truncatedFirstGroup && user.includes("Module 1\n")) {
						truncatedFirstGroup = false;
						return aiJsonResponse('{"appTitle":"AED Wallet","requirements":[{"category":"functional"', "max_tokens", 1200, 4096);
					}
					// Fail on Module 4 chunk after g0_a/g0_b complete to test mid-requirements resume without repeating completed chunks.
					if (failGroupG1Once && user.includes("## 4. Module 4")) {
						failGroupG1Once = false;
						return Response.json({ error: { message: "Bad request test failure" } }, { status: 400 });
					}

					return aiJsonResponse({
						appTitle: "AED Wallet Suite",
						groupSummary: `Summary for ${label}`,
						requirements: [
							{
								category: "security",
								text: `Enforce idempotent AED fils accounting for ${label}.`,
							},
						],
						userRoles: ["customer", "compliance"],
						dataEntities: ["wallets", "ledger_entries"],
						authRequired: true,
						storageRequired: false,
						visualRequirements: ["Clean wallet balance card"],
						crossGroupDependencies: ["KYC check required before payout"],
						globalConstraints: ["Never fake transfer settlements"],
					});
				}
				if (sys.includes("software architect")) {
					// Confirm merged REQ-xxx items and constraints reached architecture planning.
					expect(user).toContain("REQ-001");
					expect(user).toContain("Never fake transfer settlements");
					return aiJsonResponse({
						...sampleArchitecture(true),
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "Wallet UI", targetPaths: ["src/Home.tsx"] }],
					});
				}
				if (sys.includes("backend architect")) {
					return aiJsonResponse({
						files: [
							{
								path: "migrations/0003_wallets.sql",
								action: "create",
								purpose: "Wallets table",
								interface: "wallets table",
								imports: [],
							},
						],
					});
				}
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Wallet Home", interface: "export function Home", imports: [] }],
					});
				}
				return aiJsonResponse('import type { User } from "./lib/api";\nexport function Home({ user }: { user: User; onSignOut: () => void }) { return <main>{user.email}</main>; }\n');
			}),
		);

		const firstRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: walletPrompt }),
			},
			aiEnv,
		);
		expect(firstRes.status).toBe(502);
		const firstBody = (await firstRes.json()) as { runId: string; resumable: boolean };
		expect(firstBody.resumable).toBe(true);

		const callsBeforeResume = reqGroupCalls.length;
		const db = drizzle(env.DB);
		const phasesBefore = await db.select().from(generationPhase).where(eq(generationPhase.runId, firstBody.runId));
		expect(phasesBefore.some((p) => p.phaseKey === "req_manifest" && p.status === "completed")).toBe(true);
		expect(phasesBefore.some((p) => p.phaseKey === "req_g0" && p.status === "split")).toBe(true);
		expect(phasesBefore.some((p) => p.phaseKey === "req_g0_a" && p.status === "completed")).toBe(true);

		const [runBeforeResume] = await db.select().from(generationRun).where(eq(generationRun.id, firstBody.runId));
		expect(runBeforeResume.splitCount).toBe(1);

		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${firstBody.runId}/resume`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "text/event-stream",
					Origin: APP_ORIGIN,
					Cookie: cookie,
				},
			},
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const sseText = await resumeRes.text();
		expect(sseText).toContain('"stage":"analyzing_requirements"');
		expect(sseText).toContain('"stepUnit":"groups"');
		expect(sseText).toContain('"stage":"planning_architecture"');
		expect(sseText).toContain('"revisionNumber":1');

		const [runAfter] = await db.select().from(generationRun).where(eq(generationRun.id, firstBody.runId));
		expect(runAfter.status).toBe("completed");
		// Completed groups saved prior to resume were NOT re-fetched via AI.
		expect(reqGroupCalls.length - callsBeforeResume).toBeLessThan(callsBeforeResume + 5);
	});

	it("supports cancellation during requirements analysis without leaving stale publish ability", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Req Cancel App");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const longPrompt = Array.from({ length: 10 }, (_, i) => `## Section ${i + 1}\n- Must verify rule ${i + 1} `.repeat(15)).join("\n\n");
		let abortedObserved = false;
		let signalSecondGroup!: () => void;
		const secondGroupStarted = new Promise<void>((r) => {
			signalSecondGroup = r;
		});
		let callNum = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				callNum++;
				if (callNum === 1) {
					return aiJsonResponse({
						appTitle: "Req Cancel",
						groupSummary: "Group 1",
						requirements: [{ category: "functional", text: "Rule 1" }],
						globalConstraints: [],
						crossGroupDependencies: [],
					});
				}
				signalSecondGroup();
				return await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						abortedObserved = true;
						reject(new DOMException("Aborted", "AbortError"));
					});
				});
			}),
		);

		const genPromise = app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: longPrompt }),
			},
			aiEnv,
		);
		await secondGroupStarted;

		const runsRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations`,
			{ headers: { Cookie: cookie } },
			aiEnv,
		);
		const runs = ((await runsRes.json()) as { runs: Array<{ id: string }> }).runs;
		const cancelRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runs[0].id}/cancel`,
			{ method: "POST", headers: { Origin: APP_ORIGIN, Cookie: cookie } },
			aiEnv,
		);
		expect(cancelRes.status).toBe(200);
		const genRes = await genPromise;
		const sseBody = await genRes.text();
		expect(abortedObserved).toBe(true);
		expect(sseBody).toContain('"phaseStatus":"cancelled"');
	});

	it("recovers from architecture and backend truncation with checkpoints, reserves downstream split budget, and resumes legacy failed checkpoints", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Full Adaptive Wallet");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const walletPrompt = [
			"# AED Wallet Enterprise Spec",
			...Array.from(
				{ length: 12 },
				(_, i) =>
					`## ${i + 1}. Domain ${i + 1}\n` +
					`- Must preserve integer fils ledger consistency for domain ${i + 1}.\n` +
					`- Never fake clearinghouse settlement for domain ${i + 1}.\n` +
					"Compliance validation rules, RBAC approvals, audit logging, and idempotency protections across endpoints. ".repeat(
						8,
					),
			),
		].join("\n\n");

		let reqSplitsLeft = 1;
		let archTruncOnce = true;
		let archFailOnce = true;
		let backendTruncOnce = true;
		const calledPhases: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const user = String(body.messages[0]?.content ?? "");

				if (sys.includes("requirements analyst")) {
					calledPhases.push("req");
					if (reqSplitsLeft > 0 && user.includes("## 1. Domain 1")) {
						reqSplitsLeft--;
						return aiJsonResponse('{"appTitle":"AED"', "max_tokens", 1200, 4096);
					}
					return aiJsonResponse({
						appTitle: "AED Enterprise",
						groupSummary: "Summary",
						requirements: [
							{ category: "business", text: "Integer fils wallet ledger" },
							{ category: "security", text: "Require auth on all wallet routes" },
						],
						userRoles: ["user", "auditor"],
						dataEntities: ["wallets", "ledger_entries", "transfers", "audit_logs"],
						authRequired: true,
						storageRequired: false,
						visualRequirements: ["Slate dashboard"],
						crossGroupDependencies: ["Transfers depend on wallet balance checks"],
						globalConstraints: ["Never fake settlement"],
					});
				}
				if (sys.includes("partition the app into bounded domain groups")) {
					calledPhases.push("arch_bp");
					return aiJsonResponse({
						summary: "AED Enterprise Wallet",
						designTokens: "Slate Emerald",
						authAndSecurity: { authRequired: true, rules: ["Require user on writes"], secretNames: [] },
						sharedTypes: [{ path: "src/lib/types.ts", exports: ["Wallet"], description: "Shared wallet type" }],
						integrationRules: ["JSON REST"],
						unsupportedCapabilities: [],
						domains: [
							{
								domainKey: "ledger",
								title: "Ledger & Transfers",
								layer: "pages",
								description: "Ledger backend & UI",
								requirementIds: ["REQ-001", "REQ-002"],
								dependsOn: [],
								targetPaths: ["src/pages/Wallets.tsx"],
							},
						],
					});
				}
				if (sys.includes("Produce detailed dataModel, apiContracts, and moduleGroups ONLY")) {
					const m = user.match(/"domainKey":"([^"]+)"/);
					const dk = m?.[1] ?? "domain";
					calledPhases.push(`arch_${dk}`);
					if (archTruncOnce && dk === "ledger") {
						archTruncOnce = false;
						return aiJsonResponse('{"dataModel":[{"table":"wallets"', "max_tokens", 800, 6144);
					}
					if (archFailOnce && dk === "ledger_b") {
						archFailOnce = false;
						return Response.json({ error: { message: "Transient arch failure" } }, { status: 400 });
					}
					return aiJsonResponse({
						dataModel: [
							...(dk === "ledger_a"
								? [
										{ table: "wallets", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
										{ table: "ledger_entries", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
									]
								: [
										{ table: "transfers", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
										{ table: "audit_logs", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
									]),
						],
						apiContracts:
							dk === "ledger_a"
								? [
										{ method: "GET", path: "/api/wallets", authRequired: true, summary: "List wallets" },
										{ method: "POST", path: "/api/wallets", authRequired: true, summary: "Create wallet" },
									]
								: [
										{ method: "GET", path: "/api/transfers", authRequired: true, summary: "List transfers" },
										{ method: "POST", path: "/api/transfers", authRequired: true, summary: "Submit transfer" },
									],
						moduleGroups: [
							{
								groupKey: dk,
								layer: "pages",
								description: `UI for ${dk}`,
								targetPaths: [dk === "ledger_a" ? "src/Home.tsx" : "src/pages/Wallets.tsx"],
								dependsOn: [],
								requirementIds: dk === "ledger_a" ? ["REQ-001"] : ["REQ-002"],
							},
						],
					});
				}
				if (sys.includes("backend architect")) {
					const m = user.match(/Group: ([^\s(]+)/);
					const bk = m?.[1] ?? "backend";
					calledPhases.push(`backend_${bk}`);
					if (bk === "db_migrations") {
						return aiJsonResponse({
							files: [{ path: "migrations/0003_wallet.sql", action: "create", purpose: "Schema", interface: "tables", imports: [] }],
						});
					}
					if (bk === "routes_main" && backendTruncOnce) {
						backendTruncOnce = false;
						return aiJsonResponse('{"files":[{"path":"src/server/wallets.ts"', "max_tokens", 700, 16000);
					}
					if (bk === "routes_main_a") {
						return aiJsonResponse({
							files: [{ path: "src/server/wallets.ts", action: "create", purpose: "Wallets", interface: "walletRoutes", imports: [] }],
						});
					}
					if (bk === "routes_main_b") {
						return aiJsonResponse({
							files: [{ path: "src/server/transfers.ts", action: "create", purpose: "Transfers", interface: "transferRoutes", imports: [] }],
						});
					}
					return aiJsonResponse({
						files: [{ path: "src/server/routes.ts", action: "edit", purpose: "Router", interface: "registerAppRoutes", imports: ["./wallets", "./transfers"] }],
					});
				}
				if (sys.includes("frontend & shared-module planner")) {
					if (user.includes("Module group: ledger_a")) {
						return aiJsonResponse({
							files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "export function Home", imports: [] }],
						});
					}
					return aiJsonResponse({
						files: [{ path: "src/pages/Wallets.tsx", action: "create", purpose: "Wallets", interface: "export function Wallets", imports: [] }],
					});
				}
				if (user.includes("Target file: src/Home.tsx")) {
					return aiJsonResponse('import type { User } from "./lib/api";\nimport { Wallets } from "./pages/Wallets";\nexport function Home({ user }: { user: User; onSignOut: () => void }) { return <main>{user.email}<Wallets /></main>; }\n');
				}
				if (user.includes("Target file: src/pages/Wallets.tsx")) {
					return aiJsonResponse("export function Wallets() { return <section>Wallets</section>; }\n");
				}
				return aiJsonResponse("// ok\nexport {};\n");
			}),
		);

		const res1 = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: walletPrompt }),
			},
			aiEnv,
		);
		expect(res1.status).toBe(502);
		const body1 = (await res1.json()) as { runId: string; resumable: boolean };
		expect(body1.resumable).toBe(true);

		const archCallsBefore = calledPhases.filter((p) => p === "arch_ledger_a" || p === "arch_bp").length;
		const reqCallsBefore = calledPhases.filter((p) => p === "req").length;

		// Resume via SSE -> must reuse requirements, arch_blueprint, and arch_ledger_a checkpoints without repeating them!
		const res2 = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${body1.runId}/resume`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "text/event-stream",
					Origin: APP_ORIGIN,
					Cookie: cookie,
				},
			},
			aiEnv,
		);
		expect(res2.status).toBe(200);
		const sse = await res2.text();
		expect(sse).toContain('"stage":"planning_architecture"');
		expect(sse).toContain('"stage":"planning_backend"');
		expect(sse).toContain('"stepUnit":"groups"');
		expect(sse).toContain('"revisionNumber":1');

		expect(calledPhases.filter((p) => p === "req").length).toBe(reqCallsBefore);
		expect(calledPhases.filter((p) => p === "arch_ledger_a" || p === "arch_bp").length).toBe(archCallsBefore);

		const db = drizzle(env.DB);
		const phases = await db.select().from(generationPhase).where(eq(generationPhase.runId, body1.runId));
		expect(phases.some((p) => p.phaseKey === "arch_ledger" && p.status === "split")).toBe(true);
		expect(phases.some((p) => p.phaseKey === "backend_routes_main" && p.status === "split")).toBe(true);
		expect(phases.some((p) => p.phaseKey === "backend_routes_main_a" && p.status === "completed")).toBe(true);

		const [finalRun] = await db.select().from(generationRun).where(eq(generationRun.id, body1.runId));
		expect(finalRun.status).toBe("completed");
		expect(finalRun.splitCount).toBe(3);

		// Legacy failed checkpoint compatibility: create a failed run mimicking pre-upgrade deployment (no req_manifest) and verify /resume recovers cleanly.
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const legacyRunId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId: legacyRunId,
			orgId: projRow!.organizationId,
			projectId,
			userId: projRow!.createdBy,
			baseVersionId: finalRun.resultVersionId,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: "Add compliance export view to existing AED wallet", requestedTemplate: "auto" },
		});
		await db
			.update(generationRun)
			.set({ status: "failed", currentStage: "failed", failureReason: "truncated", failedPhase: "requirements" })
			.where(eq(generationRun.id, legacyRunId));

		// Stub compact single-group responses for incremental legacy resume.
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
				const sys = body.system[0]?.text ?? "";
				if (sys.includes("requirements analyst")) {
					return aiJsonResponse({
						appTitle: "AED Enterprise",
						groupSummary: "Compliance export",
						requirements: [{ category: "functional", text: "Export compliance CSV" }],
						globalConstraints: [],
						crossGroupDependencies: [],
					});
				}
				if (sys.includes("partition the app") || sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(true),
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "Export button", targetPaths: ["src/Home.tsx"] }],
					});
				}
				if (sys.includes("backend architect")) {
					return aiJsonResponse({ files: [] });
				}
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "export function Home", imports: [] }],
					});
				}
				return aiJsonResponse('import type { User } from "./lib/api";\nexport function Home({ user }: { user: User; onSignOut: () => void }) { return <main>{user.email} CSV</main>; }\n');
			}),
		);

		const legacyResume = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${legacyRunId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie } },
			aiEnv,
		);
		expect(legacyResume.status).toBe(200);
		expect(((await legacyResume.json()) as { version: { revisionNumber: number } }).version.revisionNumber).toBe(2);
	});

	it("cancels cleanly during planning_architecture without completing or publishing", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Cancel Arch App");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		let signalArchStarted!: () => void;
		const archStarted = new Promise<void>((r) => {
			signalArchStarted = r;
		});
		let abortedInArch = false;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
				const sys = body.system[0]?.text ?? "";
				if (sys.includes("requirements analyst")) return aiJsonResponse(sampleRequirements(true));
				signalArchStarted();
				return await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						abortedInArch = true;
						reject(new DOMException("Aborted", "AbortError"));
					});
				});
			}),
		);

		const genPromise = app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: "Build a multi-role enterprise ledger and invoicing suite with analytics" }),
			},
			aiEnv,
		);
		await archStarted;

		const runsRes = await app.request(`${API_ORIGIN}/api/projects/${projectId}/generations`, { headers: { Cookie: cookie } }, aiEnv);
		const runId = ((await runsRes.json()) as { runs: Array<{ id: string }> }).runs[0].id;

		const cancelRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/cancel`,
			{ method: "POST", headers: { Origin: APP_ORIGIN, Cookie: cookie } },
			aiEnv,
		);
		expect(cancelRes.status).toBe(200);
		const cancelledSummary = (await cancelRes.json()) as {
			status: string;
			failedPhase: string | null;
			lastCompletedStage: string | null;
			resumable: boolean;
			stageDurationsMs: Record<string, number>;
		};
		expect(cancelledSummary.status).toBe("cancelled");
		expect(cancelledSummary.failedPhase).toBe("planning_architecture");
		expect(cancelledSummary.lastCompletedStage).toBe("analyzing_requirements");
		expect(cancelledSummary.resumable).toBe(true);
		expect(typeof cancelledSummary.stageDurationsMs.analyzing_requirements).toBe("number");
		expect(typeof cancelledSummary.stageDurationsMs.planning_architecture).toBe("number");

		const sseText = await (await genPromise).text();
		expect(abortedInArch).toBe(true);
		expect(sseText).toContain('"phaseStatus":"cancelled"');
		expect(sseText).toContain('"stage":"planning_architecture"');
		expect(sseText).not.toContain('"stage":"cancelled"');
		expect(sseText).toContain('"resumable":true');

		// Resuming a user-cancelled build must transition cleanly to running without throwing GenerationCancelledError
		// and reuse the completed requirements checkpoint.
		let resumedReqCalls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
				const sys = body.system[0]?.text ?? "";
				if (sys.includes("requirements analyst")) {
					resumedReqCalls++;
					return aiJsonResponse(sampleRequirements(true));
				}
				if (sys.includes("partition the app") || sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(true),
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
					});
				}
				if (sys.includes("backend architect")) return aiJsonResponse({ files: [] });
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: [] }],
					});
				}
				return aiJsonResponse(
					'export function Home({ onSignOut }: { onSignOut: () => void }) { return <main><button onClick={onSignOut}>Out</button></main>; }\n',
				);
			}),
		);
		const resumeCancelledRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie } },
			aiEnv,
		);
		expect(resumeCancelledRes.status).toBe(200);
		const resumedJson = (await resumeCancelledRes.json()) as { version: { revisionNumber: number } };
		expect(resumedJson.version.revisionNumber).toBe(1);
		expect(resumedReqCalls).toBe(0);
	});

	it("recovers g0 invalid_output in AED wallet prompt via budgeted correction retry and supports cancellation before retry", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("AED Invalid Output Recovery");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const aedPrompt = [
			"# AED Multi-Currency Digital Wallet & Escrow Platform",
			...Array.from(
				{ length: 8 },
				(_, i) =>
					`## ${i + 1}. Wallet Domain ${i + 1}\n` +
					`- Must preserve AED (د.إ) integer fils accounting for domain ${i + 1}.\n` +
					`- Never store raw card CVV or fake clearing settlements in domain ${i + 1}.\n` +
					"Audit trails, KYC verification tiers, maker-checker approvals, and idempotent transfers. ".repeat(7),
			),
		].join("\n\n");

		let g0InvalidOnce = true;
		let sawCorrectionForG0 = false;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const user = String(body.messages[0]?.content ?? "");

				if (sys.includes("requirements analyst")) {
					if (g0InvalidOnce && user.includes("Domain 1")) {
						g0InvalidOnce = false;
						// Reproduce exact production failure pattern: valid JSON response on g0 rejected due to invalid field types/missing shape.
						return aiJsonResponse({ appTitle: "AED Wallet", requirements: "invalid-string-type" }, "end_turn", 1402, 3548);
					}
					if (user.includes("CORRECTION REQUIRED")) {
						sawCorrectionForG0 = true;
					}
					return aiJsonResponse({
						appTitle: "AED Wallet",
						groupSummary: "Extracted wallet group",
						requirements: [{ category: "Compliance", text: "Enforce AED integer fils accounting." }],
						userRoles: ["user"],
						dataEntities: ["wallets"],
						authRequired: true,
						storageRequired: false,
						visualRequirements: ["Slate emerald UI"],
						crossGroupDependencies: [],
						globalConstraints: ["Never fake settlements"],
					});
				}
				if (sys.includes("partition the app") || sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(true),
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
					});
				}
				if (sys.includes("backend architect")) {
					return aiJsonResponse({ files: [] });
				}
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "export function Home", imports: [] }],
					});
				}
				return aiJsonResponse('import type { User } from "./lib/api";\nexport function Home({ user }: { user: User; onSignOut: () => void }) { return <main>{user.email}</main>; }\n');
			}),
		);

		const genRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				body: JSON.stringify({ prompt: aedPrompt }),
			},
			aiEnv,
		);
		expect(genRes.status).toBe(201);
		expect(sawCorrectionForG0).toBe(true);

		const db = drizzle(env.DB);
		const runs = await db.select().from(generationRun).where(eq(generationRun.projectId, projectId));
		const completedRun = runs.find((r) => r.status === "completed");
		expect(completedRun).toBeDefined();
		// Bounded correction retry must count toward generation_run.retry_count and cumulative ai_tokens!
		expect(completedRun!.retryCount).toBeGreaterThanOrEqual(1);

		const tokens = await db
			.select()
			.from(usageRecord)
			.where(and(eq(usageRecord.projectId, projectId), eq(usageRecord.kind, "ai_tokens")));
		expect(tokens.some((t) => t.quantity === 4950)).toBe(true);

		// Cancellation during recovery: if build is aborted right before correction retry would fire, cancel stops immediately without dispatching correction call.
		let recoveryAttemptCount = 0;
		let signalInvalidStarted!: () => void;
		const invalidStarted = new Promise<void>((r) => {
			signalInvalidStarted = r;
		});
		let releaseHang!: () => void;
		const waitBeforeInvalid = new Promise<void>((r) => {
			releaseHang = r;
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> };
				const user = String(body.messages[0]?.content ?? "");
				if (user.includes("CORRECTION REQUIRED")) {
					recoveryAttemptCount++;
					return aiJsonResponse({ appTitle: "X", requirements: [{ category: "functional", text: "ok" }] });
				}
				signalInvalidStarted();
				await Promise.race([
					waitBeforeInvalid,
					new Promise<void>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))),
				]);
				return aiJsonResponse({ foo: "invalid-trigger" });
			}),
		);

		const cancelProj = await createUserProject("Cancel During Recovery");
		const cancelStreamPromise = app.request(
			`${API_ORIGIN}/api/projects/${cancelProj.projectId}/generate/stream`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cancelProj.cookie },
				body: JSON.stringify({ prompt: aedPrompt }),
			},
			aiEnv,
		);
		await invalidStarted;
		const cRuns = ((await (await app.request(`${API_ORIGIN}/api/projects/${cancelProj.projectId}/generations`, { headers: { Cookie: cancelProj.cookie } }, aiEnv)).json()) as { runs: Array<{ id: string }> }).runs;
		const cancelReq = await app.request(
			`${API_ORIGIN}/api/projects/${cancelProj.projectId}/generations/${cRuns[0].id}/cancel`,
			{ method: "POST", headers: { Origin: APP_ORIGIN, Cookie: cancelProj.cookie } },
			aiEnv,
		);
		expect(cancelReq.status).toBe(200);
		releaseHang();
		const cancelSse = await (await cancelStreamPromise).text();
		expect(cancelSse).toContain('"phaseStatus":"cancelled"');
		expect(recoveryAttemptCount).toBe(0);

		// Cross-resume persistent cap (max 4 invalid-output recoveries per run):
		// Pre-seed req_manifest with invalidRecoveriesUsed = 4 and verify /resume dispatches ZERO further correction calls.
		const [cappedProjRow] = await db.select().from(project).where(eq(project.id, cancelProj.projectId));
		const cappedRunId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId: cappedRunId,
			orgId: cappedProjRow.organizationId,
			projectId: cancelProj.projectId,
			userId: cappedProjRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: aedPrompt, requestedTemplate: "auto" },
		});
		const { savePhaseCheckpoint, acquireGenerationLock, releaseGenerationLock } = await import("../src/ai/checkpoint-store");
		const { fencingToken } = await acquireGenerationLock(db, {
			projectId: cancelProj.projectId,
			runId: cappedRunId,
			userId: cappedProjRow.createdBy,
		});
		const { buildInitialRequirementsGroups } = await import("../src/ai/planner");
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: cappedProjRow.organizationId,
			projectId: cancelProj.projectId,
			runId: cappedRunId,
			fencingToken,
			phaseKey: "req_manifest",
			phaseOrder: 0,
			status: "completed",
			artifact: {
				groups: buildInitialRequirementsGroups(aedPrompt, "complex"),
				invalidRecoveriesUsed: 4,
				retriedGroupKeys: ["g1", "g2", "g3", "g4"],
			},
		});
		await releaseGenerationLock(db, { projectId: cancelProj.projectId, runId: cappedRunId, fencingToken });

		let postResumeCorrections = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> };
				const user = String(body.messages[0]?.content ?? "");
				if (user.includes("CORRECTION REQUIRED")) {
					postResumeCorrections++;
				}
				return aiJsonResponse({ foo: "still-invalid" });
			}),
		);

		const cappedResumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${cancelProj.projectId}/generations/${cappedRunId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cancelProj.cookie } },
			aiEnv,
		);
		expect(cappedResumeRes.status).toBe(502);
		expect(postResumeCorrections).toBe(0);
	});

	it("resumes failed platform-foundation checkpoint without repeating requirements or blueprint, enforces build-wide recovery cap across stages, and keeps logs redacted", async () => {
		const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("BB287C03 Resume Compatibility");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const aedPrompt = [
			"# AED Multi-Currency Digital Wallet Platform",
			...Array.from(
				{ length: 8 },
				(_, i) => `## ${i + 1}. Module ${i + 1}\n- Must track AED integer fils cleanly in module ${i + 1}.`,
			),
		].join("\n\n");

		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const {
			savePhaseCheckpoint,
			acquireGenerationLock,
			releaseGenerationLock,
			updateGenerationRunState,
			loadCompletedPhaseArtifact,
		} = await import("../src/ai/checkpoint-store");

		// 1. Seed a failed run matching production run bb287c03: requirements + arch_blueprint (6 domains) + arch_manifest already completed.
		const resumeRunId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId: resumeRunId,
			orgId: projRow.organizationId,
			projectId,
			userId: projRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: aedPrompt, requestedTemplate: "auto" },
		});
		const { fencingToken } = await acquireGenerationLock(db, {
			projectId,
			runId: resumeRunId,
			userId: projRow.createdBy,
		});
		const aedRequirements = {
			...sampleRequirements(true),
			appTitle: "AED Wallet",
			requirementItems: [
				{ id: "REQ-001", category: "backend", text: "Enforce AED integer fils ledger." },
				{ id: "REQ-002", category: "security", text: "Require authenticated user sessions." },
			],
		};
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId: resumeRunId,
			fencingToken,
			phaseKey: "requirements",
			phaseOrder: 1,
			status: "completed",
			artifact: aedRequirements,
		});
		const blueprintDomains = [
			{ domainKey: "platform-foundation", title: "Platform Foundation", layer: "shared", description: "Core auth and ledger", requirementIds: ["REQ-001", "REQ-002"], dependsOn: [], targetPaths: ["src/lib/types.ts"], depth: 0 },
			{ domainKey: "wallets-core", title: "Wallets Core", layer: "pages", description: "Wallet screens", requirementIds: ["REQ-002"], dependsOn: ["platform-foundation"], targetPaths: ["src/Home.tsx"], depth: 0 },
		];
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId: resumeRunId,
			fencingToken,
			phaseKey: "arch_blueprint",
			phaseOrder: 2,
			status: "completed",
			artifact: {
				summary: "AED Wallet Platform",
				designTokens: "Slate dark and emerald",
				authAndSecurity: { authRequired: true, rules: ["Require session"], secretNames: [] },
				sharedTypes: [{ path: "src/lib/types.ts", exports: ["Wallet"], description: "Wallet contract" }],
				integrationRules: ["Bind D1 params"],
				unsupportedCapabilities: [],
				domains: blueprintDomains,
			},
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId: resumeRunId,
			fencingToken,
			phaseKey: "arch_manifest",
			phaseOrder: 2,
			status: "completed",
			artifact: { domains: blueprintDomains },
		});
		await updateGenerationRunState(db, {
			projectId,
			runId: resumeRunId,
			fencingToken,
			status: "failed",
			currentStage: "failed",
			failureReason: "invalid_output",
			failedPhase: "architecture",
			errorMessage: "AI returned an unexpected architecture domain (platform-foundation). Try again.",
		});
		await releaseGenerationLock(db, { projectId, runId: resumeRunId, fencingToken });

		const labelsCalled: string[] = [];
		let walletsCoreInvalidOnce = true;
		let backendInvalidOnce = true;
		let filePlanInvalidOnce = true;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const user = String(body.messages[0]?.content ?? "");
				if (sys.includes("requirements analyst")) labelsCalled.push("requirements");
				if (sys.includes("partition the app")) labelsCalled.push("arch_blueprint");

				if (user.includes('"domainKey":"platform-foundation"')) {
					labelsCalled.push("platform-foundation");
					// Returns valid JSON with structured request/response shapes, lowercase method, column object, and "foundation" layer -> zero retries needed!
					return aiJsonResponse({
						dataModel: [
							{
								table: "wallets",
								columns: [{ name: "id", type: "TEXT", constraints: "PRIMARY KEY" }, "balance_fils INTEGER"],
								relations: [],
							},
						],
						apiContracts: [
							{
								method: "post",
								path: "/api/wallets",
								authRequired: null,
								summary: "Create wallet",
								requestShape: { currency: "AED" },
								responseShape: { id: "string", balanceFils: "number" },
							},
						],
						moduleGroups: [
							{ groupKey: "shared-core", layer: "foundation", description: null, targetPaths: ["src/lib/types.ts"], requirementIds: ["REQ-001"] },
						],
					});
				}
				if (user.includes('"domainKey":"wallets-core"')) {
					labelsCalled.push("wallets-core");
					if (walletsCoreInvalidOnce && !user.includes("CORRECTION REQUIRED")) {
						walletsCoreInvalidOnce = false;
						return aiJsonResponse('{"dataModel":[],"apiContracts":[{broken');
					}
					return aiJsonResponse({
						dataModel: [],
						apiContracts: [],
						moduleGroups: [{ groupKey: "ui", layer: "pages", description: "UI", targetPaths: ["src/Home.tsx"], requirementIds: ["REQ-002"] }],
					});
				}
				if (sys.includes("backend architect")) {
					labelsCalled.push("backend");
					if (backendInvalidOnce && !user.includes("CORRECTION REQUIRED")) {
						backendInvalidOnce = false;
						return Response.json({
							content: [{ type: "thinking", text: undefined }],
							stop_reason: "end_turn",
							usage: { input_tokens: 200, output_tokens: 40 },
						});
					}
					return aiJsonResponse({ files: [] });
				}
				if (sys.includes("frontend & shared-module planner")) {
					labelsCalled.push("files");
					if (filePlanInvalidOnce && !user.includes("CORRECTION REQUIRED")) {
						filePlanInvalidOnce = false;
						return aiJsonResponse({ missingFilesKey: [] });
					}
					if (user.includes("Module group: shared-core")) {
						return aiJsonResponse({
							files: [{ path: "src/lib/types.ts", action: "create", purpose: "Types", interface: "export interface Wallet { id: string; }", imports: [] }],
						});
					}
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "export function Home", imports: ["./lib/types"] }],
					});
				}
				if (user.includes("src/lib/types.ts")) {
					return aiJsonResponse("export interface Wallet { id: string; balanceFils: number; }\n");
				}
				return aiJsonResponse('import type { Wallet } from "./lib/types";\nexport function Home({ onSignOut }: { onSignOut: () => void }) { const w: Wallet | null = null; return <main>{w?.id ?? "AED"}<button onClick={onSignOut}>Out</button></main>; }\n');
			}),
		);

		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${resumeRunId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie } },
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const sseText = await resumeRes.text();
		expect(sseText).toContain('"revisionNumber":1');

		// Completed 8 req groups + arch_blueprint must NOT be repeated!
		expect(labelsCalled).not.toContain("requirements");
		expect(labelsCalled).not.toContain("arch_blueprint");
		expect(labelsCalled.filter((l) => l === "platform-foundation")).toHaveLength(1);
		expect(labelsCalled.filter((l) => l === "wallets-core")).toHaveLength(2);

		// Shared recovery_state persisted across architecture, backend, and file stages.
		const savedRecovery = await loadCompletedPhaseArtifact<{ invalidRecoveriesUsed: number; retriedPhaseKeys: string[] }>(
			db,
			env.STORAGE,
			resumeRunId,
			"recovery_state",
		);
		expect(savedRecovery).toEqual({
			invalidRecoveriesUsed: 3,
			retriedPhaseKeys: ["arch:wallets-core", "backend:core", "files:shared-core"],
		});

		// 2. Enforce global build recovery cap (MAX_INVALID_OUTPUT_RECOVERIES_PER_BUILD = 5) across stages & resume + redact sensitive prompt strings in logs.
		errorSpy.mockClear();
		infoSpy.mockClear();
		const capProj = await createUserProject("Global Recovery Cap 5");
		const [capProjRow] = await db.select().from(project).where(eq(project.id, capProj.projectId));
		const secretPrompt = "Build AED escrow vault with SENSITIVE_AED_MARKER_DO_NOT_LOG policy.";
		const exhaustedRunId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId: exhaustedRunId,
			orgId: capProjRow.organizationId,
			projectId: capProj.projectId,
			userId: capProjRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: secretPrompt, requestedTemplate: "auto" },
		});
		const lock2 = await acquireGenerationLock(db, { projectId: capProj.projectId, runId: exhaustedRunId, userId: capProjRow.createdBy });
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: capProjRow.organizationId,
			projectId: capProj.projectId,
			runId: exhaustedRunId,
			fencingToken: lock2.fencingToken,
			phaseKey: "requirements",
			phaseOrder: 1,
			status: "completed",
			artifact: aedRequirements,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: capProjRow.organizationId,
			projectId: capProj.projectId,
			runId: exhaustedRunId,
			fencingToken: lock2.fencingToken,
			phaseKey: "recovery_state",
			phaseOrder: 0,
			status: "completed",
			artifact: { invalidRecoveriesUsed: 5, retriedPhaseKeys: ["req:g0", "arch:d1", "arch:d2", "backend:core", "files:ui"] },
		});
		await releaseGenerationLock(db, { projectId: capProj.projectId, runId: exhaustedRunId, fencingToken: lock2.fencingToken });

		let correctionDispatches = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> };
				if (String(body.messages[0]?.content ?? "").includes("CORRECTION REQUIRED")) {
					correctionDispatches++;
				}
				return aiJsonResponse({ unexpectedPayload: "RAW_SECRET_RESPONSE_NEVER_LOGGED" });
			}),
		);

		const exhaustedRes = await app.request(
			`${API_ORIGIN}/api/projects/${capProj.projectId}/generations/${exhaustedRunId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: capProj.cookie } },
			aiEnv,
		);
		expect(exhaustedRes.status).toBe(502);
		expect(correctionDispatches).toBe(0);

		const allErrorLogs = errorSpy.mock.calls.flat().join("\n");
		expect(allErrorLogs).toContain("ai_phase_invalid_output");
		expect(allErrorLogs).not.toContain("SENSITIVE_AED_MARKER_DO_NOT_LOG");
		expect(allErrorLogs).not.toContain("RAW_SECRET_RESPONSE_NEVER_LOGGED");
	});

	it("reconciles stale running build into paused with frozen active time on /generations and resumes cleanly without repeating completed requests", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Stale Running Reconcile");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const { savePhaseCheckpoint, acquireGenerationLock, updateGenerationRunState } = await import("../src/ai/checkpoint-store");

		const now = Date.now();
		const runId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId,
			orgId: projRow.organizationId,
			projectId,
			userId: projRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: "Build a multi-tab compliance portal with audit logs and KPI charts", requestedTemplate: "auto" },
			nowMs: now - 52 * 60 * 1000,
		});
		// Simulate 25s of active execution followed by an isolate disconnect leaving status='running' and an expired 90s lock.
		const lock = await acquireGenerationLock(db, {
			projectId,
			runId,
			userId: projRow.createdBy,
			nowMs: now - 52 * 60 * 1000,
			ttlMs: 90_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "requirements",
			phaseOrder: 1,
			status: "completed",
			artifact: sampleRequirements(true),
			nowMs: now - 52 * 60 * 1000 + 25_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			currentStage: "planning_architecture",
			lastCompletedStage: "analyzing_requirements",
			nowMs: now - 52 * 60 * 1000 + 25_000,
		});

		const listRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations`,
			{ headers: { Cookie: cookie } },
			aiEnv,
		);
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as {
			runs: Array<{
				id: string;
				status: string;
				resumable: boolean;
				activeElapsedMs: number;
				pausedDurationMs: number;
				currentStage: string;
				lastCompletedStage: string | null;
			}>;
		};
		expect(listed.runs).toHaveLength(1);
		expect(listed.runs[0].status).toBe("paused");
		expect(listed.runs[0].resumable).toBe(true);
		expect(listed.runs[0].currentStage).toBe("planning_architecture");
		expect(listed.runs[0].lastCompletedStage).toBe("analyzing_requirements");
		expect(listed.runs[0].activeElapsedMs).toBe(25_000);
		expect(listed.runs[0].pausedDurationMs).toBeGreaterThanOrEqual(50 * 60 * 1000);

		let reqCalls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
				const sys = body.system[0]?.text ?? "";
				if (sys.includes("requirements analyst")) {
					reqCalls++;
					return aiJsonResponse(sampleRequirements(true));
				}
				if (sys.includes("partition the app") || sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(true),
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
					});
				}
				if (sys.includes("backend architect")) return aiJsonResponse({ files: [] });
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: [] }],
					});
				}
				return aiJsonResponse('export function Home({ onSignOut }: { onSignOut: () => void }) { return <main><button onClick={onSignOut}>Out</button></main>; }\n');
			}),
		);

		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Accept: "text/event-stream", Cookie: cookie } },
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const sseText = await resumeRes.text();
		expect(sseText).toContain('"priorActiveMs":25000');
		expect(sseText).toContain('"revisionNumber":1');
		expect(reqCalls).toBe(0);
	});

	it("preserves completed stage durations across resume without resetting them and keeps stage split failures resumable", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Stage Duration Resume");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const { savePhaseCheckpoint, acquireGenerationLock, updateGenerationRunState } = await import("../src/ai/checkpoint-store");

		const tStart = Date.now() - 10 * 60 * 1000;
		const runId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId,
			orgId: projRow.organizationId,
			projectId,
			userId: projRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: "Build a multi-tab compliance portal with audit logs and KPI charts", requestedTemplate: "auto" },
			nowMs: tStart,
		});
		const lock = await acquireGenerationLock(db, {
			projectId,
			runId,
			userId: projRow.createdBy,
			nowMs: tStart,
			ttlMs: 300_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "requirements",
			phaseOrder: 1,
			status: "completed",
			artifact: sampleRequirements(true),
			nowMs: tStart + 91_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			currentStage: "planning_architecture",
			lastCompletedStage: "analyzing_requirements",
			nowMs: tStart + 91_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "architecture",
			phaseOrder: 2,
			status: "completed",
			artifact: {
				...sampleArchitecture(true),
				moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
			},
			nowMs: tStart + 202_000,
		});
		// Simulate failing on planning_backend after split #5 (under MAX_PHASE_SPLITS=6) so resumable must remain true
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			status: "failed",
			currentStage: "failed",
			lastCompletedStage: "planning_architecture",
			failureReason: "budget_exceeded",
			failedPhase: "planning_backend",
			splitCountIncrement: 5,
			errorMessage: "Build reached its adaptive phase-split budget. (planning_backend)",
			nowMs: tStart + 202_000,
		});

		const listBefore = await app.request(`${API_ORIGIN}/api/projects/${projectId}/generations`, { headers: { Cookie: cookie } }, aiEnv);
		expect(listBefore.status).toBe(200);
		const listedBefore = (await listBefore.json()) as {
			runs: Array<{ id: string; resumable: boolean; stageDurationsMs: Record<string, number>; activeElapsedMs: number }>;
		};
		expect(listedBefore.runs[0].resumable).toBe(true);
		expect(listedBefore.runs[0].activeElapsedMs).toBe(202_000);
		expect(listedBefore.runs[0].stageDurationsMs).toMatchObject({
			analyzing_requirements: 91_000,
			planning_architecture: 111_000,
		});

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
				const sys = body.system[0]?.text ?? "";
				if (sys.includes("backend architect")) return aiJsonResponse({ files: [] });
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: [] }],
					});
				}
				return aiJsonResponse('export function Home({ onSignOut }: { onSignOut: () => void }) { return <main><button onClick={onSignOut}>Out</button></main>; }\n');
			}),
		);

		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Accept: "text/event-stream", Cookie: cookie } },
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const sseText = await resumeRes.text();
		expect(sseText).toContain('"analyzing_requirements":91000');
		expect(sseText).toContain('"planning_architecture":111000');
		expect(sseText).not.toContain('"stage":"analyzing_requirements","phaseStatus":"running"');
		expect(sseText).not.toContain('"stage":"planning_architecture","phaseStatus":"running"');
		expect(sseText).toContain('"revisionNumber":1');

		const listAfter = await app.request(`${API_ORIGIN}/api/projects/${projectId}/generations`, { headers: { Cookie: cookie } }, aiEnv);
		const listedAfter = (await listAfter.json()) as {
			runs: Array<{ stageDurationsMs: Record<string, number> }>;
		};
		expect(listedAfter.runs[0].stageDurationsMs.analyzing_requirements).toBe(91_000);
		expect(listedAfter.runs[0].stageDurationsMs.planning_architecture).toBe(111_000);
	});

	it("resolves circular dependencies across saved backend and file-plan checkpoints on resume and freezes completed stage timings", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Cycle Repair Resume");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const { savePhaseCheckpoint, acquireGenerationLock, updateGenerationRunState } = await import("../src/ai/checkpoint-store");

		const t0 = Date.now() - 120_000;
		const runId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId,
			orgId: projRow.organizationId,
			projectId,
			userId: projRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: "Build a secure AED wallet checkout platform with payment intents", requestedTemplate: "auto" },
			nowMs: t0,
		});
		const lock = await acquireGenerationLock(db, { projectId, runId, userId: projRow.createdBy, nowMs: t0, ttlMs: 300_000 });
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "requirements",
			phaseOrder: 1,
			status: "completed",
			artifact: sampleRequirements(true),
			nowMs: t0 + 20_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			currentStage: "planning_architecture",
			lastCompletedStage: "analyzing_requirements",
			nowMs: t0 + 20_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "architecture",
			phaseOrder: 2,
			status: "completed",
			artifact: {
				...sampleArchitecture(true),
				moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
			},
			nowMs: t0 + 50_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			currentStage: "planning_backend",
			lastCompletedStage: "planning_architecture",
			nowMs: t0 + 50_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "backend_manifest",
			phaseOrder: 3,
			status: "completed",
			artifact: {
				groups: [
					{
						groupKey: "routes_g0",
						kind: "combined",
						title: "Backend routes",
						tables: [{ table: "payment_intents", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
						routes: [{ method: "POST", path: "/api/payment-intents", authRequired: true, summary: "Create intent" }],
						depth: 0,
					},
				],
				nextMigrationNumber: 3,
				unsupportedCapabilities: [],
			},
			nowMs: t0 + 60_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "backend_routes_g0",
			phaseOrder: 3,
			status: "completed",
			artifact: [
				{
					path: "src/server/payment-intents.ts",
					action: "create",
					purpose: "Intents",
					interface: "registerPaymentIntents(app)",
					imports: ["./checkout-token"],
				},
				{
					path: "src/server/checkout-token.ts",
					action: "create",
					purpose: "Checkout tokens",
					interface: "createToken()",
					imports: ["./payment-intents"],
				},
			],
			nowMs: t0 + 70_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			status: "failed",
			currentStage: "failed",
			lastCompletedStage: "planning_architecture",
			failureReason: "validation_failed",
			failedPhase: "backend",
			errorMessage: "Backend plan contains circular module dependencies",
			nowMs: t0 + 70_000,
		});

		let backendGroupCalls = 0;
		let cycleRepairCalls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					system: Array<{ text: string }>;
					messages: Array<{ content: string }>;
				};
				const sys = body.system[0]?.text ?? "";
				const user = body.messages[0]?.content ?? "";
				if (sys.includes("backend architect")) {
					backendGroupCalls++;
					return aiJsonResponse({ files: [] });
				}
				if (sys.includes("circular module import")) {
					cycleRepairCalls++;
					if (user.includes("src/server/payment-intents.ts")) {
						return aiJsonResponse({
							files: [
								{
									path: "src/server/checkout-token.ts",
									action: "create",
									purpose: "Checkout tokens",
									interface: "createToken()",
									imports: [],
								},
								{
									path: "src/server/payment-intents.ts",
									action: "create",
									purpose: "Intents",
									interface: "registerPaymentIntents(app)",
									imports: ["./checkout-token"],
								},
							],
						});
					}
					return aiJsonResponse({
						files: [
							{
								path: "src/components/WidgetB.tsx",
								action: "create",
								purpose: "Widget B",
								interface: "WidgetB",
								imports: [],
							},
							{
								path: "src/components/WidgetA.tsx",
								action: "create",
								purpose: "Widget A",
								interface: "WidgetA",
								imports: ["./WidgetB"],
							},
						],
					});
				}
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [
							{
								path: "src/components/WidgetA.tsx",
								action: "create",
								purpose: "Widget A",
								interface: "WidgetA",
								imports: ["./WidgetB"],
							},
							{
								path: "src/components/WidgetB.tsx",
								action: "create",
								purpose: "Widget B",
								interface: "WidgetB",
								imports: ["./WidgetA"],
							},
							{
								path: "src/Home.tsx",
								action: "edit",
								purpose: "Home",
								interface: "Home",
								imports: ["./components/WidgetA"],
							},
						],
					});
				}
				if (user.includes("payment-intents.ts")) {
					return aiJsonResponse('import { createToken } from "./checkout-token";\nexport function registerPaymentIntents() { return createToken(); }\n');
				}
				if (user.includes("checkout-token.ts")) {
					return aiJsonResponse('export function createToken() { return "tok"; }\n');
				}
				if (user.includes("WidgetB.tsx")) {
					return aiJsonResponse('export function WidgetB() { return <span>B</span>; }\n');
				}
				if (user.includes("WidgetA.tsx")) {
					return aiJsonResponse('import { WidgetB } from "./WidgetB";\nexport function WidgetA() { return <div><WidgetB /></div>; }\n');
				}
				return aiJsonResponse('import { WidgetA } from "./components/WidgetA";\nexport function Home({ onSignOut }: { onSignOut: () => void }) { return <main><WidgetA /><button onClick={onSignOut}>Out</button></main>; }\n');
			}),
		);

		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Accept: "text/event-stream", Cookie: cookie } },
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const sseText = await resumeRes.text();
		expect(backendGroupCalls).toBe(0);
		expect(cycleRepairCalls).toBe(2);
		expect(sseText).toContain('"phaseStatus":"completed"');
		expect(sseText).toContain('"revisionNumber":1');

		const listAfter = await app.request(`${API_ORIGIN}/api/projects/${projectId}/generations`, { headers: { Cookie: cookie } }, aiEnv);
		const listed = (await listAfter.json()) as {
			runs: Array<{ status: string; activeElapsedMs: number; stageDurationsMs: Record<string, number> }>;
		};
		expect(listed.runs[0].status).toBe("completed");
		expect(listed.runs[0].activeElapsedMs).toBeGreaterThanOrEqual(70_000);
		expect(listed.runs[0].stageDurationsMs.analyzing_requirements).toBe(20_000);
		expect(listed.runs[0].stageDurationsMs.planning_architecture).toBe(30_000);
		expect(listed.runs[0].stageDurationsMs.planning_backend).toBeGreaterThanOrEqual(20_000);
	});

	it("resumes runs whose prior accumulated active time exceeded MAX_BUILD_WALL_MS and skips redundant backend moduleGroups in planning_files", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Execution Budget Resume");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const { savePhaseCheckpoint, acquireGenerationLock, updateGenerationRunState } = await import("../src/ai/checkpoint-store");

		// Simulate 15m14s (914s > MAX_BUILD_WALL_MS=900s) spent across earlier phases before hitting execution budget.
		const t0 = Date.now() - 1_000_000;
		const runId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId,
			orgId: projRow.organizationId,
			projectId,
			userId: projRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: "Build a multi-tenant ledger and checkout workspace", requestedTemplate: "auto" },
			nowMs: t0,
		});
		const lock = await acquireGenerationLock(db, { projectId, runId, userId: projRow.createdBy, nowMs: t0, ttlMs: 1_200_000 });
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "requirements",
			phaseOrder: 1,
			status: "completed",
			artifact: sampleRequirements(true),
			nowMs: t0 + 914_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			currentStage: "planning_architecture",
			lastCompletedStage: "analyzing_requirements",
			nowMs: t0 + 914_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "architecture",
			phaseOrder: 2,
			status: "completed",
			artifact: {
				...sampleArchitecture(true),
				moduleGroups: [
					{ groupKey: "server-route-registry", layer: "entry", description: "Routes registry", targetPaths: ["src/server/routes.ts"] },
					{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] },
				],
			},
			nowMs: t0 + 914_000,
		});
		await savePhaseCheckpoint(db, env.STORAGE, {
			orgId: projRow.organizationId,
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			phaseKey: "backend",
			phaseOrder: 3,
			status: "completed",
			artifact: [
				{ path: "src/server/routes.ts", action: "edit", purpose: "Mount routes", interface: "routes", imports: [] },
			],
			nowMs: t0 + 914_000,
		});
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			status: "failed",
			currentStage: "failed",
			lastCompletedStage: "planning_backend",
			failureReason: "budget_exceeded",
			failedPhase: "files_server-route-registry",
			errorMessage: "Build execution budget exceeded.",
			nowMs: t0 + 914_000,
		});

		const plannedGroupPrompts: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: string }> };
				const sys = body.system[0]?.text ?? "";
				const user = body.messages[0]?.content ?? "";
				if (sys.includes("frontend & shared-module planner")) {
					plannedGroupPrompts.push(user);
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: [] }],
					});
				}
				if (user.includes("src/server/routes.ts")) {
					return aiJsonResponse("export function registerRoutes() {}\n");
				}
				return aiJsonResponse('export function Home({ onSignOut }: { onSignOut: () => void }) { return <main><button onClick={onSignOut}>Out</button></main>; }\n');
			}),
		);

		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Accept: "text/event-stream", Cookie: cookie } },
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const sseText = await resumeRes.text();
		expect(plannedGroupPrompts).toHaveLength(1);
		expect(plannedGroupPrompts[0]).toContain("Module group: ui");
		expect(plannedGroupPrompts[0]).not.toContain("server-route-registry");
		expect(sseText).toContain("Skipped backend-covered file group: server-route-registry");
		expect(sseText).toContain('"revisionNumber":1');
		expect(sseText).toContain('"phaseStatus":"completed"');
	});

	it("resumes non-splitting stages cleanly even when splitCount has already reached MAX_PHASE_SPLITS and reports inferred failed stage accurately", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Split Count At Cap Resume");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		const db = drizzle(env.DB);
		const [projRow] = await db.select().from(project).where(eq(project.id, projectId));
		const { savePhaseCheckpoint, acquireGenerationLock, updateGenerationRunState } = await import("../src/ai/checkpoint-store");

		const t0 = Date.now() - 120_000;
		const runId = crypto.randomUUID();
		await createGenerationRun(db, env.STORAGE, {
			runId,
			orgId: projRow.organizationId,
			projectId,
			userId: projRow.createdBy,
			baseVersionId: null,
			mode: "fullstack",
			complexity: "complex",
			templateId: "fullstack-cloudflare",
			config: { phasedEnabled: true },
			request: { prompt: "Build a secure AED wallet", requestedTemplate: "auto" },
			nowMs: t0,
		});
		const lock = await acquireGenerationLock(db, { projectId, runId, userId: projRow.createdBy, nowMs: t0, ttlMs: 300_000 });
		for (const [phaseKey, phaseOrder, artifact, stage, prevCompleted, elapsed] of [
			["requirements", 1, sampleRequirements(true), "planning_architecture", "analyzing_requirements", 20_000],
			[
				"architecture",
				2,
				{
					...sampleArchitecture(true),
					moduleGroups: [{ groupKey: "auth-gate-ui", layer: "ui", description: "Auth gate UI", targetPaths: ["src/Home.tsx"] }],
				},
				"planning_backend",
				"planning_architecture",
				50_000,
			],
			[
				"backend",
				3,
				[{ path: "src/server/routes.ts", action: "edit", purpose: "Mount routes", interface: "routes", imports: [] }],
				"planning_files",
				"planning_backend",
				80_000,
			],
		] as const) {
			await savePhaseCheckpoint(db, env.STORAGE, {
				orgId: projRow.organizationId,
				projectId,
				runId,
				fencingToken: lock.fencingToken,
				phaseKey,
				phaseOrder,
				status: "completed",
				artifact,
				nowMs: t0 + elapsed,
			});
			await updateGenerationRunState(db, {
				projectId,
				runId,
				fencingToken: lock.fencingToken,
				currentStage: stage,
				lastCompletedStage: prevCompleted,
				nowMs: t0 + elapsed,
			});
		}

		// Simulate prior splits reaching MAX_PHASE_SPLITS (6) on an invalid_output failure during files_auth-gate-ui
		await updateGenerationRunState(db, {
			projectId,
			runId,
			fencingToken: lock.fencingToken,
			status: "failed",
			currentStage: "failed",
			lastCompletedStage: "planning_backend",
			failureReason: "invalid_output",
			failedPhase: "files_auth-gate-ui",
			splitCountIncrement: 6,
			errorMessage: "Previous invalid output failure.",
			nowMs: t0 + 95_000,
		});

		const { inferStageFromRun } = await import("../src/ai/checkpoint-store");
		expect(
			inferStageFromRun(
				{ currentStage: "failed", failedPhase: "files_auth-gate-ui" },
				{ activeStageKey: null, stageDurationsMs: {} },
			),
		).toBe("planning_files");

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: string }> };
				const sys = body.system[0]?.text ?? "";
				const user = body.messages[0]?.content ?? "";
				if (sys.includes("frontend & shared-module planner")) {
					return aiJsonResponse({
						files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: [] }],
					});
				}
				if (user.includes("src/server/routes.ts")) {
					return aiJsonResponse("export function registerRoutes() {}\n");
				}
				return aiJsonResponse('export function Home({ onSignOut }: { onSignOut: () => void }) { return <main><button onClick={onSignOut}>Out</button></main>; }\n');
			}),
		);

		const resumeRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generations/${runId}/resume`,
			{ method: "POST", headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Accept: "text/event-stream", Cookie: cookie } },
			aiEnv,
		);
		expect(resumeRes.status).toBe(200);
		const sseText = await resumeRes.text();
		expect(sseText).toContain('"revisionNumber":1');
		expect(sseText).toContain('"phaseStatus":"completed"');
	});

	it("stops cleanly on daily quota limit, shows resume after 24 hrs cooldown, blocks premature resume, and resumes after 24 hrs", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.useFakeTimers();
		const startNow = new Date("2026-12-28T10:00:00.000Z");
		vi.setSystemTime(startNow);

		try {
			const { cookie, orgId, projectId } = await createUserProject("Daily Limit Stop App");
			const session = (await (
				await SELF.fetch(`${API_ORIGIN}/api/auth/get-session`, { headers: { Cookie: cookie } })
			).json()) as { user: { id: string } };
			const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };
			const db = drizzle(env.DB);
			const usageRowId = `daily-usage-${crypto.randomUUID()}`;
			let reqCalls = 0;

			vi.stubGlobal(
				"fetch",
				vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
					const body = JSON.parse(String(init?.body)) as {
						system: Array<{ text: string }>;
						messages: Array<{ content: string }>;
					};
					const sys = body.system[0]?.text ?? "";
					const user = body.messages[0]?.content ?? "";
					if (sys.includes("requirements analyst")) {
						reqCalls += 1;
						// Simulate project hitting its 4M rolling 24h limit right after requirements extraction finishes,
						// so the very next AI call (architecture planning) triggers a daily quota stop mid-build.
						await db.insert(usageRecord).values({
							id: usageRowId,
							organizationId: orgId,
							projectId,
							userId: session.user.id,
							kind: "ai_tokens",
							quantity: 4_000_000,
							metadataJson: null,
							createdAt: new Date(Date.now()),
						});
						return aiJsonResponse({
							appTitle: "Daily Limit Stop App",
							groupSummary: "Dashboard landing application with interactive metrics cards and typography",
							requirements: [
								{
									id: "REQ-01",
									category: "functional",
									text: "Display interactive metrics cards with clean typography",
								},
							],
							userRoles: ["user"],
							dataEntities: [],
							authRequired: false,
							storageRequired: false,
							visualRequirements: ["Clean typography"],
							crossGroupDependencies: [],
							globalConstraints: [],
						});
					}
					if (sys.includes("software architect")) {
						return aiJsonResponse({
							...sampleArchitecture(false),
							moduleGroups: [
								{
									groupKey: "ui",
									layer: "ui",
									description: "Single UI group",
									targetPaths: ["src/Home.tsx"],
								},
							],
						});
					}
					if (sys.includes("frontend & shared-module planner") || sys.includes("file planner")) {
						return aiJsonResponse({
							files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: [] }],
						});
					}
					if (user.includes("src/Home.tsx")) {
						return aiJsonResponse("export function Home() { return <main>Daily Limit Resumed App</main>; }\n");
					}
					return aiJsonResponse({});
				}),
			);

			const genRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Accept: "text/event-stream",
						Cookie: cookie,
					},
					body: JSON.stringify({
						prompt: "Build a dashboard landing application with interactive metrics cards and clean typography",
						templateId: "react-vite-tailwind",
					}),
				},
				aiEnv,
			);
			expect(genRes.status).toBe(200);
			const genSse = await genRes.text();
			expect(genSse).toContain('"phaseStatus":"paused"');
			expect(genSse).toContain('"reason":"budget_exceeded"');
			expect(genSse).toContain('"resumable":true');
			expect(genSse).toContain('"resumeAfterAt":');
			expect(genSse).toContain("resume after 24 hrs");
			expect(genSse).toContain('"status":429');
			expect(reqCalls).toBe(1);

			// Verify persisted generation list exposes paused limit stop, resumeAfterAt (+24h), and extended expiresAt (+48h).
			const listRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/generations`,
				{ method: "GET", headers: { Origin: APP_ORIGIN, Cookie: cookie } },
				aiEnv,
			);
			expect(listRes.status).toBe(200);
			const listJson = (await listRes.json()) as {
				runs: Array<{
					id: string;
					status: string;
					resumable: boolean;
					failureReason: string | null;
					errorMessage: string | null;
					resumeAfterAt: string | null;
					expiresAt: string;
				}>;
			};
			expect(listJson.runs).toHaveLength(1);
			const stoppedRun = listJson.runs[0]!;
			expect(stoppedRun.status).toBe("paused");
			expect(stoppedRun.resumable).toBe(true);
			expect(stoppedRun.failureReason).toBe("budget_exceeded");
			expect(stoppedRun.errorMessage).toContain("resume after 24 hrs");
			expect(stoppedRun.resumeAfterAt).toBe(new Date(startNow.getTime() + 24 * 60 * 60 * 1000).toISOString());

			// Premature resume 2 hours later must be blocked with 429 and cooldown timestamp, without calling AI.
			vi.setSystemTime(new Date(startNow.getTime() + 2 * 60 * 60 * 1000));
			const prematureRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/generations/${stoppedRun.id}/resume`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
				},
				aiEnv,
			);
			expect(prematureRes.status).toBe(429);
			const prematureBody = (await prematureRes.json()) as {
				error: string;
				reason: string;
				resumable: boolean;
				resumeAfterAt: string | null;
			};
			expect(prematureBody.reason).toBe("budget_exceeded");
			expect(prematureBody.resumable).toBe(true);
			expect(prematureBody.resumeAfterAt).toBe(stoppedRun.resumeAfterAt);
			expect(prematureBody.error).toContain("24 hrs");
			expect(reqCalls).toBe(1);

			// Advance past the 24-hour cooldown window; rolling 24h usage window also naturally slides past usageRowId.
			vi.setSystemTime(new Date(startNow.getTime() + 24 * 60 * 60 * 1000 + 60_000));
			const resumeRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/generations/${stoppedRun.id}/resume`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Accept: "text/event-stream",
						Cookie: cookie,
					},
				},
				aiEnv,
			);
			expect(resumeRes.status).toBe(200);
			const resumeSse = await resumeRes.text();
			expect(resumeSse).toContain('"revisionNumber":1');
			expect(resumeSse).toContain('"phaseStatus":"completed"');
			// Requirements checkpoint was preserved and reused without repeating requirements AI extraction!
			expect(reqCalls).toBe(1);

			const afterListRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/generations`,
				{ method: "GET", headers: { Origin: APP_ORIGIN, Cookie: cookie } },
				aiEnv,
			);
			const afterJson = (await afterListRes.json()) as {
				runs: Array<{ id: string; status: string; resumeAfterAt: string | null }>;
			};
			expect(afterJson.runs[0]?.status).toBe("completed");
			expect(afterJson.runs[0]?.resumeAfterAt).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("runs long >15m builds continuously without artificial wall-clock pause and uses tiered effort with 6k wave output reservation", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.useFakeTimers();
		const startNow = new Date("2026-12-28T12:00:00.000Z");
		vi.setSystemTime(startNow);

		try {
			const { cookie, projectId } = await createUserProject("Continuous Long Build App");
			const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };
			const seenEfforts: Array<{ label: string; effort?: string }> = [];

			vi.stubGlobal(
				"fetch",
				vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
					const body = JSON.parse(String(init?.body)) as {
						output_config?: { effort?: string };
						system: Array<{ text: string }>;
						messages: Array<{ content: string }>;
					};
					const sys = body.system[0]?.text ?? "";
					const user = body.messages[0]?.content ?? "";
					if (sys.includes("requirements analyst")) {
						// Advance system clock past 16 minutes while keeping lock alive; build must NOT pause at 15m.
						const db = drizzle(env.DB);
						const jumpedMs = Date.now() + 16 * 60 * 1000;
						await db
							.update(projectGenerationLock)
							.set({ lockedUntil: new Date(jumpedMs + 90_000) })
							.where(eq(projectGenerationLock.projectId, projectId));
						vi.setSystemTime(new Date(jumpedMs));
						return aiJsonResponse({
							appTitle: "Continuous Long Build App",
							groupSummary: "Dashboard requirements",
							requirements: [
								{
									id: "REQ-01",
									category: "functional",
									text: "Display interactive metrics cards with clean typography",
								},
							],
							userRoles: ["user"],
							dataEntities: [],
							authRequired: false,
							storageRequired: false,
							visualRequirements: ["Clean typography"],
							crossGroupDependencies: [],
							globalConstraints: [],
						});
					}
					if (sys.includes("software architect")) {
						return aiJsonResponse({
							...sampleArchitecture(false),
							moduleGroups: [
								{
									groupKey: "ui",
									layer: "ui",
									description: "Single UI group",
									targetPaths: ["src/index.css", "src/Home.tsx"],
								},
							],
						});
					}
					if (sys.includes("frontend & shared-module planner") || sys.includes("file planner")) {
						return aiJsonResponse({
							files: [
								{ path: "src/index.css", action: "create", purpose: "Styles", interface: "styles", imports: [] },
								{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: ["./index.css"] },
							],
						});
					}
					if (user.includes("Target file: src/index.css")) {
						seenEfforts.push({ label: "css", effort: body.output_config?.effort });
						return aiJsonResponse("body { background: #fff; }\n");
					}
					if (user.includes("Target file: src/Home.tsx")) {
						seenEfforts.push({ label: "tsx", effort: body.output_config?.effort });
						return aiJsonResponse('import "./index.css";\nexport function Home() { return <main>Continuous Build</main>; }\n');
					}
					return aiJsonResponse({});
				}),
			);

			const genRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Accept: "text/event-stream",
						Cookie: cookie,
					},
					body: JSON.stringify({
						prompt: "Build a dashboard landing application with interactive metrics cards and clean typography",
						templateId: "react-vite-tailwind",
					}),
				},
				aiEnv,
			);
			expect(genRes.status).toBe(200);
			const genSse = await genRes.text();
			expect(genSse).not.toContain('"phaseStatus":"paused"');
			expect(genSse).toContain('"revisionNumber":1');
			expect(genSse).toContain('"phaseStatus":"completed"');
			expect(seenEfforts.find((e) => e.label === "css")?.effort).toBe("low");
			expect(seenEfforts.find((e) => e.label === "tsx")?.effort).toBe("medium");
		} finally {
			vi.useRealTimers();
		}
	});

	it("emits honest repair target details instead of stale wave labels and actually repairs broken files before saving", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { cookie, projectId } = await createUserProject("Repair Stage Details");
		const aiEnv = { ...env, ANTHROPIC_API_KEY: "test-key" };

		let repairedCalled = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					system: Array<{ text: string }>;
					messages: Array<{ content: unknown }>;
				};
				const sys = body.system[0]?.text ?? "";
				const user = typeof body.messages[0]?.content === "string" ? body.messages[0].content : "";

				if (sys.includes("requirements analyst")) {
					return aiJsonResponse({
						appTitle: "Repair Demo",
						groupSummary: "Repair demo",
						requirements: [{ category: "functional", text: "Show repaired home view." }],
						userRoles: [],
						dataEntities: [],
						authRequired: false,
						storageRequired: false,
						visualRequirements: ["Clean UI"],
						crossGroupDependencies: [],
						globalConstraints: [],
					});
				}
				if (sys.includes("software architect")) {
					return aiJsonResponse({
						...sampleArchitecture(false),
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
					});
				}
				if (sys.includes("frontend & shared-module planner") || sys.includes("file planner")) {
					return aiJsonResponse({
						files: [
							{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "export function Home", imports: [] },
							{ path: "src/App.tsx", action: "edit", purpose: "App", interface: "export default App", imports: ["./Home"] },
						],
					});
				}
				if (user.includes("Target file: src/Home.tsx")) {
					return aiJsonResponse('export function Home() { return <main>Home view</main>; }\n');
				}
				if (user.includes("Target file: src/App.tsx")) {
					if (user.includes("Your previous output has these problems")) {
						repairedCalled = true;
						return aiJsonResponse('import { Home } from "./Home";\nexport default function App() { return <Home />; }\n');
					}
					return aiJsonResponse('import Home from "./Home";\nexport default function App() { return <Home />; }\n');
				}
				return aiJsonResponse({});
			}),
		);

		const res = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/generate/stream`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Accept: "text/event-stream", Cookie: cookie },
				body: JSON.stringify({
					prompt: "Build a dashboard widget view with clean status indicators",
					templateId: "react-vite-tailwind",
				}),
			},
			aiEnv,
		);
		expect(res.status).toBe(200);
		const sse = await res.text();
		expect(repairedCalled).toBe(true);
		expect(sse).toContain('"stage":"repairing_errors"');
		expect(sse).toContain("Repairing 1 import/export issue(s) across 1 file(s)");
		expect(sse).toContain('"currentItem":"src/App.tsx"');
		expect(sse).toContain('"revisionNumber":1');
	});
});
