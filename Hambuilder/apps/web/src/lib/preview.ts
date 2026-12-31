import { DependencyError, resolveDependencyVersions } from "@hambuilder/shared-types";
import { previewRuntime, type PreviewRuntimeConfig } from "./preview-runtime";

export type ExtractedCode = {
	code: string;
	language: "html" | "typescript" | "javascript" | "css" | "markdown";
	previewHtml: string | null;
};

type CodeBlock = { lang: string; content: string };

function extractCodeBlocks(text: string): CodeBlock[] {
	const blocks: CodeBlock[] = [];
	const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(text)) !== null) {
		blocks.push({
			lang: (match[1] ?? "").toLowerCase(),
			content: match[2].trim(),
		});
	}
	return blocks;
}

function looksLikeHtml(text: string): boolean {
	const trimmed = text.trim();
	return (
		/^<!doctype\s+html/i.test(trimmed) ||
		/^<html[\s>]/i.test(trimmed) ||
		(/<[a-z][\s\S]*>/i.test(trimmed) && /<\/[a-z]+>/i.test(trimmed))
	);
}

function wrapHtmlDocument(bodyHtml: string, css = "", js = ""): string {
	if (/^<!doctype\s+html/i.test(bodyHtml.trim()) || /^<html[\s>]/i.test(bodyHtml.trim())) {
		return bodyHtml;
	}
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, system-ui, -apple-system, sans-serif; }
  ${css}
