import { afterEach, describe, expect, it, vi } from "vitest";
import { generationRules, selectDesignDirection, shouldPrioritizeUiUx, userContent } from "../src/ai/anthropic";
import {
	extractDiagnosticPath,
	findBackendIntegrationProblems,
	findCssAnimationProblems,
	findFatalBuildBlockers,
	findNestedShellProblems,
	prioritizeRepairTargets,
} from "../src/ai/code-validation";
import { compileStylesheet } from "../src/build/tailwind";
import { generateFile, placeholderProblems } from "../src/ai/file-generation";
import { extractRequirementsRecord } from "../src/ai/planner";

describe("generation rules by project mode and UI/UX priority", () => {
	it("drops backend, sign-in and storage rules for frontend projects while keeping UI/UX priority", () => {
		const rules = generationRules("frontend", "Build a habit tracker").join("\n");
		expect(rules).not.toContain("POST /api/auth/signup");
		expect(rules).not.toContain("POST /api/files");
		expect(rules).toContain("src/App.tsx is the entry point");
		expect(rules).toContain("UI/UX PRIORITY");
		expect(rules).toContain("DESIGN DIRECTION");
	});

	it("keeps the full rule set and domain-matched design direction for fullstack projects by default", () => {
		const rules = generationRules("fullstack", "Build an AED wallet with strong security and fast API").join("\n");
		expect(shouldPrioritizeUiUx("Build an AED wallet with strong security and fast API")).toBe(true);
		expect(rules).toContain("POST /api/auth/signup");
		expect(rules).toContain("UI/UX PRIORITY");
		expect(selectDesignDirection("Build an AED wallet")).toContain("Financial precision");
		expect(selectDesignDirection("Build a team messaging app")).toContain("Tactile conversational");
		expect(selectDesignDirection("Build a habit tracker")).toContain("Calm studio");
		expect(selectDesignDirection("Build a sales CRM dashboard")).toContain("High-craft workspace");
		expect(selectDesignDirection("Build a boutique coffee landing site")).toContain("Modern editorial");
		expect(rules).not.toContain("UI/UX DE-EMPHASIZED BY USER");
	});

	it("flags blocked native browser dialogs and stubbed placeholder screens in TSX files for automatic repair", () => {
		const issues = placeholderProblems(
			"src/components/Row.tsx",
			'export function Row({ onDelete }: { onDelete: () => void }) { return <button onClick={() => { if (window.confirm("Delete?")) onDelete(); }}>Del</button>; }',
		);
		expect(issues.some((m) => m.includes("alert()/confirm()/prompt()"))).toBe(true);

		const stubIssues = placeholderProblems(
			"src/Home.tsx",
			'export function Home() { return <div><h2>Balances is not available in test mode yet</h2><p>Home, Payments and Customers hold the live test data for this workspace.</p></div>; }',
		);
		expect(stubIssues.some((m) => m.includes("stubbed"))).toBe(true);
	});

	it("flags premature /api/* auth middleware reading c.get('user') before requireUser, duplicate shell roles, and light AuthGate in dark apps", () => {
		const backendProblems = findBackendIntegrationProblems([
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{
				path: "src/server/routes.ts",
				content:
					'import { requireUser } from "./auth"; export function registerAppRoutes(app: any) { app.use("/api/*", async (c: any, next: any) => { if (!c.get("user")) return c.json({ error: "Unauthorized" }, 401); await next(); }); app.get("/api/issues", requireUser, (c: any) => c.json([])); }',
			},
		]);
		expect(backendProblems.some((m) => m.includes("BEFORE requireUser runs"))).toBe(true);

		const cleanBackend = findBackendIntegrationProblems([
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{
				path: "src/server/routes.ts",
				content:
					'import { requireUser } from "./auth"; export function registerAppRoutes(app: any) { app.get("/api/issues", requireUser, (c: any) => c.json([])); }',
			},
		]);
		expect(cleanBackend).toEqual([]);

		const files = [
			{ path: "src/Home.tsx", content: 'import { AppSidebar } from "./components/shell/AppSidebar"; export function Home() { return <div className="bg-[#0F1012] hover:bg-white/[0.03]"><AppSidebar /></div>; }' },
			{ path: "src/components/shell/AppSidebar.tsx", content: 'import { Sidebar } from "./Sidebar"; export function AppSidebar() { return <div className="bg-[#08090A]"><Sidebar /></div>; }' },
			{ path: "src/components/shell/Sidebar.tsx", content: 'export function Sidebar() { return <aside className="bg-[#08090A]" />; }' },
			{ path: "src/components/auth/AuthGate.tsx", content: 'export function AuthGate() { return <div className="bg-[#0F1012]" />; }' },
			{ path: "src/auth/AuthGate.tsx", content: '<main className="from-slate-50"><div className="bg-white border-slate-200 text-slate-900" /></main>' },
		];
		const shellProblems = findNestedShellProblems(files, new Set(files.map((f) => f.path)));
		expect(shellProblems.some((m) => m.includes("AuthGate.tsx") && m.includes("dark-theme"))).toBe(true);
		expect(shellProblems.some((m) => m.includes("src/components/auth/AuthGate.tsx: duplicates src/auth/AuthGate.tsx"))).toBe(true);
		expect(shellProblems.some((m) => m.includes("duplicates src/components/shell/Sidebar.tsx"))).toBe(true);

		const lightCanvasFiles = [
			{ path: "src/Home.tsx", content: 'export function Home() { return <div className="bg-white"><div className="bg-[#0F1012]" /></div>; }' },
			{ path: "src/index.css", content: ".x { color: #111; }" },
			{ path: "src/components/Hero.tsx", content: '<section className="bg-[#0F1012]" />' },
			{ path: "src/auth/AuthGate.tsx", content: '<main className="from-slate-50"><div className="bg-white border-slate-200 text-slate-900" /></main>' },
		];
		const lightProblems = findNestedShellProblems(lightCanvasFiles, new Set(lightCanvasFiles.map((f) => f.path)));
		expect(lightProblems.some((m) => m.includes("AuthGate.tsx"))).toBe(false);
	});

	it("includes single canonical module and worker session-middleware rules in fullstack instructions", () => {
		const rules = generationRules("fullstack", "Build Linear.app clone with dark mode #0F1012").join("\n");
		expect(rules).toContain("src/components/ui/Primitives.tsx");
		expect(rules).toContain("NO global session middleware before registerAppRoutes(app)");
	});

	it("flags nonexistent SQL tables, synthetic multi-segment analytics routes, and AuthGate-blocked Marketing entrypoints", () => {
		const sqlAndRouteErrors = findBackendIntegrationProblems([
			{
				path: "migrations/0003_payments.sql",
				content: "CREATE TABLE payments (id TEXT PRIMARY KEY NOT NULL, amount INTEGER NOT NULL);",
			},
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{
				path: "src/server/routes.ts",
				content:
					'import { requireUser } from "./auth"; export function registerAppRoutes(app: any) { app.get("/api/dashboard/volume/30d", requireUser, async (c: any) => { const w = await c.env.DB.prepare("SELECT id FROM workspaces LIMIT 1").first(); return c.json(w); }); }',
			},
			{
				path: "src/Home.tsx",
				content: 'import { call } from "./lib/api"; export function Home() { void call("/api/dashboard/volume/30d"); return null; }',
			},
		]);
		expect(sqlAndRouteErrors.some((m) => m.includes('nonexistent table "workspaces"'))).toBe(true);
		expect(sqlAndRouteErrors.some((m) => m.includes("/api/dashboard/volume/30d"))).toBe(true);

		const showcaseFiles = [
			{
				path: "src/App.tsx",
				content: 'import { AuthGate } from "./auth/AuthGate"; import { Home } from "./Home"; export default function App() { return <AuthGate>{(user, signOut) => <Home user={user} onSignOut={signOut} />}</AuthGate>; }',
			},
			{ path: "src/components/showcase/Hero.tsx", content: "export function Hero() { return <section />; }" },
			{ path: "src/Home.tsx", content: 'export function Home() { return <button>Open Dashboard</button>; }' },
		];
		const appGateIssues = findNestedShellProblems(showcaseFiles, new Set(showcaseFiles.map((f) => f.path)));
		expect(appGateIssues.some((m) => m.includes("src/App.tsx: wraps the entire app inside <AuthGate>"))).toBe(true);
	});

	it("respects explicit user requests to defocus UI/UX and focus elsewhere", () => {
		const defocusPrompts = [
			"Defocus UI and focus on database ledger invariants",
			"Defocus UI/UX. Focus only on backend API performance",
			"Skip UI polish and focus on the pricing engine instead of UI",
			"Focus solely on security and SQL migrations",
		];
		for (const prompt of defocusPrompts) {
			expect(shouldPrioritizeUiUx(prompt)).toBe(false);
			const rules = generationRules("fullstack", prompt).join("\n");
			expect(rules).toContain("UI/UX DE-EMPHASIZED BY USER");
			expect(rules).not.toContain("UI/UX PRIORITY");
		}
	});
});

