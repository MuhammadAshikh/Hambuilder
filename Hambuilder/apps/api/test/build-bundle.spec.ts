import { describe, expect, it } from "vitest";
import { buildDeployableWorker, BuildFailedError } from "../src/build/bundle";
import { STARTER_TEMPLATES } from "../src/templates/registry";

// Stub package loader: returns a tiny module per URL, so tests never touch the network.
function stubModules(requested: string[]) {
	return async (url: string) => {
		requested.push(url);
		// Exports every name the templates import, so the bundle links without the network.
		return [
			"export const jsx = () => null, jsxs = () => null, jsxDEV = () => null, Fragment = null;",
			"export const StrictMode = null, createElement = () => null, createRoot = () => ({ render() {} });",
			"export class Hono { get() { return this; } fetch() { return new Response(ok); } }",
			"export default {};",
		].join("\n");
	};
}

describe("buildDeployableWorker", () => {
	it("bundles a worker and client, and serves the client through the worker", async () => {
		const requested: string[] = [];
		const script = await buildDeployableWorker(
			[
				{ path: "src/App.tsx", content: "export default function App() { return <main className='p-4'>Hi</main>; }" },
				{ path: "src/worker.ts", content: "export default { fetch() { return new Response('api'); } };" },
			],
			{ fetchModule: stubModules(requested) },
		);
		expect(script).toContain("/assets/app.js");
		expect(script).not.toContain("cdn.tailwindcss.com");
		expect(script).toContain("/assets/app.css");
		expect(script).toContain("/api");
		expect(requested.some((url) => url.startsWith("https://esm.sh/react@19.3.1"))).toBe(true);
	});

	it("compiles Tailwind for the classes the app uses, without a CDN", async () => {
		const script = await buildDeployableWorker(
			[{ path: "src/App.tsx", content: "export default function App() { return <main className='p-4 hover:text-blue-600'>Hi</main>; }" }],
			{ fetchModule: stubModules([]) },
		);
		expect(script).toContain("/assets/app.css");
		expect(script).toContain(".p-4");
		expect(script).toContain("hover\\\\:text-blue-600");
		expect(script).not.toContain("cdn.tailwindcss.com");
	});

	it("uses the project's own Tailwind stylesheet and its theme", async () => {
		const script = await buildDeployableWorker(
			[
				{ path: "src/index.css", content: '@import "tailwindcss";\n@theme { --color-brand: #ff5500; }' },
				{ path: "src/main.tsx", content: "import './index.css';\nexport default function App() { return <main className='bg-brand'>Hi</main>; }" },
			],
			{ fetchModule: stubModules([]) },
		);
		expect(script).toContain("--color-brand");
		expect(script).toContain(".bg-brand");
	});

	it("omits the stylesheet when the app uses no Tailwind classes", async () => {
		const script = await buildDeployableWorker(
			[{ path: "src/App.tsx", content: "export default function App() { return <main>Hi</main>; }" }],
			{ fetchModule: stubModules([]) },
		);
		expect(script).not.toContain("/assets/app.css");
	});

	it("reports a stylesheet import the builder cannot load as a build failure", async () => {
		await expect(
			buildDeployableWorker(
				[
					{ path: "src/index.css", content: '@import "tailwindcss";\n@import "./other.css";' },
					{ path: "src/App.tsx", content: "export default () => <main className='p-1' />;" },
				],
				{ fetchModule: stubModules([]) },
			),
		).rejects.toThrow(BuildFailedError);
	});

	it("maps bare package imports to pinned esm.sh URLs", async () => {
		const requested: string[] = [];
		await buildDeployableWorker(
			[
				{ path: "src/worker.ts", content: "import { Hono } from 'hono';\nexport default new Hono();" },
				{ path: "src/App.tsx", content: "export default function App() { return null; }" },
			],
			{ fetchModule: stubModules(requested) },
		);
		expect(requested.some((url) => url.startsWith("https://esm.sh/hono@4.12.9?target=es2022"))).toBe(true);
	});

	it("reports a missing project import as a build failure", async () => {
		await expect(
			buildDeployableWorker([{ path: "src/App.tsx", content: "import X from './Missing'; export default X;" }], {
				fetchModule: stubModules([]),
			}),
		).rejects.toBeInstanceOf(BuildFailedError);
	});
});

const LIVE = process.env.LIVE_CDN_TESTS === "1";
describe.skipIf(!LIVE)("live build of the starter templates (network)", () => {
	for (const id of ["react-vite-tailwind", "fullstack-cloudflare", "hono-api"] as const) {
		it(`builds ${id}`, async () => {
			const script = await buildDeployableWorker(STARTER_TEMPLATES[id].files, {});
			expect(script.length).toBeGreaterThan(1000);
		}, 120_000);
	}
});

describe("built Worker routing", () => {
	it("serves the app, sends /api to the project worker, and falls back to the app page", async () => {
		const script = await buildDeployableWorker(
			[
				{ path: "src/App.tsx", content: "export default function App() { return <main>Hi</main>; }" },
				{ path: "src/worker.ts", content: "export default { fetch(request: Request) { return new Response('api:' + new URL(request.url).pathname); } };" },
			],
			{ fetchModule: stubModules([]) },
		);
		// The bundle has no imports: evaluate it and take the default export it ends with.
		const exported = /export\{(\w+) as default\};?\s*$/.exec(script);
		if (!exported) throw new Error("bundle has no default export");
		const mod = new Function(`${script.slice(0, exported.index)}return ${exported[1]};`)() as {
			fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response>;
		};
		const get = (path: string) => mod.fetch(new Request(`https://app.test${path}`), {}, {});

		const page = await get("/");
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
		expect(await page.text()).toContain("/assets/app.js");

		const js = await get("/assets/app.js");
		expect(js.headers.get("content-type")).toContain("javascript");

		expect(await (await get("/api/items")).text()).toBe("api:/api/items");
		expect(await (await get("/projects/1")).text()).toContain("/assets/app.js");
		expect((await get("/missing.png")).status).toBe(404);
	});
});