</style>
</head>
<body>
${bodyHtml}
${js ? `<script>\n${js}\n</script>` : ""}
</body>
</html>`;
}

export function extractCodeAndPreview(rawText: string): ExtractedCode {
	const blocks = extractCodeBlocks(rawText);

	if (blocks.length === 0) {
		if (looksLikeHtml(rawText)) {
			return {
				code: rawText.trim(),
				language: "html",
				previewHtml: wrapHtmlDocument(rawText.trim()),
			};
		}
		return {
			code: rawText,
			language: "markdown",
			previewHtml: null,
		};
	}

	const htmlBlock = blocks.find((b) => b.lang === "html" || b.lang === "htm");
	const cssBlock = blocks.find((b) => b.lang === "css");
	const jsBlock = blocks.find((b) => b.lang === "js" || b.lang === "javascript");

	if (htmlBlock) {
		return {
			code: htmlBlock.content,
			language: "html",
			previewHtml: wrapHtmlDocument(htmlBlock.content, cssBlock?.content, jsBlock?.content),
		};
	}

	const primary = blocks[0];
	const langMap: Record<string, ExtractedCode["language"]> = {
		ts: "typescript",
		tsx: "typescript",
		typescript: "typescript",
		js: "javascript",
		jsx: "javascript",
		javascript: "javascript",
		css: "css",
		html: "html",
	};

	const language = langMap[primary.lang] ?? "markdown";
	const previewHtml = looksLikeHtml(primary.content) ? wrapHtmlDocument(primary.content) : null;

	return {
		code: blocks.length === 1 ? primary.content : rawText,
		language: blocks.length === 1 ? language : "markdown",
		previewHtml,
	};
}

export function toPreviewHtml(code: string): string | null {
	if (!code.trim()) return null;
	if (looksLikeHtml(code)) {
		return wrapHtmlDocument(code);
	}
	return extractCodeAndPreview(code).previewHtml;
}

export function languageForPath(
	path: string,
): "html" | "typescript" | "javascript" | "css" | "json" | "markdown" {
	if (path.endsWith(".ts") || path.endsWith(".tsx")) return "typescript";
	if (path.endsWith(".js") || path.endsWith(".jsx") || path.endsWith(".mjs")) return "javascript";
	if (path.endsWith(".css")) return "css";
	if (path.endsWith(".json") || path.endsWith(".jsonc")) return "json";
	if (path.endsWith(".html") || path.endsWith(".htm")) return "html";
	return "markdown";
}

// Maps a generated route name to a table, accepting singular/plural, hyphenated-to-snake_case,
// and unambiguous compound suffix/prefix matches (for example /api/preferences -> view_preferences).
export function resolvePreviewTableName(resource: string, tableNames: string[]): string | null {
	const raw = resource.trim();
	if (!raw) return null;
	const normalized = raw.replace(/-/g, "_");
	const bases = normalized === raw ? [raw] : [raw, normalized];
	const candidates: string[] = [];
	for (const base of bases) {
		const lower = base.toLowerCase();
		const singular = lower.endsWith("ies") ? `${base.slice(0, -3)}y` : lower.endsWith("s") ? base.slice(0, -1) : null;
		const plural = lower.endsWith("y") ? `${base.slice(0, -1)}ies` : `${base}s`;
		candidates.push(base);
		if (singular) candidates.push(singular);
		candidates.push(plural);
	}
	for (const candidate of candidates) {
		const match = tableNames.find((name) => name.toLowerCase() === candidate.toLowerCase());
		if (match) return match;
	}
	// Unique underscore compound fallback (skip internal auth/storage tables).
	const appTables = tableNames.filter(
		(name) => !["users", "sessions", "files", "app_meta"].includes(name.toLowerCase()),
	);
	for (const candidate of candidates) {
		const needle = candidate.toLowerCase();
		const suffixMatches = appTables.filter((name) => name.toLowerCase().endsWith(`_${needle}`));
		if (suffixMatches.length === 1) return suffixMatches[0];
		const prefixMatches = appTables.filter((name) => name.toLowerCase().startsWith(`${needle}_`));
		if (prefixMatches.length === 1) return prefixMatches[0];
	}
	return null;
}

type PackageJsonLike = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

function parsePackageDependencies(files: Record<string, string>): Record<string, string> {
	try {
		const pkg = JSON.parse(files["package.json"] ?? "{}") as PackageJsonLike;
		return { ...pkg.devDependencies, ...pkg.dependencies };
	} catch {
		return {};
	}
}

// Replaces <link rel="stylesheet"> and <script src> tags that point at project files, so a static
// site runs inside the srcdoc iframe without network paths.
function inlineStaticAssets(html: string, files: Record<string, string>): string {
	return html
		.replace(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/gi, (tag) => {
			const href = /\bhref=["']([^"']+)["']/i.exec(tag)?.[1];
			const path = href ? projectPathFor(href, files) : null;
			return path ? `<style>\n${files[path]}\n</style>` : tag;
		})
		.replace(/<script\b([^>]*)\bsrc=["']([^"']+)["']([^>]*)><\/script>/gi, (tag, before: string, src: string, after: string) => {
			const path = projectPathFor(src, files);
			if (!path || !/\bsrc=/.test(tag) || /\btype=["']module["']/i.test(before + after)) return tag;
			return `<script${before}${after}>\n${files[path]}\n</script>`;
		});
}

function projectPathFor(reference: string, files: Record<string, string>): string | null {
	if (/^(https?:)?\/\//i.test(reference) || reference.startsWith("data:")) return null;
	const cleaned = reference.split(/[?#]/)[0].replace(/^\.?\/+/, "");
	return Object.prototype.hasOwnProperty.call(files, cleaned) ? cleaned : null;
}

// Finds the module entry the project's index.html loads, e.g. <script type="module" src="/src/main.tsx">.
function moduleEntryFromIndex(indexHtml: string): string | null {
	const match = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']/i.exec(indexHtml);
	return match ? match[1].replace(/^\.?\/+/, "") : null;
}

function collectFallbackStylesheets(files: Record<string, string>, indexHtml?: string): string[] {
	const candidates = new Set<string>();
	if (indexHtml) {
		for (const match of indexHtml.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi)) {
			const resolved = projectPathFor(match[1], files);
			if (resolved) candidates.add(resolved);
		}
	}
	for (const fallback of ["src/index.css", "src/styles.css", "src/App.css"]) {
		if (Object.prototype.hasOwnProperty.call(files, fallback)) candidates.add(fallback);
	}
	return [...candidates];
}

const SCRIPT_ENTRY_CANDIDATES = [
	"src/main.tsx",
	"src/main.jsx",
	"src/main.ts",
	"src/main.js",
	"src/index.tsx",
	"src/index.jsx",
];

const APP_COMPONENT_CANDIDATES = ["src/App.tsx", "src/App.jsx", "src/app.tsx", "src/App.ts", "src/App.js"];

// Browser-side bridge: fakes localStorage and sessionStorage (an opaque-origin iframe throws on them)
// and forwards /api requests to the builder, which answers them from the project's preview database.
const PREVIEW_BRIDGE_SCRIPT = `
(function () {
  function createMemoryStorage() {
    var data = {};
    return {
      get length() { return Object.keys(data).length; },
      key: function (i) { return Object.keys(data)[i] ?? null; },
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function (k, v) { data[k] = String(v); },
      removeItem: function (k) { delete data[k]; },
      clear: function () { data = {}; }
    };
  }
  ["localStorage", "sessionStorage"].forEach(function (name) {
    try { void window[name]; } catch (error) {
      Object.defineProperty(window, name, { value: createMemoryStorage(), configurable: true });
    }
  });
  ["pushState", "replaceState"].forEach(function (methodName) {
    var orig = window.history && window.history[methodName];
    if (typeof orig !== "function") return;
    window.history[methodName] = function (data, unused, url) {
      try {
        return arguments.length >= 3 ? orig.call(this, data, unused, url) : orig.call(this, data, unused);
      } catch (err) {
        if (err && err.name === "SecurityError") {
          return orig.call(this, data, unused);
        }
        throw err;
      }
    };
  });
  // Keep hash links and relative route links inside about:srcdoc instead of navigating the iframe off to the host app URL.
  document.addEventListener("click", function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var target = event.target;
    var anchor = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
    if (!anchor) return;
    if (anchor.getAttribute("target") === "_blank" || anchor.hasAttribute("download")) return;
    var rawHref = anchor.getAttribute("href") || "";
    if (!rawHref || /^(?:mailto:|tel:|javascript:)/i.test(rawHref)) return;
    if (rawHref.charAt(0) === "#") {
      event.preventDefault();
      window.location.hash = rawHref;
      return;
    }
    try {
      var resolved = new URL(anchor.href, document.baseURI);
      var baseUrl = new URL(document.baseURI);
      if (resolved.origin === baseUrl.origin && resolved.pathname === baseUrl.pathname && resolved.search === baseUrl.search && resolved.hash) {
        event.preventDefault();
        window.location.hash = resolved.hash;
        return;
      }
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref) && resolved.origin === baseUrl.origin) {
        event.preventDefault();
        window.history.pushState(null, "", resolved.pathname + resolved.search + resolved.hash);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
    } catch (err) {
      void err;
    }
  }, true);
  var nativeFetch = window.fetch.bind(window);
  var nextId = 0;
  var pending = {};
  var pendingHost = {};
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data) return;
    if (data.type === "hambuilder-preview-api-result" && pending[data.id]) {
      pending[data.id](data);
      delete pending[data.id];
      return;
    }
    if ((data.type === "hambuilder-preview-d1-result" || data.type === "hambuilder-preview-pg-result" || data.type === "hambuilder-preview-storage-result" || data.type === "hambuilder-preview-env-result") && pendingHost[data.id]) {
      var cb = pendingHost[data.id];
      delete pendingHost[data.id];
      cb(data);
    }
  });
  window.__hbHostCall = function (type, payload) {
    var id = ++nextId;
    return new Promise(function (resolve, reject) {
      pendingHost[id] = function (reply) {
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result);
      };
      window.parent.postMessage({ type: type, id: id, payload: payload }, "*");
    });
  };
  function headersToObject(rawHeaders, input) {
    var out = {};
    function merge(src) {
      if (!src) return;
      if (typeof Headers !== "undefined" && src instanceof Headers) {
        src.forEach(function (v, k) { out[k.toLowerCase()] = v; });
      } else if (Array.isArray(src)) {
        src.forEach(function (pair) { if (pair && pair.length >= 2) out[String(pair[0]).toLowerCase()] = String(pair[1]); });
      } else if (typeof src === "object") {
        Object.keys(src).forEach(function (k) { out[k.toLowerCase()] = String(src[k]); });
      }
    }
    if (input && typeof input === "object" && input.headers) merge(input.headers);
    merge(rawHeaders);
    return out;
  }
  function bytesToBase64(buffer) {
    var bytes = new Uint8Array(buffer);
    var binary = "";
    for (var i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }
  function base64ToBytes(base64) {
    var binary = atob(base64);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  // FormData (file uploads) is sent to the parent as JSON with each file's bytes in base64.
  function encodeBody(body, input) {
    if (typeof body === "string") return Promise.resolve(body);
    if (!body && typeof Request !== "undefined" && input instanceof Request) {
      if (input.method !== "GET" && input.method !== "HEAD") {
        return input.clone().text().then(function (t) { return t || null; }).catch(function () { return null; });
      }
      return Promise.resolve(null);
    }
    if (typeof FormData === "undefined" || !(body instanceof FormData)) return Promise.resolve(null);
    var entries = [];
    body.forEach(function (value, key) { entries.push({ key: key, value: value }); });
    return Promise.all(entries.map(function (entry) {
      if (typeof entry.value === "string") return { key: entry.key, entry: { value: entry.value } };
      return entry.value.arrayBuffer().then(function (buffer) {
        return {
          key: entry.key,
          entry: { file: true, name: entry.value.name || "file", type: entry.value.type, size: entry.value.size, base64: bytesToBase64(buffer) }
        };
      });
    })).then(function (encoded) {
      var fields = {};
      encoded.forEach(function (item) { fields[item.key] = item.entry; });
      return JSON.stringify({ __formData: fields });
    });
  }
  window.fetch = function (input, init) {
    var method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    var pathname = "";
    var search = "";
    try {
      var parsedUrl = new URL(String(input && input.url ? input.url : input), document.baseURI);
      pathname = parsedUrl.pathname;
      search = parsedUrl.search || "";
    } catch (error) {
      return Promise.reject(error);
    }
    if (pathname.indexOf("/api/") !== 0) return nativeFetch.apply(window, arguments);
    var headerObj = headersToObject(init && init.headers, input);
    var isPlatformDirect =
      pathname === "/api/health" ||
      pathname === "/api/auth" ||
      pathname.indexOf("/api/auth/") === 0 ||
      pathname === "/api/files" ||
      pathname.indexOf("/api/files/") === 0;
    return encodeBody(init && init.body, input).then(function (body) {
      function fallbackParent() {
        var id = ++nextId;
        return new Promise(function (resolve) {
          pending[id] = function (reply) {
            if (reply.body && reply.body.__binary) {
              var bytes = base64ToBytes(reply.body.base64);
              resolve(new Response(bytes, {
                status: reply.status,
                headers: {
                  "Content-Type": reply.body.mimeType,
                  "Content-Disposition": 'attachment; filename="' + reply.body.name + '"',
                  "Cache-Control": "private, no-store",
                  "X-Content-Type-Options": "nosniff"
                }
              }));
              return;
            }
            resolve(new Response(JSON.stringify(reply.body), {
              status: reply.status,
              headers: { "Content-Type": "application/json" }
            }));
          };
          window.parent.postMessage({
            type: "hambuilder-preview-api",
            id: id,
            method: method,
            pathname: pathname,
            search: search,
            body: body
          }, "*");
        });
      }
      if (!isPlatformDirect && typeof window.__hbWorkerFetch === "function") {
        return window.__hbWorkerFetch(method, pathname, search, headerObj, body)
          .then(function (workerResponse) {
            if (workerResponse) return workerResponse;
            return fallbackParent();
          })
          .catch(function () {
            return fallbackParent();
          });
      }
      return fallbackParent();
    });
  };
})();`;

const PREVIEW_ERROR_SCRIPT = `
window.__hbShowError = function (message, detail) {
  var root = document.getElementById("root") || document.body;
  var pre = document.createElement("pre");
  pre.style.cssText = "color:#f87171;background:#111;padding:16px;margin:0;white-space:pre-wrap;font:13px/1.5 monospace;min-height:100vh";
  pre.textContent = "Preview error: " + message + (detail ? "\\n\\n" + String(detail) : "");
  root.replaceChildren(pre);
  // Lets the builder repair a missing package declaration and reload the preview.
  window.parent.postMessage({ type: "hambuilder-preview-error", message: String(message), detail: detail ? String(detail) : undefined }, "*");
};
window.addEventListener("error", function (event) {
  var loc = event.filename ? event.filename + (event.lineno ? ":" + event.lineno + (event.colno ? ":" + event.colno : "") : "") : "";
  var detail = (event.error && event.error.stack) || loc || "";
  window.__hbShowError(event.message || "Unknown error", detail);
});
window.addEventListener("unhandledrejection", function (event) {
  var reason = event.reason;
  var msg = reason && reason.message ? reason.message : String(reason);
  var detail = reason && reason.stack ? reason.stack : "";
  window.__hbShowError(msg, detail);
});`;

// Builds the srcdoc for the preview iframe. Returns null when there is nothing to show.
// - React/TS projects: compiled in the browser by previewRuntime (multi-file, npm packages via ESM CDN).
// - Static sites: index.html with its local CSS and JS inlined.
function collectFontLinks(indexHtml?: string): string[] {
	if (!indexHtml) return [];
	const links: string[] = [];
	for (const match of indexHtml.matchAll(/<link\b[^>]*\bhref=["'](https:\/\/fonts\.(?:googleapis|bunny)\.(?:com|net)\/[^"']+)["'][^>]*>/gi)) {
		const url = match[1].replace(/["<>]/g, "");
		links.push(`<link rel="stylesheet" href="${url}" />`);
	}
	return links;
}

function titleFromIndexHtml(indexHtml?: string): string {
	const match = indexHtml ? /<title>([^<]{1,120})<\/title>/i.exec(indexHtml) : null;
	const raw = match?.[1]?.trim() || "App Preview";
	return raw.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c] ?? c);
}

export function buildMultiFilePreviewHtml(files: Record<string, string>): string | null {
	const indexHtml = files["index.html"];
	const dependencies = parsePackageDependencies(files);
	const entry =
		(indexHtml ? moduleEntryFromIndex(indexHtml) : null) ??
		SCRIPT_ENTRY_CANDIDATES.find((path) => Object.prototype.hasOwnProperty.call(files, path)) ??
		null;
	const appComponent = APP_COMPONENT_CANDIDATES.find((path) => Object.prototype.hasOwnProperty.call(files, path)) ?? null;
	const entryIsValid = entry !== null && Object.prototype.hasOwnProperty.call(files, entry);

	if (!entryIsValid && !appComponent) {
		return indexHtml ? inlineStaticAssets(indexHtml, files) : null;
	}

	let pinned: Record<string, string>;
	try {
		pinned = Object.fromEntries([...resolveDependencyVersions(dependencies)].map(([name, dep]) => [name, dep.version]));
	} catch (error) {
		if (error instanceof DependencyError) {
			const text = error.message.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c] ?? c);
			return `<!doctype html><html><body style="font-family:sans-serif;padding:16px;color:#b91c1c">${text}</body></html>`;
		}
		throw error;
	}

	const workerEntry =
		Object.prototype.hasOwnProperty.call(files, "src/worker.ts") &&
		Object.prototype.hasOwnProperty.call(pinned, "hono")
			? "src/worker.ts"
			: null;

	const config: PreviewRuntimeConfig = {
		files,
		pinned,
		entries: entryIsValid && entry ? [entry] : [],
		mountApp: entryIsValid ? null : appComponent,
		workerEntry,
	};
	const hasTailwind = Object.values(files).some((content) => /\bclassName=|\bclass=/.test(content));
	const styleLoader = `window.__hbLoadedStyles = {};
