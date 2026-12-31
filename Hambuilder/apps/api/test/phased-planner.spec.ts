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
	resolveArchitectureModuleGroupCycles,
	scopedPlanForFile,
	splitBackendGroup,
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
				prompt: "create a messaging app with green and black color theme. required realtime messaging capability",
				mode: "fullstack",
				existingPaths: ["src/App.tsx"],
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

		const repairedGroups = resolveArchitectureModuleGroupCycles([
			{ groupKey: "marketing-page-shell", layer: "pages", description: "Shell", targetPaths: ["src/pages/Showcase.tsx"], dependsOn: ["marketing-hero-simulator"] },
			{ groupKey: "marketing-hero-simulator", layer: "ui", description: "Hero", targetPaths: ["src/components/Hero.tsx"], dependsOn: ["marketing-page-shell"] },
		]);
		const acyclic = validateArchitecturePlanConsistency(
			{
				summary: "Resolved Cycle",
				designTokens: "",
				dataModel: [],
				apiContracts: [],
				authAndSecurity: { authRequired: false, rules: [], secretNames: [] },
				sharedTypes: [],
				moduleGroups: repairedGroups,
			},
			reqs,
		);
		expect(acyclic.moduleGroups.find((g) => g.groupKey === "marketing-hero-simulator")?.dependsOn).toEqual([]);
		expect(acyclic.moduleGroups.find((g) => g.groupKey === "marketing-page-shell")?.dependsOn).toEqual([
			"marketing-hero-simulator",
		]);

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

		const mergedCompatiblePk = validateArchitecturePlanConsistency(
			{
				summary: "Compatible PK variants",
				designTokens: "",
				dataModel: [
					{ table: "conversations", columns: ["id TEXT", "title TEXT"], relations: [] },
					{ table: "conversations", columns: ["id TEXT PRIMARY KEY NOT NULL", "created_at TEXT"], relations: [] },
				],
				apiContracts: [],
				authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
				sharedTypes: [],
				moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
			},
			reqs,
		);
		expect(mergedCompatiblePk.dataModel[0].columns).toContain("id TEXT PRIMARY KEY NOT NULL");

		const reconciledCrossDomainPk = validateArchitecturePlanConsistency(
			{
				summary: "Cross-domain PK reconciliation",
				designTokens: "",
				dataModel: [
					{ table: "conversations", columns: ["id TEXT PRIMARY KEY", "title TEXT"], relations: [] },
					{
						table: "`conversations`",
						columns: [
							"id INTEGER PRIMARY KEY AUTOINCREMENT",
							"conversation_id TEXT PRIMARY KEY",
							"updated_at TEXT",
						],
						relations: [],
					},
				],
				apiContracts: [],
				authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
				sharedTypes: [],
				moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/Home.tsx"] }],
			},
			reqs,
		);
		expect(reconciledCrossDomainPk.dataModel).toHaveLength(1);
		const convCols = reconciledCrossDomainPk.dataModel[0].columns;
		expect(convCols.filter((c) => /\bPRIMARY\s+KEY\b/i.test(c))).toHaveLength(1);
		expect(convCols.some((c) => /^id\s+TEXT\s+PRIMARY\s+KEY/i.test(c))).toBe(true);
		expect(convCols.some((c) => /^conversation_id\b/i.test(c) && !/\bPRIMARY\s+KEY\b/i.test(c))).toBe(true);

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

	it("normalizes valid platform-foundation architecture shapes losslessly with zero retries, and rejects explicit null arrays", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const reqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "AED wallet with platform foundation",
			mustPreserveRequirements: [
				"[REQ-001] (backend) Enforce integer fils wallet ledger.",
				"[REQ-002] (security) Protect API routes with requireUser.",
			],
			requirementItems: [
				{ id: "REQ-001", category: "backend", text: "Enforce integer fils wallet ledger." },
				{ id: "REQ-002", category: "security", text: "Protect API routes with requireUser." },
			],
			userRoles: ["user", "admin"],
			dataEntities: ["wallets"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: ["Never bypass auth"],
			globalConstraints: ["Never bypass auth"],
		};

		let callCount = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				callCount++;
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: string }> };
				const user = body.messages[0]?.content ?? "";
				expect(user).not.toContain("CORRECTION REQUIRED");
				if (body.system[0]?.text.includes("partition the app")) {
					return modelJson({
						summary: "AED Wallet Foundation",
						designTokens: { primary: "#03022E", accent: "#04CBE0" },
						authAndSecurity: { authRequired: true, rules: ["Enforce requireUser"], secretNames: [] },
						sharedTypes: [{ path: "src/lib/types.ts", exports: ["Wallet"], description: null }],
						integrationRules: ["Bind all SQL params"],
						domains: [
							{
								domainKey: "platform-foundation",
								title: "Platform Foundation",
								layer: "foundation",
								description: null,
								requirementIds: ["REQ-001", "REQ-002"],
								dependsOn: [],
								targetPaths: ["src/lib/types.ts", "src/Home.tsx"],
							},
						],
					});
				}
				return modelJson({
					dataModel: [
						{
							table: "wallets",
							columns: [
								{ name: "id", type: "TEXT", constraints: "PRIMARY KEY" },
								"balance_fils INTEGER NOT NULL DEFAULT 0",
							],
							relations: [],
						},
					],
					apiContracts: [
						{
							method: "get",
							path: "/api/wallets",
							authRequired: null,
							summary: "List wallets",
							requestShape: null,
							responseShape: { wallets: "Wallet[]" },
						},
						{
							method: "post",
							path: "/api/wallets/transfer",
							authRequired: true,
							summary: "Create transfer",
							requestShape: { toId: "string", amountFils: "number" },
							responseShape: { txId: "string" },
						},
					],
					moduleGroups: [
						{
							groupKey: "foundation-core",
							layer: "backend",
							description: null,
							targetPaths: ["src/lib/types.ts", "src/Home.tsx"],
							requirementIds: ["REQ-001", "REQ-002"],
						},
					],
				});
			}),
		);

		const plan = await planArchitecture(API_KEY, makeCtx(), reqs, { complexity: "complex" });
		// Lossless normalization must pass with zero extra correction calls.
		expect(callCount).toBe(2);
		expect(plan.dataModel[0].columns[0]).toBe("id TEXT PRIMARY KEY");
		expect(plan.apiContracts[0].method).toBe("GET");
		expect(plan.apiContracts[0].authRequired).toBe(true);
		expect(plan.apiContracts[0].requestShape).toBeUndefined();
		expect(plan.apiContracts[0].responseShape).toContain("Wallet[]");
		expect(plan.apiContracts[1].method).toBe("POST");
		expect(plan.apiContracts[1].requestShape).toContain("amountFils");
		expect(plan.moduleGroups[0].layer).toBe("shared");

		// Strict schema validation remains intact: explicit null arrays are rejected instead of silently omitted.
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }> };
				if (body.system[0]?.text.includes("partition the app")) {
					return modelJson({
						summary: "Strict check",
						domains: [
							{
								domainKey: "platform-foundation",
								title: "Platform Foundation",
								layer: "shared",
								requirementIds: ["REQ-001"],
								targetPaths: ["src/lib/types.ts"],
							},
						],
					});
				}
				return modelJson({
					dataModel: [],
					apiContracts: null,
					moduleGroups: [{ groupKey: "g", layer: "ui", targetPaths: ["src/Home.tsx"] }],
				});
			}),
		);

		await expect(planArchitecture(API_KEY, makeCtx(), reqs, { complexity: "complex" })).rejects.toMatchObject({
			reason: "invalid_output",
			message: expect.stringContaining("apiContracts"),
		});
	});

	it("recovers architecture, backend, and file groups from malformed outputs within shared budgets, splits oversized domains, and scopes file-group context", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const reqs: RequirementsRecord = {
			appTitle: "AED Treasury",
			summary: "Treasury ledger and approvals",
			mustPreserveRequirements: [
				"[REQ-001] (backend) Store immutable ledger entries in fils.",
				"[REQ-002] (ui) Render maker-checker approval queue screen.",
			],
			requirementItems: [
				{ id: "REQ-001", category: "backend", text: "Store immutable ledger entries in fils." },
				{ id: "REQ-002", category: "ui", text: "Render maker-checker approval queue screen." },
			],
			userRoles: ["maker", "checker"],
			dataEntities: ["ledger_entries"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: ["REQ-CONSTRAINT: Never skip dual approval."],
			globalConstraints: ["REQ-CONSTRAINT: Never skip dual approval."],
		};

		let blueprintCalls = 0;
		const splits: string[] = [];
		const { createRecoveryCoordinator } = await import("../src/ai/structured-output");
		const coordinator = createRecoveryCoordinator();

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: string }> };
				const sys = body.system[0]?.text ?? "";
				const user = body.messages[0]?.content ?? "";

				if (sys.includes("partition the app")) {
					blueprintCalls++;
					if (blueprintCalls === 1) {
						return Response.json({
							content: [{ type: "text", text: '{"summary":"AED","domains":[{' }],
							stop_reason: "end_turn",
							usage: { input_tokens: 200, output_tokens: 50 },
						});
					}
					return modelJson({
						summary: "AED Treasury",
						authAndSecurity: { authRequired: true, rules: ["Maker-checker required"], secretNames: [] },
						domains: [
							{
								domainKey: "ledger-ops",
								title: "Ledger Operations",
								layer: "shared",
								requirementIds: ["REQ-001", "REQ-002"],
								targetPaths: ["src/lib/types.ts", "src/pages/Approvals.tsx"],
							},
						],
					});
				}
				if (user.includes('"domainKey":"ledger-ops"')) {
					// Return an oversized (>16 moduleGroups) response so schema `too_big` marks it oversized, skips retry, and splits domain adaptively.
					return modelJson({
						dataModel: [],
						apiContracts: [],
						moduleGroups: Array.from({ length: 18 }, (_, i) => ({
							groupKey: `m_${i}`,
							layer: "ui",
							targetPaths: [`src/components/M${i}.tsx`],
						})),
					});
				}
				if (user.includes('"domainKey":"ledger-ops_a"')) {
					if (!user.includes("CORRECTION REQUIRED")) {
						return Response.json({
							content: [{ type: "thinking", text: undefined }],
							stop_reason: "end_turn",
							usage: { input_tokens: 120, output_tokens: 40 },
						});
					}
					return modelJson({
						dataModel: [{ table: "ledger_entries", columns: ["id TEXT PRIMARY KEY", "amount_fils INTEGER"], relations: [] }],
						apiContracts: [{ method: "POST", path: "/api/ledger", authRequired: true, summary: "Post entry" }],
						moduleGroups: [
							{
								groupKey: "shared-types",
								layer: "shared",
								description: "Shared types",
								targetPaths: ["src/lib/types.ts"],
								requirementIds: ["REQ-001"],
							},
						],
					});
				}
				return modelJson({
					dataModel: [],
					apiContracts: [],
					moduleGroups: [
						{
							groupKey: "approvals-ui",
							layer: "pages",
							description: "Approval queue",
							targetPaths: ["src/pages/Approvals.tsx"],
							requirementIds: ["REQ-002"],
						},
					],
				});
			}),
		);

		const arch = await planArchitecture(API_KEY, makeCtx(), reqs, {
			complexity: "complex",
			recoveryCoordinator: coordinator,
			onSplit: async (fromKey) => {
				splits.push(fromKey);
			},
		});
		expect(blueprintCalls).toBe(2);
		expect(splits).toContain("ledger-ops");
		expect(arch.moduleGroups.some((g) => g.groupKey === "approvals-ui")).toBe(true);
		// Shared coordinator recorded arch_blueprint + arch:ledger-ops_a = 2 recoveries.
		expect(coordinator.getState().invalidRecoveriesUsed).toBe(2);

		// Backend recovery + action normalization ("update" -> "edit")
		let backendAttempt = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				backendAttempt++;
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				const user = body.messages[0]?.content ?? "";
				if (backendAttempt === 1 && !user.includes("CORRECTION REQUIRED")) {
					return modelJson({ files: "unexpected-string" });
				}
				return modelJson({
					files: [
						{ path: "migrations/0003_ledger.sql", action: "add", purpose: "Ledger table", interface: "ledger_entries", imports: [] },
						{ path: "src/server/routes.ts", action: "update", purpose: "Routes", interface: "app", imports: [] },
					],
				});
			}),
		);
		const backendFiles = await planBackendFiles(API_KEY, makeCtx(), reqs, arch, {
			complexity: "simple",
			recoveryCoordinator: coordinator,
		});
		expect(backendFiles.find((f) => f.path === "migrations/0003_ledger.sql")?.action).toBe("create");
		expect(backendFiles.find((f) => f.path === "src/server/routes.ts")?.action).toBe("edit");
		expect(coordinator.getState().invalidRecoveriesUsed).toBe(3);

		// File group recovery + scoped requirementIds verification (REQ-001 omitted when group targets only REQ-002).
		let filePromptCaptured = "";
		let fileAttempt = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				fileAttempt++;
				const body = JSON.parse(String(init?.body)) as {
					system?: string | Array<{ text?: string }>;
					messages: Array<{ content: string }>;
				};
				const sysText = Array.isArray(body.system)
					? body.system.map((b) => b.text ?? "").join("\n")
					: (body.system ?? "");
				const user = body.messages[0]?.content ?? "";
				if (fileAttempt === 1) {
					filePromptCaptured = `${sysText}\n${user}`;
					return modelJson({ wrongKey: [] });
				}
				return modelJson({
					files: [{ path: "src/pages/Approvals.tsx", action: "create", purpose: "Queue page", interface: "Approvals", imports: [] }],
				});
			}),
		);
		const uiFiles = await planFileGroupAdaptive(
			API_KEY,
			makeCtx(),
			reqs,
			arch,
			backendFiles,
			arch.moduleGroups.find((g) => g.groupKey === "approvals-ui")!,
			undefined,
			0,
			coordinator,
		);
		expect(uiFiles).toHaveLength(1);
		expect(filePromptCaptured).toContain("REQ-002");
		expect(filePromptCaptured).toContain("Maker-checker required");
		expect(filePromptCaptured).toContain("REQ-CONSTRAINT: Never skip dual approval.");
		expect(filePromptCaptured).not.toContain("REQ-001");
		expect(coordinator.getState().invalidRecoveriesUsed).toBe(4);
		expect(errSpy).toHaveBeenCalled();
	});

	it("blocks remove/delete aliases on protected files and existing migrations, preserves authRequired and global constraints beyond 20", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const existingPaths = ["migrations/0001_init.sql", "src/worker.ts", "src/server/auth.ts", "src/server/routes.ts", "src/Home.tsx"];
		const protectedPaths = ["src/worker.ts", "src/server/auth.ts"];
		const ctx = makeCtx({ existingPaths, protectedPaths });

		// 1. validateArchitecturePlanConsistency preserves requirements.authRequired even if blueprint omitted/nullified it,
		// and allows intentional explicit public routes (e.g. GET /api/health with authRequired: false).
		const reqs: RequirementsRecord = {
			appTitle: "Secured Wallet",
			summary: "Authenticated wallet with 25 global constraints",
			mustPreserveRequirements: [
				"[REQ-001] (backend) Ledger storage",
				"[REQ-002] (security) Enforce MFA on admin payouts",
				"[REQ-003] (ui) Dashboard screen",
			],
			requirementItems: [
				{ id: "REQ-001", category: "backend", text: "Ledger storage" },
				{ id: "REQ-002", category: "security", text: "Enforce MFA on admin payouts" },
				{ id: "REQ-003", category: "ui", text: "Dashboard screen" },
			],
			userRoles: ["user"],
			dataEntities: ["wallets"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: Array.from({ length: 24 }, (_, i) => `Global constraint #${i + 1}: Never trust client amount`),
			globalConstraints: Array.from({ length: 24 }, (_, i) => `Global constraint #${i + 1}: Never trust client amount`),
		};

		const consistentArch = validateArchitecturePlanConsistency(
			{
				summary: "Secured Wallet",
				designTokens: "",
				dataModel: [],
				apiContracts: [
					{ method: "GET", path: "/api/health", authRequired: false, summary: "Public health check" },
					{ method: "GET", path: "/api/wallets", authRequired: true, summary: "Private wallets" },
				],
				authAndSecurity: { authRequired: false, rules: ["Require user on protected routes"], secretNames: [] },
				sharedTypes: [],
				integrationRules: ["Bind all SQL parameters"],
				unsupportedCapabilities: [
					{ capability: "Live bank settlement", reason: "No clearing rail", workaround: "Use internal ledger" },
				],
				moduleGroups: [
					{ groupKey: "backend-core", layer: "shared", description: "Backend", targetPaths: ["src/lib/types.ts"], requirementIds: ["REQ-001"] },
					{ groupKey: "ui", layer: "pages", description: "UI", targetPaths: ["src/Home.tsx"], requirementIds: ["REQ-003"] },
				],
			},
			reqs,
		);
		expect(consistentArch.authAndSecurity.authRequired).toBe(true);
		expect(consistentArch.apiContracts.find((r) => r.path === "/api/health")?.authRequired).toBe(false);

		// 2. Backend planning with "remove" and "delete" actions targeting existing migrations or protected files must filter them safely.
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				modelJson({
					files: [
						{ path: "migrations/0001_init.sql", action: "remove", purpose: "Attempt delete migration", interface: "", imports: [] },
						{ path: "src/server/auth.ts", action: "delete", purpose: "Attempt delete protected auth", interface: "", imports: [] },
						{ path: "src/server/routes.ts", action: "edit", purpose: "Safe routes edit", interface: "routes", imports: [] },
					],
				}),
			),
		);
		const safeBackend = await planBackendFiles(API_KEY, ctx, reqs, consistentArch, { complexity: "simple" });
		expect(safeBackend.some((f) => f.path === "migrations/0001_init.sql")).toBe(false);
		expect(safeBackend.some((f) => f.path === "src/server/auth.ts")).toBe(false);
		expect(safeBackend.some((f) => f.path === "src/server/routes.ts")).toBe(true);

		// validateAndOrderPlan also strips delete attempts on existing migrations & protected paths.
		const ordered = validateAndOrderPlan({
			summary: consistentArch.summary,
			files: [
				{ path: "migrations/0001_init.sql", action: "delete", purpose: "bad", interface: "", imports: [] },
				{ path: "src/worker.ts", action: "delete", purpose: "bad", interface: "", imports: [] },
				{ path: "src/Home.tsx", action: "edit", purpose: "good", interface: "Home", imports: [] },
			],
			existingPaths,
			protectedPaths,
		});
		expect(ordered.files.map((f) => f.path)).toEqual(["src/Home.tsx"]);

		// 3. Scoped file planning keeps all 24 globalConstraints, authAndSecurity, integrationRules, unsupportedCapabilities, and cross-cutting security REQ-002.
		let capturedUiPrompt = "";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					system?: string | Array<{ text?: string }>;
					messages: Array<{ content: string }>;
				};
				const sysText = Array.isArray(body.system)
					? body.system.map((b) => b.text ?? "").join("\n")
					: (body.system ?? "");
				capturedUiPrompt = `${sysText}\n${body.messages[0]?.content ?? ""}`;
				return modelJson({
					files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "Home", imports: [] }],
				});
			}),
		);
		await planFileGroupAdaptive(
			API_KEY,
			ctx,
			reqs,
			consistentArch,
			safeBackend,
			consistentArch.moduleGroups.find((g) => g.groupKey === "ui")!,
		);
		expect(capturedUiPrompt).toContain("REQ-003");
		expect(capturedUiPrompt).toContain("REQ-002");
		expect(capturedUiPrompt).not.toContain("REQ-001");
		expect(capturedUiPrompt).toContain("Global constraint #24");
		expect(capturedUiPrompt).toContain("Bind all SQL parameters");
		expect(capturedUiPrompt).toContain("Live bank settlement");
		expect(capturedUiPrompt).toContain('"authRequired":true');
	});

	it("passes 12288 domain token budget, deduplicates prior planned tables/routes across domains, and labels reused split checkpoints distinctly", async () => {
		const reqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "AED wallet with ledger transfers",
			mustPreserveRequirements: [
				"[REQ-001] (backend) Foundation wallets table",
				"[REQ-002] (backend) Ledger transfers sub-domain",
			],
			requirementItems: [
				{ id: "REQ-001", category: "backend", text: "Foundation wallets table" },
				{ id: "REQ-002", category: "backend", text: "Ledger transfers sub-domain" },
			],
			userRoles: ["user"],
			dataEntities: ["wallets", "ledger_entries"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
		};
		const activities: string[] = [];
		const savedPhases = new Map<string, unknown>([
			[
				"arch_blueprint",
				{
					summary: "AED Wallet",
					designTokens: "",
					authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
					sharedTypes: [],
					integrationRules: [],
					unsupportedCapabilities: [],
					domains: [
						{ domainKey: "platform-foundation", title: "Platform Foundation", layer: "shared", description: "", requirementIds: ["REQ-001"], dependsOn: [], targetPaths: [], depth: 0 },
						{ domainKey: "wallet-ledger_a_a", title: "Wallet Ledger (Part A)", layer: "shared", description: "", requirementIds: ["REQ-002"], dependsOn: ["platform-foundation"], targetPaths: ["src/lib/ledger.ts"], depth: 2 },
					],
				},
			],
			[
				"arch_platform-foundation",
				{
					dataModel: [{ table: "wallets", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
					apiContracts: [{ method: "GET", path: "/api/wallets", authRequired: true, summary: "List wallets" }],
					moduleGroups: [{ groupKey: "foundation", layer: "shared", description: "", targetPaths: ["src/lib/types.ts"] }],
				},
			],
		]);

		let capturedMaxTokens = 0;
		let capturedUser = "";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { max_tokens: number; messages: Array<{ content: string }> };
				capturedMaxTokens = body.max_tokens;
				capturedUser = body.messages[0]?.content ?? "";
				return modelJson({
					dataModel: [{ table: "ledger_entries", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
					apiContracts: [{ method: "POST", path: "/api/transfers", authRequired: true, summary: "Transfer" }],
					moduleGroups: [{ groupKey: "transfers", layer: "shared", description: "", targetPaths: ["src/lib/ledger.ts"] }],
				});
			}),
		);

		const plan = await planArchitecture(
			API_KEY,
			makeCtx({ onActivity: (a) => activities.push(a.message ?? "") }),
			reqs,
			{
				complexity: "complex",
				loadPhase: async <T>(k: string) => (savedPhases.get(k) as T | undefined) ?? null,
				savePhase: async (p) => {
					savedPhases.set(p.phaseKey, p.artifact);
				},
			},
		);

		expect(capturedMaxTokens).toBe(12288);
		expect(capturedUser).toContain("Already planned in earlier domains");
		expect(capturedUser).toContain("wallets");
		expect(capturedUser).toContain("GET /api/wallets");
		expect(activities.some((m) => m.includes("(1/2): platform-foundation"))).toBe(true);
		expect(plan.dataModel.map((t) => t.table)).toEqual(["wallets", "ledger_entries"]);
	});

	it("keeps routes_entry non-splittable, omits duplicate full route JSON when routeModules exist, and recovers oversized responses via retry", async () => {
		expect(
			splitBackendGroup({
				groupKey: "routes_entry",
				kind: "entry",
				title: "Backend router wiring & shared auth guards",
				tables: [],
				routes: [{ method: "GET", path: "/api/a", authRequired: true, summary: "A" }],
				depth: 0,
			}),
		).toBeNull();

		const reqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "Wallet backend with multiple route modules",
			mustPreserveRequirements: ["Auth guard on all private routes"],
			requirementItems: [{ id: "REQ-001", category: "backend", text: "Wallet ledger API" }],
			userRoles: ["user"],
			dataEntities: ["wallets", "ledger"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
			globalConstraints: [],
		};
		const arch: ArchitecturePlan = {
			summary: "Modular backend",
			designTokens: "",
			dataModel: [{ table: "wallets", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
			apiContracts: [
				{ method: "GET", path: "/api/wallets", authRequired: true, summary: "List wallets" },
				{ method: "POST", path: "/api/wallets", authRequired: true, summary: "Create wallet" },
				{ method: "GET", path: "/api/ledger", authRequired: true, summary: "List entries" },
				{ method: "POST", path: "/api/transfers", authRequired: true, summary: "Transfer funds" },
			],
			authAndSecurity: { authRequired: true, rules: ["Enforce session cookie"], secretNames: [] },
			sharedTypes: [],
			integrationRules: [],
			unsupportedCapabilities: [],
			moduleGroups: [{ groupKey: "backend", layer: "backend", description: "API", targetPaths: ["src/server/routes.ts"] }],
		};

		let entryCalls = 0;
		let entryInitialUserPrompt = "";
		let entryRetryUserPrompt = "";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				const user = body.messages[0]?.content ?? "";
				if (user.includes("Group: db_migrations")) {
					return modelJson({
						files: [{ path: "migrations/0002_wallets.sql", action: "create", purpose: "Wallets table", interface: "CREATE TABLE wallets", imports: [] }],
					});
				}
				if (user.includes("Group: routes_main")) {
					return modelJson({
						files: [
							{ path: "src/server/routes/wallets.ts", action: "create", purpose: "Wallets routes", interface: "registerWalletRoutes", imports: [] },
							{ path: "src/server/routes/ledger.ts", action: "create", purpose: "Ledger routes", interface: "registerLedgerRoutes", imports: [] },
						],
					});
				}
				// routes_entry
				entryCalls++;
				if (entryCalls === 1) {
					entryInitialUserPrompt = user;
					// Oversized interface (>6000 chars) simulates structured budget failure without exceeding 16k output tokens
					return modelJson({
						files: [
							{
								path: "src/server/routes.ts",
								action: "edit",
								purpose: "Mount route modules",
								interface: "x".repeat(6200),
								imports: [],
							},
						],
					});
				}
				entryRetryUserPrompt = user;
				return modelJson({
					files: [
						{
							path: "src/server/routes.ts",
							action: "edit",
							purpose: "Mount route modules with auth middleware",
							interface: "registerRoutes(app)",
							imports: ["src/server/routes/wallets.ts", "src/server/routes/ledger.ts"],
						},
					],
				});
			}),
		);

		const phases: string[] = [];
		const planned = await planBackendFiles(API_KEY, makeCtx({ onPhase: (p) => phases.push(`${p.phaseKey}:${p.status}`) }), reqs, arch, {
			complexity: "complex",
		});

		expect(entryCalls).toBe(2);
		expect(entryInitialUserPrompt).toContain("Planned backend sub-modules");
		expect(entryInitialUserPrompt).toContain("src/server/routes/wallets.ts");
		expect(entryInitialUserPrompt).not.toContain("Routes to mount:");
		expect(entryRetryUserPrompt).toContain("CORRECTION REQUIRED");
		expect(phases.some((p) => p.includes("split"))).toBe(false);
		expect(planned.map((f) => f.path)).toEqual([
			"migrations/0003_wallets.sql",
			"src/server/routes/wallets.ts",
			"src/server/routes/ledger.ts",
			"src/server/routes.ts",
		]);
	});

	it("breaks circular backend module dependencies across saved group checkpoints via bounded cycle repair", async () => {
		const saved = new Map<string, unknown>([
			[
				"backend_manifest",
				{
					groups: [
						{
							groupKey: "core",
							kind: "combined",
							title: "Backend core",
							tables: [{ table: "payment_intents", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
							routes: [{ method: "POST", path: "/api/payment-intents", authRequired: true, summary: "Create intent" }],
							depth: 0,
						},
					],
					nextMigrationNumber: 3,
					unsupportedCapabilities: [],
				},
			],
			[
				"backend_core",
				[
					{
						path: "src/server/payment-intents.ts",
						action: "create",
						purpose: "Payment intents",
						interface: "registerPaymentIntentRoutes(app)",
						imports: ["./checkout-token"],
					},
					{
						path: "src/server/checkout-token.ts",
						action: "create",
						purpose: "Checkout token helpers",
						interface: "issueCheckoutToken()",
						imports: ["./payment-intents"],
					},
				],
			],
		]);

		let repairCalls = 0;
		let repairPrompt = "";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					system: Array<{ text: string }>;
					messages: Array<{ content: string }>;
				};
				repairPrompt = body.messages[0]?.content ?? "";
				expect(body.system[0]?.text).toContain("circular module import");
				repairCalls++;
				return modelJson({
					files: [
						{
							path: "src/server/shared-payment-types.ts",
							action: "create",
							purpose: "Shared checkout & intent types",
							interface: "export type CheckoutTokenPayload",
							imports: [],
						},
						{
							path: "src/server/checkout-token.ts",
							action: "create",
							purpose: "Checkout token helpers",
							interface: "issueCheckoutToken()",
							imports: ["./shared-payment-types"],
						},
						{
							path: "src/server/payment-intents.ts",
							action: "create",
							purpose: "Payment intents",
							interface: "registerPaymentIntentRoutes(app)",
							imports: ["./checkout-token", "./shared-payment-types"],
						},
					],
				});
			}),
		);

		const reqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "Wallet checkout",
			mustPreserveRequirements: ["Auth required"],
			requirementItems: [{ id: "REQ-1", category: "backend", text: "Checkout" }],
			userRoles: ["user"],
			dataEntities: ["payment_intents"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
			globalConstraints: [],
		};
		const arch: ArchitecturePlan = {
			summary: "Wallet checkout",
			designTokens: "",
			dataModel: [{ table: "payment_intents", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
			apiContracts: [{ method: "POST", path: "/api/payment-intents", authRequired: true, summary: "Create intent" }],
			authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
			sharedTypes: [],
			integrationRules: [],
			unsupportedCapabilities: [],
			moduleGroups: [{ groupKey: "core", layer: "shared", description: "Core", targetPaths: ["src/Home.tsx"] }],
		};

		const planned = await planBackendFiles(API_KEY, makeCtx(), reqs, arch, {
			complexity: "simple",
			loadPhase: async <T>(k: string) => (saved.get(k) as T | undefined) ?? null,
			savePhase: async (p) => {
				saved.set(p.phaseKey, p.artifact);
			},
		});

		expect(repairCalls).toBe(1);
		expect(repairPrompt).toContain("src/server/payment-intents.ts -> src/server/checkout-token.ts -> src/server/payment-intents.ts");
		expect(planned.map((f) => f.path)).toEqual([
			"src/server/payment-intents.ts",
			"src/server/checkout-token.ts",
			"src/server/shared-payment-types.ts",
		]);
	});

	it("accepts verbose file purpose without false oversized splits and recovers non-splittable _part2 groups via correction retry", async () => {
		const reqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "Auth UI",
			mustPreserveRequirements: ["Login validation"],
			requirementItems: [{ id: "REQ-1", category: "ui", text: "Auth gate" }],
			userRoles: ["user"],
			dataEntities: ["users"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
			globalConstraints: [],
		};
		const arch: ArchitecturePlan = {
			summary: "Auth UI",
			designTokens: "x".repeat(2500),
			dataModel: [],
			apiContracts: [],
			authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
			sharedTypes: [],
			integrationRules: [],
			unsupportedCapabilities: [],
			moduleGroups: [{ groupKey: "auth-gate-ui_part2", layer: "ui", description: "Auth gate controls", targetPaths: ["src/components/AuthGate.tsx"] }],
		};

		let calls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				calls++;
				if (calls === 1) {
					// Simulate array overflow (>MAX_FILES_PER_BUILD=80 -> origin:"array" too_big -> oversized:true) on a non-splittable _part2 group
					// -> must trigger CORRECTION REQUIRED recovery (allowRetryOnOversized: true) instead of failing immediately
					return modelJson({
						files: Array.from({ length: MAX_FILES_PER_BUILD + 2 }, (_, i) => ({
							path: `src/components/F${i}.tsx`,
							action: "create",
							purpose: `Helper ${i}`,
							interface: `F${i}`,
							imports: [],
						})),
					});
				}
				return modelJson({
					files: [
						{
							path: "src/components/AuthGate.tsx",
							action: "create",
							purpose: "Detailed login, signup, session timeout, MFA fallback, and accessible error banner component. ".repeat(20),
							interface: "AuthGate()",
							imports: [],
						},
					],
				});
			}),
		);

		const splits: string[] = [];
		const planned = await planFileGroupAdaptive(
			API_KEY,
			makeCtx(),
			reqs,
			arch,
			[],
			arch.moduleGroups[0],
			(from) => {
				splits.push(from);
			},
		);

		expect(calls).toBe(2);
		expect(splits).toHaveLength(0);
		expect(planned).toHaveLength(1);
		expect(planned[0].purpose.length).toBeGreaterThan(1500);
	});

	it("scopes large-build file context tightly without dumping all server modules, compacts large API contracts, and flattens nested migrations", async () => {
		const serverModules = Array.from({ length: 30 }, (_, i) => ({
			path: `src/server/domain_${i}.ts`,
			action: "create" as const,
			purpose: `Domain ${i}`,
			interface: `registerDomain${i}Routes()`,
			imports: [] as string[],
			wave: 1,
		}));
		const allFiles = [
			{ path: "src/types/wallet.ts", action: "create" as const, purpose: "Types", interface: "Wallet", imports: [], wave: 0 },
			{ path: "migrations/0003_wallets.sql", action: "create" as const, purpose: "Wallets SQL", interface: "", imports: [], wave: 0 },
			...serverModules,
			{
				path: "src/server/routes.ts",
				action: "edit" as const,
				purpose: "Entry router",
				interface: "registerRoutes(app)",
				imports: ["./domain_0"],
				wave: 2,
			},
			{
				path: "src/lib/api.ts",
				action: "create" as const,
				purpose: "Client API",
				interface: "getWallets()",
				imports: ["../types/wallet"],
				wave: 1,
			},
			{
				path: "src/components/WalletCard.tsx",
				action: "create" as const,
				purpose: "Card",
				interface: "WalletCard()",
				imports: ["../lib/api", "../types/wallet"],
				wave: 2,
			},
		];

		// Migration target never receives 30 src/server/*.ts modules
		const migScope = scopedPlanForFile(allFiles, allFiles[1], "Summary");
		expect(migScope.files.map((f) => f.path)).toEqual(["migrations/0003_wallets.sql"]);

		// UI component receives only itself, direct deps (api.ts, types/wallet.ts), NOT all 30 internal server modules
		const uiTarget = allFiles[allFiles.length - 1];
		const uiScope = scopedPlanForFile(allFiles, uiTarget, "Summary");
		expect(uiScope.files.map((f) => f.path)).toEqual([
			"src/types/wallet.ts",
			"src/lib/api.ts",
			"src/components/WalletCard.tsx",
		]);

		// Server module receives only itself, shared types, routes.ts (not 29 unrelated sibling modules)
		const srvScope = scopedPlanForFile(allFiles, serverModules[5], "Summary");
		expect(srvScope.files.map((f) => f.path)).toEqual([
			"src/types/wallet.ts",
			"src/server/domain_5.ts",
			"src/server/routes.ts",
		]);

		// Nested migration directories flatten sequentially without collisions
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				modelJson({
					files: [
						{
							path: "migrations/0009_sandbox/0009_sandbox_seed.sql",
							action: "create",
							purpose: "Seed",
							interface: "",
							imports: [],
						},
						{
							path: "migrations/0009_sandbox_extra.sql",
							action: "create",
							purpose: "Extra",
							interface: "",
							imports: [],
						},
					],
				}),
			),
		);
		const reqs: RequirementsRecord = {
			appTitle: "AED",
			summary: "AED",
			mustPreserveRequirements: ["Seed"],
			requirementItems: [{ id: "REQ-1", category: "backend", text: "Seed" }],
			userRoles: ["user"],
			dataEntities: ["wallets"],
			authRequired: false,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
			globalConstraints: [],
		};
		const arch: ArchitecturePlan = {
			summary: "AED",
			designTokens: "",
			dataModel: [{ table: "wallets", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
			apiContracts: [],
			authAndSecurity: { authRequired: false, rules: [], secretNames: [] },
			sharedTypes: [],
			integrationRules: [],
			unsupportedCapabilities: [],
			moduleGroups: [{ groupKey: "ui", layer: "ui", description: "UI", targetPaths: ["src/App.tsx"] }],
		};
		const backendPlanned = await planBackendFiles(API_KEY, makeCtx(), reqs, arch, { complexity: "simple" });
		expect(backendPlanned.map((f) => f.path)).toEqual([
			"migrations/0003_sandbox_seed.sql",
			"migrations/0004_sandbox_extra.sql",
		]);
	});

	it("recursively splits architecture blueprint part A when truncated and proactively partitions 195+ requirement specifications", async () => {
		// Case 1: Recursive blueprint split when initial blueprint AND part A both truncate
		const savedPhases = new Map<string, unknown>();
		const splits: Array<[string, [string, string]]> = [];
		const calls: string[] = [];

		const medReqs: RequirementsRecord = {
			appTitle: "AED Wallet",
			summary: "Full AED ledger and approval platform",
			mustPreserveRequirements: Array.from({ length: 12 }, (_, i) => `Req ${i + 1}`),
			requirementItems: Array.from({ length: 12 }, (_, i) => ({
				id: `REQ-${String(i + 1).padStart(3, "0")}`,
				category: i % 2 === 0 ? "functional" : "security",
				text: `Requirement item ${i + 1}`,
			})),
			userRoles: ["admin", "customer"],
			dataEntities: ["wallets"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: [],
			constraints: [],
			globalConstraints: [],
		};

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { system: Array<{ text: string }>; messages: Array<{ content: string }> };
				const sys = body.system[0]?.text ?? "";
				const user = body.messages[0]?.content ?? "";

				if (sys.includes("partition the app into bounded domain groups")) {
					if (!user.includes('"scope":')) {
						calls.push("root_trunc");
						return Response.json({
							content: [{ type: "text", text: '{"summary":"AED' }],
							stop_reason: "max_tokens",
							usage: { input_tokens: 900, output_tokens: 12288 },
						});
					}
					if (user.includes('"scope":"core_backend_shared"')) {
						calls.push("part_a_trunc");
						return Response.json({
							content: [{ type: "text", text: '{"summary":"Part A' }],
							stop_reason: "max_tokens",
							usage: { input_tokens: 800, output_tokens: 12288 },
						});
					}
					const scopeMatch = user.match(/"scope":"([^"]+)"/);
					const scope = scopeMatch?.[1] ?? "unknown";
					calls.push(`slice:${scope}`);
					return modelJson({
						summary: `Blueprint ${scope}`,
						designTokens: scope.includes("core_backend_shared_a") ? "Emerald theme" : "",
						authAndSecurity: { authRequired: true, rules: ["Require session"], secretNames: [] },
						sharedTypes: [{ path: "src/lib/types.ts", exports: ["Wallet"], description: "Types" }],
						integrationRules: ["Integer fils"],
						unsupportedCapabilities: [],
						domains: [
							{
								domainKey: `dom_${scope.replace(/[^a-z0-9_]/g, "")}`,
								title: `Domain ${scope}`,
								layer: "pages",
								description: `Covers ${scope}`,
								requirementIds: ["REQ-001"],
								dependsOn: [],
								targetPaths: [`src/pages/${scope}.tsx`],
							},
						],
					});
				}

				const dkMatch = user.match(/"domainKey":"([^"]+)"/);
				const dk = dkMatch?.[1] ?? "dom";
				return modelJson({
					dataModel: [],
					apiContracts: [],
					moduleGroups: [
						{
							groupKey: `grp_${dk}`,
							layer: "pages",
							description: dk,
							targetPaths: [`src/pages/${dk}.tsx`],
							dependsOn: [],
							requirementIds: ["REQ-001"],
						},
					],
				});
			}),
		);

		const recoveredArch = await planArchitecture(API_KEY, makeCtx({ prompt: "AED wallet" }), medReqs, {
			complexity: "complex",
			loadPhase: async <T>(key: string) => (savedPhases.get(key) as T) ?? null,
			savePhase: async ({ phaseKey, artifact }) => {
				savedPhases.set(phaseKey, artifact);
			},
			onSplit: async (fromKey, intoKeys) => {
				splits.push([fromKey, intoKeys]);
			},
		});

		expect(calls).toContain("root_trunc");
		expect(calls).toContain("part_a_trunc");
		expect(calls).toContain("slice:core_backend_shared_a");
		expect(calls).toContain("slice:core_backend_shared_b");
		expect(calls).toContain("slice:ui_pages_workflows");
		expect(splits).toContainEqual(["arch_blueprint", ["arch_blueprint_a", "arch_blueprint_b"]]);
		expect(splits).toContainEqual(["arch_blueprint_a", ["arch_blueprint_a_a", "arch_blueprint_a_b"]]);
		expect(savedPhases.has("arch_blueprint_a_a")).toBe(true);
		expect(savedPhases.has("arch_blueprint_a_b")).toBe(true);
		expect(recoveredArch.moduleGroups).toHaveLength(3);

		// Case 2: 195 requirements proactively partitions without burning split budget and coalesces >14 domains
		const largeReqs: RequirementsRecord = {
			...medReqs,
			requirementItems: Array.from({ length: 195 }, (_, i) => ({
				id: `REQ-${String(i + 1).padStart(3, "0")}`,
				category: i % 2 === 0 ? "functional" : "security",
				text: `Complex wallet & compliance constraint #${i + 1}`,
			})),
		};
		const largeSplits: string[] = [];
		const largeScopes: string[] = [];
		const observedEfforts: Array<string | undefined> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					output_config?: { effort?: string };
					system: Array<{ text: string }>;
					messages: Array<{ content: string }>;
				};
				observedEfforts.push(body.output_config?.effort);
				const sys = body.system[0]?.text ?? "";
				const user = body.messages[0]?.content ?? "";
				if (sys.includes("partition the app into bounded domain groups")) {
					const m = user.match(/"scope":"([^"]+)"/);
					const scope = m?.[1] ?? "root";
					largeScopes.push(scope);
					return modelJson({
						summary: `Part ${scope}`,
						designTokens: "Emerald",
						authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
						sharedTypes: [],
						integrationRules: [],
						unsupportedCapabilities: [],
						domains: Array.from({ length: 4 }, (_, idx) => ({
							domainKey: `${scope}_d${idx + 1}`,
							title: `${scope} D${idx + 1}`,
							layer: "pages",
							description: `Group ${idx + 1}`,
							requirementIds: [`REQ-${String(idx + 1).padStart(3, "0")}`],
							dependsOn: [],
							targetPaths: [`src/pages/${scope}_${idx + 1}.tsx`],
						})),
					});
				}
				const dkMatch = user.match(/"domainKey":"([^"]+)"/);
				const dk = dkMatch?.[1] ?? "d";
				return modelJson({
					dataModel: [],
					apiContracts: [],
					moduleGroups: [
						{
							groupKey: `grp_${dk}`,
							layer: "pages",
							description: dk,
							targetPaths: [`src/pages/${dk}.tsx`],
							dependsOn: [],
							requirementIds: ["REQ-001"],
						},
					],
				});
			}),
		);

		const largeArch = await planArchitecture(API_KEY, makeCtx({ prompt: "Complex 195-requirement AED Wallet" }), largeReqs, {
			complexity: "complex",
			onSplit: async (fromKey) => {
				largeSplits.push(fromKey);
			},
		});
		expect(largeScopes).toEqual(["core_backend_shared_p1", "domain_slice_p2", "domain_slice_p3", "domain_slice_p4"]);
		expect(largeSplits).toHaveLength(0);
		expect(largeArch.moduleGroups.length).toBeLessThanOrEqual(7);
		expect(observedEfforts.length).toBeGreaterThan(0);
		expect(observedEfforts.every((effort) => effort === "low")).toBe(true);
	});

	it("recovers via structured correction when architecture model emits a reserved table such as users", async () => {
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const reqs: RequirementsRecord = {
			appTitle: "GreenChat",
			summary: "Realtime messaging app",
			mustPreserveRequirements: ["Support conversations and user profiles"],
			userRoles: ["member"],
			features: ["Conversations"],
			dataEntities: ["conversations", "messages"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: ["Green and black theme"],
			constraints: [],
		};

		let attempts = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				attempts++;
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				if (attempts === 1) {
					return modelJson({
						summary: "Realtime messaging",
						designTokens: "Green on black",
						dataModel: [
							{ table: "users", columns: ["id TEXT PRIMARY KEY"], relations: [] },
							{ table: "conversations", columns: ["id TEXT PRIMARY KEY"], relations: [] },
						],
						apiContracts: [],
						authAndSecurity: { authRequired: true, rules: ["Require user"], secretNames: [] },
						sharedTypes: [{ path: "src/lib/types.ts", exports: ["Conversation"], description: "Types" }],
						moduleGroups: [{ groupKey: "ui", layer: "ui", description: "Chat UI", targetPaths: ["src/Home.tsx"] }],
					});
				}
				expect(body.messages[0]?.content).toContain("Reserved table(s) cannot be defined in dataModel: users");
				return modelJson({
					summary: "Realtime messaging",
					designTokens: "Green on black",
					dataModel: [
						{ table: "user_profiles", columns: ["user_id TEXT PRIMARY KEY"], relations: [] },
						{ table: "conversations", columns: ["id TEXT PRIMARY KEY"], relations: [] },
					],
					apiContracts: [],
					authAndSecurity: { authRequired: true, rules: ["Require user"], secretNames: [] },
					sharedTypes: [{ path: "src/lib/types.ts", exports: ["Conversation"], description: "Types" }],
					moduleGroups: [{ groupKey: "ui", layer: "ui", description: "Chat UI", targetPaths: ["src/Home.tsx"] }],
				});
			}),
		);

		const plan = await planArchitecture(API_KEY, makeCtx({ prompt: "create messaging app" }), reqs, {
			complexity: "standard",
		});
		expect(attempts).toBe(2);
		expect(plan.dataModel.map((t) => t.table)).toEqual(["user_profiles", "conversations"]);
	});

	it("clears accidental dataModel/apiContracts/authRequired in frontend mode and passes priorFiles into file groups", async () => {
		const reqs: RequirementsRecord = {
			appTitle: "Linear UI Clone",
			summary: "Frontend issue tracker",
			mustPreserveRequirements: ["No backend or auth"],
			features: ["Inbox", "Issues"],
			constraints: ["Frontend-only"],
			userRoles: [],
			dataEntities: ["Issue"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: ["Dark #0F1012"],
		};
		const archPlan: ArchitecturePlan = {
			summary: "Frontend architecture",
			designTokens: "Dark monochrome #08090A / #0F1012 / #5E6AD2",
			dataModel: [{ table: "issues", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
			apiContracts: [{ method: "GET", path: "/api/issues", authRequired: true, summary: "list", requestShape: "", responseShape: "[]" }],
			authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
			sharedTypes: [{ path: "src/types/linear.ts", exports: ["Issue"], description: "Issue types" }],
			moduleGroups: [
				{ groupKey: "entry", layer: "entry", description: "Mount AppShell", targetPaths: ["src/App.tsx"] },
			],
		};

		const validated = validateArchitecturePlanConsistency(archPlan, reqs, "frontend");
		expect(validated.dataModel).toEqual([]);
		expect(validated.apiContracts).toEqual([]);
		expect(validated.authAndSecurity.authRequired).toBe(false);

		let capturedUser = "";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				capturedUser = body.messages[0]?.content ?? "";
				return modelJson({
					files: [
						{
							path: "src/App.tsx",
							action: "edit",
							purpose: "Render AppShell",
							interface: "default App()",
							imports: ["./components/shell/AppShell"],
						},
					],
				});
			}),
		);

		const files = await planFileGroupAdaptive(
			API_KEY,
			makeCtx({ mode: "frontend", templateId: "react-vite-tailwind", templateName: "React + Vite + Tailwind CSS", prompt: "Frontend-only Linear UI" }),
			reqs,
			validated,
			[],
			validated.moduleGroups[0],
			undefined,
			0,
			undefined,
			{
				remainingFiles: 20,
				remainingGroups: 1,
				priorFiles: [{ path: "src/components/shell/AppShell.tsx", interface: "export function AppShell()", purpose: "3-zone Linear shell" }],
			},
		);
		expect(capturedUser).toContain("src/components/shell/AppShell.tsx");
		expect(files.map((f) => f.path)).toEqual(["src/App.tsx"]);
	});

	it("passes seed/dataset feature requirements into backend migration group planning", async () => {
		const reqs: RequirementsRecord = {
			appTitle: "Linear Fullstack",
			summary: "Full-stack Linear clone",
			mustPreserveRequirements: ["Seed 25 issues across Engineering, Product, Design"],
			features: ["Seed 25 realistic issues across 3 teams (Engineering, Product, Design), 4 members, 3 projects, 6 labels"],
			constraints: ["Require auth on writes"],
			userRoles: ["member"],
			dataEntities: ["teams", "issues", "projects", "labels"],
			authRequired: true,
			storageRequired: false,
			visualRequirements: ["Dark #0F1012"],
		};
		const archPlan: ArchitecturePlan = {
			summary: "Fullstack Linear",
			designTokens: "Dark #08090A / #0F1012",
			dataModel: [
				{ table: "teams", columns: ["id TEXT PRIMARY KEY", "key TEXT NOT NULL"], relations: [] },
				{ table: "issues", columns: ["id TEXT PRIMARY KEY", "team_id TEXT NOT NULL"], relations: [] },
			],
			apiContracts: [{ method: "GET", path: "/api/issues", authRequired: true, summary: "List issues", requestShape: "", responseShape: "[]" }],
			authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
			sharedTypes: [{ path: "src/types/workspace.ts", exports: ["Issue"], description: "Types" }],
			moduleGroups: [{ groupKey: "ui", layer: "pages", description: "UI", targetPaths: ["src/Home.tsx"] }],
		};

		let capturedUser = "";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				capturedUser = body.messages[0]?.content ?? "";
				return modelJson({
					files: [
						{ path: "migrations/0003_core.sql", action: "create", purpose: "Schema + 25 seeded issues", interface: "", imports: [] },
						{ path: "src/server/routes.ts", action: "edit", purpose: "Mount routes", interface: "registerAppRoutes", imports: [] },
					],
				});
			}),
		);

		const files = await planBackendFiles(
			API_KEY,
			makeCtx({ mode: "fullstack", existingPaths: ["migrations/0001_init.sql", "migrations/0002_auth.sql", "src/worker.ts", "src/server/routes.ts"] }),
			reqs,
			archPlan,
			{ complexity: "standard" },
		);
		expect(capturedUser).toContain("Engineering, Product, Design");
		expect(files.map((f) => f.path)).toEqual(["migrations/0003_core.sql", "src/server/routes.ts"]);
	});

	it("staggers multiple SQL migrations into sequential waves and shifts server consumers after them", () => {
		const ordered = validateAndOrderPlan({
			summary: "Staggered migrations",
			files: [
				{ path: "migrations/0003_schema.sql", action: "create", purpose: "Tables", interface: "", imports: [] },
				{ path: "migrations/0004_seed.sql", action: "create", purpose: "Seed", interface: "", imports: [] },
				{ path: "src/server/routes.ts", action: "edit", purpose: "API", interface: "", imports: [] },
				{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "", imports: [] },
			],
			existingPaths: ["migrations/0001_init.sql", "migrations/0002_auth.sql", "src/worker.ts", "src/server/routes.ts", "src/Home.tsx"],
			protectedPaths: ["src/worker.ts"],
		});
		const byPath = new Map(ordered.files.map((f) => [f.path, f.wave]));
		expect(byPath.get("migrations/0003_schema.sql")).toBe(0);
		expect(byPath.get("migrations/0004_seed.sql")).toBe(1);
		expect(byPath.get("src/server/routes.ts")).toBeGreaterThan(1);
		expect(byPath.get("src/Home.tsx")).toBeGreaterThan(byPath.get("src/server/routes.ts")!);
	});

	it("strips stray migrations/* and src/server/* files emitted by frontend file groups when backendFiles exist", async () => {
		const reqs: RequirementsRecord = {
			summary: "Linear workspace",
			mustPreserveRequirements: ["Issue tracking"],
			requirementItems: [{ id: "REQ-001", category: "functional", text: "Issue list", priority: "must" }],
			features: ["Issues"],
			roles: ["Member"],
			entities: ["Issue"],
			workflows: [],
			constraints: [],
			globalConstraints: [],
			securityConstraints: [],
			nonGoals: [],
			ambiguities: [],
			backendNeeded: true,
			uiNeeded: true,
		};
		const archPlan: ArchitecturePlan = {
			summary: "Linear",
			designTokens: "bg-[#0F1012]",
			dataModel: [{ table: "issues", columns: ["id TEXT PRIMARY KEY"], relations: [] }],
			apiContracts: [{ method: "GET", path: "/api/issues", authRequired: true, summary: "List issues" }],
			authAndSecurity: { authRequired: true, rules: [], secretNames: [] },
			sharedTypes: [{ path: "src/types/api.ts", exports: ["Issue"], description: "Issue types" }],
			moduleGroups: [{ groupKey: "issues-ui", layer: "pages", description: "Issues UI", targetPaths: ["src/components/IssuesWorkspace.tsx"] }],
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				modelJson({
					files: [
						{ path: "migrations/0005_seed_workspace.sql", action: "create", purpose: "Duplicate seed", interface: "", imports: [] },
						{ path: "src/server/api/issues.ts", action: "create", purpose: "Duplicate route", interface: "", imports: [] },
						{ path: "src/components/IssuesWorkspace.tsx", action: "create", purpose: "Issues UI", interface: "export function IssuesWorkspace()", imports: ["src/types/api.ts"] },
					],
				}),
			),
		);
		const result = await planFileGroupAdaptive(
			API_KEY,
			makeCtx({ mode: "fullstack" }),
			reqs,
			archPlan,
			[{ path: "src/server/routes.ts", action: "edit", purpose: "Routes", interface: "registerAppRoutes", imports: [] }],
			archPlan.moduleGroups[0],
		);
		expect(result.map((f) => f.path)).toEqual(["src/components/IssuesWorkspace.tsx"]);
	});
});
