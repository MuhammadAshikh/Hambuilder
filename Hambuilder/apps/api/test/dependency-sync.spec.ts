import { describe, expect, it } from "vitest";
import { DependencyError } from "@hambuilder/shared-types";
import { buildDeployableWorkerWithLock, BuildFailedError, type ModuleCache } from "../src/build/bundle";
import {
	assertTrustedRegistryUrl,
	cachedMetadataLookup,
	chooseCompatibleVersion,
	fetchPackageMetadata,
	METADATA_TTL_MS,
	syncDependencies,
	trimPackageMetadata,
	type MetadataLookup,
	type PackageMetadata,
	type PackageVersionInfo,
} from "../src/build/dependency-sync";

const REACT_PEERS = { react: ">=18", "react-dom": ">=18" };

function metadata(name: string, versions: Record<string, Partial<PackageVersionInfo>>): PackageMetadata {
	return {
		name,
		fetchedAt: Date.now(),
		versions: Object.fromEntries(
			Object.entries(versions).map(([version, info]) => [
				version,
				{ deprecated: false, dependencies: {}, peerDependencies: {}, optionalPeers: [], ...info },
			]),
		),
	};
}

const ROUTER = metadata("react-router", {
	"7.4.0": { peerDependencies: REACT_PEERS, optionalPeers: ["react-dom"] },
	"7.5.0": { peerDependencies: REACT_PEERS, optionalPeers: ["react-dom"] },
	"7.9.0": { peerDependencies: REACT_PEERS, optionalPeers: ["react-dom"] },
	"8.0.0": { peerDependencies: REACT_PEERS, deprecated: true },
	"8.1.0": { peerDependencies: { react: "^20" } },
});

const ROUTER_DOM = metadata("react-router-dom", {
	"7.5.0": { peerDependencies: REACT_PEERS, dependencies: { "react-router": "7.5.0" } },
});

function lookupFrom(...entries: PackageMetadata[]): MetadataLookup {
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	return async (name) => byName.get(name);
}

const importsRouter = { path: "src/App.tsx", content: 'import "react-router";\nexport default function App() { return null; }' };

describe("choosing versions", () => {
	it("picks the newest stable version that works with the app's React", () => {
		expect(chooseCompatibleVersion(ROUTER, { reactVersion: "19.3.1", constraints: [] })).toBe("7.9.0");
	});

	it("honours a range a declared package requires", () => {
		expect(chooseCompatibleVersion(ROUTER, { reactVersion: "19.3.1", constraints: ["7.5.0"] })).toBe("7.5.0");
	});

	it("returns null when no version fits", () => {
		expect(chooseCompatibleVersion(ROUTER, { reactVersion: "19.3.1", constraints: ["9.0.0"] })).toBeNull();
	});

	it("drops prerelease and malformed versions when reading registry metadata", () => {
		const trimmed = trimPackageMetadata(
			"pkg",
			{ versions: { "1.0.0": { dependencies: { a: "^1.0.0", bad: 3 } }, "2.0.0-beta.1": {}, "not-a-version": {} } },
			1,
		);
		expect(Object.keys(trimmed?.versions ?? {})).toEqual(["1.0.0"]);
		expect(trimmed?.versions["1.0.0"].dependencies).toEqual({ a: "^1.0.0" });
	});
});

