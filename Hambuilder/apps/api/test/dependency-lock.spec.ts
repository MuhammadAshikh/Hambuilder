import { describe, expect, it } from "vitest";
import { DependencyError, CATALOG_VERSIONS, pinnedVersionOf, resolveDependencyVersions } from "@hambuilder/shared-types";
import { buildDeployableWorker, buildDeployableWorkerWithLock, BuildFailedError, type ModuleCache } from "../src/build/bundle";
import { PINNED_VERSIONS, STARTER_TEMPLATES } from "../src/templates/registry";

const MODULE_SOURCE = [
	"export const jsx = () => null, jsxs = () => null, jsxDEV = () => null, Fragment = null;",
	"export const StrictMode = null, createElement = () => null, createRoot = () => ({ render() {} });",
	"export class Hono { get() { return this; } fetch() { return new Response(ok); } }",
	"export default {};",
].join("\n");

function stubModules(requested: string[] = []) {
	return async (url: string) => {
		requested.push(url);
		return MODULE_SOURCE;
	};
}

function memoryCache(): ModuleCache & { entries: Map<string, string> } {
	const entries = new Map<string, string>();
	return {
		entries,
		async get(url) {
			return entries.get(url);
		},
		async put(url, text) {
			entries.set(url, text);
		},
	};
}

const APP = { path: "src/App.tsx", content: "export default function App() { return <main>Hi</main>; }" };

describe("version pinning", () => {
	it("pins exact, caret and tilde specifiers to the version they name", () => {
		expect(pinnedVersionOf("4.1.0")).toBe("4.1.0");
		expect(pinnedVersionOf("^4.1.0")).toBe("4.1.0");
		expect(pinnedVersionOf("~2.0.3")).toBe("2.0.3");
		expect(pinnedVersionOf("1.0.0-beta.2")).toBe("1.0.0-beta.2");
	});

	it("rejects specifiers that cannot be pinned", () => {
		for (const spec of ["latest", "*", "x", ">=1.0.0", "^5", "1.x", "github:a/b", "file:../x", "workspace:*", "npm:other@1.0.0"]) {
			expect(pinnedVersionOf(spec), spec).toBeNull();
		}
	});

	it("gives manifest pins precedence over the catalog and keeps react and react-dom together", () => {
		const resolved = resolveDependencyVersions({ "date-fns": "4.1.0", zod: "^4.0.1" });
		expect(resolved.get("date-fns")).toEqual({ version: "4.1.0", source: "manifest" });
		expect(resolved.get("zod")?.version).toBe("4.0.1");
		expect(resolved.get("react")?.version).toBe(CATALOG_VERSIONS.react);
		expect(resolved.get("react-dom")?.version).toBe(CATALOG_VERSIONS.react);
	});

	it("refuses a react-dom that differs from react", () => {
		expect(() => resolveDependencyVersions({ react: "19.0.0", "react-dom": "19.3.1" })).toThrow(DependencyError);
	});

	it("refuses an unpinnable version, an invalid name and too many dependencies", () => {
		expect(() => resolveDependencyVersions({ "date-fns": "latest" })).toThrow(/cannot be pinned/);
		expect(() => resolveDependencyVersions({ "Bad Name": "1.0.0" })).toThrow(/not a valid package name/);
		const many = Object.fromEntries(Array.from({ length: 81 }, (_, i) => [`pkg-${i}`, "1.0.0"]));
		expect(() => resolveDependencyVersions(many)).toThrow(/at most 80/);
	});

	it("keeps the shared catalog in step with the starter template registry", () => {
		expect(CATALOG_VERSIONS.react).toBe(PINNED_VERSIONS.react);
		expect(CATALOG_VERSIONS["react-dom"]).toBe(PINNED_VERSIONS.reactDom);
		expect(CATALOG_VERSIONS["react-router-dom"]).toBe(PINNED_VERSIONS.reactRouterDom);
		expect(CATALOG_VERSIONS["lucide-react"]).toBe(PINNED_VERSIONS.lucideReact);
		expect(CATALOG_VERSIONS.hono).toBe(PINNED_VERSIONS.hono);
		expect(CATALOG_VERSIONS.zod).toBe(PINNED_VERSIONS.zod);
	});

	it("resolves every starter template's package.json without error", () => {
		for (const template of Object.values(STARTER_TEMPLATES)) {
			const pkg = template.files.find((file) => file.path === "package.json");
			if (!pkg) continue;
			const parsed = JSON.parse(pkg.content) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
			expect(() => resolveDependencyVersions({ ...parsed.devDependencies, ...parsed.dependencies }), template.id).not.toThrow();
		}
	});
});

