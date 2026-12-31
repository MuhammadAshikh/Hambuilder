import { env, SELF } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectResource } from "../src/db/schema";
import { generationRules } from "../src/ai/anthropic";
import {
	findBackendIntegrationProblems,
	findSqlMigrationProblems,
} from "../src/ai/code-validation";
import { preserveExistingProjectStack } from "../src/ai/orchestrator";
import { buildDeployableWorker } from "../src/build/bundle";
import {
	applyPostgresMigrations,
	buildHyperdriveConfigName,
	buildProjectPostgresIdentifiers,
	ensureProjectPostgresDatabase,
	findProjectHyperdrive,
	parsePostgresUrl,
	PostgresProvisioningError,
} from "../src/cloudflare/hyperdrive";
import { deployProjectVersion } from "../src/deploy/cloudflare";
import { decryptValue } from "../src/secrets/service";
import {
	FULLSTACK_POSTGRES_PROTECTED_PATHS,
	protectedPathsForTemplate,
	selectStackForPrompt,
	STARTER_TEMPLATES,
} from "../src/templates/registry";
import { commitRevision } from "../src/vcs/service";
import { CATALOG_VERSIONS } from "@hambuilder/shared-types";

const executedPgQueries: string[] = [];

function createMockPgFactory() {
	return (() => {
		const client = ((strings: TemplateStringsArray) => {
			executedPgQueries.push(strings.join("?"));
			return Promise.resolve([]);
		}) as unknown as {
			(strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]>;
			unsafe: (query: string) => Promise<Record<string, unknown>[]>;
			begin: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
			end: () => Promise<void>;
		};
		client.unsafe = async (query: string) => {
			executedPgQueries.push(query);
			return [];
		};
		client.begin = async <T>(fn: (tx: unknown) => Promise<T>) => fn(client);
		client.end = async () => undefined;
		return client;
	}) as unknown as NonNullable<Parameters<typeof applyPostgresMigrations>[2]>;
}

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextIp = 210;

async function createUserAndOrg() {
	const email = `cloudpro-${crypto.randomUUID()}@example.test`;
	const signUp = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `198.51.100.${nextIp++}`,
		},
		body: JSON.stringify({
			name: "Cloud Pro Tester",
			email,
			password: "test-password-123",
		}),
	});
	expect(signUp.status).toBe(200);
	const signUpData = (await signUp.json()) as { user?: { id: string } };
	const cookie = signUp.headers.get("set-cookie")?.split(";", 1)[0] ?? "";

	const orgRes = await SELF.fetch(`${API_ORIGIN}/api/auth/organization/create`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			Cookie: cookie,
		},
		body: JSON.stringify({
			name: `Pro Org ${crypto.randomUUID().slice(0, 8)}`,
			slug: `pro-org-${crypto.randomUUID().slice(0, 8)}`,
		}),
	});
	expect(orgRes.status).toBe(200);
	const org = (await orgRes.json()) as { id: string };
	return { cookie, orgId: org.id, userId: signUpData.user?.id ?? "user-1" };
}

