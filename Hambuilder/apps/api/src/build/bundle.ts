// Builds a project's source into the one Worker script that deploys it, inside the API Worker.
// The client is bundled with esbuild and served from the Worker's assets map, and the project's own
// Worker entry (src/worker.ts or src/index.ts) receives /api/* requests. Packages resolve to pinned
// esm.sh builds, the same sources the preview uses, so the deployed app matches the preview.
import * as esbuild from "../../vendor/esbuild-wasm/esm/browser";
import esbuildWasm from "../../vendor/esbuild-wasm/esbuild.wasm";
import { PINNED_VERSIONS } from "../templates/registry";
import { BuildFailedError } from "./errors";
import { compileStylesheet, usesTailwind } from "./tailwind";

export { BuildFailedError };

const CLIENT_ENTRY = "__client__.tsx";
const WORKER_ENTRY = "__worker__.ts";
const CDN = "https://esm.sh";
const MAX_SCRIPT_BYTES = 9 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

// Versions shared by every import so that react, react-dom and the router use one copy of React.
const PACKAGE_VERSIONS: Record<string, string> = {
	react: PINNED_VERSIONS.react,
	"react-dom": PINNED_VERSIONS.reactDom,
	"react-router-dom": PINNED_VERSIONS.reactRouterDom,
	"lucide-react": PINNED_VERSIONS.lucideReact,
	hono: PINNED_VERSIONS.hono,
	zod: PINNED_VERSIONS.zod,
};

let esbuildReady: Promise<void> | undefined;
function ensureEsbuild(): Promise<void> {
	esbuildReady ??= esbuild
		.initialize({ wasmModule: esbuildWasm, worker: false })
		.catch((error: unknown) => {
			esbuildReady = undefined;
			throw error;
		});
	return esbuildReady;
}

function normalizePath(path: string): string {
	const out: string[] = [];
	for (const segment of path.split("/")) {
		if (!segment || segment === ".") continue;
		if (segment === "..") out.pop();
		else out.push(segment);
	}
	return out.join("/");
}

function dirOf(path: string): string {
	const index = path.lastIndexOf("/");
	return index === -1 ? "" : path.slice(0, index);
}

const EXTENSIONS = ["", ".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];

function resolveProjectPath(files: Map<string, string>, base: string): string | undefined {
	return EXTENSIONS.map((extension) => `${base}${extension}`).find((candidate) => files.has(candidate));
}

function loaderFor(path: string): esbuild.Loader {
	// Stylesheets are compiled by Tailwind, so a client import of one contributes nothing to the script.
	if (path.endsWith(".css")) return "empty";
	if (path.endsWith(".tsx")) return "tsx";
	if (path.endsWith(".ts")) return "ts";
	if (path.endsWith(".jsx")) return "jsx";
	return "js";
}

// Bare package names become pinned esm.sh URLs. Absolute and relative esm.sh imports resolve against their URL.
function packageUrl(spec: string): string {
	const parts = spec.split("/");
	const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
	const subpath = spec.slice(name.length);
	const version = PACKAGE_VERSIONS[name];
	const deps = `react@${PINNED_VERSIONS.react},react-dom@${PINNED_VERSIONS.reactDom}`;
	return `${CDN}/${name}${version ? `@${version}` : ""}${subpath}?target=es2022&deps=${deps}`;
}

type SourceSet = {
	files: Map<string, string>;
	virtual: Map<string, string>;
	fetchModule: (url: string) => Promise<string>;
};

function sourcePlugin(sources: SourceSet): esbuild.Plugin {
	const remoteCache = new Map<string, Promise<string>>();
	return {
		name: "hambuilder-sources",
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (args.kind === "entry-point") {
					if (sources.virtual.has(args.path)) return { path: args.path, namespace: "virtual" };
					const entry = resolveProjectPath(sources.files, normalizePath(args.path));
					return entry ? { path: entry, namespace: "project" } : undefined;
				}
				if (/^https?:\/\//.test(args.path)) return { path: args.path, namespace: "cdn" };
				if (args.namespace === "cdn") {
					return { path: new URL(args.path, args.importer).href, namespace: "cdn" };
				}
				if (args.path.startsWith(".") || args.path.startsWith("/")) {
					const base = args.path.startsWith("/")
						? normalizePath(args.path)
						: normalizePath(`${dirOf(args.importer)}/${args.path}`);
					const project = resolveProjectPath(sources.files, base);
					if (project) return { path: project, namespace: "project" };
					if (sources.virtual.has(base)) return { path: base, namespace: "virtual" };
					return undefined;
				}
				return { path: packageUrl(args.path), namespace: "cdn" };
			});
			build.onLoad({ filter: /.*/, namespace: "project" }, (args) => ({
				contents: sources.files.get(args.path),
				loader: loaderFor(args.path),
			}));
			build.onLoad({ filter: /.*/, namespace: "virtual" }, (args) => ({
				contents: sources.virtual.get(args.path),
				loader: loaderFor(args.path),
			}));
			build.onLoad({ filter: /.*/, namespace: "cdn" }, (args) => {
				let text = remoteCache.get(args.path);
				if (!text) {
					text = sources.fetchModule(args.path);
					remoteCache.set(args.path, text);
				}
				return text.then((contents) => ({ contents, loader: "js" as const }));
			});
		},
	};
}

