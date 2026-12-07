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

// Maps a generated route name to a table, accepting the singular or plural form
// (for example /api/product for a products table).
export function resolvePreviewTableName(resource: string, tableNames: string[]): string | null {
	const lower = resource.toLowerCase();
	const singular = lower.endsWith("ies") ? `${resource.slice(0, -3)}y` : lower.endsWith("s") ? resource.slice(0, -1) : null;
	const plural = lower.endsWith("y") ? `${resource.slice(0, -1)}ies` : `${resource}s`;
	const candidates = [resource, singular, plural].filter((name): name is string => Boolean(name));
	for (const candidate of candidates) {
		const match = tableNames.find((name) => name.toLowerCase() === candidate.toLowerCase());
		if (match) return match;
	}
	return null;
}

export function buildMultiFilePreviewHtml(files: Record<string, string>): string | null {
	const indexHtml = files["index.html"];
	const appTsx = files["src/App.tsx"] ?? files["src/app.tsx"];

	if (indexHtml && !indexHtml.includes('/src/main.tsx') && !appTsx) {
		return indexHtml;
	}

	if (!appTsx) {
		return indexHtml ?? null;
	}

	const cssContent = Object.entries(files)
		.filter(([p]) => p.endsWith(".css"))
		.map(([, c]) => c)
		.join("\n");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<script src="https://cdn.tailwindcss.com"></script>
<script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
<script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
<script crossorigin src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
<style>${cssContent}</style>
<script>
// The sandboxed iframe has an opaque origin, so reading window.localStorage throws.
// Replace the storage getters with an in-memory Storage shim so app code keeps working.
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
  try {
    void window[name];
  } catch (error) {
    Object.defineProperty(window, name, { value: createMemoryStorage(), configurable: true });
  }
});
// The sandboxed iframe cannot reach the API, so GET /api/<table> requests are forwarded to the
// builder, which answers them from the project's preview database.
(function () {
  var nativeFetch = window.fetch.bind(window);
  var nextId = 0;
  var pending = {};
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.type !== "hambuilder-preview-api-result" || !pending[data.id]) return;
    pending[data.id](data);
    delete pending[data.id];
  });
  window.fetch = function (input, init) {
    var method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    var pathname = "";
    try {
      pathname = new URL(String(input && input.url ? input.url : input), document.baseURI).pathname;
    } catch (error) {
      return Promise.reject(error);
    }
    if (pathname.indexOf("/api/") !== 0) {
      return nativeFetch.apply(window, arguments);
    }
    var id = ++nextId;
    return new Promise(function (resolve) {
      pending[id] = function (reply) {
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
        body: init && typeof init.body === "string" ? init.body : null
      }, "*");
    });
  };
})();
window.addEventListener("error", function (event) {
  showPreviewError(event.message || "Unknown error");
});
function showPreviewError(message) {
  var root = document.getElementById("root");
  if (!root) return;
  var pre = document.createElement("pre");
  pre.style.cssText = "color:#f87171;background:#111;padding:16px;margin:0;white-space:pre-wrap;font:13px/1.5 monospace;min-height:100vh";
  pre.textContent = "Preview error: " + message;
  root.replaceChildren(pre);
}
</script>
</head>
<body>
<div id="root"></div>
<script>
(function () {
  var source = ${JSON.stringify(appTsx).replace(/</g, "\\u003c")};
  // Babel leaves module syntax in place, which a plain script cannot run. Imports are dropped
  // (react, react-dom and the other packages are provided by the preview), and exports are unwrapped.
  function stripModules(babel) {
    var t = babel.types;
    return {
      visitor: {
        ImportDeclaration: function (path) {
          path.remove();
        },
        ExportNamedDeclaration: function (path) {
          if (path.node.declaration) path.replaceWith(path.node.declaration);
          else path.remove();
        },
        ExportDefaultDeclaration: function (path) {
          var d = path.node.declaration;
          var isDecl = d.type === "FunctionDeclaration" || d.type === "ClassDeclaration";
          if (isDecl && d.id) {
            path.replaceWith(d);
            return;
          }
          var expr = isDecl ? t.toExpression(d) : d;
          path.replaceWith(t.variableDeclaration("const", [t.variableDeclarator(t.identifier("__DefaultApp__"), expr)]));
        },
      },
    };
  }
  try {
    var compiled = Babel.transform(source, { filename: "App.tsx", plugins: [stripModules], presets: [["react", { runtime: "classic" }], "typescript"] }).code;
    var factory = new Function(
      "React",
      "ReactDOM",
      "var useState = React.useState, useEffect = React.useEffect, useMemo = React.useMemo, useRef = React.useRef, useCallback = React.useCallback;\\n" +
        compiled +
        "\\nreturn typeof __DefaultApp__ !== 'undefined' ? __DefaultApp__ : (typeof App !== 'undefined' ? App : null);",
    );
    var RootComp = factory(React, ReactDOM);
    if (!RootComp) {
      showPreviewError("src/App.tsx must export a default component.");
      return;
    }
    ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(RootComp));
  } catch (error) {
    showPreviewError(error && error.message ? error.message : String(error));
  }
})();
</script>
</body>
</html>`;
}
