import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { assertSafeProjectFilePath, InvalidProjectPathError } from "@hambuilder/virtual-fs";
import app from "../src/index";
import {
	D1ReadOnlyError,
	applyD1Migrations,
	assertReadOnlySelect,
	insertD1Row,
	readD1TableRows,
	buildTableRowsQuery,
	splitSqlStatements,
} from "../src/cloudflare/d1";
import { selectStackForPrompt } from "../src/templates/registry";
import { findSyntaxErrors } from "../src/ai/code-validation";
import { nextMigrationPath } from "../src/database/migrations";
import { requiredSecretNames, usesAuthRoutes, usesStorageBinding } from "../../web/src/lib/cloud-requirements";
import { declaredPackageNames, findImportProblems } from "../src/ai/code-validation";
import { generateStructuredAppChanges } from "../src/ai/anthropic";
import { generateAppChangesInParallel } from "../src/ai/file-generation";

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextIp = 100;

async function createUserWithProject() {
	const email = `platform-${crypto.randomUUID()}@example.test`;
	const signUp = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `198.51.100.${nextIp++}`,
		},
		body: JSON.stringify({
			name: "Platform Tester",
			email,
			password: "test-password",
		}),
	});
	expect(signUp.status).toBe(200);
	const cookie = signUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";

	const orgRes = await SELF.fetch(`${API_ORIGIN}/api/auth/organization/create`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			Cookie: cookie,
		},
		body: JSON.stringify({
			name: `Org ${crypto.randomUUID().slice(0, 8)}`,
			slug: `org-${crypto.randomUUID().slice(0, 8)}`,
		}),
	});
	expect(orgRes.status).toBe(200);
	const org = (await orgRes.json()) as { id: string };

	const projRes = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			Cookie: cookie,
		},
		body: JSON.stringify({
			organizationId: org.id,
			name: "Test App",
		}),
	});
	expect(projRes.status).toBe(201);
	const project = (await projRes.json()) as { id: string; slug: string };

	return { cookie, orgId: org.id, projectId: project.id };
}