async function compile(options: esbuild.BuildOptions): Promise<string> {
	try {
		const result = await esbuild.build({
			bundle: true,
			write: false,
			format: "esm",
			target: "es2022",
			minify: true,
			jsx: "automatic",
			define: { "process.env.NODE_ENV": '"production"' },
			logLevel: "silent",
			...options,
		});
		const output = result.outputFiles?.[0];
		if (!output) throw new BuildFailedError("The build produced no output.");
		return output.text;
	} catch (error) {
		if (error instanceof BuildFailedError) throw error;
		const first = (error as { errors?: { text: string; location?: { file: string; line: number } | null }[] }).errors?.[0];
		const where = first?.location ? ` (${first.location.file}:${first.location.line})` : "";
		throw new BuildFailedError(`The app did not build: ${first?.text ?? "unknown error"}${where}`);
	}
}

function clientEntrySource(): string {
	return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./src/App";

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element.");
createRoot(root).render(<StrictMode><App /></StrictMode>);
`;
}

function indexHtml(hasStylesheet: boolean): string {
	return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>App</title>
    ${hasStylesheet ? '<link rel="stylesheet" href="/assets/app.css" />' : ""}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/app.js"></script>
  </body>
</html>`;
}

function workerWrapperSource(workerEntry: string | null, assets: Record<string, { type: string; body: string }>): string {
	const workerImport = workerEntry ? `import worker from "./${workerEntry}";` : "const worker: { fetch: (request: Request, env: unknown, ctx: unknown) => Response | Promise<Response> } | null = null;";
	return `${workerImport}

const ASSETS: Record<string, { type: string; body: string }> = ${JSON.stringify(assets)};

export default {
  async fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      if (!worker) return Response.json({ error: "Not found." }, { status: 404 });
      return worker.fetch(request, env, ctx);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed.", { status: 405 });
    }
    const last = url.pathname.split("/").pop() ?? "";
    const asset = ASSETS[url.pathname] ?? (last.includes(".") ? undefined : ASSETS["/index.html"]);
    if (!asset) return new Response("Not found.", { status: 404 });
    return new Response(request.method === "HEAD" ? null : asset.body, {
      headers: {
        "content-type": asset.type,
        "x-content-type-options": "nosniff",
        "cache-control": asset.type.startsWith("text/html") ? "no-cache" : "public, max-age=300",
      },
    });
  },
};
`;
}

async function minifyCss(css: string): Promise<string> {
	const result = await esbuild.transform(css, { loader: "css", minify: true, logLevel: "silent" });
	return result.code;
}

async function fetchModuleText(url: string): Promise<string> {
	const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	if (!res.ok) throw new BuildFailedError(`Could not load a package the app imports (HTTP ${res.status}).`);
	return res.text();
}

// Returns the Worker module that deploys the project. Throws BuildFailedError with a message the user can act on.
export async function buildDeployableWorker(
	files: { path: string; content: string }[],
	options: { fetchModule?: (url: string) => Promise<string> } = {},
): Promise<string> {
	await ensureEsbuild();
	const sourceFiles = new Map(files.map((file) => [normalizePath(file.path), file.content]));
	const virtual = new Map<string, string>();
	// A project without a screen (for example an API-only app) deploys only its Worker routes.
	const hasClient = sourceFiles.has("src/main.tsx") || sourceFiles.has("src/App.tsx");
	const clientEntry = sourceFiles.has("src/main.tsx") ? "src/main.tsx" : CLIENT_ENTRY;
	if (hasClient && clientEntry === CLIENT_ENTRY) virtual.set(CLIENT_ENTRY, clientEntrySource());

	const sources: SourceSet = { files: sourceFiles, virtual, fetchModule: options.fetchModule ?? fetchModuleText };
	const plugins = [sourcePlugin(sources)];

	const assets: Record<string, { type: string; body: string }> = {};
	if (hasClient) {
		const clientJs = await compile({ entryPoints: [clientEntry], platform: "browser", plugins });
		const hasStylesheet = usesTailwind(sourceFiles);
		const html = indexHtml(hasStylesheet);
		assets["/"] = { type: "text/html; charset=utf-8", body: html };
		assets["/index.html"] = { type: "text/html; charset=utf-8", body: html };
		assets["/assets/app.js"] = { type: "text/javascript; charset=utf-8", body: clientJs };
		if (hasStylesheet) {
			const css = await minifyCss(await compileStylesheet(sourceFiles));
			assets["/assets/app.css"] = { type: "text/css; charset=utf-8", body: css };
		}
	}
	const workerEntry = sourceFiles.has("src/worker.ts") ? "src/worker.ts" : sourceFiles.has("src/index.ts") ? "src/index.ts" : null;
	virtual.set(WORKER_ENTRY, workerWrapperSource(workerEntry, assets));

	const script = await compile({ entryPoints: [WORKER_ENTRY], platform: "neutral", plugins });
	if (new TextEncoder().encode(script).byteLength > MAX_SCRIPT_BYTES) {
		throw new BuildFailedError("The built app is too large to deploy.");
	}
	return script;
}
