// Registry failure handling, excessive-lookup protection, and the one import parser the builder, the generator and
// the sync share.
import { describe, expect, it, vi } from "vitest";
import { DependencyError, collectPackageImports, importSpecifiersOf } from "@hambuilder/shared-types";
import { findImportProblems, findMissingJsxPropProblems, findNestedShellProblems, findSyntaxErrors, formatTypeScriptContractSummary } from "../src/ai/code-validation";
import {
	cachedMetadataLookup,
	fetchPackageMetadata,
	RegistryUnavailableError,
	syncDependencies,
	type PackageMetadata,
} from "../src/build/dependency-sync";

const META: PackageMetadata = {
	name: "left-pad",
	fetchedAt: Date.now(),
	versions: { "1.0.0": { deprecated: false, dependencies: {}, peerDependencies: {}, optionalPeers: [] } },
};

describe("registry failures", () => {
	it("reports a timeout, a 429 and a 5xx as the registry being unavailable", async () => {
		const throttled = fetchPackageMetadata("left-pad", {
			fetch: async () => new Response("slow down", { status: 429 }),
		});
		await expect(throttled).rejects.toBeInstanceOf(RegistryUnavailableError);
		const failing = fetchPackageMetadata("left-pad", {
			fetch: async () => new Response("oops", { status: 503 }),
		});
		await expect(failing).rejects.toBeInstanceOf(RegistryUnavailableError);
		const unreachable = fetchPackageMetadata("left-pad", {
			fetch: async () => {
				throw new TypeError("network down");
			},
		});
		await expect(unreachable).rejects.toBeInstanceOf(RegistryUnavailableError);
	});

	it("does not treat a 404 as an outage", async () => {
		const missing = await fetchPackageMetadata("left-pad", { fetch: async () => new Response("", { status: 404 }) });
		expect(missing).toBeUndefined();
	});

	it("stops calling the registry for the rest of a sync once it is unavailable", async () => {
		const fetchMetadata = vi.fn(async (name: string): Promise<PackageMetadata | undefined> => {
			throw new RegistryUnavailableError(`down for ${name}`);
		});
		const lookup = cachedMetadataLookup(fetchMetadata, undefined);
		await expect(lookup("a-pkg")).rejects.toBeInstanceOf(RegistryUnavailableError);
		await expect(lookup("b-pkg")).rejects.toBeInstanceOf(RegistryUnavailableError);
		await expect(lookup("c-pkg")).rejects.toBeInstanceOf(RegistryUnavailableError);
		// One request was made. The others failed at once instead of waiting for another timeout each.
		expect(fetchMetadata).toHaveBeenCalledTimes(1);
	});

	it("still answers from a stale cache entry while the registry is unavailable", async () => {
		const stale = { ...META, fetchedAt: Date.now() - 3 * 24 * 60 * 60 * 1000 };
		const cache = { get: async () => stale, put: async () => undefined };
		const lookup = cachedMetadataLookup(
			async () => {
				throw new RegistryUnavailableError("down");
			},
			cache,
		);
		await expect(lookup("left-pad")).resolves.toEqual(stale);
	});

	it("fails a sync with a message, not after one timeout per package", async () => {
		const lookup = vi.fn(async (): Promise<PackageMetadata | undefined> => {
			throw new RegistryUnavailableError("Could not reach the package registry.");
		});
		const files = [{ path: "src/App.tsx", content: 'import "left-pad"; import "right-pad"; import "pad-three";' }];
		await expect(syncDependencies(files, { lookup })).rejects.toThrow(/Could not reach the package registry/);
		expect(lookup.mock.calls.length).toBeLessThanOrEqual(3);
	});
});

