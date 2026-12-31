// Builds a project's source into the one Worker script that deploys it, inside the API Worker.
// The client is bundled with esbuild and served from the Worker's assets map, and the project's own
// Worker entry (src/worker.ts or src/index.ts) receives /api/* requests. Packages resolve to pinned
// esm.sh builds, the same sources the preview uses, so the deployed app matches the preview.
import * as esbuild from "../../vendor/esbuild-wasm/esm/browser";
import esbuildWasm from "../../vendor/esbuild-wasm/esbuild.wasm";
import {
	DependencyError,
	type ResolvedDependency,
	packageNameOf,
	requirePinnedVersion,
	resolveDependencyVersions,
} from "@hambuilder/shared-types";
import { BuildFailedError } from "./errors";
import { type MetadataLookup, syncDependencies } from "./dependency-sync";
import { compileStylesheet, usesTailwind } from "./tailwind";

export { BuildFailedError };

const CLIENT_ENTRY = "__client__.tsx";
const WORKER_ENTRY = "__worker__.ts";
const CDN = "https://esm.sh";
const MAX_SCRIPT_BYTES = 9 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
// Resource limits per build: the number and size of package files a single build may load.
const MAX_MODULES = 400;
const MAX_MODULE_BYTES = 20 * 1024 * 1024;
const MAX_MODULE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
// Package files may only come from these origins. Every URL, including redirect targets, is checked against this list.
export const TRUSTED_PACKAGE_ORIGINS = ["https://esm.sh"];
// Options that change the bytes esbuild emits. They are recorded in every lock.
export const BUILD_OPTIONS = {
	format: "esm",
	target: "es2022",
	minify: true,
	jsx: "automatic",
	define: { "process.env.NODE_ENV": '"production"' },
} as const;

// Records the complete dependency graph of a build: the resolved direct versions, every package file the
// bundler walked (direct and transitive) with its SHA-256, the build options, and the hash of the output.
export type DependencyLock = {
	lockfileVersion: 2;
	toolchain: { esbuild: string; buildOptions: typeof BUILD_OPTIONS };
	dependencies: Record<string, ResolvedDependency>;
	modules: Record<string, { sha256: string; bytes: number }>;
	scriptSha256: string;
};

// Stores package files by URL so a rebuild does not depend on the CDN being reachable.
export type ModuleCache = {
	get(url: string): Promise<string | undefined>;
	put(url: string, text: string): Promise<void>;
};

export type BuildOptions = {
	fetchModule?: (url: string) => Promise<string>;
	moduleCache?: ModuleCache;
	// The lock from an earlier build of the same project. Package files must still match its hashes.
	previousLock?: DependencyLock;
	// Registry metadata used to choose versions for packages the code imports but package.json does not list.
	// Without it, only the catalog versions can be added.
	lookupPackage?: MetadataLookup;
};

export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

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

// Bare package names become esm.sh URLs at the exact version the project resolves to. Absolute and relative
// esm.sh imports resolve against their URL. A package without a pinned version fails the build; it never
// falls back to whatever esm.sh serves as latest.
function packageUrl(spec: string, resolved: Map<string, ResolvedDependency>, workerTarget = false): string {
	const name = packageNameOf(spec);
	const subpath = spec.slice(name.length);
	const version = requirePinnedVersion(resolved, name);
	const react = requirePinnedVersion(resolved, "react");
	const deps = `react@${react},react-dom@${react}`;
	if (workerTarget && name === "postgres") {
		return `${CDN}/${name}@${version}${subpath}?target=es2022&deps=${deps}&conditions=workerd&external=cloudflare:sockets,node:*`;
	}
	return `${CDN}/${name}@${version}${subpath}?target=es2022&deps=${deps}`;
}