describe("Cloud Pro (PostgreSQL + Hyperdrive + PGlite)", () => {
	beforeEach(() => {
		executedPgQueries.length = 0;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const object of (await env.STORAGE.list({ prefix: "packages/" })).objects) {
			await env.STORAGE.delete(object.key);
		}
	});

	it("persists cloudTier on projects, exposes environments metadata, and blocks reserved HYPERDRIVE secret", async () => {
		const { cookie, orgId } = await createUserAndOrg();
		const createRes = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({
				organizationId: orgId,
				name: "Pro Wallet",
				cloudTier: "pro",
			}),
		});
		expect(createRes.status).toBe(201);
		const created = (await createRes.json()) as { id: string; slug: string; cloudTier: string };
		expect(created.cloudTier).toBe("pro");

		const envRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${created.id}/environments`, {
			headers: { Cookie: cookie },
		});
		expect(envRes.status).toBe(200);
		const environments = (await envRes.json()) as {
			cloudTier: string;
			preview: { databaseEngine: string };
			production: { databaseEngine: string; hyperdriveConfigured: boolean };
		};
		expect(environments.cloudTier).toBe("pro");
		expect(environments.preview.databaseEngine).toBe("pglite");
		expect(environments.production.databaseEngine).toBe("postgres");
		expect(environments.production.hyperdriveConfigured).toBe(false);

		const reservedSecretRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${created.id}/secrets/HYPERDRIVE`, {
			method: "PUT",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({ value: "postgres://bad" }),
		});
		expect(reservedSecretRes.status).toBe(400);

		const patchRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${created.id}`, {
			method: "PATCH",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie,
			},
			body: JSON.stringify({ cloudTier: "normal" }),
		});
		expect(patchRes.status).toBe(200);
		const patched = (await patchRes.json()) as { cloudTier: string };
		expect(patched.cloudTier).toBe("normal");
	});

	it("selects and preserves fullstack-postgres stack and protects PostgreSQL auth/connection files", () => {
		const selected = selectStackForPrompt("Build a collaborative CRM with accounts", "auto", "pro");
		expect(selected.templateId).toBe("fullstack-postgres");
		expect(selected.database).toBe("hyperdrive-postgres");
		expect(selected.auth).toBe(true);

		const preserved = preserveExistingProjectStack(
			"Refine the header button spacing",
			"auto",
			["src/worker.ts", "src/server/pg.ts", "src/server/auth.ts"],
			"normal",
		);
		expect(preserved.templateId).toBe("fullstack-postgres");
		expect(preserved.database).toBe("hyperdrive-postgres");

		const tpl = STARTER_TEMPLATES["fullstack-postgres"];
		expect(tpl.files.some((f) => f.path === "src/server/pg.ts")).toBe(true);
		const initSql = tpl.files.find((f) => f.path === "migrations/0001_init.sql")?.content ?? "";
		expect(initSql).toContain("TIMESTAMPTZ");
		expect(initSql).not.toMatch(/\bAUTOINCREMENT\b/i);
		expect(CATALOG_VERSIONS.postgres).toBe("4.4.0");
		expect(protectedPathsForTemplate("fullstack-postgres", true)).toEqual(FULLSTACK_POSTGRES_PROTECTED_PATHS);
		expect(protectedPathsForTemplate("fullstack-postgres", false)).toEqual([]);
	});

	it("separates D1 and PostgreSQL rules and catches dialect mismatches in SQL & server code", () => {
		const pgRules = generationRules("fullstack", "Build ledger app", "hyperdrive-postgres").join("\n");
		expect(pgRules).toContain("CLOUD PRO POSTGRESQL");
		expect(pgRules).toContain("pgQuery<T>(c.env, sql, params)");
		expect(pgRules).not.toContain("D1 database");

		const d1Rules = generationRules("fullstack", "Build ledger app", "d1").join("\n");
		expect(d1Rules).toContain(".bind()");
		expect(d1Rules).not.toContain("CLOUD PRO POSTGRESQL");

		const badPgMigration = findSqlMigrationProblems(
			{
				path: "migrations/0003_bad.sql",
				content:
					"CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT DEFAULT (datetime('now')));\nINSERT OR IGNORE INTO items (id) VALUES (1);",
			},
			{ dialect: "hyperdrive-postgres" },
		);
		expect(badPgMigration.length).toBeGreaterThanOrEqual(3);

		const goodPgMigration = findSqlMigrationProblems(
			{
				path: "migrations/0003_good.sql",
				content:
					"CREATE TABLE items (id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, meta JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());\nINSERT INTO items (meta) VALUES ('{\"ok\":true}') ON CONFLICT DO NOTHING;",
			},
			{ dialect: "hyperdrive-postgres" },
		);
		expect(goodPgMigration).toEqual([]);

		const badD1Migration = findSqlMigrationProblems(
			{
				path: "migrations/0003_d1.sql",
				content: "CREATE TABLE items (id SERIAL PRIMARY KEY, state TEXT);",
			},
			{ dialect: "d1" },
		);
		expect(badD1Migration.some((e) => e.includes("SERIAL"))).toBe(true);

		const pgBackendErrors = findBackendIntegrationProblems(
			[
				{
					path: "src/worker.ts",
					content:
						'import { Hono } from "hono"; import { registerAppRoutes } from "./server/routes"; const app = new Hono(); registerAppRoutes(app); export default app;',
				},
				{
					path: "src/server/routes.ts",
					content: 'import { itemsRouter } from "./items"; export function registerAppRoutes(app: any) { app.route("/", itemsRouter); }',
				},
				{
					path: "src/server/pg.ts",
					content: "export async function pgQuery() { return []; }",
				},
				{
					path: "src/server/items.ts",
					content:
						'import { Hono } from "hono"; import { pgQuery } from "./pg"; export const itemsRouter = new Hono(); itemsRouter.get("/api/items", async (c) => { const d1Row = await (c.env as any).DB.prepare("SELECT * FROM items").first(); const pgRows = await pgQuery(c.env, "SELECT * FROM items WHERE id = ?", [1]); return c.json({ d1Row, pgRows }); });',
				},
			],
			{ dialect: "hyperdrive-postgres" },
		);
		expect(pgBackendErrors.some((e) => e.includes("c.env.DB"))).toBe(true);
		expect(pgBackendErrors.some((e) => e.includes("?"))).toBe(true);

		const cleanPgProblems = findBackendIntegrationProblems([
			{
				path: "src/worker.ts",
				content:
					'import { Hono } from "hono"; import { registerAppRoutes } from "./server/routes"; const app = new Hono(); registerAppRoutes(app); export default app;',
			},
			{
				path: "src/server/routes.ts",
				content: 'import { ledgerRouter } from "./ledger"; export function registerAppRoutes(app: any) { app.route("/", ledgerRouter); }',
			},
			{
				path: "src/server/pg.ts",
				content: "export async function pgQuery() { return []; }",
			},
			{
				path: "migrations/0003_items.sql",
				content: "CREATE TABLE ledger_entries (id SERIAL PRIMARY KEY, amount_fils BIGINT NOT NULL);",
			},
			{
				path: "src/server/ledger.ts",
				content:
					'import { Hono } from "hono"; import { pgQuery } from "./pg"; export const ledgerRouter = new Hono(); ledgerRouter.get("/api/ledger_entries", async (c) => c.json(await pgQuery(c.env, "SELECT id, amount_fils FROM ledger_entries WHERE id = $1", [1])));',
			},
		]);
		expect(cleanPgProblems).toEqual([]);
	});

	it("bundles Worker with externalized cloudflare:sockets / node:* builtins and workerd esm.sh query for postgres", async () => {
		const requested: string[] = [];
		const script = await buildDeployableWorker(
			[
				{
					path: "src/worker.ts",
					content:
						'import postgres from "postgres";\nexport default { async fetch(_req: Request, env: any) { const sql = postgres(env.HYPERDRIVE.connectionString); return Response.json({ ok: Boolean(sql) }); } };',
				},
				{
					path: "src/App.tsx",
					content: "export default function App() { return <main className='p-2'>Pro</main>; }",
				},
			],
			{
				fetchModule: async (url) => {
					requested.push(url);
					if (url.includes("postgres@")) {
						return 'import { connect } from "cloudflare:sockets";\nexport default function postgres(url) { return { url, connect }; }';
					}
					return [
						"export const jsx = () => null, jsxs = () => null, jsxDEV = () => null, Fragment = null;",
						"export const StrictMode = null, createElement = () => null, createRoot = () => ({ render() {} });",
						"export default {};",
					].join("\n");
				},
			},
		);
		expect(requested.some((u) => u.includes("postgres@4.4.0") && u.includes("conditions=workerd"))).toBe(true);
		expect(script).toMatch(/from\s*["']cloudflare:sockets["']/);
	});

	it("validates PostgreSQL admin URLs, provisions isolated DB + Hyperdrive config (no cache), applies migrations, and deploys with HYPERDRIVE binding", async () => {
		expect(() => parsePostgresUrl("")).toThrow(PostgresProvisioningError);
		expect(() => parsePostgresUrl("mysql://user:pass@db.example.com/app")).toThrow(PostgresProvisioningError);

		const parsed = parsePostgresUrl("postgresql://hbadmin:s3cr3t@pg.example.com:5432/postgres?sslmode=require");
		expect(parsed.host).toBe("pg.example.com");
		expect(parsed.port).toBe(5432);
		expect(parsed.user).toBe("hbadmin");
		expect(parsed.sslMode).toBe("require");

		const ids = buildProjectPostgresIdentifiers("Proj-ABC_12345678", "production");
		expect(ids.databaseName).toBe("hb_p_projabc12345_prod");
		expect(ids.roleName).toBe("hb_r_projabc12345_prod");
		expect(buildHyperdriveConfigName("My Pro App!", "abcd1234-ef56", "production")).toBe(
			"hb-hd-my-pro-app--abcd1234-production",
		);

		const { cookie, orgId, userId } = await createUserAndOrg();
		const createRes = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
			body: JSON.stringify({ organizationId: orgId, name: "Deploy Pro", cloudTier: "pro" }),
		});
		const project = (await createRes.json()) as { id: string; slug: string };
		const db = drizzle(env.DB);

		await commitRevision(db, env.STORAGE, {
			orgId,
			projectId: project.id,
			userId,
			checkpointType: "post_ai",
			message: "Cloud Pro starter",
			upsertFiles: STARTER_TEMPLATES["fullstack-postgres"].files,
			deletePaths: [],
		});

		const cfRequests: Array<{ url: string; method: string; body: string }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input.url;
			const method = init?.method ?? "GET";
			let bodyStr = "";
			if (typeof init?.body === "string") bodyStr = init.body;
			else if (init?.body instanceof FormData) {
				const meta = init.body.get("metadata") as string | Blob | null;
				bodyStr = typeof meta === "string" ? meta : meta ? await meta.text() : "";
			}
			cfRequests.push({ url, method, body: bodyStr });

			if (url.endsWith("/hyperdrive/configs") && method === "POST") {
				return new Response(JSON.stringify({ success: true, result: { id: "hd_cfg_123" } }), {
					headers: { "content-type": "application/json" },
				});
			}
			if (url.endsWith("/r2/buckets") && method === "POST") {
				return new Response(JSON.stringify({ success: true, result: { name: "proj-bucket" } }), {
					headers: { "content-type": "application/json" },
				});
			}
			if (url.endsWith("/workers/subdomain")) {
				return new Response(JSON.stringify({ success: true, result: { subdomain: "hb-test" } }), {
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/workers/scripts/")) {
				return new Response(JSON.stringify({ success: true, result: { id: "deploy-pro-1" } }), {
					headers: { "content-type": "application/json" },
				});
			}
			if (url.startsWith("https://esm.sh/")) {
				if (url.includes("postgres@")) {
					return new Response(
						'import { connect } from "cloudflare:sockets";\nexport default function postgres() { return () => Promise.resolve([]); }',
						{ headers: { "content-type": "application/javascript" } },
					);
				}
				return new Response(
					[
						"export const jsx = () => null, jsxs = () => null, jsxDEV = () => null, Fragment = null;",
						"export const StrictMode = null, createElement = () => null, createRoot = () => ({ render() {} });",
						"export const useState = (v) => [v, () => {}], useEffect = () => {}, useCallback = (fn) => fn, useMemo = (fn) => fn(), useRef = (v) => ({ current: v });",
						"export const getCookie = () => undefined, setCookie = () => {}, deleteCookie = () => {};",
						"export class Hono { get() { return this; } post() { return this; } put() { return this; } patch() { return this; } delete() { return this; } all() { return this; } use() { return this; } route() { return this; } fetch() { return new Response('ok'); } }",
						"export const z = { object: () => ({ safeParse: () => ({ success: true, data: {} }) }), string: () => ({}), number: () => ({}) };",
						"export default {};",
					].join("\n"),
					{ headers: { "content-type": "application/javascript" } },
				);
			}
			return new Response(JSON.stringify({ success: true, result: {} }), {
				headers: { "content-type": "application/json" },
			});
		});

		const secretsKey = btoa("0123456789abcdef0123456789abcdef");
		const postgresAdminUrl = "postgresql://hbadmin:supersecret@pg.example.internal:5432/postgres?sslmode=require";
		const pgFactory = createMockPgFactory();

		const provisioned = await ensureProjectPostgresDatabase(
			db,
			{ accountId: "acc-1", apiToken: "tok-1" },
			{
				projectId: project.id,
				projectSlug: project.slug,
				environment: "production",
				postgresAdminUrl,
				secretsKey,
				pgFactory,
			},
		);
		expect(provisioned.hyperdriveId).toBe("hd_cfg_123");
		expect(executedPgQueries.some((q) => q.includes("CREATE ROLE"))).toBe(true);
		expect(executedPgQueries.some((q) => q.includes("CREATE DATABASE"))).toBe(true);
		expect(executedPgQueries.some((q) => q.includes("REVOKE ALL ON DATABASE"))).toBe(true);

		const hdCreateCall = cfRequests.find((r) => r.url.endsWith("/hyperdrive/configs"));
		expect(hdCreateCall).toBeDefined();
		const hdPayload = JSON.parse(hdCreateCall!.body) as { caching?: { disabled?: boolean } };
		expect(hdPayload.caching?.disabled).toBe(true);

		const [storedResource] = await db
			.select()
			.from(projectResource)
			.where(eq(projectResource.projectId, project.id))
			.limit(1);
		expect(storedResource?.resourceType).toBe("hyperdrive");
		expect(storedResource?.externalId).toBe("hd_cfg_123");
		const parsedConfig = JSON.parse(storedResource!.configJson) as { ciphertext: string; iv: string };
		const decryptedUrl = await decryptValue(secretsKey, {
			ciphertext: parsedConfig.ciphertext,
			iv: parsedConfig.iv,
		});
		expect(decryptedUrl).toContain(provisioned.databaseName);
		expect(decryptedUrl).not.toContain("hbadmin");

		const reused = await findProjectHyperdrive(db, { projectId: project.id, environment: "production" });
		expect(reused?.hyperdriveId).toBe("hd_cfg_123");

		const migResult = await applyPostgresMigrations(
			provisioned.originUrl,
			[{ path: "migrations/0001_init.sql", content: "CREATE TABLE t1 (id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY);" }],
			pgFactory,
		);
		expect(migResult.applied).toEqual(["migrations/0001_init.sql"]);
		expect(executedPgQueries.some((q) => q.includes("hb_schema_migrations"))).toBe(true);

		const deployed = await deployProjectVersion(db, env.STORAGE, {
			accountId: "acc-1",
			apiToken: "tok-1",
			projectId: project.id,
			projectSlug: project.slug,
			userId,
			environment: "production",
			secretsKey,
			postgresAdminUrl,
			pgFactory,
		});
		expect(deployed.status).toBe("live");

		// Once a build/version exists, changing cloudTier must be rejected with 409 Conflict.
		const lockedPatchRes = await SELF.fetch(`${API_ORIGIN}/api/projects/${project.id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
			body: JSON.stringify({ cloudTier: "normal" }),
		});
		expect(lockedPatchRes.status).toBe(409);
		const uploadCall = cfRequests.find((r) => r.url.includes("/workers/scripts/") && r.method === "PUT");
		expect(uploadCall).toBeDefined();
		const uploadMeta = JSON.parse(uploadCall!.body) as {
			bindings: Array<{ type: string; name: string; id?: string }>;
		};
		expect(uploadMeta.bindings).toContainEqual({
			type: "hyperdrive",
			name: "HYPERDRIVE",
			id: "hd_cfg_123",
		});
	});
});
