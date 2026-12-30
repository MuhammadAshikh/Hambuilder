import { describe, expect, it } from "vitest";
import { DependencyError, importSpecifiersOf, pinnedVersionOf, resolveDependencyVersions } from "@hambuilder/shared-types";
import { splitSqlStatements } from "@hambuilder/sql-tools";
import { syncDependencies } from "../src/build/dependency-sync";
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
		expect(resolvePreviewTableName("preferences", ["view_preferences", "issues"])).toBe("view_preferences");
		expect(resolvePreviewTableName("api-keys", ["api_keys", "payments"])).toBe("api_keys");
		expect(resolvePreviewTableName("inbox", ["inbox_items", "issues"])).toBe("inbox_items");
		expect(resolvePreviewTableName("missing", ["messages"])).toBeNull();
	});

	it("keeps SQLite CREATE TRIGGER BEGIN...END blocks intact when splitting migration statements", () => {
		const sql = `
/* Block comment with ; semicolon inside */
CREATE TABLE IF NOT EXISTS ledger_journals (
  id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_ledger_journals_no_update
BEFORE UPDATE ON ledger_journals
BEGIN
  SELECT CASE WHEN OLD.status = 'posted' THEN RAISE(ABORT, 'ledger_journals is append-only; use reversal') END;
  SELECT RAISE(ABORT, 'blocked');
END;
CREATE TRIGGER IF NOT EXISTS trg_ledger_journals_no_delete
BEFORE DELETE ON ledger_journals
BEGIN
  SELECT RAISE(ABORT, 'ledger_journals is append-only');
END;
INSERT INTO ledger_journals (id, status) VALUES ('j1', 'posted');
`;
		const statements = splitSqlStatements(sql);
		expect(statements).toHaveLength(4);
		expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS ledger_journals");
		expect(statements[1]).toContain("trg_ledger_journals_no_update");
		expect(statements[1]).toContain("END");
		expect(statements[2]).toContain("trg_ledger_journals_no_delete");
		expect(statements[2]).toContain("END");
		expect(statements[3]).toContain("INSERT INTO ledger_journals");
	});

	it("wires workerEntry and in-browser D1/Hono worker bridge when src/worker.ts and hono are present", () => {
		const html = buildMultiFilePreviewHtml({
			"package.json": JSON.stringify({
				dependencies: { react: "19.3.1", "react-dom": "19.3.1", hono: "4.13.23" },
			}),
			"src/App.tsx": "export default function App() { return <div>Wallet</div>; }",
			"src/worker.ts": 'import { Hono } from "hono"; const app = new Hono(); export default app;',
		});
		expect(html).not.toBeNull();
		expect(html).toContain('"workerEntry":"src/worker.ts"');
		expect(html).toContain("__hbWorkerFetch");
		expect(html).toContain("__hbHostCall");
		expect(html).toContain("hambuilder-preview-d1");
		expect(html).toContain("pushState");
		expect(html).toContain("SecurityError");
		expect(html).toContain("window.location.hash");
	});

	it("syncDependencies preserves catalog and runtime-only imports when large source files are compacted to import stubs", async () => {
		const bigSource = `import { Hono } from "hono";\nimport type { D1Database } from "@cloudflare/workers-types";\nexport const x = ${JSON.stringify("a".repeat(2000))};`;
		const compacted = importSpecifiersOf(bigSource)
			.map(({ specifier, typeOnly }) =>
				typeOnly ? `import type {} from ${JSON.stringify(specifier)};` : `import ${JSON.stringify(specifier)};`,
			)
			.join("\n");
		const res = await syncDependencies([
			{ path: "package.json", content: JSON.stringify({ dependencies: { react: "19.3.1" } }) },
			{ path: "src/worker.ts", content: compacted },
		]);
		expect(res.added.map((d) => d.name)).toEqual(["hono"]);
	});
});
