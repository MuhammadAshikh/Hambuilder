import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeManifest, resolveDependencyVersions } from "@hambuilder/shared-types";
import { buildDeployableWorkerWithLock, BuildFailedError, verifyStoredBuild, type ModuleCache } from "../src/build/bundle";
import { packageStoreKeys, r2ModuleCache } from "../src/storage/r2";

const MODULE_SOURCE = [
	"export const jsx = () => null, jsxs = () => null, jsxDEV = () => null, Fragment = null;",
	"export const StrictMode = null, createElement = () => null, createRoot = () => ({ render() {} });",
	"export class Hono { get() { return this; } fetch() { return new Response(ok); } }",
	"export default {};",
].join("\n");
const APP = { path: "src/App.tsx", content: "export default function App() { return <main className='p-4'>Hi</main>; }" };

// In-memory stand-in for an R2 bucket: enough of get/put/head for the package store.
function fakeBucket() {
	const objects = new Map<string, string>();
	const wrap = (key: string, text: string) => ({
		text: async () => text,
		customMetadata: undefined,
		key,
	});
	return {
		objects,
		async get(key: string) {
			const text = objects.get(key);
			return text === undefined ? null : wrap(key, text);
		},
		async put(key: string, value: string) {
			objects.set(key, value);
			return {};
		},
		async head(key: string) {
			return objects.has(key) ? {} : null;
		},
	} as unknown as R2Bucket & { objects: Map<string, string> };
}

