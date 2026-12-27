import { afterEach, describe, expect, it, vi } from "vitest";
import {
	analyzeBackendCapabilities,
	buildInitialRequirementsGroups,
	classifyPromptComplexity,
	ensurePromptCoverage,
	extractRequirementsRecord,
	planArchitecture,
	planBackendFiles,
	planFileGroupAdaptive,
	scopedPlanForFile,
	splitRequirementChunk,
	validateAndOrderPlan,
	validateArchitecturePlanConsistency,
	type ArchitecturePlan,
	type PlannerCallContext,
	type RequirementsRecord,
} from "../src/ai/planner";
import { MAX_FILES_PER_BUILD, MAX_FILES_PER_PROJECT } from "../src/ai/limits";
import { AiGenerationError } from "../src/ai/anthropic";

const API_KEY = "test-key";

function makeCtx(overrides: Partial<PlannerCallContext> = {}): PlannerCallContext {
	return {
		prompt: "Build a multi-tenant expense approval workspace with roles, invoices, and analytics.",
		templateId: "fullstack-cloudflare",
		templateName: "Full-Stack Cloudflare",
		mode: "fullstack",
		existingPaths: ["src/worker.ts", "src/server/auth.ts", "src/App.tsx", "src/Home.tsx"],
		protectedPaths: ["src/worker.ts", "src/server/auth.ts"],
		...overrides,
	};
}