window.__hbStyle = function (path) {
  if (window.__hbLoadedStyles[path]) return;
  window.__hbLoadedStyles[path] = true;
  var raw = (${JSON.stringify(files).replace(/</g, "\\u003c")})[path] || "";
  var cleaned = raw.replace(/@import\\s+["']tailwindcss[^"']*["']\\s*;?/gi, "");
  if (!cleaned.trim()) return;
  var style = document.createElement("style");
  style.textContent = cleaned;
  document.head.appendChild(style);
};`;
	const fallbackStyles = !entryIsValid
		? collectFallbackStylesheets(files, indexHtml)
				.map((path) => `window.__hbStyle(${JSON.stringify(path)});`)
				.join("\n")
		: "";

	const fontLinks = collectFontLinks(indexHtml);
	const fontTags = fontLinks.length
		? `${fontLinks.some((t) => t.includes("fonts.googleapis.com")) ? '<link rel="preconnect" href="https://fonts.googleapis.com" />\n<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />\n' : ""}${fontLinks.join("\n")}`
		: '<link rel="preconnect" href="https://fonts.googleapis.com" />\n<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />\n<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" />';
	const pageTitle = titleFromIndexHtml(indexHtml);

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${pageTitle}</title>
${fontTags}
${hasTailwind ? '<script src="https://cdn.tailwindcss.com"></script>' : ""}
<script crossorigin src="https://unpkg.com/@babel/standalone@7/babel.min.js"></script>
<style>*, *::before, *::after { box-sizing: border-box; } body { margin: 0; font-family: "Inter", "Plus Jakarta Sans", ui-sans-serif, system-ui, -apple-system, sans-serif; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }</style>
<script>${PREVIEW_BRIDGE_SCRIPT}</script>
<script>${PREVIEW_ERROR_SCRIPT}</script>
<script>${styleLoader}
${fallbackStyles}</script>
</head>
<body>
<div id="root"></div>
<script>
${previewRuntimeCall(config)}
</script>
</body>
</html>`;
}

function previewRuntimeCall(config: PreviewRuntimeConfig): string {
	// The runtime is serialized here and executed inside the iframe. Escape "<" so the JSON cannot close the script tag.
	return `(${previewRuntime.toString()})(${JSON.stringify(config).replace(/</g, "\\u003c")});`;
}