function stubModules() {
	return async () => MODULE_SOURCE;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("content-addressed package store", () => {
	it("round-trips a package file through its URL index", async () => {
		const bucket = fakeBucket();
		const store = r2ModuleCache(bucket);
		await store.put("https://esm.sh/hono@4.12.9", "export {}");
		expect(await store.get("https://esm.sh/hono@4.12.9")).toBe("export {}");
		expect(await store.get("https://esm.sh/other@1.0.0")).toBeUndefined();
	});

	it("stores identical content once, under its SHA-256", async () => {
		const bucket = fakeBucket();
		const store = r2ModuleCache(bucket);
		await store.put("https://esm.sh/a@1.0.0", "same");
		await store.put("https://esm.sh/b@1.0.0", "same");
		const blobs = [...bucket.objects.keys()].filter((key) => key.startsWith("packages/sha256/"));
		expect(blobs).toHaveLength(1);
	});

	it("treats a corrupted blob as a miss and repairs it on the next write", async () => {
		const bucket = fakeBucket();
		const store = r2ModuleCache(bucket);
		await store.put("https://esm.sh/a@1.0.0", "original");
		const blobKey = [...bucket.objects.keys()].find((key) => key.startsWith("packages/sha256/"))!;
		bucket.objects.set(blobKey, "tampered");
		expect(await store.get("https://esm.sh/a@1.0.0")).toBeUndefined();
		await store.put("https://esm.sh/a@1.0.0", "original");
		expect(await store.get("https://esm.sh/a@1.0.0")).toBe("original");
	});

	it("treats a missing blob, a malformed index and a bad hash as misses", async () => {
		const bucket = fakeBucket();
		const store = r2ModuleCache(bucket);
		await store.put("https://esm.sh/a@1.0.0", "x");
		bucket.objects.clear();
		bucket.objects.set(await packageStoreKeys.index("https://esm.sh/a@1.0.0"), JSON.stringify({ sha256: "f".repeat(64) }));
		expect(await store.get("https://esm.sh/a@1.0.0")).toBeUndefined();
		bucket.objects.set(await packageStoreKeys.index("https://esm.sh/a@1.0.0"), "{not json");
		expect(await store.get("https://esm.sh/a@1.0.0")).toBeUndefined();
		bucket.objects.set(await packageStoreKeys.index("https://esm.sh/a@1.0.0"), JSON.stringify({ sha256: "../../etc" }));
		expect(await store.get("https://esm.sh/a@1.0.0")).toBeUndefined();
	});

	it("rebuilds with the CDN down when the cache is corrupted for one package file", async () => {
		const bucket = fakeBucket();
		const store = r2ModuleCache(bucket);
		const online = await buildDeployableWorkerWithLock([APP], { fetchModule: stubModules(), moduleCache: store });
		for (const key of [...bucket.objects.keys()]) if (key.startsWith("packages/sha256/")) bucket.objects.set(key, "corrupt");
		const outage = vi.fn(async () => {
			throw new Error("esm.sh unreachable");
		});
		await expect(
			buildDeployableWorkerWithLock([APP], { fetchModule: outage, moduleCache: store, previousLock: online.lock }),
		).rejects.toThrow(BuildFailedError);
		expect(outage).toHaveBeenCalled();
	});
});

describe("lock and stored build integrity", () => {
	it("records build options, the esbuild version and the hash of the output", async () => {
		const { script, lock } = await buildDeployableWorkerWithLock([APP], { fetchModule: stubModules() });
		expect(lock.lockfileVersion).toBe(2);
		expect(lock.toolchain.esbuild).toMatch(/^\d+\.\d+\.\d+/);
		expect(lock.toolchain.buildOptions.target).toBe("es2022");
		expect(await verifyStoredBuild(script, lock)).toBe(true);
		expect(await verifyStoredBuild(script + "\n// changed", lock)).toBe(false);
	});

	it("produces a production script with no runtime imports from any package host", async () => {
		const { script } = await buildDeployableWorkerWithLock(
			[
				APP,
				{ path: "src/worker.ts", content: "import { Hono } from 'hono'; export default new Hono();" },
			],
			{ fetchModule: stubModules() },
		);
		expect(script).not.toMatch(/\bfrom\s*["']https?:/);
		expect(script).not.toMatch(/import\(\s*["']https?:/);
		expect(script).not.toContain("esm.sh");
	});
});

describe("package origins and transfer limits", () => {
	it("rejects an import from an untrusted origin without fetching it", async () => {
		const fetchModule = vi.fn(async () => MODULE_SOURCE);
		await expect(
			buildDeployableWorkerWithLock(
				[{ path: "src/App.tsx", content: "import x from 'https://evil.example/pkg.js'; export default function App() { return <main>{String(x)}</main>; }" }],
				{ fetchModule },
			),
		).rejects.toThrow(/untrusted origin/);
		expect(fetchModule.mock.calls.some(([url]) => String(url).includes("evil.example"))).toBe(false);
	});

	it("follows a redirect only to a trusted origin", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(null, { status: 302, headers: { location: "https://evil.example/steal.js" } }),
		);
		await expect(buildDeployableWorkerWithLock([APP])).rejects.toThrow(/untrusted origin/);
	});

	it("refuses an endless redirect chain", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () => new Response(null, { status: 302, headers: { location: "https://esm.sh/loop.js" } }),
		);
		await expect(buildDeployableWorkerWithLock([APP])).rejects.toThrow(/redirected too many times/);
	});

	it("rejects a package file whose declared size is over the limit", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(MODULE_SOURCE, { status: 200, headers: { "content-length": String(3 * 1024 * 1024) } }),
		);
		await expect(buildDeployableWorkerWithLock([APP])).rejects.toThrow(/too large/);
	});

	it("rejects a package file that grows past the limit while streaming", async () => {
		const big = "x".repeat(2 * 1024 * 1024 + 10);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(big, { status: 200 }));
		await expect(buildDeployableWorkerWithLock([APP])).rejects.toThrow(/too large/);
	});

	it("reports an HTTP error from the CDN as a build failure", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("down", { status: 503 }));
		await expect(buildDeployableWorkerWithLock([APP])).rejects.toThrow(/HTTP 503/);
	});
});

describe("preview consistency and manifest normalization", () => {
	it("resolves the same exact versions the lock records for the same manifest", async () => {
		const manifest = { "date-fns": "^4.1.0", zod: "4.3.6" };
		const { lock } = await buildDeployableWorkerWithLock(
			[
				{ path: "package.json", content: JSON.stringify({ dependencies: manifest }) },
				{ path: "src/App.tsx", content: "import { format } from 'date-fns'; export default function App() { return <main>{format(new Date(), 'yyyy')}</main>; }" },
			],
			{ fetchModule: async (url) => (url.includes("date-fns") ? "export function format() { return ''; }" : MODULE_SOURCE) },
		);
		const previewVersions = Object.fromEntries([...resolveDependencyVersions(manifest)].map(([name, dep]) => [name, dep.version]));
		for (const [name, version] of Object.entries(previewVersions)) {
			expect(lock.dependencies[name]?.version, name).toBe(version);
		}
	});

	it("normalizes ranges to exact versions and refuses unpinnable ones", () => {
		expect(normalizeManifest({ "date-fns": "^4.1.0", zod: "~4.3.6" })).toEqual({ "date-fns": "4.1.0", zod: "4.3.6" });
		expect(() => normalizeManifest({ "date-fns": "latest" })).toThrow();
	});
});

// Keeps the cache type used by the build visible to these tests.
export type _ModuleCache = ModuleCache;
