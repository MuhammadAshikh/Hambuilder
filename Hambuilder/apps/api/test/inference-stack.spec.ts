import { afterEach, describe, expect, it, vi } from "vitest";
import { applySearchReplacePatches, PatchApplyError } from "../src/ai/diff-patch";
import { trimDiagnosticMessages } from "../src/ai/code-validation";
import { callModel, generateAppChangesInParallel, writeFile } from "../src/ai/file-generation";
import { MAX_CONCURRENT_REPAIRS, MAX_FILES_PER_GENERATION_WAVE } from "../src/ai/limits";
import { extractRequirementsRecord } from "../src/ai/planner";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("Inference stack optimization & security", () => {
	it("enforces strict Search/Replace patch safety and rejects ambiguous, empty, or malformed patches", () => {
		const original = [
			'import { useState } from "react";',
			"",
			"export function WalletCard() {",
			'  const [balance, setBalance] = useState("0.00");',
			'  return <div className="p-4">{balance}</div>;',
			"}",
			"",
		].join("\n");

		const patched = applySearchReplacePatches(
			original,
			[
				"<<<<<<< SEARCH",
				'  const [balance, setBalance] = useState("0.00");',
				'  return <div className="p-4">{balance}</div>;',
				"=======",
				'  const [balance, setBalance] = useState("125.50");',
				'  return <div className="p-4 font-mono">{balance} AED</div>;',
				">>>>>>> REPLACE",
			].join("\n"),
		);
		expect(patched.appliedCount).toBe(1);
		expect(patched.content).toContain("125.50");
		expect(patched.content).toContain("font-mono");
		expect(patched.content).toContain('import { useState } from "react";');

		// Reject empty SEARCH block (prevents full-file wipe or no-op injection)
		expect(() =>
			applySearchReplacePatches(original, "<<<<<<< SEARCH\n   \n=======\nfoo\n>>>>>>> REPLACE"),
		).toThrow(PatchApplyError);

		// Reject ambiguous SEARCH block matching multiple lines
		const dup = "const a = 1;\nconst x = 0;\nconst b = 2;\nconst x = 0;\n";
		expect(() =>
			applySearchReplacePatches(dup, "<<<<<<< SEARCH\nconst x = 0;\n=======\nconst x = 9;\n>>>>>>> REPLACE"),
		).toThrow(/multiple/i);

		// Reject unclosed block
		expect(() =>
			applySearchReplacePatches(original, "<<<<<<< SEARCH\nWalletCard\n=======\nUpdatedCard"),
		).toThrow(PatchApplyError);
	});

	it("avoids cache_control overhead on unshared single calls and enforces invariant cached prefixes across shared calls", async () => {
		const capturedRequests: Array<Record<string, unknown>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				capturedRequests.push(body);
				return new Response(
					JSON.stringify({
						content: [{ type: "text", text: "export const value = 42;\n" }],
						stop_reason: "end_turn",
						usage: {
							input_tokens: 100,
							cache_creation_input_tokens: 1000,
							cache_read_input_tokens: 2000,
							output_tokens: 25,
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}),
		);

		// 1-shot call without cachedContext must NOT attach cache_control (avoids 1.25x cache write penalty)
		const singleRes = await callModel("sk-ant-test", {
			system: "Single-shot static system prompt",
			user: "Do quick task",
			maxTokens: 1024,
			timeoutMs: 5000,
			label: "single_test",
		});
		const singleSys = capturedRequests[0].system as Array<Record<string, unknown>>;
		expect(singleSys[0].cache_control).toBeUndefined();
		// Weighted effective input tokens: 100 uncached + 1.25*1000 + 0.1*2000 = 1550
		expect(singleRes.usage.inputTokens).toBe(1550);
		expect(singleRes.usage.cacheCreationInputTokens).toBe(1000);
		expect(singleRes.usage.cacheReadInputTokens).toBe(2000);

		// Repeated writeFile calls across distinct files MUST share byte-identical cached system blocks
		capturedRequests.length = 0;
		const commonInput = {
			prompt: "Build an AED treasury ledger",
			templateName: "Fullstack Cloud",
			existingPaths: ["src/Home.tsx"],
			readExisting: async () => null,
		};
		const sharedPlan = {
			summary: "AED ledger with balances and transfers",
			files: [
				{ path: "src/lib/a.ts", action: "create" as const, purpose: "A", interface: "export const a: number" },
				{ path: "src/lib/b.ts", action: "create" as const, purpose: "B", interface: "export const b: number" },
			],
		};
		await writeFile("sk-ant-test", commonInput, sharedPlan, sharedPlan.files[0], null, new AbortController().signal);
		await writeFile("sk-ant-test", commonInput, sharedPlan, sharedPlan.files[1], null, new AbortController().signal);
		expect(capturedRequests).toHaveLength(2);
		expect(capturedRequests[0].system).toEqual(capturedRequests[1].system);
		const cachedSys = capturedRequests[0].system as Array<Record<string, unknown>>;
		expect(cachedSys.some((b) => Boolean(b.cache_control))).toBe(true);
	});

	it("keeps system prefix identical across chunked requirements extraction groups and places per-group hints in user", async () => {
		const seenSystems: unknown[] = [];
		const longPrompt = Array.from(
			{ length: 12 },
			(_, i) => `Section ${i + 1}: Build feature module ${i + 1} with AED balance tracking and strict RBAC rules.\n${"Rule details and audit logging. ".repeat(14)}`,
		).join("\n\n");

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				seenSystems.push(body.system);
				const label = body.messages as Array<{ content: string }>;
				const chunkMatch = /group\s+(\d+)\/\d+/i.exec(label?.[0]?.content ?? "");
				const gid = Number(chunkMatch?.[1] ?? "1");
				const distinctSubjects = ["multi-currency wallet onboarding", "RBAC permission matrix", "ledger reconciliation export", "webhook retry scheduler"];
				const topic = distinctSubjects[(gid - 1) % distinctSubjects.length];
				return Response.json({
					content: [
						{
							type: "text",
							text: JSON.stringify({
								appTitle: "AED Ledger",
								summary: "AED ledger system",
								groupSummary: `Group ${gid} summary`,
								requirements: [
									{
										id: `REQ-${gid}01`,
										category: "functional",
										text: `Module ${gid}: implement ${topic} cleanly.`,
									},
								],
								userRoles: ["admin"],
								dataEntities: ["wallets"],
								authRequired: true,
								storageRequired: false,
								visualRequirements: ["Slate surface"],
								globalConstraints: ["Never lose ledger entries"],
							}),
						},
					],
					stop_reason: "end_turn",
					usage: { input_tokens: 200, output_tokens: 120 },
				});
			}),
		);

		const rec = await extractRequirementsRecord("sk-ant-test", {
			prompt: longPrompt,
			templateId: "fullstack-postgres",
			templateName: "Fullstack Cloud Pro",
			databaseDialect: "hyperdrive-postgres",
			mode: "fullstack",
			existingPaths: ["src/worker.ts"],
			protectedPaths: ["src/worker.ts"],
		});
		expect(seenSystems.length).toBeGreaterThan(1);
		expect(rec.requirementItems?.length).toBeGreaterThan(1);
		for (let i = 1; i < seenSystems.length; i++) {
			expect(seenSystems[i]).toEqual(seenSystems[0]);
		}
	});

	it("uses bounded SEARCH/REPLACE patch edits on large file repairs and falls back once to full rewrite if patch cannot apply", async () => {
		const largeCurrent = [
			'import { missingSymbol } from "./lib/api";',
			...Array.from({ length: 45 }, (_, i) => `export const line${i} = ${i};`),
			"export function Dashboard() { return <div>{String(missingSymbol)}</div>; }",
		].join("\n");
		expect(largeCurrent.length).toBeGreaterThan(1200);

		const calls: Array<{ max_tokens: number; effort?: string; user: string }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as {
					max_tokens: number;
					output_config?: { effort?: string };
					messages: Array<{ content: string }>;
				};
				calls.push({
					max_tokens: body.max_tokens,
					effort: body.output_config?.effort,
					user: body.messages[0].content,
				});
				if (calls.length === 1) {
					return Response.json({
						content: [
							{
								type: "text",
								text: [
									"<<<<<<< SEARCH",
									"NONEXISTENT_LINE_THAT_WILL_FAIL_TO_MATCH",
									"=======",
									'import { call } from "./lib/api";',
									">>>>>>> REPLACE",
								].join("\n"),
							},
						],
						stop_reason: "end_turn",
						usage: { input_tokens: 150, output_tokens: 40 },
					});
				}
				return Response.json({
					content: [
						{
							type: "text",
							text: largeCurrent.replace("missingSymbol", "call").replace("missingSymbol", "call"),
						},
					],
					stop_reason: "end_turn",
					usage: { input_tokens: 220, output_tokens: 300 },
				});
			}),
		);

		const repaired = await writeFile(
			"sk-ant-test",
			{
				prompt: "Build dashboard",
				templateName: "fullstack",
				existingPaths: ["src/Home.tsx"],
				readExisting: async () => largeCurrent,
			},
			{ summary: "App", files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "" }] },
			{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "" },
			largeCurrent,
			new AbortController().signal,
			'src/Home.tsx: imports "missingSymbol" from "./lib/api", which does not export it.',
		);
		expect(calls).toHaveLength(2);
		expect(calls[0].user).toContain("PATCH EDIT MODE");
		expect(calls[0].max_tokens).toBeLessThanOrEqual(12_000);
		expect(calls[0].effort).toBe("low");
		expect(repaired).not.toContain("missingSymbol");
		expect(repaired).toContain("export const line40 = 40;");
	});

	it("streams real SSE text/event-stream responses in callModel and extracts text + cache usage cleanly", async () => {
		const encoder = new TextEncoder();
		const sseBody = new ReadableStream<Uint8Array>({
			start(controller) {
				const events = [
					'data: {"type":"message_start","message":{"usage":{"input_tokens":80,"cache_creation_input_tokens":500,"cache_read_input_tokens":1000,"output_tokens":1}}}\n\n',
					'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"export const ok"}}\n\n',
					'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":" = true;\\n"}}\n\n',
					'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":18}}\n\n',
				];
				for (const chunk of events) {
					controller.enqueue(encoder.encode(chunk));
				}
				controller.close();
			},
		});

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as { stream?: boolean };
				expect(body.stream).toBe(true);
				return new Response(sseBody, {
					status: 200,
					headers: { "content-type": "text/event-stream; charset=utf-8" },
				});
			}),
		);

		const result = await callModel("sk-ant-test", {
			system: "System",
			user: "Generate",
			maxTokens: 2048,
			timeoutMs: 5000,
			label: "stream_test",
		});
		expect(result.text).toBe("export const ok = true;\n");
		expect(result.truncated).toBe(false);
		// 80 + round(500 * 1.25) + round(1000 * 0.1) = 80 + 625 + 100 = 805
		expect(result.usage.inputTokens).toBe(805);
		expect(result.usage.outputTokens).toBe(18);
		expect(result.usage.cacheCreationInputTokens).toBe(500);
		expect(result.usage.cacheReadInputTokens).toBe(1000);
	});

	it("warms cache before fanning out parallel file writes with bounded wave concurrency and trims diagnostics", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		let firstDone = false;
		let startedSecondBeforeFirstDone = false;
		let callIndex = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				const userText = typeof body.messages[0].content === "string" ? body.messages[0].content : "";
				if (callIndex === 0) {
					callIndex++;
					return Response.json({
						content: [
							{
								type: "text",
								text: JSON.stringify({
									summary: "Small multi-file app",
									files: Array.from({ length: 7 }, (_, i) => ({
										path: i === 0 ? "src/App.tsx" : `src/components/Item${i}.tsx`,
										action: "create",
										purpose: `Item ${i}`,
										interface: i === 0 ? "default App" : `Item${i}`,
									})),
								}),
							},
						],
						stop_reason: "end_turn",
						usage: { input_tokens: 100, output_tokens: 100 },
					});
				}
				const isFirstFile = callIndex === 1;
				callIndex++;
				if (!isFirstFile && !firstDone) startedSecondBeforeFirstDone = true;
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((r) => setTimeout(r, isFirstFile ? 25 : 20));
				inFlight--;
				if (isFirstFile) firstDone = true;
				const match = /Target file:\s+([^\n]+)/.exec(userText);
				const filePath = match?.[1] ?? "src/components/Item.tsx";
				const code =
					filePath === "src/App.tsx"
						? [
								'import { Item1 } from "./components/Item1";',
								'import { Item2 } from "./components/Item2";',
								'import { Item3 } from "./components/Item3";',
								'import { Item4 } from "./components/Item4";',
								'import { Item5 } from "./components/Item5";',
								'import { Item6 } from "./components/Item6";',
								"export default function App() { return <div><Item1 /><Item2 /><Item3 /><Item4 /><Item5 /><Item6 /></div>; }",
							].join("\n")
						: `export function ${filePath.split("/").pop()!.replace(".tsx", "")}() { return <span />; }`;
				return Response.json({
					content: [{ type: "text", text: code }],
					stop_reason: "end_turn",
					usage: { input_tokens: 100, output_tokens: 40 },
				});
			}),
		);

		const res = await generateAppChangesInParallel("sk-ant-test", {
			prompt: "Build small component gallery",
			templateName: "React + Vite",
			existingPaths: ["src/App.tsx"],
			mode: "frontend",
			readExisting: async () => null,
		});
		expect(res.upsertFiles.length).toBeGreaterThanOrEqual(7);
		expect(startedSecondBeforeFirstDone).toBe(false);
		expect(maxInFlight).toBeLessThanOrEqual(MAX_FILES_PER_GENERATION_WAVE);
		expect(MAX_FILES_PER_GENERATION_WAVE).toBe(4);
		expect(MAX_CONCURRENT_REPAIRS).toBe(2);

		const trimmed = trimDiagnosticMessages(
			[
				"src/A.tsx: error 1",
				"src/A.tsx:   error 1 ",
				`src/B.tsx: ${"x".repeat(400)}_END`,
				...Array.from({ length: 12 }, (_, i) => `src/C${i}.tsx: extra issue ${i}`),
			],
			5,
			650,
		);
		expect(trimmed.length).toBeLessThanOrEqual(5);
		expect(trimmed[0]).toBe("src/A.tsx: error 1");
		expect(trimmed[1]).toContain("_END");
		expect(trimmed.join("\n").length).toBeLessThanOrEqual(650);
	});
});
