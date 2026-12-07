import type { StackSelection } from "@hambuilder/shared-types";

export type StarterTemplateId = StackSelection["templateId"];

export type StarterTemplate = {
	id: StarterTemplateId;
	version: string;
	name: string;
	description: string;
	files: { path: string; content: string }[];
};

const PINNED_VERSIONS = {
	react: "19.3.1",
	reactDom: "19.3.1",
	reactRouterDom: "7.5.0",
	lucideReact: "0.577.0",
	hono: "4.12.9",
	drizzleOrm: "1.0.0-beta.19",
	betterAuth: "1.5.5",
	zod: "4.3.6",
	vite: "8.4.0",
	typescript: "5.9.3",
	tailwindcss: "4.3.5",
	wrangler: "4.171.0",
};

export const STARTER_TEMPLATES: Record<StarterTemplateId, StarterTemplate> = {
	"react-vite-tailwind": {
		id: "react-vite-tailwind",
		version: "1.0.0",
		name: "React + Vite + Tailwind + shadcn/ui",
		description: "Client-side React SPA with TypeScript, Tailwind CSS, Lucide icons, and React Router.",
		files: [
			{
				path: "package.json",
				content: JSON.stringify(
					{
						name: "generated-app",
						private: true,
						version: "0.1.0",
						type: "module",
						scripts: {
							dev: "vite",
							build: "tsc -b && vite build",
						},
						dependencies: {
							react: PINNED_VERSIONS.react,
							"react-dom": PINNED_VERSIONS.reactDom,
							"react-router-dom": PINNED_VERSIONS.reactRouterDom,
							"lucide-react": PINNED_VERSIONS.lucideReact,
							zod: PINNED_VERSIONS.zod,
						},
						devDependencies: {
							"@tailwindcss/vite": PINNED_VERSIONS.tailwindcss,
							tailwindcss: PINNED_VERSIONS.tailwindcss,
							typescript: PINNED_VERSIONS.typescript,
							vite: PINNED_VERSIONS.vite,
						},
					},
					null,
					2,
				),
			},
			{
				path: "index.html",
				content: `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Hambuilder App</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>`,
			},
			{
				path: "src/App.tsx",
				content: `export function App() {
  return (
    <main className="min-h-screen bg-slate-50 p-8 text-slate-900">
      <h1 className="text-3xl font-semibold">Starter App</h1>
    </main>
  );
}
export default App;`,
			},
		],
	},
	"fullstack-cloudflare": {
		id: "fullstack-cloudflare",
		version: "1.2.0",
		name: "Full-Stack Cloudflare (React + Hono + D1 + Better Auth + R2)",
		description: "Full-stack TypeScript app with React frontend, Hono Worker API, Drizzle D1, Better Auth, and Zod.",
		files: [
			{
				path: "package.json",
				content: JSON.stringify(
					{
						name: "generated-fullstack-app",
						private: true,
						version: "0.1.0",
						type: "module",
						scripts: {
							dev: "wrangler dev",
							build: "tsc --noEmit && vite build",
							deploy: "wrangler deploy",
						},
						dependencies: {
							"better-auth": PINNED_VERSIONS.betterAuth,
							"drizzle-orm": PINNED_VERSIONS.drizzleOrm,
							hono: PINNED_VERSIONS.hono,
							"lucide-react": PINNED_VERSIONS.lucideReact,
							react: PINNED_VERSIONS.react,
							"react-dom": PINNED_VERSIONS.reactDom,
							"react-router-dom": PINNED_VERSIONS.reactRouterDom,
							zod: PINNED_VERSIONS.zod,
						},
						devDependencies: {
							"@tailwindcss/vite": PINNED_VERSIONS.tailwindcss,
							tailwindcss: PINNED_VERSIONS.tailwindcss,
							typescript: PINNED_VERSIONS.typescript,
							vite: PINNED_VERSIONS.vite,
							wrangler: PINNED_VERSIONS.wrangler,
						},
					},
					null,
					2,
				),
			},
			{
				path: "wrangler.jsonc",
				content: JSON.stringify(
					{
						name: "generated-app",
						main: "src/worker.ts",
						compatibility_date: "2026-12-02",
						compatibility_flags: ["nodejs_compat"],
						assets: { directory: "dist", run_worker_first: ["/api/*"] },
					},
					null,
					2,
				),
			},
			{
				path: "src/worker.ts",
				content: `import { Hono } from "hono";

type Env = { DB: D1Database };

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "strict-origin-when-cross-origin");
});

app.get("/api/health", async (c) => {
  await c.env.DB.prepare("SELECT 1").first();
  return c.json({ status: "ok" });
});

app.get("/api/items", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM items ORDER BY id DESC").all();
  return c.json(results);
});

app.get("/api/items/:id", async (c) => {
  const item = await c.env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(c.req.param("id")).first();
  return item ? c.json(item) : c.json({ error: "Not found" }, 404);
});

app.post("/api/items", async (c) => {
  const body = await c.req.json<{ name?: string; description?: string }>();
  if (!body.name?.trim()) return c.json({ error: "name is required" }, 400);
  const row = await c.env.DB.prepare("INSERT INTO items (name, description) VALUES (?, ?) RETURNING *")
    .bind(body.name.trim(), body.description ?? "")
    .first();
  return c.json(row, 201);
});

app.patch("/api/items/:id", async (c) => {
  const body = await c.req.json<{ name?: string; description?: string }>();
  const row = await c.env.DB.prepare(
    "UPDATE items SET name = COALESCE(?, name), description = COALESCE(?, description) WHERE id = ? RETURNING *",
  )
    .bind(body.name ?? null, body.description ?? null, c.req.param("id"))
    .first();
  return row ? c.json(row) : c.json({ error: "Not found" }, 404);
});

app.delete("/api/items/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM items WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

export default app;`,
			},
			{
				path: "migrations/0001_init.sql",
				content: `CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO app_meta (key, value) VALUES ('schema', '0001');
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO items (name, description)
  SELECT 'Starter item', 'Replace with your own data.' WHERE NOT EXISTS (SELECT 1 FROM items);`,
			},
		],
	},
	"hono-api": {
		id: "hono-api",
		version: "1.0.0",
		name: "Hono API Worker (TypeScript + Zod + D1)",
		description: "Lightweight Hono REST API on Cloudflare Workers with Zod validation and Drizzle ORM.",
		files: [
			{
				path: "package.json",
				content: JSON.stringify(
					{
						name: "generated-hono-api",
						private: true,
						version: "0.1.0",
						type: "module",
						scripts: {
							dev: "wrangler dev",
							deploy: "wrangler deploy",
						},
						dependencies: {
							"drizzle-orm": PINNED_VERSIONS.drizzleOrm,
							hono: PINNED_VERSIONS.hono,
							zod: PINNED_VERSIONS.zod,
						},
						devDependencies: {
							typescript: PINNED_VERSIONS.typescript,
							wrangler: PINNED_VERSIONS.wrangler,
						},
					},
					null,
					2,
				),
			},
			{
				path: "src/index.ts",
				content: `import { Hono } from "hono";
const app = new Hono();
app.get("/health", (c) => c.json({ status: "ok" }));
export default app;`,
			},
		],
	},
};