describe("ranges the builder cannot evaluate", () => {
	it("refuses a dependency range with a prerelease tag instead of guessing at it", async () => {
		const parent: PackageMetadata = {
			name: "parent-pkg",
			fetchedAt: Date.now(),
			versions: {
				"2.0.0": {
					deprecated: false,
					dependencies: { "child-pkg": ">=1.0.0-0" },
					peerDependencies: {},
					optionalPeers: [],
				},
			},
		};
		const child: PackageMetadata = { ...META, name: "child-pkg" };
		const lookup = async (name: string) => (name === "parent-pkg" ? parent : name === "child-pkg" ? child : undefined);
		const files = [
			{ path: "package.json", content: JSON.stringify({ dependencies: { "parent-pkg": "2.0.0" } }) },
			{ path: "src/App.tsx", content: 'import "child-pkg";' },
		];
		const failure = await syncDependencies(files, { lookup }).then(
			() => null,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(DependencyError);
		expect((failure as DependencyError).message).toMatch(/cannot evaluate/);
	});
});

describe("one import parser", () => {
	const source = [
		'import React from "react";',
		'import type { FC } from "@types/fc";',
		'import "left-pad/style.css";',
		'export * from "right-pad";',
		'const lazy = () => import("lazy-pkg");',
		'import { thing } from "./local";',
		'import { alias } from "@/lib/alias";',
	].join("\n");

	it("finds every specifier, marking the type-only one", () => {
		const specifiers = importSpecifiersOf(source);
		expect(specifiers.map((item) => item.specifier).sort()).toEqual(
			["react", "@types/fc", "left-pad/style.css", "right-pad", "lazy-pkg", "./local", "@/lib/alias"].sort(),
		);
		expect(specifiers.find((item) => item.specifier === "@types/fc")?.typeOnly).toBe(true);
	});

	it("collects run-time packages from the same parse, skipping type-only imports and local paths", () => {
		const names = collectPackageImports([{ path: "src/App.tsx", content: source }]);
		expect([...names].sort()).toEqual(["lazy-pkg", "left-pad", "react", "right-pad"]);
	});

	it("reports the same packages as the generation check, so the two cannot disagree", () => {
		const names = collectPackageImports([{ path: "src/App.tsx", content: source }]);
		const problems = findImportProblems(
			{ path: "src/App.tsx", content: source },
			new Set(["src/App.tsx"]),
			new Set(["react"]),
		).filter((problem) => problem.includes("not listed in package.json"));
		const reported = problems.map((problem) => /"([^"]+)" is imported/.exec(problem)?.[1]).sort();
		expect(reported).toEqual(["lazy-pkg", "left-pad", "right-pad"]);
		expect([...names]).toEqual(expect.arrayContaining(reported as string[]));
	});

	it("flags missing default exports on local source imports while allowing type imports and valid default/re-exports", () => {
		const filesByPath = new Map<string, string>([
			["src/pages/NamedOnly.tsx", "export function NamedOnly() { return <div />; }"],
			["src/pages/DefaultExport.tsx", "export default function DefaultExport() { return <div />; }"],
			["src/pages/Barrel.ts", 'export * from "./DefaultExport";'],
		]);
		const known = new Set(["src/App.tsx", ...filesByPath.keys()]);
		const problems = findImportProblems(
			{
				path: "src/App.tsx",
				content: [
					'import NamedOnly from "./pages/NamedOnly";',
					'import type TypeOnly from "./pages/NamedOnly";',
					'import DefaultExport from "./pages/DefaultExport";',
					'import Barrel from "./pages/Barrel";',
				].join("\n"),
			},
			known,
			new Set(),
			filesByPath,
		);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('imports default export from "./pages/NamedOnly" (src/pages/NamedOnly.tsx)');
	});

	it("flags missing named exports on local imports while allowing exported interfaces/types and star barrels", () => {
		const filesByPath = new Map<string, string>([
			[
				"src/state/store.tsx",
				'export interface Issue { id: string; key: string; }\nexport function useAppState() { return { issues: [] }; }\nexport const { toggle } = { toggle: () => {} };',
			],
			["src/state/barrel.ts", 'export * from "./store";'],
		]);
		const known = new Set(["src/App.tsx", ...filesByPath.keys()]);
		const problems = findImportProblems(
			{
				path: "src/App.tsx",
				content: [
					'import { Issue, useAppState, toggle, nonExistentFn } from "./state/store";',
					'import { AnythingFromBarrel } from "./state/barrel";',
				].join("\n"),
			},
			known,
			new Set(),
			filesByPath,
		);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('does not export "nonExistentFn"');
	});

	it("extracts TypeScript interfaces and function signatures without bodies via formatTypeScriptContractSummary", () => {
		const summary = formatTypeScriptContractSummary([
			{
				path: "src/state/useAppState.ts",
				content: [
					"export interface DisplayProps { showLabels: boolean; showAssignee: boolean; }",
					"export function DisplayPopover({ showLabels, showAssignee }: DisplayProps) { const secretImplementation = 12345; return null; }",
					"export const DEFAULT_DISPLAY: DisplayProps = { showLabels: true, showAssignee: true };",
				].join("\n"),
			},
		]);
		expect(summary).toContain("src/state/useAppState.ts");
		expect(summary).toContain("export interface DisplayProps { showLabels: boolean; showAssignee: boolean; }");
		expect(summary).toContain("export function DisplayPopover({ showLabels, showAssignee }: DisplayProps)");
		expect(summary).toContain("export const DEFAULT_DISPLAY: DisplayProps");
		expect(summary).not.toContain("secretImplementation");
	});

	it("detects duplicate nested Sidebar/Header chrome in pages when AppShell already provides chrome", () => {
		const files = [
			{
				path: "src/App.tsx",
				content: 'import { AppShell } from "./components/shell/AppShell";\nexport default function App() { return <AppShell />; }',
			},
			{
				path: "src/components/shell/AppShell.tsx",
				content: 'import { Sidebar } from "./Sidebar";\nimport { IssuesPage } from "../../pages/IssuesPage";\nexport function AppShell() { return null; }',
			},
			{ path: "src/components/shell/Sidebar.tsx", content: "export function Sidebar() { return null; }" },
			{
				path: "src/pages/IssuesPage.tsx",
				content: 'import { Sidebar } from "../components/shell/Sidebar";\nexport function IssuesPage() { return <Sidebar />; }',
			},
			{
				path: "src/pages/BoardPage.tsx",
				content: "export function BoardPage() { return <div />; }",
			},
		];
		const known = new Set(files.map((f) => f.path));
		const problems = findNestedShellProblems(files, known);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("src/pages/IssuesPage.tsx: renders duplicate navigation chrome");

		const stackedRootFiles = [
			{
				path: "src/App.tsx",
				content:
					'import { AppShell } from "./components/shell/AppShell";\nimport { Header } from "./components/shell/Header";\nimport { FilterDisplayBar } from "./components/workspace/FilterDisplayBar";\nexport default function App() { return <AppShell><Header /><FilterDisplayBar /></AppShell>; }',
			},
			{ path: "src/components/shell/AppShell.tsx", content: 'import { Sidebar } from "./Sidebar";\nexport function AppShell() { return null; }' },
			{ path: "src/components/shell/Sidebar.tsx", content: "export function Sidebar() { return null; }" },
			{ path: "src/components/shell/Header.tsx", content: "export function Header() { return null; }" },
			{ path: "src/components/workspace/FilterDisplayBar.tsx", content: "export function FilterDisplayBar() { return null; }" },
		];
		const stackedProblems = findNestedShellProblems(stackedRootFiles, new Set(stackedRootFiles.map((f) => f.path)));
		expect(stackedProblems).toHaveLength(1);
		expect(stackedProblems[0]).toContain("already renders Sidebar/Header chrome) AND also imports duplicate chrome");
	});

	it("flags non-ASCII import specifiers (e.g. Cyrillic Минус from lucide-react) immediately", () => {
		const problems = findImportProblems(
			{
				path: "src/lib/icons.ts",
				content: 'import { Search, Минус } from "lucide-react";',
			},
			new Set(["src/lib/icons.ts"]),
			new Set(["lucide-react"]),
		);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("non-ASCII identifier");
	});

	it("flags missing required non-optional JSX props while allowing slot-based AppShell wrappers and optional/defaulted props", () => {
		const files = [
			{
				path: "src/pages/IssuesPage.tsx",
				content:
					"interface Props { onOpenIssue: (id: string) => void; filter?: string; }\nexport function IssuesPage({ onOpenIssue, filter }: Props) { return null; }",
			},
			{
				path: "src/components/shell/SlotShell.tsx",
				content: "export function SlotShell({ sidebar, children }: { sidebar?: unknown; children: unknown }) { return null; }",
			},
			{
				path: "src/App.tsx",
				content:
					'import { IssuesPage } from "./pages/IssuesPage";\nimport { SlotShell } from "./components/shell/SlotShell";\nexport default function App() { return <SlotShell><IssuesPage /></SlotShell>; }',
			},
		];
		const known = new Set(files.map((f) => f.path));
		const propProblems = findMissingJsxPropProblems(files, known);
		expect(propProblems).toHaveLength(1);
		expect(propProblems[0]).toContain("<IssuesPage /> is missing required prop(s): onOpenIssue");
	});

	it("catches malformed CSS @import spanning rule blocks and unbalanced braces in findSyntaxErrors", () => {
		const validCss = {
			path: "src/index.css",
			content: ":root { --bg: #08090A; }\nbody { color: #F7F8F8; }",
		};
		const brokenImportCss = {
			path: "src/index.css",
			content: "@import url('https://fonts.googleapis.com/css2?family=Inter\n:root { --bg: #08090A; }\ndisplay=swap');",
		};
		expect(findSyntaxErrors([validCss])).toEqual([]);
		const errs = findSyntaxErrors([brokenImportCss]);
		expect(errs).toHaveLength(1);
		expect(errs[0]).toContain("src/index.css");
	});
});
