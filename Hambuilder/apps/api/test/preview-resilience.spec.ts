import { describe, expect, it } from "vitest";
import { DependencyError, pinnedVersionOf, resolveDependencyVersions } from "@hambuilder/shared-types";
import { buildMultiFilePreviewHtml, resolvePreviewTableName } from "../../web/src/lib/preview";
import { previewRuntime } from "../../web/src/lib/preview-runtime";

describe("preview bundling and runtime resilience", () => {
	it("handles undefined or non-string dependency versions without throwing TypeError on .trim()", () => {
		expect(pinnedVersionOf(undefined as unknown as string)).toBeNull();
		expect(pinnedVersionOf(null as unknown as string)).toBeNull();
		expect(pinnedVersionOf(123 as unknown as string)).toBeNull();
		expect(pinnedVersionOf("^19.3.1")).toBe("19.3.1");

		expect(() =>
			resolveDependencyVersions({
				react: "19.3.1",
				"bad-pkg": undefined as unknown as string,
			}),
		).toThrow(DependencyError);
	});

	it("builds fullstack App.tsx preview with root stylesheets, query-preserving fetch bridge, ErrorBoundary, and sourceURLs", () => {
		const html = buildMultiFilePreviewHtml({
			"package.json": JSON.stringify({
				dependencies: { react: "19.3.1", "react-dom": "19.3.1" },
			}),
			"src/index.css": '@import "tailwindcss";\n:root { --bg: #F7F3EE; }\nbody { background: var(--bg); }',
			"src/App.tsx": 'export default function App() { return <main className="p-4">Hello</main>; }',
		});
		expect(html).not.toBeNull();
		expect(html).toContain('window.__hbStyle("src/index.css")');
		expect(html).toContain("search: search");
		expect(html).toContain("window.__hbShowError");
		expect(html).toContain("__HbErrorBoundary");
		expect(html).toContain("sourceURL=");
	});

	it("resolves ./src/main.tsx from index.html and keeps serialized previewRuntime self-contained", () => {
		const html = buildMultiFilePreviewHtml({
			"package.json": JSON.stringify({
				dependencies: { react: "19.3.1", "react-dom": "19.3.1" },
			}),
			"index.html": '<!doctype html><html><head><title>AED Ledger</title><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@500;700&display=swap" /></head><body><div id="root"></div><script type="module" src="./src/main.tsx"></script></body></html>',
			"src/main.tsx": 'import "./App";',
			"src/App.tsx": "export default function App() { return <div>OK</div>; }",
		});
		expect(html).toContain('"entries":["src/main.tsx"]');
		expect(html).toContain('"mountApp":null');
		expect(html).toContain("<title>AED Ledger</title>");
		expect(html).toContain("fonts.googleapis.com/css2?family=DM+Sans");

		const runtimeSrc = previewRuntime.toString();
		expect(runtimeSrc).toContain('importKind === "type"');
		expect(runtimeSrc).toContain('prop.name === "env"');
		expect(runtimeSrc).toContain('content.trim() || "{}"');
	});

	it("maps plural/singular API table names cleanly for preview routing", () => {
		expect(resolvePreviewTableName("messages", ["messages", "users"])).toBe("messages");
		expect(resolvePreviewTableName("message", ["messages"])).toBe("messages");
		expect(resolvePreviewTableName("categories", ["category"])).toBe("category");
		expect(resolvePreviewTableName("missing", ["messages"])).toBeNull();
	});
});