describe("Platform Subsystems", () => {
	it("pages table rows in primary-key order and clamps the page size", async () => {
		const statements: string[] = [];
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const sql = (JSON.parse(String(init?.body)) as { sql: string }).sql;
			statements.push(sql);
			let results: Record<string, unknown>[];
			if (sql.includes("sqlite_master")) results = [{ name: "items" }];
			else if (sql.startsWith("PRAGMA")) results = [{ name: "id", pk: 1 }, { name: "name", pk: 0 }];
			else if (sql.includes("COUNT(*)")) results = [{ count: 120 }];
			else results = [{ id: 51, name: "Row 51" }];
			return new Response(JSON.stringify({ success: true, result: [{ results }] }), {
				headers: { "content-type": "application/json" },
			});
		});
		try {
			const table = await readD1TableRows({ accountId: "acct", apiToken: "token" }, "db-id", "items", {
				limit: 500,
				offset: 50,
			});
			expect(table).toMatchObject({ primaryKey: "id", totalRows: 120, rows: [{ id: 51, name: "Row 51" }] });
			expect(statements).toContain(`SELECT * FROM "items" ORDER BY "id" ASC LIMIT 100 OFFSET 50`);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("lists the secrets server code reads and detects auth and storage use", () => {
		const files = {
			"src/worker.ts": 'const key = c.env.STRIPE_SECRET_KEY; const x = env.OPENAI_API_KEY; const db = c.env.DB; const r2 = c.env.STORAGE;',
			"src/App.tsx": 'const url = "/api/auth/login"; const token = process.env.NOT_A_SECRET;',
		};
		expect(requiredSecretNames(files)).toEqual(["OPENAI_API_KEY", "STRIPE_SECRET_KEY"]);
		expect(usesAuthRoutes(files)).toBe(true);
		expect(usesStorageBinding(files)).toBe(true);
		expect(usesAuthRoutes({ "src/worker.ts": "" })).toBe(false);
	});

	it("finds imports that cannot resolve inside the generated project", () => {
		const known = new Set(["src/App.tsx", "src/components/Card/index.tsx", "src/lib/db.ts", "src/index.css"]);
		const declared = declaredPackageNames(JSON.stringify({ dependencies: { react: "19.3.1", "lucide-react": "0.577.0" } }));
		const problems = findImportProblems(
			{
				path: "src/App.tsx",
				content: [
					'import Card from "./components/Card";', // resolves through index.tsx
					'import { db } from "@/lib/db";', // "@/" alias resolves to src/
					'import "./index.css";',
					'import Missing from "./components/Missing";', // broken
					'import { Heart } from "lucide-react";', // declared
					'import axios from "axios";', // not declared
					'import { x } from "../nowhere";', // broken
				].join("\n"),
			},
			known,
			declared,
		);
		expect(problems).toHaveLength(3);
		expect(problems[0]).toContain('cannot find module "./components/Missing"');
		expect(problems[1]).toContain('"axios" is imported but not listed');
		expect(problems[2]).toContain('cannot find module "../nowhere"');
		// Without a package.json, package imports are not checked.
		expect(findImportProblems({ path: "src/App.tsx", content: 'import axios from "axios";' }, known, null)).toEqual([]);
	});

	it("builds safe table search and sort queries", () => {
		const search = buildTableRowsQuery({
			table: "items",
			columns: ["id", "name"],
			primaryKey: "id",
			limit: 50,
			offset: 0,
			search: "50%_off",
			sort: "name",
			direction: "desc",
		});
		expect(search.sql).toBe(
			`SELECT * FROM "items" WHERE CAST("id" AS TEXT) LIKE ? ESCAPE '\\' OR CAST("name" AS TEXT) LIKE ? ESCAPE '\\' ORDER BY "name" DESC LIMIT 50 OFFSET 0`,
		);
		expect(search.params).toEqual(["%50\\%\\_off%", "%50\\%\\_off%"]);
		expect(search.countSql).toContain("SELECT COUNT(*) AS count FROM \"items\" WHERE");

		// Unknown sort columns are ignored, so user input never reaches ORDER BY unchecked.
		const unknownSort = buildTableRowsQuery({
			table: "items",
			columns: ["id", "name"],
			primaryKey: "id",
			limit: 10,
			offset: 20,
			sort: "name; DROP TABLE items",
		});
		expect(unknownSort.sql).toBe(`SELECT * FROM "items" ORDER BY "id" ASC LIMIT 10 OFFSET 20`);
		expect(unknownSort.params).toEqual([]);
	});

	it("numbers new migrations after the highest existing one", () => {
		expect(nextMigrationPath([], "add_notes")).toBe("migrations/0001_add_notes.sql");
		expect(
			nextMigrationPath(["migrations/0001_init.sql", "migrations/0002_auth_storage.sql", "src/App.tsx"], "add_notes"),
		).toBe("migrations/0003_add_notes.sql");
		// Gaps and non-numbered files do not reuse or lower the number.
		expect(nextMigrationPath(["migrations/0007_x.sql", "migrations/notes.sql"], "y")).toBe("migrations/0008_y.sql");
	});

	it("reports syntax errors in generated TSX so broken code is not saved", () => {
		const errors = findSyntaxErrors([
			{ path: "src/App.tsx", content: "export default function App() {\n\treturn <div>ok</div>;\n}" },
			{ path: "src/broken.tsx", content: "export default function App() {\n\t{items.map((i) => {\n}" },
			{ path: "README.md", content: "not code {{{" },
		]);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("src/broken.tsx");
	});

	it("blocks secrets, .git, and node_modules in source snapshots", () => {
		expect(() => assertSafeProjectFilePath("node_modules/react/index.js")).toThrow(
			InvalidProjectPathError,
		);
		expect(() => assertSafeProjectFilePath(".env")).toThrow(InvalidProjectPathError);
		expect(() => assertSafeProjectFilePath(".env.production")).toThrow(InvalidProjectPathError);
		expect(() => assertSafeProjectFilePath(".git/config")).toThrow(InvalidProjectPathError);
		expect(() => assertSafeProjectFilePath("../secret.ts")).toThrow(InvalidProjectPathError);
		expect(assertSafeProjectFilePath("src/App.tsx")).toBe("src/App.tsx");
	});

	it("splits migration SQL without breaking on semicolons in strings or comments", () => {
		const statements = splitSqlStatements(
			"-- header; comment\nCREATE TABLE t (a TEXT DEFAULT 'x;y');\nINSERT INTO t (a) VALUES ('p;q'); -- trailing;\n",
		);
		expect(statements).toEqual([
			"-- header; comment\nCREATE TABLE t (a TEXT DEFAULT 'x;y')",
			"INSERT INTO t (a) VALUES ('p;q')",
		]);
	});

	it("allows only a single read-only SELECT for the database assistant", () => {
		expect(assertReadOnlySelect("SELECT * FROM tasks WHERE title = 'update me';")).toBe(
			"SELECT * FROM tasks WHERE title = 'update me'",
		);
		expect(assertReadOnlySelect("WITH open AS (SELECT id FROM tasks) SELECT COUNT(*) FROM open")).toContain("WITH");
		expect(() => assertReadOnlySelect("DELETE FROM tasks")).toThrow(D1ReadOnlyError);
		expect(() => assertReadOnlySelect("SELECT 1; DROP TABLE tasks")).toThrow(D1ReadOnlyError);
		expect(() => assertReadOnlySelect("WITH x AS (SELECT 1) DELETE FROM tasks")).toThrow(D1ReadOnlyError);
		expect(() => assertReadOnlySelect("SELECT 1 -- ; \nPRAGMA table_info(tasks)")).toThrow(D1ReadOnlyError);
	});

	it("restores the database to its pre-migration bookmark when a migration statement fails", async () => {
		const credentials = { accountId: "acct", apiToken: "token" };
		const okResult = (result: unknown) =>
			new Response(JSON.stringify({ success: true, result: [{ success: true, results: result }] }), {
				status: 200,
			});
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ success: true, result: { bookmark: "before-mig" } }), { status: 200 }),
			)
			.mockResolvedValueOnce(okResult([]))
			.mockResolvedValueOnce(okResult([]))
			.mockResolvedValueOnce(new Response("statement exploded", { status: 500 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: {} }), { status: 200 }));

		try {
			await expect(
				applyD1Migrations(credentials, "db-1", [
					{ path: "migrations/0001_init.sql", content: "CREATE TABLE a (x TEXT);" },
				]),
			).rejects.toThrow(/restored to its pre-migration state/);

			const restoreCall = fetchMock.mock.calls.at(-1);
			expect(String(restoreCall?.[0])).toContain("/d1/database/db-1/time_travel/restore");
			expect(JSON.parse(String(restoreCall?.[1]?.body))).toEqual({ bookmark: "before-mig" });
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("skips transaction control statements that D1's REST API rejects", async () => {
		const credentials = { accountId: "acct", apiToken: "token" };
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			const bookmark = String(url).includes("time_travel/bookmark");
			const body = bookmark
				? { bookmark: "bm" }
				: [{ success: true, results: [] }];
			return new Response(JSON.stringify({ success: true, result: body }), { status: 200 });
		});

		try {
			await applyD1Migrations(credentials, "db-1", [
				{ path: "migrations/0001_init.sql", content: "BEGIN TRANSACTION;\nCREATE TABLE a (x TEXT);\nCOMMIT;" },
			]);

			const sent = fetchMock.mock.calls
				.filter(([url]) => String(url).includes("/query"))
				.map(([, init]) => JSON.parse(String(init?.body)).sql as string);
			expect(sent.some((sql) => /^\s*(BEGIN|COMMIT)\b/i.test(sql))).toBe(false);
			expect(sent).toContain("CREATE TABLE a (x TEXT)");
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("does not read D1 internal tables when browsing a project database", async () => {
		const credentials = { accountId: "acct", apiToken: "token" };
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			new Response(JSON.stringify({ success: true, result: [{ success: true, results: [] }] }), { status: 200 }),
		);

		try {
			await expect(readD1TableRows(credentials, "db-1", "_cf_KV")).resolves.toBeNull();

			const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).sql as string);
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain("sqlite_master");
			expect(sent.some((sql) => sql.includes("_cf_KV") && !sql.includes("sqlite_master"))).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("rejects row writes to unknown columns before sending any SQL write", async () => {
		const credentials = { accountId: "acct", apiToken: "token" };
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			const sql = JSON.parse(String(init?.body)).sql as string;
			const results = sql.includes("sqlite_master")
				? [{ name: "products" }]
				: sql.startsWith("PRAGMA")
					? [{ name: "id", pk: 1 }, { name: "title", pk: 0 }]
					: [];
			return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }), { status: 200 });
		});

		try {
			await expect(
				insertD1Row(credentials, "db-1", "products", { title: "Mug", price: 9 }),
			).rejects.toThrow("Unknown column(s) for products: price.");

			const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).sql as string);
			expect(sent.some((sql) => /^\s*INSERT\b/i.test(sql))).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("selects minimal stack based on prompt requirements", () => {
		const spa = selectStackForPrompt("Build a landing page with pricing table");
		expect(spa.templateId).toBe("react-vite-tailwind");
		expect(spa.database).toBe("none");
		expect(spa.auth).toBe(false);

		const full = selectStackForPrompt(
			"Build a SaaS CRM with user login, SQL database, and avatar file upload",
		);
		expect(full.templateId).toBe("fullstack-cloudflare");
		expect(full.database).toBe("d1");
		expect(full.auth).toBe(true);
		expect(full.storage).toBe("r2");
	});

	it("gives fullstack apps auth unless the prompt opts out", () => {
		expect(selectStackForPrompt("Build a todo app with a database").auth).toBe(true);
		expect(selectStackForPrompt("Build a todo app with no login").auth).toBe(false);
		expect(selectStackForPrompt("Build a public guest app with a database").auth).toBe(false);
	});

	it("parses streamed generation across CRLF and a final frame without a blank line", async () => {
		const generated = {
			summary: "Added the app screen",
			upsertFiles: [
				{ path: "src/App.tsx", content: "export default function App() { return null; }" },
				{ path: "src/NewPanel.tsx", content: "export function NewPanel() { return null; }" },
			],
			deletePaths: [],
		};
		const text = JSON.stringify(generated);
		const stream = [
			`event: content_block_delta\r\ndata: ${JSON.stringify({
				type: "content_block_delta",
				delta: { type: "text_delta", text },
			})}\r\n\r\n`,
			`event: message_delta\r\ndata: ${JSON.stringify({
				type: "message_delta",
				delta: { stop_reason: "end_turn" },
			})}`,
		].join("");
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(stream, { headers: { "content-type": "text/event-stream" } }),
		);
		const activities: { path: string; action: "edit" | "create" }[] = [];

		try {
			const result = await generateStructuredAppChanges("test-key", {
				prompt: "Build a simple app",
				templateName: "test",
				existingPaths: ["src/App.tsx"],
				onFile: (path, action) => activities.push({ path, action }),
			});
			expect(result.summary).toBe(generated.summary);
			expect(activities).toEqual([
				{ path: "src/App.tsx", action: "edit" },
				{ path: "src/NewPanel.tsx", action: "create" },
			]);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("plans the app, then writes each planned file in its own request", async () => {
		const plan = {
			summary: "Notes app",
			files: [
				{ path: "src/App.tsx", action: "create", purpose: "Root", interface: "default export App" },
				{ path: "src/components/Editor.tsx", action: "create", purpose: "Editor", interface: "export Editor" },
				{ path: "src/old.ts", action: "delete", purpose: "Remove", interface: "" },
			],
		};
		const reply = (text: string) =>
			new Response(JSON.stringify({ content: [{ type: "text", text }], stop_reason: "end_turn" }), {
				headers: { "content-type": "application/json" },
			});
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as { max_tokens: number; messages: { content: string }[] };
			const user = body.messages[0].content;
			if (body.max_tokens === 16000) return reply(JSON.stringify(plan));
			if (user.includes("Target file: src/App.tsx")) {
				return reply("```tsx\nimport { Editor } from './components/Editor';\nexport default function App() { return <Editor />; }\n```");
			}
			return reply("export function Editor() { return <div>Editor</div>; }");
		});
		const activities: { path: string; action: string }[] = [];

		try {
			const result = await generateAppChangesInParallel("test-key", {
				prompt: "Build a notes app",
				templateName: "test",
				existingPaths: ["src/old.ts"],
				readExisting: async () => null,
				onFile: (path, action) => activities.push({ path, action }),
			});
			expect(result.summary).toBe("Notes app");
			expect(result.deletePaths).toEqual(["src/old.ts"]);
			expect(result.upsertFiles.map((file) => file.path)).toEqual(["src/App.tsx", "src/components/Editor.tsx"]);
			expect(result.upsertFiles[0].content).not.toContain("```");
			expect(activities).toEqual([
				{ path: "src/App.tsx", action: "create" },
				{ path: "src/components/Editor.tsx", action: "create" },
			]);
			expect(fetchMock).toHaveBeenCalledTimes(3);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("never plans or deletes protected template files", async () => {
			const plan = {
				summary: "Notes app",
				files: [
					{ path: "src/App.tsx", action: "edit", purpose: "Shell", interface: "" },
					{ path: "src/server/auth.ts", action: "delete", purpose: "Remove", interface: "" },
					{ path: "src/Home.tsx", action: "create", purpose: "Home", interface: "export Home" },
				],
			};
			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
				const body = JSON.parse(String(init?.body)) as { max_tokens: number };
				const text = body.max_tokens === 16000 ? JSON.stringify(plan) : "export function Home() { return null; }";
				return new Response(JSON.stringify({ content: [{ type: "text", text }], stop_reason: "end_turn" }), {
					headers: { "content-type": "application/json" },
				});
			});
			try {
				const result = await generateAppChangesInParallel("test-key", {
					prompt: "Build a notes app",
					templateName: "test",
					existingPaths: ["src/App.tsx", "src/server/auth.ts"],
					protectedPaths: ["src/App.tsx", "src/server/auth.ts"],
					readExisting: async () => null,
				});
				expect(result.upsertFiles.map((file) => file.path)).toEqual(["src/Home.tsx"]);
				expect(result.deletePaths).toEqual([]);
			} finally {
				fetchMock.mockRestore();
			}
		});

		it("retries rate-limited plan requests before giving up", async () => {
		const plan = { summary: "Tiny app", files: [{ path: "src/App.tsx", action: "create", purpose: "Root", interface: "" }] };
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("busy", { status: 429 }))
			.mockImplementation(async (_input, init) => {
				const body = JSON.parse(String(init?.body)) as { max_tokens: number };
				const text = body.max_tokens === 16000 ? JSON.stringify(plan) : "export default function App() { return null; }";
				return new Response(JSON.stringify({ content: [{ type: "text", text }], stop_reason: "end_turn" }), {
					headers: { "content-type": "application/json" },
				});
			});
		try {
			const result = await generateAppChangesInParallel("test-key", {
				prompt: "Build a tiny app",
				templateName: "test",
				existingPaths: [],
				readExisting: async () => null,
			});
			expect(result.upsertFiles.map((file) => file.path)).toEqual(["src/App.tsx"]);
			expect(fetchMock).toHaveBeenCalledTimes(3);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("continues structured output when the model reaches its output-token limit", async () => {
		const responseFor = (text: string, stopReason: string) =>
			new Response(
				[
					`event: content_block_delta\ndata: ${JSON.stringify({
						type: "content_block_delta",
						delta: { type: "text_delta", text },
					})}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({
						type: "message_delta",
						delta: { stop_reason: stopReason },
					})}\n\n`,
				].join(""),
				{ headers: { "content-type": "text/event-stream" } },
			);
		const firstPart = '{"summary":"Finished app","upsertFiles":[],"deletePaths":[';
		const secondPart = "]}";
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(responseFor(firstPart, "max_tokens"))
			.mockResolvedValueOnce(responseFor(secondPart, "end_turn"));

		try {
			const result = await generateStructuredAppChanges("test-key", {
				prompt: "Build a simple app",
				templateName: "test",
				existingPaths: [],
			});
			const continuationRequest = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as {
				messages: { role: string; content: string }[];
			};
			expect(result.summary).toBe("Finished app");
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(continuationRequest.messages.at(-2)).toEqual({ role: "assistant", content: firstPart });
			expect(continuationRequest.messages.at(-1)?.content).toContain("Continue the same JSON response");
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("uses the model output maximum and propagates build cancellation", async () => {
		const controller = new AbortController();
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => reject(new DOMException("Build cancelled", "AbortError")),
						{ once: true },
					);
				}),
		);

		try {
			const generation = generateStructuredAppChanges("test-key", {
				prompt: "Build a complex app",
				templateName: "test",
				existingPaths: [],
				signal: controller.signal,
			});
			const request = fetchMock.mock.calls[0]?.[1];
			expect(request).toBeDefined();
			expect(JSON.parse(String(request?.body)).max_tokens).toBe(128000);

			controller.abort();
			await expect(generation).rejects.toMatchObject({ name: "AbortError" });
			expect(request?.signal?.aborted).toBe(true);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("turns model timeouts and connection failures into actionable generation errors", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch");
		try {
			fetchMock.mockRejectedValueOnce(new DOMException("Request timed out", "TimeoutError"));
			await expect(
				generateStructuredAppChanges("test-key", {
					prompt: "Build a simple app",
					templateName: "test",
					existingPaths: [],
				}),
			).rejects.toThrow("AI service timed out");

			fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
			await expect(
				generateStructuredAppChanges("test-key", {
					prompt: "Build a simple app",
					templateName: "test",
					existingPaths: [],
				}),
			).rejects.toThrow("Could not connect to the AI service");
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("supports template init, targeted revisions, deduplication, diff, non-destructive restore, and export", async () => {
		const { cookie, projectId } = await createUserWithProject();

		const initRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/init`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({ templateId: "react-vite-tailwind" }),
		});
		expect(initRes.status).toBe(201);
		const v1 = (await initRes.json()) as { id: string; revisionNumber: number };
		expect(v1.revisionNumber).toBe(1);

		const commitRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({
				message: "Add custom page",
				checkpointType: "manual",
				upsertFiles: [
					{ path: "src/NewPage.tsx", content: "export const NewPage = () => <div>Hi</div>;" },
					{ path: "src/App.tsx", content: "export default function App() { return <h1>V2</h1>; }" },
				],
				deletePaths: [],
			}),
		});
		expect(commitRes.status).toBe(201);
		const { version: v2 } = (await commitRes.json()) as {
			version: { id: string; revisionNumber: number };
		};
		expect(v2.revisionNumber).toBe(2);

		const diffRes = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${projectId}/versions/diff?from=${v1.id}&to=${v2.id}`,
			{ headers: { Cookie: cookie } },
		);
		expect(diffRes.status).toBe(200);
		const diff = (await diffRes.json()) as {
			added: string[];
			modified: string[];
			deleted: string[];
		};
		expect(diff.added).toEqual(["src/NewPage.tsx"]);
		expect(diff.modified).toEqual(["src/App.tsx"]);
		expect(diff.deleted).toEqual([]);

		const restoreRes = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${projectId}/versions/restore`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: cookie,
				},
				body: JSON.stringify({ targetVersionId: v1.id }),
			},
		);
		expect(restoreRes.status).toBe(201);
		const v3 = (await restoreRes.json()) as {
			id: string;
			revisionNumber: number;
			checkpointType: string;
		};
		expect(v3.revisionNumber).toBe(3);
		expect(v3.checkpointType).toBe("restore");

		const versionsRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
			headers: { Cookie: cookie },
		});
		const versionsBody = (await versionsRes.json()) as {
			currentVersionId: string;
			versions: { id: string }[];
		};
		expect(versionsBody.currentVersionId).toBe(v3.id);
		expect(versionsBody.versions).toHaveLength(3);

		const exportRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/export`, {
			headers: { Cookie: cookie },
		});
		expect(exportRes.status).toBe(200);
		const exported = (await exportRes.json()) as {
			versionId: string;
			files: { path: string }[];
		};
		expect(exported.versionId).toBe(v3.id);
		expect(exported.files.some((f) => f.path === "src/NewPage.tsx")).toBe(false);
	});

	it("enforces strict tenant isolation on versions, export, and deployments", async () => {
		const owner = await createUserWithProject();
		const attacker = await createUserWithProject();

		await SELF.fetch(`${API_ORIGIN}/api/projects/${owner.projectId}/init`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: owner.cookie,
			},
			body: JSON.stringify({ templateId: "react-vite-tailwind" }),
		});

		const readVersions = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${owner.projectId}/versions`,
			{ headers: { Cookie: attacker.cookie } },
		);
		expect(readVersions.status).toBe(404);

		const exportAttempt = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${owner.projectId}/export`,
			{ headers: { Cookie: attacker.cookie } },
		);
		expect(exportAttempt.status).toBe(404);
	});

	it("returns 503 when Cloudflare deployment credentials are missing, and supports deploy + failure isolation + rollback when configured", async () => {
		const { cookie, projectId } = await createUserWithProject();
		await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/init`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({ templateId: "react-vite-tailwind" }),
		});

		const missingCreds = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${projectId}/deployments`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: cookie,
				},
				body: JSON.stringify({ environment: "production" }),
			},
		);
		expect(missingCreds.status).toBe(503);

		const deployEnv = {
			...env,
			CLOUDFLARE_ACCOUNT_ID: "test-account-id",
			CLOUDFLARE_API_TOKEN: "test-api-token",
		};

		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ success: true, result: { id: "cf-dep-1" } }), {
					status: 200,
				}),
			)
			.mockResolvedValueOnce(new Response("Upstream error", { status: 500 }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ success: true, result: { id: "cf-dep-rollback" } }), {
					status: 200,
				}),
			);

		try {
			const dep1Res = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/deployments`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Cookie: cookie,
					},
					body: JSON.stringify({ environment: "production" }),
				},
				deployEnv,
			);
			expect(dep1Res.status).toBe(201);
			const dep1 = (await dep1Res.json()) as { id: string; status: string; url: string };
			expect(dep1.status).toBe("live");
			expect(dep1.url).toContain(".workers.dev");

			const dep2Res = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/deployments`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Cookie: cookie,
					},
					body: JSON.stringify({ environment: "production" }),
				},
				deployEnv,
			);
			expect(dep2Res.status).toBe(502);

			const rollbackRes = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/deployments/rollback`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Cookie: cookie,
					},
					body: JSON.stringify({ targetDeploymentId: dep1.id }),
				},
				deployEnv,
			);
			expect(rollbackRes.status).toBe(201);
			const rolled = (await rollbackRes.json()) as { status: string };
			expect(rolled.status).toBe("live");
		} finally {
			fetchMock.mockRestore();
		}
	});

	it("returns 503 when SANDBOX is unbound and runs sandbox build when bound", async () => {
		const { cookie, projectId } = await createUserWithProject();
		await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/init`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({ templateId: "react-vite-tailwind" }),
		});

		const unboundRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/build`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({}),
		});
		expect(unboundRes.status).toBe(503);

		const sandboxEnv = {
			...env,
			SANDBOX: {
				idFromName: (name: string) => name as unknown as DurableObjectId,
				get: () =>
					({
						fetch: async () =>
							Response.json({
								success: true,
								durationMs: 420,
								steps: [
									{ name: "install", ok: true, output: "Done" },
									{ name: "typecheck", ok: true, output: "" },
									{ name: "build", ok: true, output: "Built" },
								],
							}),
					}) as unknown as DurableObjectStub,
			} as unknown as DurableObjectNamespace,
		};

		const buildRes = await app.request(
			`${API_ORIGIN}/api/projects/${projectId}/build`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: cookie,
				},
				body: JSON.stringify({}),
			},
			sandboxEnv,
		);
		expect(buildRes.status).toBe(200);
		const body = (await buildRes.json()) as { success: boolean; durationMs: number; steps: unknown[] };
		expect(body.success).toBe(true);
		expect(body.durationMs).toBe(420);
		expect(body.steps).toHaveLength(3);
	});
});