type SourceSet = {
	files: Map<string, string>;
	virtual: Map<string, string>;
	fetchModule: (url: string) => Promise<string>;
	resolved: Map<string, ResolvedDependency>;
	externalBuiltins?: boolean;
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
				if (sources.externalBuiltins && (args.path.startsWith("node:") || args.path.startsWith("cloudflare:"))) {
					return { path: args.path, external: true };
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
				return { path: packageUrl(args.path, sources.resolved, Boolean(sources.externalBuiltins)), namespace: "cdn" };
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
			...BUILD_OPTIONS,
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

// Throws unless the URL is https and on a trusted origin.
export function assertTrustedPackageUrl(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new BuildFailedError("The app imports a malformed package URL.");
	}
	if (parsed.protocol !== "https:" || !TRUSTED_PACKAGE_ORIGINS.includes(parsed.origin)) {
		throw new BuildFailedError(`The app imports a package from an untrusted origin (${parsed.origin}).`);
	}
	return parsed.href;
}

// Reads a response body, stopping as soon as it exceeds the per-file limit.
async function readLimitedText(res: Response): Promise<string> {
	const declared = Number(res.headers.get("content-length") ?? "0");
	if (declared > MAX_MODULE_FILE_BYTES) throw new BuildFailedError("A package file is too large to build.");
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_MODULE_FILE_BYTES) {
			await reader.cancel();
			throw new BuildFailedError("A package file is too large to build.");
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

// Fetches one package file. Redirects are followed by hand so that every hop is checked against the trusted origins.
async function fetchModuleText(url: string): Promise<string> {
	let current = assertTrustedPackageUrl(url);
	for (let hop = 0; ; hop++) {
		const res = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		if (res.status >= 300 && res.status < 400) {
			const location = res.headers.get("location");
			if (!location || hop >= MAX_REDIRECTS) throw new BuildFailedError("A package URL redirected too many times.");
			current = assertTrustedPackageUrl(new URL(location, current).href);
			continue;
		}
		if (!res.ok) throw new BuildFailedError(`Could not load a package the app imports (HTTP ${res.status}).`);
		return readLimitedText(res);
	}
}

// True when a stored script is the one the lock recorded. Rollbacks use this before reusing stored output.
export async function verifyStoredBuild(script: string, lock: DependencyLock): Promise<boolean> {
	return lock.lockfileVersion === 2 && (await sha256Hex(script)) === lock.scriptSha256;
}

// Reads package.json's dependencies (a project without one gets only the catalog versions).
function manifestDependencies(sourceFiles: Map<string, string>): Record<string, string> {
	const raw = sourceFiles.get("package.json");
	if (raw === undefined) return {};
	let parsed: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new BuildFailedError("package.json is not valid JSON.");
	}
	return { ...parsed.devDependencies, ...parsed.dependencies };
}

// Returns the Worker module that deploys the project. Throws BuildFailedError with a message the user can act on.
export async function buildDeployableWorker(files: { path: string; content: string }[], options: BuildOptions = {}): Promise<string> {
	return (await buildDeployableWorkerWithLock(files, options)).script;
}

// Builds the Worker module and the lock manifest that records the exact versions and package file hashes used.
export async function buildDeployableWorkerWithLock(
	files: { path: string; content: string }[],
	options: BuildOptions = {},
): Promise<{ script: string; lock: DependencyLock }> {
	await ensureEsbuild();
	const sourceFiles = new Map(files.map((file) => [normalizePath(file.path), file.content]));
	let resolved: Map<string, ResolvedDependency>;
	try {
		// Declares packages the code imports but package.json does not list, so the build and the preview agree.
		const synced = await syncDependencies(
			[...sourceFiles].map(([path, content]) => ({ path, content })),
			{ lookup: options.lookupPackage },
		);
		if (synced.changed && synced.packageJson !== null) sourceFiles.set("package.json", synced.packageJson);
		resolved = resolveDependencyVersions(manifestDependencies(sourceFiles));
		// Catalog versions stay recorded as catalog in the lock, even though package.json now declares them.
		for (const added of synced.added) {
			if (added.source === "catalog") resolved.set(added.name, { version: added.version, source: "catalog" });
		}
	} catch (error) {
		if (error instanceof DependencyError) throw new BuildFailedError(error.message);
		throw error;
	}

	const modules: DependencyLock["modules"] = {};
	let loadedBytes = 0;
	const network = options.fetchModule ?? fetchModuleText;
	const loadModule = async (url: string): Promise<string> => {
		assertTrustedPackageUrl(url);
		const cached = await options.moduleCache?.get(url).catch(() => undefined);
		let text = cached;
		if (text === undefined) {
			text = await network(url);
			await options.moduleCache?.put(url, text).catch(() => undefined);
		}
		const sha256 = await sha256Hex(text);
		const bytes = new TextEncoder().encode(text).byteLength;
		const expected = options.previousLock?.modules[url];
		if (expected && expected.sha256 !== sha256) {
			throw new BuildFailedError(`A package file changed since the last build (${url}). Rebuild from the locked versions.`);
		}
		if (!modules[url] && Object.keys(modules).length >= MAX_MODULES) {
			throw new BuildFailedError("The app loads too many package files to build.");
		}
		if (!modules[url]) loadedBytes += bytes;
		if (loadedBytes > MAX_MODULE_BYTES) throw new BuildFailedError("The app's packages are too large to build.");
		modules[url] = { sha256, bytes };
		return text;
	};

	const virtual = new Map<string, string>();
	// A project without a screen (for example an API-only app) deploys only its Worker routes.
	const hasClient = sourceFiles.has("src/main.tsx") || sourceFiles.has("src/App.tsx");
	const clientEntry = sourceFiles.has("src/main.tsx") ? "src/main.tsx" : CLIENT_ENTRY;
	if (hasClient && clientEntry === CLIENT_ENTRY) virtual.set(CLIENT_ENTRY, clientEntrySource());

	const sources: SourceSet = { files: sourceFiles, virtual, fetchModule: loadModule, resolved };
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

	const workerPlugins = [sourcePlugin({ ...sources, externalBuiltins: true })];
	const script = await compile({ entryPoints: [WORKER_ENTRY], platform: "neutral", plugins: workerPlugins });
	if (new TextEncoder().encode(script).byteLength > MAX_SCRIPT_BYTES) {
		throw new BuildFailedError("The built app is too large to deploy.");
	}
	const lock: DependencyLock = {
		lockfileVersion: 2,
		toolchain: { esbuild: esbuild.version, buildOptions: BUILD_OPTIONS },
		scriptSha256: await sha256Hex(script),
		dependencies: Object.fromEntries([...resolved].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
		modules: Object.fromEntries(Object.entries(modules).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
	};
	return { script, lock };
}
