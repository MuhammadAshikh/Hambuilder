import { afterEach, describe, expect, it, vi } from "vitest";
import { findUnrenderedComponents, findUnrenderedRootComponents, wireUnrenderedComponents } from "../src/ai/file-generation";

const plan = {
	summary: "Pricing page",
	files: [
		{ path: "src/App.tsx", action: "edit", purpose: "", interface: "" },
		{ path: "src/components/PricingCard.tsx", action: "create", purpose: "", interface: "" },
		{ path: "src/components/Toggle.tsx", action: "create", purpose: "", interface: "" },
	],
} as never;

function inputWith(readExisting: (path: string) => Promise<string | null> = async () => null) {
	return { mode: "frontend", protectedPaths: [], readExisting } as never;
}

describe("findUnrenderedComponents", () => {
	it("reports new components that App.tsx never imports", async () => {
		const files = [
			{ path: "src/App.tsx", content: "export default function App() { return <main />; }" },
			{ path: "src/components/PricingCard.tsx", content: "export function PricingCard() {}" },
			{ path: "src/components/Toggle.tsx", content: "export function Toggle() {}" },
		];
		const known = new Set(files.map((file) => file.path));
		expect(await findUnrenderedComponents(inputWith(), plan, files, known)).toEqual([
			"src/components/PricingCard.tsx",
			"src/components/Toggle.tsx",
		]);
	});

	it("accepts components reached through imports", async () => {
		const files = [
			{ path: "src/App.tsx", content: 'import { PricingCard } from "./components/PricingCard";\nimport { Toggle } from "@/components/Toggle";' },
			{ path: "src/components/PricingCard.tsx", content: "export function PricingCard() {}" },
			{ path: "src/components/Toggle.tsx", content: "export function Toggle() {}" },
		];
		const known = new Set(files.map((file) => file.path));
		expect(await findUnrenderedComponents(inputWith(), plan, files, known)).toEqual([]);
	});

	it("collapses nested unrendered trees down to top-level root shells and wires only roots cleanly", async () => {
		const nestedPlan = {
			summary: "Linear UI",
			files: [
				{ path: "src/App.tsx", action: "edit", purpose: "", interface: "" },
				{ path: "src/components/shell/AppShell.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/shell/Sidebar.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/issues/ListView.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/issues/StatusIcon.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/palette/CommandPalette.tsx", action: "create", purpose: "", interface: "" },
			],
		} as never;
		const files = [
			{ path: "src/App.tsx", content: "export default function App() { return <div>Starter</div>; }" },
			{
				path: "src/components/shell/AppShell.tsx",
				content:
					'import { Sidebar } from "./Sidebar";\nimport { ListView } from "../issues/ListView";\nimport { CommandPalette } from "@/components/palette/CommandPalette";\nexport function AppShell() { return null; }',
			},
			{ path: "src/components/shell/Sidebar.tsx", content: "export function Sidebar() { return null; }" },
			{
				path: "src/components/issues/ListView.tsx",
				content: 'import { StatusIcon } from "./StatusIcon";\nexport function ListView() { return null; }',
			},
			{ path: "src/components/issues/StatusIcon.tsx", content: "export function StatusIcon() { return null; }" },
			{ path: "src/components/palette/CommandPalette.tsx", content: "export function CommandPalette() { return null; }" },
		];
		const known = new Set(files.map((f) => f.path));

		const allUnrendered = await findUnrenderedComponents(inputWith(), nestedPlan, files, known);
		expect(allUnrendered).toHaveLength(5);

		const roots = await findUnrenderedRootComponents(inputWith(), nestedPlan, files, known);
		expect(roots).toEqual(["src/components/shell/AppShell.tsx"]);

		let capturedUserPrompt = "";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
				capturedUserPrompt = body.messages[0]?.content ?? "";
				return new Response(
					JSON.stringify({
						content: [
							{
								type: "text",
								text: 'import { AppShell } from "./components/shell/AppShell";\nexport default function App() { return <AppShell />; }',
							},
						],
						stop_reason: "end_turn",
						usage: { input_tokens: 100, output_tokens: 40 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}),
		);

		try {
			const wired = await wireUnrenderedComponents(
				"test-key",
				{ mode: "frontend", existingPaths: ["src/App.tsx"], protectedPaths: [], readExisting: async () => null } as never,
				nestedPlan,
				files,
				[],
				new AbortController().signal,
			);
			const problemSection = capturedUserPrompt.split("Your previous output has these problems")[1] ?? "";
			expect(problemSection).toContain("src/components/shell/AppShell.tsx");
			expect(problemSection).not.toContain("StatusIcon.tsx");
			expect(problemSection).not.toContain("Sidebar.tsx");
			expect(wired.find((f) => f.path === "src/App.tsx")?.content).toContain("<AppShell />");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("skips orphaned duplicate Header/CommandMenu files when App.tsx already mounts AppShell chrome", async () => {
		const dupPlan = {
			summary: "Linear UI",
			files: [
				{ path: "src/App.tsx", action: "edit", purpose: "", interface: "" },
				{ path: "src/components/shell/AppShell.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/shell/TopHeader.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/shell/Header.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/overlays/CommandPalette.tsx", action: "create", purpose: "", interface: "" },
				{ path: "src/components/overlays/CommandMenu.tsx", action: "create", purpose: "", interface: "" },
			],
		} as never;
		const files = [
			{
				path: "src/App.tsx",
				content: 'import { AppShell } from "./components/shell/AppShell";\nexport default function App() { return <AppShell />; }',
			},
			{
				path: "src/components/shell/AppShell.tsx",
				content:
					'import { TopHeader } from "./TopHeader";\nimport { CommandPalette } from "../overlays/CommandPalette";\nexport function AppShell() { return null; }',
			},
			{ path: "src/components/shell/TopHeader.tsx", content: "export function TopHeader() { return null; }" },
			{ path: "src/components/shell/Header.tsx", content: "export function Header() { return null; }" },
			{ path: "src/components/overlays/CommandPalette.tsx", content: "export function CommandPalette() { return null; }" },
			{ path: "src/components/overlays/CommandMenu.tsx", content: "export function CommandMenu() { return null; }" },
		];
		const known = new Set(files.map((f) => f.path));
		expect(await findUnrenderedComponents(inputWith(), dupPlan, files, known)).toEqual([]);
	});
});