function modelJson(payload: unknown, stopReason = "end_turn") {
	return Response.json({
		content: [{ type: "text", text: JSON.stringify(payload) }],
		stop_reason: stopReason,
		usage: { input_tokens: 400, output_tokens: 300 },
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("phased planner", () => {
	it("classifies simple, standard, and complex prompts accurately", () => {
		expect(
			classifyPromptComplexity({
				prompt: "Build a simple counter button",
				mode: "frontend",
				existingPaths: ["src/App.tsx"],
			}),
		).toBe("simple");

		expect(
			classifyPromptComplexity({
				prompt: "Build a habit tracker with weekly charts",
				mode: "frontend",
				existingPaths: ["src/App.tsx"],
				images: [{ mediaType: "image/png", data: "AAAA" }],
			}),
		).toBe("standard");

		expect(
			classifyPromptComplexity({
				prompt: "Build a multi-role expense approval workflow with invoices, audit log, and dashboard",
				mode: "fullstack",
				existingPaths: ["src/App.tsx"],
			}),
		).toBe("complex");
	});

	it("preserves full prompt clauses in RequirementsRecord even when model summarizes", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const uniqueClause = "Every invoice PDF export must include VAT registration TRN-998877.";
		const prompt = `Build an invoicing platform.\n- ${uniqueClause}\n${"- Support multi-currency AED/USD ledger lines.\n".repeat(40)}`;

		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				modelJson({
					appTitle: "Invoice Platform",
					summary: "Invoicing app",
					mustPreserveRequirements: ["Support invoicing"],
					userRoles: ["Admin"],
					features: ["Invoices"],
					dataEntities: ["invoices"],
					authRequired: true,
					storageRequired: true,
					visualRequirements: ["Clean table layout"],
					constraints: [],
				}),
			),
		);

		const record = await extractRequirementsRecord(API_KEY, makeCtx({ prompt }));
		expect(record.mustPreserveRequirements.some((r) => r.includes("TRN-998877"))).toBe(true);

		const augmented = ensurePromptCoverage("First line requirement\n- Enforce strict maker-checker approval.", {
			appTitle: "App",
			summary: "Summary",
			mustPreserveRequirements: ["First line requirement"],
			userRoles: [],
			features: [],
			dataEntities: [],
			authRequired: false,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
		});
		expect(augmented.mustPreserveRequirements.some((r) => r.includes("maker-checker"))).toBe(true);
	});

	it("adaptively splits a file planning phase when output truncates at max_tokens", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const splits: Array<[string, [string, string]]> = [];
		const req: RequirementsRecord = {
			appTitle: "CRM",
			summary: "CRM app",
			mustPreserveRequirements: ["Contacts and deals"],
			userRoles: [],
			features: [],
			dataEntities: [],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
		};
		const arch: ArchitecturePlan = {
			summary: "CRM",
			designTokens: "Indigo / Slate",
			dataModel: [],
			apiContracts: [],
			authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
			sharedTypes: [],
			moduleGroups: [
				{
					groupKey: "ui_core",
					layer: "ui",
					description: "Shared UI components",
					targetPaths: [
						"src/components/Table.tsx",
						"src/components/Modal.tsx",
						"src/components/Card.tsx",
						"src/components/Badge.tsx",
					],
				},
			],
		};

		const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
			const userText = body.messages[0].content;
			if (userText.includes("Module group: ui_core ")) {
				return Response.json({
					content: [{ type: "text", text: '{"files":[{"path":"src/components/Table.tsx"' }],
					stop_reason: "max_tokens",
					usage: { input_tokens: 500, output_tokens: 16000 },
				});
			}
			if (userText.includes("ui_core_a")) {
				return modelJson({
					files: [
						{ path: "src/components/Table.tsx", action: "create", purpose: "Table", interface: "export Table", imports: [] },
						{ path: "src/components/Modal.tsx", action: "create", purpose: "Modal", interface: "export Modal", imports: [] },
					],
				});
			}
			return modelJson({
				files: [
					{ path: "src/components/Card.tsx", action: "create", purpose: "Card", interface: "export Card", imports: [] },
					{ path: "src/components/Badge.tsx", action: "create", purpose: "Badge", interface: "export Badge", imports: [] },
				],
			});
		});
		vi.stubGlobal("fetch", fetchMock);

		const files = await planFileGroupAdaptive(
			API_KEY,
			makeCtx(),
			req,
			arch,
			[],
			arch.moduleGroups[0],
			(fromKey, intoKeys) => {
				splits.push([fromKey, intoKeys]);
			},
		);

		expect(splits).toEqual([["ui_core", ["ui_core_a", "ui_core_b"]]]);
		expect(files.map((f) => f.path)).toEqual([
			"src/components/Table.tsx",
			"src/components/Modal.tsx",
			"src/components/Card.tsx",
			"src/components/Badge.tsx",
		]);
	});

	it("orders dependencies into topological waves, protects existing migrations/files, and scopes context", () => {
		const ordered = validateAndOrderPlan({
			summary: "Ordered app",
			existingPaths: ["src/worker.ts", "migrations/0001_init.sql"],
			protectedPaths: ["src/worker.ts"],
			files: [
				{
					path: "src/Home.tsx",
					action: "create",
					purpose: "Home",
					interface: "export Home",
					imports: ["./components/DealBoard", "./lib/types"],
				},
				{
					path: "src/components/DealBoard.tsx",
					action: "create",
					purpose: "Board",
					interface: "export DealBoard",
					imports: ["./DealCard", "@/lib/types"],
				},
				{
					path: "src/components/DealCard.tsx",
					action: "create",
					purpose: "Card",
					interface: "export DealCard",
					imports: ["@/lib/types"],
				},
				{
					path: "src/lib/types.ts",
					action: "create",
					purpose: "Types",
					interface: "export type Deal",
					imports: [],
				},
				// Protected and existing migration edits must be filtered out safely.
				{ path: "src/worker.ts", action: "edit", purpose: "Hack", interface: "", imports: [] },
				{ path: "migrations/0001_init.sql", action: "edit", purpose: "Overwrite", interface: "", imports: [] },
			],
		});

		const waveOf = (path: string) => ordered.files.find((f) => f.path === path)?.wave;
		expect(ordered.files.some((f) => f.path === "src/worker.ts")).toBe(false);
		expect(ordered.files.some((f) => f.path === "migrations/0001_init.sql")).toBe(false);
		expect(waveOf("src/lib/types.ts")).toBe(0);
		expect(waveOf("src/components/DealCard.tsx")).toBe(2);
		expect(waveOf("src/components/DealBoard.tsx")).toBeGreaterThan(waveOf("src/components/DealCard.tsx")!);
		expect(waveOf("src/Home.tsx")).toBeGreaterThan(waveOf("src/components/DealBoard.tsx")!);

		const cardTarget = ordered.files.find((f) => f.path === "src/components/DealCard.tsx")!;
		const scoped = scopedPlanForFile(ordered.files, cardTarget, ordered.summary);
		expect(scoped.files.map((f) => f.path)).toEqual(["src/components/DealCard.tsx", "src/lib/types.ts"]);
	});

	it("enforces per-build and per-project file limits", () => {
		const tooManyBuild = Array.from({ length: MAX_FILES_PER_BUILD + 1 }, (_, i) => ({
			path: `src/components/C${i}.tsx`,
			action: "create" as const,
			purpose: "Component",
			interface: "",
			imports: [],
		}));
		expect(() =>
			validateAndOrderPlan({ summary: "Too big", files: tooManyBuild, existingPaths: [], protectedPaths: [] }),
		).toThrow(AiGenerationError);

		const existing = Array.from({ length: MAX_FILES_PER_PROJECT - 5 }, (_, i) => `src/old/Old${i}.tsx`);
		const newFiles = Array.from({ length: 10 }, (_, i) => ({
			path: `src/new/New${i}.tsx`,
			action: "create" as const,
			purpose: "New",
			interface: "",
			imports: [],
		}));
		expect(() =>
			validateAndOrderPlan({ summary: "Project cap", files: newFiles, existingPaths: existing, protectedPaths: [] }),
		).toThrow(AiGenerationError);
	});

	it("partitions long 18k-char AED wallet prompts cleanly and recovers from multiple truncations via adaptive splitting", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const sections = Array.from({ length: 18 }, (_, i) => {
			const idx = i + 1;
			return [
				`## ${idx}. AED Wallet Module ${idx}`,
				`- Must enforce AED fils integer arithmetic and idempotency key validation in module ${idx}.`,
				`- Never mark settlement completed until ledger double-entry commit succeeds for section ${idx}.`,
				"Additional specification constraints: audit trail rows must remain immutable across transfers, refunds, and KYC tier checks. ".repeat(
					7,
				),
			].join("\n");
		});
		const longPrompt = `# AED Multi-Currency Digital Wallet Platform\n${sections.join("\n\n")}`;
		expect(longPrompt.length).toBeGreaterThan(15_000);
		expect(longPrompt.length).toBeLessThanOrEqual(20_000);

		const groups = buildInitialRequirementsGroups(longPrompt, "complex");
		expect(groups.length).toBeGreaterThanOrEqual(4);
		expect(groups[0].startOffset).toBe(0);
		expect(groups[groups.length - 1].endOffset).toBe(longPrompt.length);
		for (let i = 1; i < groups.length; i++) {
			expect(groups[i].startOffset).toBe(groups[i - 1].endOffset);
		}

		// Direct split helper halves chunks deterministically without dropping characters.
		const splitPair = splitRequirementChunk(longPrompt, groups[0]);
		expect(splitPair).not.toBeNull();
		expect(splitPair![0].startOffset).toBe(groups[0].startOffset);
		expect(splitPair![0].endOffset).toBe(splitPair![1].startOffset);
		expect(splitPair![1].endOffset).toBe(groups[0].endOffset);

		const splits: Array<[string, [string, string]]> = [];
		const truncatedKeys = new Set(["g0", "g0_a", "g2"]);
		const calls: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: unknown }> };
				const sys = body.system[0]?.text ?? "";
				const match = sys.match(/group \d+ of \d+ \(([^)]+)\)/);
				const groupHint = match?.[1] ?? "group";
				calls.push(groupHint);

				// Simulate multiple truncated responses based on prompt slice / split depth.
				const userText = String(body.messages[0]?.content ?? "");
				if (truncatedKeys.has("g0") && userText.includes("AED Wallet Module 1\n") && userText.includes("AED Wallet Module 2")) {
					truncatedKeys.delete("g0");
					return Response.json({
						content: [{ type: "text", text: '{"appTitle":"AED Wallet","requirements":[{"category":"functional"' }],
						stop_reason: "max_tokens",
						usage: { input_tokens: 1800, output_tokens: 4096 },
					});
				}
				if (truncatedKeys.has("g2") && userText.includes("AED Wallet Module 7")) {
					truncatedKeys.delete("g2");
					return Response.json({
						content: [{ type: "text", text: '{"appTitle":"AED Wallet"' }],
						stop_reason: "max_tokens",
						usage: { input_tokens: 1600, output_tokens: 4096 },
					});
				}

				return modelJson({
					appTitle: "AED Wallet Platform",
					groupSummary: `Extracted requirements for ${groupHint}`,
					requirements: [
						{
							category: "business",
							text: "Use integer fils ledger accounting for all AED balances and transfers.",
							dependsOn: ["ledger"],
						},
						{
							category: "security",
							text: `Require idempotency keys and maker-checker limits for ${groupHint}.`,
						},
					],
					userRoles: ["wallet_user", "compliance_officer"],
					dataEntities: ["wallets", "ledger_entries"],
					authRequired: true,
					storageRequired: true,
					visualRequirements: ["High-contrast AED balance card and transaction table"],
					crossGroupDependencies: ["Ledger postings depend on KYC tier verification before payout"],
					globalConstraints: ["Never expose private keys or simulate real-money settlement"],
				});
			}),
		);

		const record = await extractRequirementsRecord(API_KEY, makeCtx({ prompt: longPrompt }), {
			complexity: "complex",
			onSplit: async (fromKey, intoKeys) => {
				splits.push([fromKey, intoKeys]);
			},
		});

		expect(splits.length).toBeGreaterThanOrEqual(2);
		expect(calls.length).toBeGreaterThanOrEqual(groups.length + 2);
		// Overlapping requirements from multiple groups are deduplicated and given stable REQ-xxx IDs.
		const filsReqs = (record.requirementItems ?? []).filter((r) => r.text.includes("integer fils ledger"));
		expect(filsReqs).toHaveLength(1);
		expect(record.requirementItems?.[0]?.id).toBe("REQ-001");
		expect(record.crossGroupDependencies).toContain("Ledger postings depend on KYC tier verification before payout");
		expect(record.globalConstraints?.some((c) => c.includes("simulate real-money"))).toBe(true);
		expect(record.mustPreserveRequirements.some((r) => r.includes("AED Wallet Module 18"))).toBe(true);
		expect(record.coverage?.verified).toBe(true);
		expect(record.coverage?.groupCount).toBe(groups.length + splits.length);
	});

	it("stops adaptively splitting requirements safely once the split budget is exhausted", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const longPrompt = Array.from({ length: 10 }, (_, i) => `## Section ${i + 1}\n${"Rule text ".repeat(50)}`).join("\n\n");
		let splitCalls = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					content: [{ type: "text", text: '{"appTitle":"AED"' }],
					stop_reason: "max_tokens",
					usage: { input_tokens: 500, output_tokens: 4096 },
				}),
			),
		);

		await expect(
			extractRequirementsRecord(API_KEY, makeCtx({ prompt: longPrompt }), {
				complexity: "complex",
				onSplit: async () => {
					splitCalls++;
					if (splitCalls > 2) {
						throw new AiGenerationError("Build reached its adaptive phase split budget.", "budget_exceeded");
					}
				},
			}),
		).rejects.toMatchObject({ reason: "budget_exceeded" });
		expect(splitCalls).toBe(3);
	});

	it("runs adaptive phased architecture planning with domain splitting and blueprint truncation recovery", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const reqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "Multi-domain AED digital wallet platform",
			mustPreserveRequirements: [
				"[REQ-001] (business) Support integer fils wallets",
				"[REQ-002] (security) Require maker-checker approvals",
				"[REQ-003] (backend) Enforce immutable ledger journal entries",
				"[REQ-004] (ui) Render balance & transfer history screens",
			],
			requirementItems: [
				{ id: "REQ-001", category: "business", text: "Support integer fils wallets" },
				{ id: "REQ-002", category: "security", text: "Require maker-checker approvals" },
				{ id: "REQ-003", category: "backend", text: "Enforce immutable ledger journal entries" },
				{ id: "REQ-004", category: "ui", text: "Render balance & transfer history screens" },
			],
			userRoles: ["customer", "compliance"],
			features: ["Wallets", "Ledger"],
			dataEntities: ["wallets", "ledger_entries"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: ["Emerald slate dashboard"],
			constraints: ["Do not fake bank clearing settlements"],
			globalConstraints: ["Do not fake bank clearing settlements"],
		};

		const splits: Array<[string, [string, string]]> = [];
		let truncatedBlueprintOnce = true;
		let truncatedLedgerOnce = true;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: string }> };
				const sys = body.system[0]?.text ?? "";
				const user = body.messages[0]?.content ?? "";

				if (sys.includes("partition the app into bounded domain groups")) {
					if (truncatedBlueprintOnce && !user.includes('"scope":')) {
						truncatedBlueprintOnce = false;
						return Response.json({
							content: [{ type: "text", text: '{"summary":"AED' }],
							stop_reason: "max_tokens",
							usage: { input_tokens: 700, output_tokens: 8192 },
						});
					}
					const isCore = user.includes("core_backend_shared");
					return modelJson({
						summary: isCore ? "AED Core" : "AED UI",
						designTokens: "Emerald dark surfaces",
						authAndSecurity: { authRequired: true, rules: ["Require user on writes"], secretNames: [] },
						sharedTypes: [{ path: "src/lib/types.ts", exports: ["Wallet", "LedgerEntry"], description: "Wallet contracts" }],
						integrationRules: ["Integer fils only"],
						unsupportedCapabilities: [],
						domains: [
							isCore
								? {
										domainKey: "ledger",
										title: "Wallets & Ledger",
										layer: "pages",
										description: "Core wallet ledger",
										requirementIds: ["REQ-001", "REQ-002", "REQ-003"],
										dependsOn: [],
										targetPaths: ["src/pages/Wallets.tsx", "src/components/LedgerTable.tsx"],
									}
								: {
										domainKey: "ui_shell",
										title: "Dashboard & History",
										layer: "ui",
										description: "Overview UI",
										requirementIds: ["REQ-004"],
										dependsOn: ["ledger_grp_b"],
										targetPaths: ["src/Home.tsx"],
									},
						],
					});
				}

				if (user.includes('"domainKey":"ledger"') && truncatedLedgerOnce) {
					truncatedLedgerOnce = false;
					return Response.json({
						content: [{ type: "text", text: '{"dataModel":[{"table":"wallets"' }],
						stop_reason: "max_tokens",
						usage: { input_tokens: 600, output_tokens: 6144 },
					});
				}

				const isLedgerA = user.includes('"domainKey":"ledger_a"');
				const isLedgerB = user.includes('"domainKey":"ledger_b"');
				if (isLedgerA || isLedgerB) {
					return modelJson({
						dataModel: [
							{
								table: isLedgerA ? "wallets" : "ledger_entries",
								columns: ["id INTEGER PRIMARY KEY", "balance_fils INTEGER"],
								relations: [],
							},
						],
						apiContracts: [
							{
								method: isLedgerA ? "GET" : "POST",
								path: isLedgerA ? "/api/wallets" : "/api/transfers",
								authRequired: true,
								summary: "Wallet op",
							},
						],
						moduleGroups: [
							{
								groupKey: isLedgerA ? "ledger_grp_a" : "ledger_grp_b",
								layer: "pages",
								description: isLedgerA ? "Wallets" : "Ledger",
								targetPaths: [isLedgerA ? "src/pages/Wallets.tsx" : "src/components/LedgerTable.tsx"],
								dependsOn: [],
								requirementIds: isLedgerA ? ["REQ-001", "REQ-002"] : ["REQ-003"],
							},
						],
					});
				}

				return modelJson({
					dataModel: [],
					apiContracts: [],
					moduleGroups: [
						{
							groupKey: "ui_shell",
							layer: "ui",
							description: "Home shell",
							targetPaths: ["src/Home.tsx"],
							dependsOn: ["ledger_grp_b"],
							requirementIds: ["REQ-004"],
						},
					],
				});
			}),
		);

		const arch = await planArchitecture(
			API_KEY,
			makeCtx({ prompt: "Build a complex multi-domain AED wallet with SWIFT banking rail clearing" }),
			reqs,
			{
				complexity: "complex",
				onSplit: async (fromKey, intoKeys) => {
					splits.push([fromKey, intoKeys]);
				},
			},
		);

		expect(splits.some(([k]) => k === "arch_blueprint")).toBe(true);
		expect(splits.some(([k]) => k === "ledger")).toBe(true);
		expect(arch.dataModel.map((t) => t.table)).toEqual(["wallets", "ledger_entries"]);
		expect(arch.apiContracts.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /api/wallets", "POST /api/transfers"]);
		expect(arch.unsupportedCapabilities?.some((c) => c.capability.includes("bank settlement"))).toBe(true);
	});

	it("detects circular dependencies, conflicting table keys, reserved tables, and conflicting route auth", () => {
		const reqs: RequirementsRecord = {
			appTitle: "Bad Arch",
			summary: "Summary",
			mustPreserveRequirements: ["Auth"],
			userRoles: [],
			features: [],
			dataEntities: [],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
		};

		expect(() =>
			validateArchitecturePlanConsistency(
				{
					summary: "Cycle",
					designTokens: "",
					dataModel: [],
					apiContracts: [],
					authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
					sharedTypes: [],
					moduleGroups: [
						{ groupKey: "a", layer: "ui", description: "A", targetPaths: ["src/A.tsx"], dependsOn: ["b"] },
						{ groupKey: "b", layer: "ui", description: "B", targetPaths: ["src/B.tsx"], dependsOn: ["a"] },
					],
				},
				reqs,
			),
		).toThrow(/circular/i);

		expect(() =>
			validateArchitecturePlanConsistency(
				{
					summary: "Conflicting route auth",
					designTokens: "",
					dataModel: [],
					apiContracts: [
						{ method: "GET", path: "/api/wallets", authRequired: true, summary: "Private" },
						{ method: "GET", path: "/api/wallets", authRequired: false, summary: "Public" },
					],
					authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
					sharedTypes: [],
					moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
				},
				reqs,
			),
		).toThrow(/conflicting authorization/i);

		expect(() =>
			validateArchitecturePlanConsistency(
				{
					summary: "Reserved table override",
					designTokens: "",
					dataModel: [{ table: "users", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
					apiContracts: [],
					authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
					sharedTypes: [],
					moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
				},
				reqs,
			),
		).toThrow(/reserved table/i);

		expect(() =>
			validateAndOrderPlan({
				summary: "File cycle",
				files: [
					{ path: "src/a.ts", action: "create", purpose: "A", interface: "A", imports: ["./b"] },
					{ path: "src/b.ts", action: "create", purpose: "B", interface: "B", imports: ["./a"] },
				],
				existingPaths: [],
				protectedPaths: [],
			}),
		).toThrow(/circular/i);
	});

	it("plans complex backends cleanly across dependency groups, recovers from truncation, and numbers split migrations sequentially", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		const reqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "AED wallet with PCI card vaulting request",
			mustPreserveRequirements: ["Support wallets, ledger entries, KYC tiers, card number vault"],
			userRoles: ["user", "admin"],
			features: ["Wallets", "Ledger"],
			dataEntities: ["wallets", "ledger_entries", "kyc_profiles", "transfers", "audit_logs"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
		};
		const arch: ArchitecturePlan = {
			summary: "AED Wallet",
			designTokens: "Dark slate",
			dataModel: [
				{ table: "wallets", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
				{ table: "ledger_entries", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
				{ table: "kyc_profiles", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
				{ table: "transfers", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
				{ table: "audit_logs", columns: ["id INTEGER PRIMARY KEY"], relations: [] },
			],
			apiContracts: Array.from({ length: 10 }, (_, i) => ({
				method: "GET" as const,
				path: `/api/r${i}`,
				authRequired: true,
				summary: `Route ${i}`,
			})),
			authAndSecurity: { authRequired: true, rules: ["Require user"], secretNames: [] },
			sharedTypes: [{ path: "src/lib/types.ts", exports: ["Wallet"], description: "Types" }],
			moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
		};

		expect(analyzeBackendCapabilities(reqs, arch).some((c) => c.capability.includes("PCI"))).toBe(true);

		let truncatedRouteOnce = true;
		const splits: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: string }> };
				const user = body.messages[0]?.content ?? "";

				if (user.includes("Group: db_migrations")) {
					return modelJson({
						files: [
							{ path: "migrations/0003_wallets.sql", action: "create", purpose: "Wallets table", interface: "wallets", imports: [] },
						],
					});
				}
				if (user.includes("Group: routes_g0 ")) {
					if (truncatedRouteOnce) {
						truncatedRouteOnce = false;
						return Response.json({
							content: [{ type: "text", text: '{"files":[{"path":"src/server/wallets.ts"' }],
							stop_reason: "max_tokens",
							usage: { input_tokens: 500, output_tokens: 16000 },
						});
					}
				}
				if (user.includes("Group: routes_g0_a")) {
					return modelJson({
						files: [
							// Intentional duplicate migration number from split batch verifies sequential renumbering.
							{ path: "migrations/0003_kyc.sql", action: "create", purpose: "KYC extra", interface: "kyc", imports: [] },
							{ path: "src/server/wallets.ts", action: "create", purpose: "Wallet routes", interface: "walletRoutes", imports: [] },
						],
					});
				}
				if (user.includes("Group: routes_g0_b")) {
					return modelJson({
						files: [{ path: "src/server/ledger.ts", action: "create", purpose: "Ledger routes", interface: "ledgerRoutes", imports: [] }],
					});
				}
				if (user.includes("Group: routes_g1")) {
					return modelJson({
						files: [{ path: "src/server/transfers.ts", action: "create", purpose: "Transfer routes", interface: "transferRoutes", imports: [] }],
					});
				}
				return modelJson({
					files: [
						{
							path: "src/server/routes.ts",
							action: "edit",
							purpose: "Wire routers",
							interface: "registerAppRoutes",
							imports: ["./wallets", "./ledger", "./transfers"],
						},
					],
				});
			}),
		);

		const files = await planBackendFiles(
			API_KEY,
			makeCtx({ existingPaths: ["migrations/0001_init.sql", "migrations/0002_items.sql", "src/server/routes.ts"] }),
			reqs,
			arch,
			{
				complexity: "complex",
				onSplit: async (fromKey) => {
					splits.push(fromKey);
				},
			},
		);

		expect(splits).toEqual(["routes_g0"]);
		expect(files.some((f) => f.path === "migrations/0003_wallets.sql")).toBe(true);
		expect(files.some((f) => f.path === "migrations/0004_kyc.sql")).toBe(true);
		expect(files.some((f) => f.path === "src/server/wallets.ts")).toBe(true);
		expect(files.some((f) => f.path === "src/server/routes.ts")).toBe(true);
	});

	it("accepts normalized categories, Unicode/currency/Markdown constraints, and empty header groups without weakening type checks", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const prompt = [
			"# **AED** & د.إ Multi-Currency Digital Wallet",
			"## 1. Overview",
			"Introduction and background overview covering platform context and terminology across teams. ".repeat(7),
			"## 2. Ledger & Negative Rules",
			"- Support **AED** (فلس / fils) ledger precision `100`.",
			"- Never simulate real banking settlement or expose secret keys.",
			"## 3. Compliance & Tier Rules",
			"- Enforce audit log checks on tier 2 limits and KYC approvals.",
			"## 4. Treasury & Reconciliation",
			"- Reconcile daily AED balances using integer arithmetic across ledger rows. ".repeat(25),
		].join("\n\n");

		let groupIdx = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				groupIdx++;
				if (groupIdx === 1) {
					// Header-only / empty requirements group must be tolerated cleanly.
					return modelJson({
						appTitle: "AED Wallet (د.إ)",
						groupSummary: "Intro overview section",
						requirements: [],
					});
				}
				return modelJson({
					appTitle: null,
					groupSummary: "Normalized schema aliases and nulls",
					requirements: [
						{ category: "Compliance", text: "Support AED (د.إ) integer fils ledger checks.", dependsOn: null },
						{ category: "Audit", text: "Never simulate real banking settlement.", dependsOn: ["ledger"] },
					],
					userRoles: ["wallet_user"],
					dataEntities: ["wallets", "ledger_entries"],
					authRequired: true,
					storageRequired: false,
					visualRequirements: [],
					crossGroupDependencies: ["Transfers require tier 2 KYC audit check"],
					globalConstraints: ["Never expose private keys"],
				});
			}),
		);

		const record = await extractRequirementsRecord(API_KEY, makeCtx({ prompt }), { complexity: "complex" });
		expect(record.appTitle).toContain("AED Wallet");
		expect(record.mustPreserveRequirements.some((r) => r.includes("AED") && r.includes("fils"))).toBe(true);
		expect(record.mustPreserveRequirements.some((r) => r.includes("Never simulate"))).toBe(true);
		expect(record.mustPreserveRequirements.some((r) => r.includes("(business:compliance)"))).toBe(true);
		expect(record.mustPreserveRequirements.some((r) => r.includes("(security:audit)"))).toBe(true);
		expect(record.crossGroupDependencies).toContain("Transfers require tier 2 KYC audit check");
	});

	it("preserves long requirements without clamping, rejects nullable arrays and unknown categories, blocks empty substantive chunks, and keeps diagnostic logs redacted", async () => {
		const errorLogs: string[] = [];
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation((...args) => {
			errorLogs.push(args.map((a) => String(a)).join(" "));
		});

		// 1. Long >550-char requirement with trailing exception and numeric limit must remain 100% lossless (never sliced at 300/400).
		const trailingException = "except when approved by 2 compliance officers within max limit 100000 AED and zero pending holds";
		const longReq =
			"Every wallet ledger disbursement must verify maker-checker segregation, daily velocity thresholds, source-of-funds attestation, immutable journal sequence checksum, and real-time balance reservation before settlement " +
			trailingException +
			" — repeated audit metadata: " +
			"abcdefg ".repeat(40);
		expect(longReq.length).toBeGreaterThan(550);

		const promptWithLongBullet = [
			"# Long Constraint Spec",
			`- Must enforce full settlement checks. ${"Detailed rule explanation for ledger atomicity and exception reporting. ".repeat(7)} Never bypass ${trailingException}.`,
		].join("\n");

		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				modelJson({
					appTitle: "AED Treasury",
					groupSummary: "Summary",
					requirements: [{ category: "Compliance", text: longReq }],
					globalConstraints: [],
				}),
			),
		);

		const longRecord = await extractRequirementsRecord(API_KEY, makeCtx({ prompt: promptWithLongBullet }), {
			complexity: "simple",
		});
		expect(longRecord.requirementItems?.[0]?.subcategory).toBe("compliance");
		expect(longRecord.requirementItems?.[0]?.text).toBe(longReq.trim());
		expect(longRecord.mustPreserveRequirements.some((r) => r.includes("100000 AED and zero pending holds"))).toBe(true);

		// 2. Rejects nullable arrays (`requirements: null`, `globalConstraints: null`), unknown categories, and keeps sensitive prompt/response text out of console logs.
		const secretPromptTitle = "SECRET_WALLET_PROMPT_TOKEN_XYZ";
		const secretModelCat = "SECRET_MODEL_CATEGORY_TOKEN_999";
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				modelJson({
					appTitle: "Test",
					requirements: [{ category: secretModelCat, text: "Rule" }],
					globalConstraints: null,
				}),
			),
		);

		await expect(
			extractRequirementsRecord(API_KEY, makeCtx({ prompt: `# ${secretPromptTitle}\n- Must verify X\n- Must verify Y` }), {
				complexity: "simple",
			}),
		).rejects.toMatchObject({ reason: "invalid_output" });

		// Neither prompt content nor raw model value may appear in error logs.
		const joinedLogs = errorLogs.join("\n");
		expect(joinedLogs).toContain("ai_phase_invalid_output");
		expect(joinedLogs).not.toContain(secretPromptTitle);
		expect(joinedLogs).not.toContain(secretModelCat);

		// 3. Rejects nullable `requirements: null` and empty `requirements: []` on substantive prompt chunks.
		let emptyTries = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				emptyTries++;
				return modelJson(
					emptyTries === 1
						? { appTitle: "Wallet", groupSummary: "Lazy", requirements: null }
						: { appTitle: "Wallet", groupSummary: "Empty substantive", requirements: [] },
				);
			}),
		);
		await expect(
			extractRequirementsRecord(
				API_KEY,
				makeCtx({ prompt: "## Rules\n- Must enforce dual custody.\n- Never bypass balance checks." }),
				{ complexity: "simple" },
			),
		).rejects.toMatchObject({ reason: "invalid_output", message: expect.stringContaining("omitted requirements") });
		expect(emptyTries).toBe(2);
	});

	it("recovers from malformed JSON, unexpected content blocks, wrong types, and missing fields with bounded retries, and rejects unrecoverable invalid shapes", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const aedPrompt = Array.from(
			{ length: 6 },
			(_, i) => `## ${i + 1}. AED Module ${i + 1}\n- Must validate AED transfer cap ${i + 1}.`,
		).join("\n\n");

		let attempt = 0;
		const seenCorrections: string[] = [];
		let retryCalls = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				attempt++;
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				const user = body.messages[0]?.content ?? "";
				if (user.includes("CORRECTION REQUIRED")) {
					seenCorrections.push(user);
					return modelJson({
						appTitle: "AED Wallet",
						groupSummary: "Recovered group",
						requirements: [{ category: "business", text: "Validate AED transfer caps cleanly." }],
						globalConstraints: ["Never store card CVV"],
					});
				}
				if (attempt === 1) {
					// Case A: Unexpected non-text Anthropic content block.
					return Response.json({
						content: [{ type: "thinking", text: undefined }],
						stop_reason: "end_turn",
						usage: { input_tokens: 300, output_tokens: 200 },
					});
				}
				// Case B: Malformed JSON.
				if (attempt === 3) {
					return Response.json({
						content: [{ type: "text", text: '{"appTitle":"AED","requirements":[{"category":"business"' }],
						stop_reason: "end_turn",
						usage: { input_tokens: 300, output_tokens: 200 },
					});
				}
				return modelJson({
					appTitle: "AED Wallet",
					groupSummary: "Group ok",
					requirements: [{ category: "functional", text: "Rule ok" }],
				});
			}),
		);

		const recovered = await extractRequirementsRecord(
			API_KEY,
			makeCtx({
				prompt: aedPrompt,
				onRetryAttempt: async () => {
					retryCalls++;
				},
			}),
			{ complexity: "complex" },
		);
		expect(seenCorrections.length).toBeGreaterThanOrEqual(1);
		expect(retryCalls).toBeGreaterThanOrEqual(1);
		expect(recovered.mustPreserveRequirements.some((r) => r.includes("AED transfer caps"))).toBe(true);

		// Missing required fields (`{ "foo": "bar" }`) and invalid field types (`crossGroupDependencies: [123]`) fail specifically after bounded retry.
		let persistentCalls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				persistentCalls++;
				return persistentCalls === 1
					? modelJson({ foo: "bar" })
					: modelJson({
							appTitle: "AED",
							groupSummary: "Bad deps",
							requirements: [{ category: "functional", text: "Valid" }],
							crossGroupDependencies: [123],
						});
			}),
		);

		await expect(
			extractRequirementsRecord(API_KEY, makeCtx({ prompt: "Simple AED app" }), { complexity: "simple" }),
		).rejects.toMatchObject({
			reason: "invalid_output",
			message: expect.stringContaining("crossGroupDependencies.0"),
		});
		expect(persistentCalls).toBe(2);

		// Wrong primitive type on `requirements` cannot pass even on single retry -> rejects explicitly without silent loss.
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => modelJson({ appTitle: "AED", requirements: "should-be-array" })),
		);
		await expect(
			extractRequirementsRecord(API_KEY, makeCtx({ prompt: "Simple AED app" }), { complexity: "simple" }),
		).rejects.toMatchObject({
			reason: "invalid_output",
			message: expect.stringContaining("requirements"),
		});
	});
});