export function selectStackForPrompt(
	prompt: string,
	requestedTemplate: StarterTemplateId | "auto" = "auto",
): StackSelection {
	const lower = prompt.toLowerCase();
	const needsAuth = /\b(auth|login|sign ?in|sign ?up|account|user|session|role|rbac)\b/.test(lower);
	const needsDb =
		needsAuth || /\b(database|d1|sql|postgres|store|persist|crud|tracker|todo|booking|inventory|crm)\b/.test(lower);
	const needsPostgres = /\b(postgres|postgresql|hyperdrive)\b/.test(lower);
	const needsStorage = /\b(upload|file|image|avatar|pdf|bucket|r2|attachment)\b/.test(lower);
	const apiOnly = /\b(rest api|api only|backend only|webhook|microservice)\b/.test(lower) &&
		!/\b(ui|page|dashboard|frontend|react|html)\b/.test(lower);

	const optionalServices: StackSelection["optionalServices"] = [];
	if (/\b(queue|background job|async job|worker queue)\b/.test(lower)) optionalServices.push("queues");
	if (/\b(realtime|websocket|collaborat|chat room|durable object)\b/.test(lower)) optionalServices.push("durable-objects");
	if (/\b(cache|kv|key-value|rate limit)\b/.test(lower)) optionalServices.push("kv");
	if (/\b(workflow|multi-step|orchestrat)\b/.test(lower)) optionalServices.push("workflows");
	if (/\b(container|sandbox|docker|python|ffmpeg)\b/.test(lower)) optionalServices.push("containers");

	let templateId: StarterTemplateId;
	if (requestedTemplate !== "auto") {
		templateId = requestedTemplate;
	} else if (apiOnly) {
		templateId = "hono-api";
	} else if (needsAuth || needsDb || needsStorage) {
		templateId = "fullstack-cloudflare";
	} else {
		templateId = "react-vite-tailwind";
	}

	return {
		templateId,
		frontend: templateId !== "hono-api",
		backend: templateId !== "react-vite-tailwind",
		database: needsPostgres ? "hyperdrive-postgres" : needsDb ? "d1" : "none",
		auth: needsAuth,
		storage: needsStorage ? "r2" : "none",
		optionalServices,
	};
}