describe("dependency lock", () => {
	it("records the exact versions and a SHA-256 for every package file, and is deterministic", async () => {
		const first = await buildDeployableWorkerWithLock([APP, { path: "src/worker.ts", content: "import { Hono } from 'hono'; export default new Hono();" }], {
			fetchModule: stubModules(),
		});
		const second = await buildDeployableWorkerWithLock([APP, { path: "src/worker.ts", content: "import { Hono } from 'hono'; export default new Hono();" }], {
			fetchModule: stubModules(),
		});
		expect(first.lock.lockfileVersion).toBe(2);
		expect(first.lock.dependencies.hono).toEqual({ version: "4.12.9", source: "catalog" });
		const urls = Object.keys(first.lock.modules);
		expect(urls.length).toBeGreaterThan(0);
		for (const url of urls) {
			expect(url).toContain("@");
			expect(first.lock.modules[url].sha256).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(second.lock).toEqual(first.lock);
		expect(second.script).toEqual(first.script);
	});

	it("fails the build for a package file that changed since the locked build", async () => {
		const first = await buildDeployableWorkerWithLock([APP], { fetchModule: stubModules() });
		await expect(
			buildDeployableWorkerWithLock([APP], {
				fetchModule: async () => `${MODULE_SOURCE}\nexport const tampered = true;`,
				previousLock: first.lock,
			}),
		).rejects.toThrow(/changed since the last build/);
	});

	it("rebuilds from cached package files when the CDN is unreachable", async () => {
		const cache = memoryCache();
		const online = await buildDeployableWorkerWithLock([APP], { fetchModule: stubModules(), moduleCache: cache });
		expect(cache.entries.size).toBe(Object.keys(online.lock.modules).length);

		const offline = await buildDeployableWorkerWithLock([APP], {
			fetchModule: async () => {
				throw new Error("network down");
			},
			moduleCache: cache,
			previousLock: online.lock,
		});
		expect(offline.script).toEqual(online.script);
		expect(offline.lock).toEqual(online.lock);
	});

	it("fails with a build error, not a latest-version fallback, when the CDN is unreachable and nothing is cached", async () => {
		await expect(
			buildDeployableWorker([APP], {
				fetchModule: async () => {
					throw new BuildFailedError("Could not load a package the app imports (HTTP 503).");
				},
			}),
		).rejects.toBeInstanceOf(BuildFailedError);
	});

	it("refuses a project whose package.json pins a version that cannot be resolved", async () => {
		await expect(
			buildDeployableWorker([APP, { path: "package.json", content: JSON.stringify({ dependencies: { "date-fns": "latest" } }) }], {
				fetchModule: stubModules(),
			}),
		).rejects.toThrow(BuildFailedError);
	});

	it("uses the manifest's exact version for a package the app imports", async () => {
		const requested: string[] = [];
		await buildDeployableWorker(
			[
				{ path: "src/App.tsx", content: "import { format } from 'date-fns'; export default function App() { return <main>{format(new Date(), 'yyyy')}</main>; }" },
				{ path: "package.json", content: JSON.stringify({ dependencies: { "date-fns": "^4.1.0" } }) },
			],
			{
				fetchModule: async (url) => {
					requested.push(url);
					return url.includes("date-fns") ? "export function format() { return '2026'; }" : MODULE_SOURCE;
				},
			},
		);
		expect(requested.some((url) => url.startsWith("https://esm.sh/date-fns@4.1.0"))).toBe(true);
	});

	it("rejects a manifest that is not valid JSON", async () => {
		await expect(buildDeployableWorker([APP, { path: "package.json", content: "{" }], { fetchModule: stubModules() })).rejects.toThrow(
			/not valid JSON/,
		);
	});
});
