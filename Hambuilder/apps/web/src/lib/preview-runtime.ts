// Runs inside the sandboxed preview iframe. It is serialized with Function.prototype.toString,
// so it must be self-contained: no imports, no references to anything outside its own body.
//
// It compiles every project module reachable from the entry with Babel standalone, gives each one
// a blob URL, and installs an import map so that:
//   - local imports (relative, "/src/...", "@/..." and "~/...") resolve to the compiled project files;
//   - "react", "react-dom" and their subpaths resolve to one shared copy from the ESM CDN;
//   - any other npm package resolves to the ESM CDN at the major version in package.json;
//   - BrowserRouter/HashRouter from react-router become memory routers, since a srcdoc iframe
//     has no real URL to route on.

export type PreviewRuntimeConfig = {
	files: Record<string, string>;
	// Exact version of every package the app may import, resolved from package.json the same way the build does.
	pinned: Record<string, string>;
	// Module entry paths to load, in order. Empty with mountApp set means "render the App component".
	entries: string[];
	// Path of a component module to render into #root when the project has no main entry.
	mountApp: string | null;
};

export function previewRuntime(config: PreviewRuntimeConfig) {
	const win = window as unknown as {
		Babel?: { transform: (code: string, options: unknown) => { code: string } };
		__hbShowError?: (message: string) => void;
		__hbStyle?: (path: string) => void;
	};
	const showError = (message: string) => {
		if (win.__hbShowError) win.__hbShowError(message);
		else console.error(message);
	};
	const Babel = win.Babel;
	if (!Babel) {
		showError("The preview compiler failed to load. Check your connection and refresh the preview.");
		return;
	}

	const files = config.files;
	const pinned = config.pinned;
	const CDN = "https://esm.sh/";
	const SCRIPT_RE = /\.(tsx|ts|jsx|js|mjs|cjs)$/;
	const RESOLVE_SUFFIXES = [
		"",
		".tsx",
		".ts",
		".jsx",
		".js",
		".mjs",
		".json",
		".css",
		"/index.tsx",
		"/index.ts",
		"/index.jsx",
		"/index.js",
	];
	const REACT_GLOBALS = [
		"useState",
		"useEffect",
		"useMemo",
		"useRef",
		"useCallback",
		"useReducer",
		"useContext",
		"useLayoutEffect",
		"useId",
		"useTransition",
		"useDeferredValue",
		"useSyncExternalStore",
		"useImperativeHandle",
		"createContext",
		"forwardRef",
		"memo",
		"Fragment",
		"Suspense",
		"lazy",
	];
	const ROUTER_PACKAGES = ["react-router-dom", "react-router"];

	const reactVersion = pinned.react;

	function packageName(spec: string): string {
		const parts = spec.split("/");
		return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
	}

	function cdnUrl(spec: string): string {
		const name = packageName(spec);
		const subpath = spec.slice(name.length);
		const version = pinned[name];
		// Never load an unpinned package: that would fetch whatever esm.sh serves as latest.
		if (!version) throw new Error(`The app imports "${name}", which is not listed in package.json with an exact version.`);
		return `${CDN}${name}${version ? `@${version}` : ""}${subpath}?external=react,react-dom`;
	}

	function normalize(path: string): string {
		const out: string[] = [];
		for (const segment of path.split("/")) {
			if (!segment || segment === ".") continue;
			if (segment === "..") out.pop();
			else out.push(segment);
		}
		return out.join("/");
	}

	function isLocal(spec: string): boolean {
		return /^(\.{1,2}\/|\.{1,2}$|\/|@\/|~\/)/.test(spec);
	}

	function resolveLocal(spec: string, importer: string): string | null {
		let base: string;
		if (spec.startsWith("@/") || spec.startsWith("~/")) base = `src/${spec.slice(2)}`;
		else if (spec.startsWith("/")) base = spec.slice(1);
		else base = `${importer.split("/").slice(0, -1).join("/")}/${spec}`;
		base = normalize(base.split("?")[0]);
		for (const suffix of RESOLVE_SUFFIXES) {
			if (Object.prototype.hasOwnProperty.call(files, base + suffix)) return base + suffix;
		}
		// "/logo.svg" in Vite resolves to public/logo.svg.
		if (spec.startsWith("/") && Object.prototype.hasOwnProperty.call(files, `public/${base}`)) {
			return `public/${base}`;
		}
		return null;
	}

	const LOCAL_PREFIX = "@hb/";
	const SHIM_PREFIX = "@hb-shim/";
	const imports: Record<string, string> = {
		react: `${CDN}react@${reactVersion}`,
		"react/jsx-runtime": `${CDN}react@${reactVersion}/jsx-runtime`,
		"react/jsx-dev-runtime": `${CDN}react@${reactVersion}/jsx-dev-runtime`,
		"react-dom": `${CDN}react-dom@${reactVersion}?external=react`,
		"react-dom/client": `${CDN}react-dom@${reactVersion}/client?external=react`,
		"react-dom/server": `${CDN}react-dom@${reactVersion}/server?external=react`,
	};

	function blobUrl(code: string, type = "text/javascript"): string {
		return URL.createObjectURL(new Blob([code], { type }));
	}

	// Replaces the router with a memory router: the iframe has no URL to route on.
	function routerShimUrl(name: string): string {
		const url = cdnUrl(name);
		return blobUrl(
			[
				`export * from ${JSON.stringify(url)};`,
				`import { MemoryRouter, createMemoryRouter } from ${JSON.stringify(url)};`,
				"export { MemoryRouter as BrowserRouter, MemoryRouter as HashRouter };",
				"export { createMemoryRouter as createBrowserRouter, createMemoryRouter as createHashRouter };",
			].join("\n"),
		);
	}

	function rewriteSpecifier(spec: string, importer: string, pending: string[]): string {
		if (isLocal(spec)) {
			const resolved = resolveLocal(spec, importer);
			if (!resolved) throw new Error(`${importer}: cannot find module "${spec}".`);
			pending.push(resolved);
			return LOCAL_PREFIX + resolved;
		}
		if (/^(https?:|data:|blob:)/.test(spec)) return spec;
		if (Object.prototype.hasOwnProperty.call(imports, spec)) return spec;
		const name = packageName(spec);
		if (name === "react" || name === "react-dom") {
			imports[spec] = `${CDN}${spec.replace(name, `${name}@${reactVersion}`)}?external=react,react-dom`;
			return spec;
		}
		if (ROUTER_PACKAGES.includes(spec)) {
			// The shim is made only for the router the app imports. A project that pins react-router-dom alone must
			// not need a react-router pin just because the other name exists.
			imports[SHIM_PREFIX + spec] ??= routerShimUrl(spec);
			return SHIM_PREFIX + spec;
		}
		return cdnUrl(spec);
	}

	// Babel plugin: rewrites module specifiers and restores the React globals that older generated
	// files relied on (they used hooks without importing them).
	function previewPlugin(importer: string, pending: string[]) {
		return (babel: { types: any }) => {
			const t = babel.types;
			const rewrite = (source: { value: string } | null | undefined) => {
				if (source && typeof source.value === "string") {
					source.value = rewriteSpecifier(source.value, importer, pending);
				}
			};
			return {
				visitor: {
					Program(path: any) {
						const globals = path.scope.globals ?? {};
						const missing = REACT_GLOBALS.filter((name) => globals[name] && !path.scope.hasBinding(name));
						if (missing.length > 0) {
							path.unshiftContainer(
								"body",
								t.importDeclaration(
									missing.map((name) => t.importSpecifier(t.identifier(name), t.identifier(name))),
									t.stringLiteral("react"),
								),
							);
						}
						if (globals.React && !path.scope.hasBinding("React")) {
							path.unshiftContainer(
								"body",
								t.importDeclaration([t.importNamespaceSpecifier(t.identifier("React"))], t.stringLiteral("react")),
							);
						}
					},
					ImportDeclaration(path: any) {
						if (path.node.importKind === "type") return;
						const specifiers = path.node.specifiers;
						if (Array.isArray(specifiers) && specifiers.length > 0 && specifiers.every((s: any) => s?.importKind === "type")) {
							return;
						}
						rewrite(path.node.source);
					},
					ExportNamedDeclaration(path: any) {
						if (path.node.exportKind === "type") return;
						rewrite(path.node.source);
					},
					ExportAllDeclaration(path: any) {
						if (path.node.exportKind === "type") return;
						rewrite(path.node.source);
					},
					MemberExpression(path: any) {
						const obj = path.node.object;
						const prop = path.node.property;
						if (
							obj?.type === "MetaProperty" &&
							obj.meta?.name === "import" &&
							obj.property?.name === "meta" &&
							!path.node.computed &&
							prop?.type === "Identifier" &&
							prop.name === "env"
						) {
							path.replaceWith(
								t.objectExpression([
									t.objectProperty(t.identifier("MODE"), t.stringLiteral("development")),
									t.objectProperty(t.identifier("DEV"), t.booleanLiteral(true)),
									t.objectProperty(t.identifier("PROD"), t.booleanLiteral(false)),
									t.objectProperty(t.identifier("SSR"), t.booleanLiteral(false)),
									t.objectProperty(t.identifier("BASE_URL"), t.stringLiteral("/")),
								]),
							);
						}
					},
					CallExpression(path: any) {
						const arg = path.node.arguments[0];
						if (path.node.callee.type === "Import" && arg && arg.type === "StringLiteral") rewrite(arg);
					},
				},
			};
		};
	}

	function compileScript(path: string, pending: string[]): string {
		const isTs = /\.tsx?$/.test(path);
		const result = Babel!.transform(files[path], {
			filename: path,
			sourceType: "module",
			// Plugins run before presets, so specifiers are rewritten before TypeScript elides unused imports.
			plugins: [previewPlugin(path, pending)],
			presets: [
				["react", { runtime: "automatic" }],
				...(isTs ? [["typescript", { isTSX: path.endsWith(".tsx"), allExtensions: true }]] : []),
			],
		});
		return result.code;
	}

	function compileAsset(path: string): string {
		const content = files[path] ?? "";
		if (path.endsWith(".css")) {
			const modular = /\.module\.css$/.test(path);
			return `window.__hbStyle(${JSON.stringify(path)});\nexport default ${
				modular ? "new Proxy({}, { get: (_, key) => String(key) })" : "{}"
			};`;
		}
		if (path.endsWith(".json")) return `export default ${content.trim() || "{}"};`;
		if (path.endsWith(".svg")) {
			return `export default ${JSON.stringify(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`)};`;
		}
		return `export default ${JSON.stringify(content)};`;
	}

	const compiled = new Set<string>();
	const queue = [...config.entries];
	if (config.mountApp) queue.push(config.mountApp);
	try {
		while (queue.length > 0) {
			const path = queue.shift()!;
			if (compiled.has(path)) continue;
			compiled.add(path);
			const pending: string[] = [];
			let code: string;
			try {
				code = SCRIPT_RE.test(path) ? compileScript(path, pending) : compileAsset(path);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(message.startsWith(path) ? message : `${path}: ${message}`);
			}
			imports[LOCAL_PREFIX + path] = blobUrl(`${code}\n//# sourceURL=${path}`);
			queue.push(...pending);
		}
	} catch (error) {
		showError(error instanceof Error ? error.message : String(error));
		return;
	}

	const importMap = document.createElement("script");
	importMap.type = "importmap";
	importMap.textContent = JSON.stringify({ imports });
	document.head.appendChild(importMap);

	let boot = config.entries.map((entry) => `await import(${JSON.stringify(LOCAL_PREFIX + entry)});`).join("\n");
	if (config.mountApp) {
		boot += `
const mod = await import(${JSON.stringify(LOCAL_PREFIX + config.mountApp)});
const App = mod.default ?? mod.App;
if (typeof App !== "function" && typeof App !== "object") {
  throw new Error(${JSON.stringify(`${config.mountApp} must export a default component.`)});
}
const { Component, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
class __HbErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) {
    const detail = [error && error.stack, info && info.componentStack].filter(Boolean).join("\\n");
    if (window.__hbShowError) window.__hbShowError(error && error.message ? error.message : String(error), detail);
  }
  render() { return this.state.error ? null : this.props.children; }
}
let root = document.getElementById("root");
if (!root) { root = document.createElement("div"); root.id = "root"; document.body.appendChild(root); }
createRoot(root).render(createElement(__HbErrorBoundary, null, createElement(App)));`;
	}
	const bootUrl = blobUrl(`${boot}\nexport {};`);
	// Dynamic import from a classic script gives a catchable promise for network and link errors.
	const run = new Function("url", "return import(url);") as (url: string) => Promise<unknown>;
	run(bootUrl).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		showError(
			/Failed to fetch dynamically imported module|error loading dynamically imported module/i.test(message)
				? `A module failed to load. If it is an npm package, check its name in package.json.\n${message}`
				: message,
		);
	});
}
