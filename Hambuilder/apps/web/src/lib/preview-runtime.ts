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
	// Optional Hono Worker entry (src/worker.ts) executed in-browser against the local D1/R2 bridge.
	workerEntry?: string | null;
};

export function previewRuntime(config: PreviewRuntimeConfig) {
	const win = window as unknown as {
		Babel?: { transform: (code: string, options: unknown) => { code: string } };
		__hbShowError?: (message: string) => void;
		__hbStyle?: (path: string) => void;
		__hbHostCall?: (type: string, payload?: unknown) => Promise<any>;
		__hbWorkerFetch?: (
			method: string,
			pathname: string,
			search: string,
			headers: Record<string, string>,
			body: string | null,
		) => Promise<Response | null>;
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

	// Shims the postgres driver inside the browser preview iframe to delegate cleanly to host PGlite.
	function postgresShimUrl(): string {
		return blobUrl(
			[
				"export class PostgresError extends Error {}",
				"export default function postgres() {",
				"  const makeSql = () => {",
				"    const unsafe = async (query, params = []) => {",
				"      const res = await window.__hbHostCall('hambuilder-preview-pg', { op: 'query', sql: query, params });",
				"      const rows = Array.isArray(res && res.rows) ? res.rows : [];",
				"      rows.count = Number(res && res.count ? res.count : rows.length);",
				"      return rows;",
				"    };",
				"    const sqlFn = (strings, ...values) => {",
				"      let q = strings[0] || '';",
				"      for (let i = 0; i < values.length; i++) q += '$' + (i + 1) + (strings[i + 1] || '');",
				"      return unsafe(q, values);",
				"    };",
				"    sqlFn.unsafe = unsafe;",
				"    sqlFn.begin = async (cb) => {",
				"      const ops = [];",
				"      const txStub = { unsafe: async (q, p = []) => { ops.push({ sql: q, params: p }); return []; } };",
				"      return cb(txStub);",
				"    };",
				"    sqlFn.end = async () => undefined;",
				"    return sqlFn;",
				"  };",
				"  return makeSql();",
				"}",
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
		if (spec === "postgres") {
			imports[SHIM_PREFIX + spec] ??= postgresShimUrl();
			return SHIM_PREFIX + spec;
		}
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

	let workerReadyEntry: string | null = null;
	if (config.workerEntry) {
		try {
			const workerQueue = [config.workerEntry];
			while (workerQueue.length > 0) {
				const path = workerQueue.shift()!;
				if (compiled.has(path)) continue;
				compiled.add(path);
				const pending: string[] = [];
				const code = SCRIPT_RE.test(path) ? compileScript(path, pending) : compileAsset(path);
				imports[LOCAL_PREFIX + path] = blobUrl(`${code}\n//# sourceURL=${path}`);
				workerQueue.push(...pending);
			}
			workerReadyEntry = config.workerEntry;
		} catch (workerCompileError) {
			console.warn("Preview backend worker compile skipped; falling back to preview CRUD bridge:", workerCompileError);
		}
	}

	const importMap = document.createElement("script");
	importMap.type = "importmap";
	importMap.textContent = JSON.stringify({ imports });
	document.head.appendChild(importMap);

	let boot = "";
	if (workerReadyEntry) {
		boot += `
let __hbWorkerPromise = null;
function __hbLoadWorker() {
  if (__hbWorkerPromise) return __hbWorkerPromise;
  __hbWorkerPromise = (async () => {
    const mod = await import(${JSON.stringify(LOCAL_PREFIX + workerReadyEntry)});
    const workerApp = mod.default;
    if (!workerApp || typeof workerApp.fetch !== "function") return null;
    const hostCall = window.__hbHostCall;
    const makeStmt = (sql, params) => ({
      sql,
      params,
      bind: (...args) => makeStmt(sql, args),
      first: async (colName) => {
        const row = await hostCall("hambuilder-preview-d1", { op: "first", sql, params });
        if (!row || typeof row !== "object") return null;
        return colName ? (row[colName] ?? null) : row;
      },
      all: () => hostCall("hambuilder-preview-d1", { op: "all", sql, params }),
      run: () => hostCall("hambuilder-preview-d1", { op: "run", sql, params }),
      raw: () => hostCall("hambuilder-preview-d1", { op: "raw", sql, params }),
    });
    const DB = {
      prepare: (sql) => makeStmt(sql, []),
      batch: (stmts) => hostCall("hambuilder-preview-d1", {
        op: "batch",
        items: (stmts || []).map((s) => ({ sql: s.sql, params: s.params || [], mode: "all" })),
      }),
      exec: (sql) => hostCall("hambuilder-preview-d1", { op: "exec", sql }),
    };
    const STORAGE = {
      get: async (key) => {
        const obj = await hostCall("hambuilder-preview-storage", { op: "get", key });
        if (!obj) return null;
        const u8 = Uint8Array.from(atob(obj.base64), (c) => c.charCodeAt(0));
        return {
          key: obj.key,
          size: u8.byteLength,
          httpMetadata: obj.contentType ? { contentType: obj.contentType } : {},
          body: new Blob([u8], { type: obj.contentType || "application/octet-stream" }).stream(),
          arrayBuffer: async () => u8.buffer,
          text: async () => new TextDecoder().decode(u8),
          json: async () => JSON.parse(new TextDecoder().decode(u8)),
        };
      },
      put: async (key, value, opts) => {
        let u8;
        if (value instanceof Uint8Array) u8 = value;
        else if (value instanceof ArrayBuffer) u8 = new Uint8Array(value);
        else if (typeof value === "string") u8 = new TextEncoder().encode(value);
        else u8 = new Uint8Array(await new Response(value).arrayBuffer());
        let bin = "";
        for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        return hostCall("hambuilder-preview-storage", {
          op: "put",
          key,
          base64: btoa(bin),
          contentType: opts?.httpMetadata?.contentType,
        });
      },
      delete: (key) => hostCall("hambuilder-preview-storage", { op: "delete", key }),
      list: (opts) => hostCall("hambuilder-preview-storage", { op: "list", prefix: opts?.prefix || "" }),
    };
    const __HB_PG = {
      query: async (sql, params = []) => {
        const res = await hostCall("hambuilder-preview-pg", { op: "query", sql, params });
        return Array.isArray(res && res.rows) ? res.rows : [];
      },
      exec: async (sql, params = []) => {
        const res = await hostCall("hambuilder-preview-pg", { op: "exec", sql, params });
        return { count: Number(res && res.count !== undefined ? res.count : 0) };
      },
      tx: async (fn) => {
        const txRunner = {
          query: (sql, params = []) => __HB_PG.query(sql, params),
          one: async (sql, params = []) => (await __HB_PG.query(sql, params))[0] ?? null,
          exec: (sql, params = []) => __HB_PG.exec(sql, params),
        };
        return fn(txRunner);
      },
    };
    return async (method, pathname, search, rawHeaders, body) => {
      const envState = await hostCall("hambuilder-preview-env", {});
      const previewEnv = {
        ...(envState?.secrets || {}),
        DB,
        STORAGE,
        HYPERDRIVE: { connectionString: "postgres://preview.local/hambuilder" },
        __HB_PG,
        APP_ENV: "preview",
      };
      const reqHeaders = new Headers(rawHeaders || {});
      const sessionCookie = envState?.sessionToken ? "session=" + envState.sessionToken : null;
      const wrapReq = (baseReq) => {
        if (!sessionCookie) return baseReq;
        // Browsers silently strip the forbidden "cookie" header on Request/Headers; expose it in-memory to Hono.
        const hdrs = new Proxy(baseReq.headers, {
          get(target, prop) {
            if (prop === "get") {
              return (name) => (String(name).toLowerCase() === "cookie" ? sessionCookie : target.get(name));
            }
            if (prop === "has") {
              return (name) => (String(name).toLowerCase() === "cookie" ? true : target.has(name));
            }
            if (prop === "entries" || prop === Symbol.iterator) {
              return function* () {
                let seen = false;
                for (const pair of target.entries()) {
                  if (pair[0].toLowerCase() === "cookie") seen = true;
                  yield pair;
                }
                if (!seen) yield ["cookie", sessionCookie];
              };
            }
            if (prop === "forEach") {
              return (cb, thisArg) => {
                let seen = false;
                target.forEach((v, k) => {
                  if (k.toLowerCase() === "cookie") seen = true;
                  cb.call(thisArg, v, k, hdrs);
                });
                if (!seen) cb.call(thisArg, sessionCookie, "cookie", hdrs);
              };
            }
            const val = Reflect.get(target, prop);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        return new Proxy(baseReq, {
          get(target, prop) {
            if (prop === "headers") return hdrs;
            if (prop === "clone") return () => wrapReq(target.clone());
            const val = Reflect.get(target, prop);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      };
      const reqInit = { method, headers: reqHeaders };
      if (method !== "GET" && method !== "HEAD" && body !== null && body !== undefined) {
        reqInit.body = body;
      }
      const req = wrapReq(new Request("https://preview.local" + pathname + (search || ""), reqInit));
      const res = await workerApp.fetch(req, previewEnv);
      if (res.status === 404) {
        const clone = res.clone();
        const text = await clone.text().catch(() => "");
        const ct = clone.headers.get("content-type") || "";
        if (!ct.includes("application/json") && text.trim() === "404 Not Found") {
          return null;
        }
      }
      return res;
    };
  })().catch((err) => {
    console.warn("Preview backend worker failed to load:", err);
    return null;
  });
  return __hbWorkerPromise;
}
window.__hbWorkerFetch = async (method, pathname, search, headers, body) => {
  const handler = await __hbLoadWorker();
  if (!handler) return null;
  return handler(method, pathname, search, headers, body);
};
`;
	}
	boot += config.entries.map((entry) => `await import(${JSON.stringify(LOCAL_PREFIX + entry)});`).join("\n");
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