describe("dependency sync", () => {
	it("declares an undeclared package at an exact, compatible version", async () => {
		const result = await syncDependencies([importsRouter], { lookup: lookupFrom(ROUTER) });
		expect(result.changed).toBe(true);
		expect(result.added).toEqual([{ name: "react-router", version: "7.9.0", source: "registry" }]);
		expect(JSON.parse(result.packageJson ?? "{}").dependencies).toEqual({ "react-router": "7.9.0" });
	});

	it("matches the version a declared package requires, so the app keeps one copy of a shared dependency", async () => {
		const result = await syncDependencies(
			[importsRouter, { path: "package.json", content: JSON.stringify({ dependencies: { "react-router-dom": "7.5.0" } }) }],
			{ lookup: lookupFrom(ROUTER, ROUTER_DOM) },
		);
		expect(result.added).toEqual([{ name: "react-router", version: "7.5.0", source: "registry" }]);
	});

	it("keeps declared pins exactly as written", async () => {
		const packageJson = JSON.stringify({ dependencies: { "react-router": "^7.4.0" } }, null, 2);
		const result = await syncDependencies([importsRouter, { path: "package.json", content: packageJson }], {
			lookup: lookupFrom(ROUTER),
		});
		expect(result).toEqual({ changed: false, packageJson: null, added: [] });
	});

	it("adds known catalog packages without a registry", async () => {
		const result = await syncDependencies([
			{ path: "src/App.tsx", content: 'import { z } from "zod";\nexport const schema = z.string();' },
		]);
		expect(result.added).toEqual([{ name: "zod", version: "4.3.6", source: "catalog" }]);
	});

	it("creates package.json when the app imports a package and the project has none", async () => {
		const result = await syncDependencies([{ path: "src/App.tsx", content: 'import "hono";' }]);
		expect(JSON.parse(result.packageJson ?? "{}")).toEqual({ dependencies: { hono: "4.12.9" } });
	});

	it("ignores type-only imports and non-package specifiers", async () => {
		const result = await syncDependencies([
			{
				path: "src/App.tsx",
				content: 'import type { Props } from "some-types";\nimport local from "./local";\nimport alias from "@/lib/x";\nimport "node:fs";',
			},
		]);
		expect(result.changed).toBe(false);
	});

	it("reports an import that has no registry entry", async () => {
		await expect(syncDependencies([importsRouter], { lookup: lookupFrom() })).rejects.toMatchObject({
			code: "unresolvable",
		});
	});

	it("reports a missing declaration when no registry is available", async () => {
		await expect(syncDependencies([importsRouter])).rejects.toMatchObject({ code: "missing" });
	});

	it("reports a conflict when no version works with the app's React", async () => {
		const legacy = metadata("legacy-ui", { "1.0.0": { peerDependencies: { react: "^17" } } });
		const legacyImport = { path: "src/App.tsx", content: "import \"legacy-ui\";" };
		await expect(syncDependencies([legacyImport], { lookup: lookupFrom(legacy) })).rejects.toMatchObject({
			code: "peer-conflict",
		});
	});

	it("rejects a declared pin whose React peer excludes the app's React", async () => {
		const legacy = metadata("legacy-ui", { "1.0.0": { peerDependencies: { react: "^17" } } });
		const packageJson = JSON.stringify({ dependencies: { "legacy-ui": "1.0.0" } });
		await expect(
			syncDependencies([{ path: "package.json", content: packageJson }], { lookup: lookupFrom(legacy) }),
		).rejects.toMatchObject({ code: "peer-conflict" });
	});

	it("stops after the addition limit so a project cannot trigger an unbounded number of changes", async () => {
		const entries = ["a-pkg", "b-pkg", "c-pkg"].map((name) => metadata(name, { "1.0.0": {} }));
		const files = [{ path: "src/App.tsx", content: 'import "a-pkg";\nimport "b-pkg";\nimport "c-pkg";' }];
		await expect(syncDependencies(files, { lookup: lookupFrom(...entries), maxAdditions: 2 })).rejects.toMatchObject({
			code: "limit",
		});
	});

	it("rejects package.json that is not an object", async () => {
		await expect(syncDependencies([{ path: "package.json", content: "[]" }])).rejects.toMatchObject({ code: "invalid" });
	});
});

