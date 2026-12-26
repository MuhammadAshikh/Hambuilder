import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifyPromptComplexity,
	ensurePromptCoverage,
	extractRequirementsRecord,
	planFileGroupAdaptive,
	scopedPlanForFile,
	validateAndOrderPlan,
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
});