describe("userContent", () => {
	it("returns plain text without images", () => {
		expect(userContent("build a pricing page")).toBe("build a pricing page");
	});

	it("puts images before the text", () => {
		const content = userContent("match this", [{ mediaType: "image/png", data: "AAAA" }]) as Array<Record<string, unknown>>;
		expect(content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
		expect(content[1]).toEqual({ type: "text", text: "match this" });
	});
});

describe("builder harness repair prioritization and write-time gate", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("coalesces colon/space diagnostics by file, ranks Tier 0 before Tier 1, and excludes protected paths", () => {
		expect(extractDiagnosticPath("src/Home.tsx contains a stubbed placeholder")).toBe("src/Home.tsx");
		expect(extractDiagnosticPath("src/server/routes.ts: syntax error")).toBe("src/server/routes.ts");

		const targets = prioritizeRepairTargets(
			{
				syntaxErrors: ["src/worker.ts: protected syntax notice"],
				placeholderErrs: ["src/components/Leaf.tsx contains a stubbed placeholder"],
				importErrs: ['src/Home.tsx: imports "missingFn" from "./lib/api", which does not export "missingFn".'],
				backendErrors: ['src/server/routes.ts: SQL query references nonexistent table "workspaces".'],
				nestedShellErrors: [
					"src/Home.tsx: renders duplicate header",
					'src/App.tsx: wraps the entire app inside <AuthGate> even though public Marketing/Showcase views exist.',
				],
			},
			["src/worker.ts"],
		);
		expect(targets.map((t) => [t.path, t.tier])).toEqual([
			["src/Home.tsx", 0],
			["src/server/routes.ts", 0],
			["src/App.tsx", 1],
			["src/components/Leaf.tsx", 1],
		]);
		expect(targets[0].reasons).toHaveLength(2);
	});

	it("identifies only fatal runtime, ESM, SQL, and auth middleware blockers in findFatalBuildBlockers", () => {
		const fatal = findFatalBuildBlockers({
			syntaxErrors: [],
			placeholderErrs: ["src/components/Note.tsx still contains placeholder text."],
			importErrs: [
				'src/pages/Inbox.tsx: imports "nope" from "../lib/api" (src/lib/api.ts), which does not export "nope".',
			],
			backendErrors: [
				'src/server/routes.ts: registers "/api/*" middleware checking c.get("user") BEFORE requireUser runs.',
			],
			nestedShellErrors: [],
			unrendered: ["src/components/Extra.tsx"],
		});
		expect(fatal).toHaveLength(2);

		const softOnly = findFatalBuildBlockers({
			syntaxErrors: [],
			placeholderErrs: ["src/components/Note.tsx still contains placeholder text."],
			importErrs: [],
			backendErrors: ['src/Home.tsx: calls "/api/custom" which does not match route.'],
			nestedShellErrors: [],
			unrendered: ["src/components/Extra.tsx"],
		});
		expect(softOnly).toEqual([]);
	});

	it("triggers write-time self-repair inside generateFile when upstream validation reports a missing export", async () => {
		let callCount = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				callCount++;
				const code =
					callCount === 1
						? 'import { nope } from "./lib/api";\nexport function Home() { return <div>{String(nope)}</div>; }'
						: 'import { call } from "./lib/api";\nexport function Home() { return <div>{String(Boolean(call))}</div>; }';
				return new Response(
					JSON.stringify({
						content: [{ type: "text", text: code }],
						stop_reason: "end_turn",
						usage: { input_tokens: 120, output_tokens: 45 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}),
		);

		const res = await generateFile(
			"sk-ant-test",
			{
				prompt: "Build app",
				templateName: "fullstack",
				existingPaths: ["src/Home.tsx", "src/lib/api.ts"],
				readExisting: async () => "export function Home() { return null; }",
			},
			{
				summary: "App",
				files: [{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "export function Home()" }],
			},
			{ path: "src/Home.tsx", action: "edit", purpose: "Home", interface: "export function Home()" },
			new AbortController().signal,
			{
				validateContent: (text) =>
					text.includes("nope") ? ['src/Home.tsx: imports "nope" from "./lib/api", which does not export "nope".'] : [],
			},
		);
		expect(callCount).toBe(2);
		expect(res.content).not.toContain("nope");
	});

	it("catches Tailwind/CSS external @import errors, preserves @keyframes during deploy CSS compilation, catches raw fetch('/api/...') bypassing call(), and flags bare internal <a href> links", async () => {
		const compiled = await compileStylesheet(
			new Map([
				[
					"src/index.css",
					"@keyframes pageEnter { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }\n.page-enter { animation: pageEnter 0.24s ease-out; }",
				],
				["src/App.tsx", 'export default function App() { return <main className="p-4 page-enter" />; }'],
			]),
		);
		expect(compiled).toContain("pageEnter");

		const extImportProblems = findCssAnimationProblems([
			{
				path: "src/index.css",
				content: '@import "tailwindcss";\n@import url("https://fonts.googleapis.com/css2?family=Inter");',
			},
			{ path: "src/App.tsx", content: 'import "./index.css"; export default function App() { return <main className="p-4" />; }' },
		]);
		expect(extImportProblems.some((m) => m.includes("external CSS @import"))).toBe(true);

		const cloudApiProblems = findBackendIntegrationProblems([
			{ path: "src/worker.ts", content: 'import { registerAppRoutes } from "./server/routes"; registerAppRoutes(app);' },
			{ path: "src/server/routes.ts", content: 'export function registerAppRoutes(app: any) { app.get("/api/invoices", (c: any) => c.json([])); }' },
			{ path: "src/lib/api.ts", content: "export async function call() { return []; }" },
			{
				path: "src/pages/InvoicesPage.tsx",
				content: 'export function InvoicesPage() { void fetch("/api/invoices"); return null; }',
			},
		]);
		expect(cloudApiProblems.some((m) => m.includes('raw fetch("/api/invoices")'))).toBe(true);

		const anchorProblems = findNestedShellProblems(
			[
				{
					path: "src/Home.tsx",
					content:
						'export function Home() { return <nav><a href="/analytics">Analytics</a><a href="/api/files/1" download>File</a></nav>; }',
				},
			],
			new Set(["src/Home.tsx"]),
		);
		expect(anchorProblems.some((m) => m.includes('bare <a href="/analytics">'))).toBe(true);
		expect(anchorProblems.some((m) => m.includes("/api/files/1"))).toBe(false);
	});

	it("extracts and deduplicates requiredPages (including string shorthands) and motionRequirements during requirements analysis", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response(
					JSON.stringify({
						content: [
							{
								type: "text",
								text: JSON.stringify({
									appTitle: "PulseLedger",
									groupSummary: "Multi-page billing and analytics workspace.",
									requirements: [
										{ category: "functional", text: "Provide overview, billing, analytics, and settings pages." },
									],
									userRoles: ["owner"],
									dataEntities: ["invoices", "subscriptions"],
									authRequired: true,
									storageRequired: false,
									visualRequirements: ["Clean dark fintech console with tabular numbers."],
									requiredPages: [
										{ route: "/overview", title: "Overview", layout: "dashboard", purpose: "KPIs and live activity" },
										"/analytics - Revenue Analytics & Cohorts",
										{ route: "/overview", title: "Overview Dup", layout: "dashboard", purpose: "Duplicate route ignored" },
									],
									motionRequirements: [
										"240ms cubic-bezier page-enter transitions between routes",
										"Staggered KPI card entrance and sliding active tab pill",
									],
									crossGroupDependencies: [],
									globalConstraints: [],
								}),
							},
						],
						stop_reason: "end_turn",
						usage: { input_tokens: 200, output_tokens: 180 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			),
		);

		const record = await extractRequirementsRecord("sk-ant-test", {
			prompt: "Build PulseLedger with Overview, Analytics, and animated page transitions.",
			templateId: "fullstack-cloudflare",
			templateName: "Full-Stack Cloudflare",
			existingPaths: ["src/worker.ts"],
			protectedPaths: ["src/worker.ts"],
			mode: "fullstack",
		});

		expect(record.requiredPages).toHaveLength(2);
		expect(record.requiredPages?.[0].route).toBe("/overview");
		expect(record.requiredPages?.[1].route).toBe("/analytics");
		expect(record.motionRequirements).toHaveLength(2);
		expect(record.authRequired).toBe(true);
	});
});