describe("registry access", () => {
	it("refuses metadata from any origin other than the registry", () => {
		expect(() => assertTrustedRegistryUrl("https://example.com/pkg")).toThrow(DependencyError);
		expect(() => assertTrustedRegistryUrl("http://registry.npmjs.org/pkg")).toThrow(DependencyError);
		expect(assertTrustedRegistryUrl("https://registry.npmjs.org/pkg")).toBe("https://registry.npmjs.org/pkg");
	});

	it("reads scoped packages from the registry and does not follow redirects", async () => {
		const requested: string[] = [];
		const fakeFetch = (async (url: string, init: RequestInit) => {
			requested.push(url);
			expect(init.redirect).toBe("manual");
			return new Response(null, { status: 302, headers: { location: "https://example.com/x" } });
		}) as typeof fetch;
		await expect(fetchPackageMetadata("@scope/pkg", { fetch: fakeFetch })).rejects.toMatchObject({ code: "unresolvable" });
		expect(requested).toEqual(["https://registry.npmjs.org/@scope%2fpkg"]);
	});

	it("treats an unknown package as not found", async () => {
		const notFound = (async () => new Response("{}", { status: 404 })) as typeof fetch;
		await expect(fetchPackageMetadata("missing-pkg", { fetch: notFound })).resolves.toBeUndefined();
	});

	it("serves fresh metadata from the cache and falls back to stale metadata when the registry is down", async () => {
		let fetches = 0;
		const failing = async () => {
			fetches += 1;
			throw new DependencyError("offline", "unresolvable");
		};
		const memory = new Map<string, PackageMetadata>();
		const cache = {
			async get(name: string) {
				return memory.get(name);
			},
			async put(name: string, meta: PackageMetadata) {
				memory.set(name, meta);
			},
		};
		const fresh = metadata("react-router", { "7.9.0": {} });
		fresh.fetchedAt = Date.now();
		memory.set("react-router", fresh);
		const lookup = cachedMetadataLookup(failing, cache);
		expect(await lookup("react-router")).toBe(fresh);
		expect(fetches).toBe(0);

		const stale = { ...fresh, fetchedAt: Date.now() - METADATA_TTL_MS - 1 };
		memory.set("react-router", stale);
		expect(await cachedMetadataLookup(failing, cache)("react-router")).toBe(stale);
		expect(fetches).toBe(1);
	});
});

describe("build integration", () => {
	const MODULE = [
		"export const jsx = () => null, jsxs = () => null, jsxDEV = () => null, Fragment = null;",
		"export const StrictMode = null, createElement = () => null, createRoot = () => ({ render() {} });",
		"export class Hono { get() { return this; } fetch() { return new Response(ok); } }",
		"export default {};",
	].join("\n");
	const modules: ModuleCache = {
		async get() {
			return undefined;
		},
		async put() {},
	};
	const fetchModule = async () => MODULE;

	it("builds an app whose undeclared package is declared, and records the chosen version in the lock", async () => {
		const built = await buildDeployableWorkerWithLock([importsRouter], {
			fetchModule,
			moduleCache: modules,
			lookupPackage: lookupFrom(ROUTER),
		});
		expect(built.lock.dependencies["react-router"]).toEqual({ version: "7.9.0", source: "manifest" });
	});

	it("fails the build with a message when the package cannot be declared", async () => {
		await expect(buildDeployableWorkerWithLock([importsRouter], { fetchModule })).rejects.toThrow(BuildFailedError);
	});
});

describe("version ranges", () => {
	it("matches the npm range forms used by package.json and peerDependencies", async () => {
		const { satisfiesRange } = await import("../src/build/semver-range");
		const cases: [string, string, boolean][] = [
			["19.3.1", ">=18", true],
			["17.0.2", ">=18", false],
			["19.3.1", "^19.0.0", true],
			["20.0.0", "^19.0.0", false],
			["0.2.5", "^0.2.3", true],
			["0.3.0", "^0.2.3", false],
			["1.2.9", "~1.2.3", true],
			["1.3.0", "~1.2.3", false],
			["18.2.0", "^17 || ^18", true],
			["16.0.0", "^17 || ^18", false],
			["7.5.0", "7", true],
			["8.0.0", "7.x", false],
			["5.1.0", "5.1.0 - 5.2.0", true],
			["5.3.0", "5.1.0 - 5.2.0", false],
			["19.0.0-rc.1", ">=18", false],
			["19.3.1", "latest", false],
		];
		for (const [version, range, expected] of cases) {
			expect(satisfiesRange(version, range), `${version} ${range}`).toBe(expected);
		}
	});
});
