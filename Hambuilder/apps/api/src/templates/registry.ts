import type { StackSelection } from "@hambuilder/shared-types";

export type StarterTemplateId = StackSelection["templateId"];

export type StarterTemplate = {
	id: StarterTemplateId;
	version: string;
	name: string;
	description: string;
	files: { path: string; content: string }[];
};

export const PINNED_VERSIONS = {
	react: "19.3.1",
	reactDom: "19.3.1",
	reactRouterDom: "7.5.0",
	lucideReact: "0.577.0",
	hono: "4.12.9",
	postgres: "4.4.0",
	drizzleOrm: "1.0.0-beta.19",
	zod: "4.3.6",
	vite: "8.4.0",
	typescript: "5.9.3",
	tailwindcss: "4.3.5",
	wrangler: "4.171.0",
};

// Files the template owns when the app has sign-in. The generator never writes these, and every build
// restores them, so generated features cannot break or remove authentication.
// Built-in cloud contract: never written or deleted by generated changes.
export const FULLSTACK_PROTECTED_PATHS = [
	"wrangler.jsonc",
	"src/worker.ts",
	"src/server/auth.ts",
	"migrations/0001_init.sql",
	"migrations/0002_auth_storage.sql",
];

// Cloud Pro (PostgreSQL + Cloudflare Hyperdrive) protected template contract.
export const FULLSTACK_POSTGRES_PROTECTED_PATHS = [
	"wrangler.jsonc",
	"src/worker.ts",
	"src/server/pg.ts",
	"src/server/auth.ts",
	"migrations/0001_init.sql",
	"migrations/0002_auth_storage.sql",
];

export function isFullstackTemplateId(templateId: StarterTemplateId): boolean {
	return templateId === "fullstack-cloudflare" || templateId === "fullstack-postgres";
}

export function protectedPathsForTemplate(templateId: StarterTemplateId, authEnabled = true): string[] {
	if (!authEnabled) return [];
	if (templateId === "fullstack-postgres") return FULLSTACK_POSTGRES_PROTECTED_PATHS;
	if (templateId === "fullstack-cloudflare") return FULLSTACK_PROTECTED_PATHS;
	return [];
}

// Client sign-in files the builder may edit. Each build must keep every marker below, or the template version is restored.
export const FULLSTACK_AUTH_CONTRACTS: Record<string, string[]> = {
	"src/auth/AuthGate.tsx": ["/api/auth/me", "/api/auth/login", "/api/auth/signup", "/api/auth/logout"],
	"src/lib/api.ts": ["export async function call", "export class ApiError", "export type User"],
	"src/App.tsx": ["AuthGate"],
};

// Swaps any contract file that lost a required marker back to the template version.
export function enforceAuthContracts<T extends { path: string; content: string }>(files: T[], templateFiles: T[]): T[] {
	return files.map((file) => {
		const markers = FULLSTACK_AUTH_CONTRACTS[file.path];
		if (!markers || markers.every((marker) => file.content.includes(marker))) return file;
		return templateFiles.find((templateFile) => templateFile.path === file.path) ?? file;
	});
}

// Tables the generic preview API must never expose: they hold credentials and sessions.
export const RESERVED_TABLE_NAMES = ["users", "sessions", "files", "app_meta"];

const FULLSTACK_FILES: { path: string; content: string }[] = [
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
				r2_buckets: [{ binding: "STORAGE", bucket_name: "generated-app-files" }],
			},
			null,
			2,
		),
	},
	{
		path: "src/worker.ts",
		content: String.raw`import { Hono } from "hono";
import { type AppEnv, registerAuthRoutes, requireUser } from "./server/auth";
import { registerAppRoutes } from "./server/routes";

// Protected entry point: health, file storage, sign-in routes, then the app's own routes from src/server/routes.ts.
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_FILE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
];

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "strict-origin-when-cross-origin");
});

app.get("/api/health", async (c) => {
  await c.env.DB.prepare("SELECT 1").first();
  return c.json({ status: "ok" });
});

registerAuthRoutes(app);

app.get("/api/files", requireUser, async (c) => {
  const user = c.get("user");
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, mime_type, size, created_at FROM files WHERE owner_id = ? ORDER BY created_at DESC",
  )
    .bind(user.id)
    .all();
  return c.json(results);
});

app.post("/api/files", requireUser, async (c) => {
  const user = c.get("user");
  const form = await c.req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return c.json({ error: "Attach a file in the file field" }, 400);
  if (file.size === 0) return c.json({ error: "The file is empty" }, 400);
  if (file.size > MAX_FILE_BYTES) return c.json({ error: "Files must be 5 MB or smaller" }, 413);
  if (!ALLOWED_FILE_TYPES.includes(file.type)) return c.json({ error: "This file type is not allowed" }, 415);
  const id = crypto.randomUUID();
  const storageKey = "users/" + user.id + "/" + id;
  const name = file.name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 200) || "file";
  await c.env.STORAGE.put(storageKey, file.stream(), { httpMetadata: { contentType: file.type } });
  await c.env.DB.prepare(
    "INSERT INTO files (id, owner_id, name, mime_type, size, storage_key) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, user.id, name, file.type, file.size, storageKey)
    .run();
  return c.json({ id, name, mime_type: file.type, size: file.size }, 201);
});

app.get("/api/files/:id", requireUser, async (c) => {
  const user = c.get("user");
  const row = await c.env.DB.prepare("SELECT name, mime_type, storage_key FROM files WHERE id = ? AND owner_id = ?")
    .bind(c.req.param("id"), user.id)
    .first<{ name: string; mime_type: string; storage_key: string }>();
  if (!row) return c.json({ error: "Not found" }, 404);
  const object = await c.env.STORAGE.get(row.storage_key);
  if (!object) return c.json({ error: "Not found" }, 404);
  return new Response(object.body, {
    headers: {
      "content-type": row.mime_type,
      "content-disposition": 'attachment; filename="' + row.name + '"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});

app.delete("/api/files/:id", requireUser, async (c) => {
  const user = c.get("user");
  const row = await c.env.DB.prepare("SELECT storage_key FROM files WHERE id = ? AND owner_id = ?")
    .bind(c.req.param("id"), user.id)
    .first<{ storage_key: string }>();
  if (!row) return c.json({ error: "Not found" }, 404);
  await c.env.STORAGE.delete(row.storage_key);
  await c.env.DB.prepare("DELETE FROM files WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

registerAppRoutes(app);

export default app;
`,
	},
	{
		path: "src/server/auth.ts",
		content: String.raw`import type { Context, Hono, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

// Protected: email and password sign-in with hashed passwords and HttpOnly session cookies.
export type Env = { DB: D1Database; STORAGE: R2Bucket };
export type AuthUser = { id: string; email: string; name: string };
export type AppEnv = { Bindings: Env; Variables: { user: AuthUser } };
type AppContext = Context<AppEnv>;

const SESSION_COOKIE = "session";
const SESSION_DAYS = 14;
const PBKDF2_ITERATIONS = 100000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

async function derivePasswordHash(password: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key,
    256,
  );
  return toHex(new Uint8Array(bits));
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return toHex(salt) + ":" + (await derivePasswordHash(password, salt));
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, expected] = stored.split(":");
  if (!saltHex || !expected) return false;
  const actual = await derivePasswordHash(password, fromHex(saltHex));
  let diff = actual.length ^ expected.length;
  for (let i = 0; i < actual.length && i < expected.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function readBody(c: AppContext): Promise<Record<string, unknown>> {
  const parsed: unknown = await c.req.json().catch(() => null);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function currentUser(c: AppContext): Promise<AuthUser | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const row = await c.env.DB.prepare(
    "SELECT users.id, users.email, users.name FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = ? AND sessions.expires_at > ?",
  )
    .bind(await sha256Hex(token), new Date().toISOString())
    .first<AuthUser>();
  return row ?? null;
}

export async function requireUser(c: AppContext, next: Next) {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "Sign in required" }, 401);
  c.set("user", user);
  await next();
}

async function startSession(c: AppContext, userId: string) {
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await c.env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256Hex(token), userId, expiresAt)
    .run();
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

export function registerAuthRoutes(app: Hono<AppEnv>) {
  app.post("/api/auth/signup", async (c) => {
    const body = await readBody(c);
    const email = textField(body.email).trim().toLowerCase();
    const password = textField(body.password);
    const name = textField(body.name).trim().slice(0, 80);
    if (!EMAIL_PATTERN.test(email)) return c.json({ error: "Enter a valid email address" }, 400);
    if (password.length < 8) return c.json({ error: "Password must be at least 8 characters" }, 400);
    if (password.length > 200) return c.json({ error: "Password must be 200 characters or fewer" }, 400);
    const existing = await c.env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (existing) return c.json({ error: "An account with this email already exists" }, 409);
    const id = crypto.randomUUID();
    const displayName = name || email.split("@")[0];
    await c.env.DB.prepare("INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)")
      .bind(id, email, displayName, await hashPassword(password))
      .run();
    await startSession(c, id);
    return c.json({ user: { id, email, name: displayName } }, 201);
  });

  app.post("/api/auth/login", async (c) => {
    const body = await readBody(c);
    const email = textField(body.email).trim().toLowerCase();
    const row = await c.env.DB.prepare("SELECT id, email, name, password_hash FROM users WHERE email = ?")
      .bind(email)
      .first<AuthUser & { password_hash: string }>();
    if (!row || !(await verifyPassword(textField(body.password), row.password_hash))) {
      return c.json({ error: "Email or password is incorrect" }, 401);
    }
    await startSession(c, row.id);
    return c.json({ user: { id: row.id, email: row.email, name: row.name } });
  });

  app.post("/api/auth/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256Hex(token)).run();
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", async (c) => c.json({ user: await currentUser(c) }));
}
`,
	},
	{
		path: "src/server/routes.ts",
		content: String.raw`import type { Hono } from "hono";
import { type AppEnv, requireUser } from "./auth";

// Model-owned: this app's own API routes. Add a migration and routes here for each new table.
// Never expose the users, sessions, files or app_meta tables through these routes.
export function registerAppRoutes(app: Hono<AppEnv>) {
  app.get("/api/items", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT * FROM items ORDER BY id DESC").all();
    return c.json(results);
  });

  app.get("/api/items/:id", async (c) => {
    const item = await c.env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(c.req.param("id")).first();
    return item ? c.json(item) : c.json({ error: "Not found" }, 404);
  });

  app.post("/api/items", requireUser, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; description?: string };
    if (!body.name?.trim()) return c.json({ error: "name is required" }, 400);
    const row = await c.env.DB.prepare("INSERT INTO items (name, description) VALUES (?, ?) RETURNING *")
      .bind(body.name.trim(), body.description ?? "")
      .first();
    return c.json(row, 201);
  });

  app.patch("/api/items/:id", requireUser, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; description?: string };
    const row = await c.env.DB.prepare(
      "UPDATE items SET name = COALESCE(?, name), description = COALESCE(?, description) WHERE id = ? RETURNING *",
    )
      .bind(body.name ?? null, body.description ?? null, c.req.param("id"))
      .first();
    return row ? c.json(row) : c.json({ error: "Not found" }, 404);
  });

  app.delete("/api/items/:id", requireUser, async (c) => {
    await c.env.DB.prepare("DELETE FROM items WHERE id = ?").bind(c.req.param("id")).run();
    return c.json({ ok: true });
  });
}
`,
	},
	{
		path: "src/lib/api.ts",
		content: String.raw`// Protected: the one place the UI calls the API. Sends JSON or FormData and throws ApiError on failure.
export type User = { id: string; email: string; name: string };

export function asArray<T = unknown>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(rec.items)) return rec.items as T[];
    if (Array.isArray(rec.rows)) return rec.rows as T[];
    if (Array.isArray(rec.data)) return rec.data as T[];
  }
  return [];
}

export const normalizeList = asArray;

export class ApiError extends Error {
  readonly status: number;
  readonly fieldErrors: Record<string, string>;

  constructor(status: number, message: string, fieldErrors?: Record<string, string>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.fieldErrors = fieldErrors ?? {};
  }
}

export async function call<T>(path: string, init?: { method?: string; body?: string | FormData; json?: unknown }): Promise<T> {
  const resolvedBody =
    init?.body !== undefined
      ? init.body
      : init?.json !== undefined
        ? JSON.stringify(init.json)
        : undefined;
  const headers = typeof resolvedBody === "string" ? { "content-type": "application/json" } : undefined;
  const response = await fetch(path, {
    method: init?.method,
    body: resolvedBody,
    headers,
    credentials: "same-origin",
  });
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    const message =
      obj && "error" in obj && typeof obj.error === "string"
        ? obj.error
        : "Something went wrong. Try again.";
    const rawFields = obj && "fieldErrors" in obj && obj.fieldErrors && typeof obj.fieldErrors === "object"
      ? (obj.fieldErrors as Record<string, unknown>)
      : null;
    const fieldErrors: Record<string, string> = {};
    if (rawFields) {
      for (const [k, v] of Object.entries(rawFields)) {
        if (typeof v === "string") fieldErrors[k] = v;
      }
    }
    throw new ApiError(response.status, message, fieldErrors);
  }
  return data as T;
}
`,
	},
	{
		path: "src/auth/AuthGate.tsx",
		content: String.raw`import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ApiError, call, type User } from "../lib/api";

// Protected: shows the sign-in or sign-up form until the user has a session, then renders the app.
type AuthGateProps = { children: (user: User, signOut: () => void) => ReactNode };

const inputClass =
  "mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 shadow-sm outline-none transition placeholder:text-slate-400 focus:border-indigo-500 focus:ring-4 focus:ring-indigo-500/15";
const buttonClass =
  "inline-flex w-full items-center justify-center rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus-visible:ring-4 focus-visible:ring-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-60";

export function AuthGate(props: AuthGateProps) {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    call<{ user: User | null }>("/api/auth/me")
      .then((data) => setUser(data.user))
      .catch(() => setUser(null))
      .finally(() => setChecking(false));
  }, []);

  async function signOut() {
    await call("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setUser(null);
  }

  if (checking) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-indigo-200 border-t-indigo-600" />
      </main>
    );
  }
  if (!user) return <SignInScreen onSignedIn={setUser} />;
  return <>{props.children(user, signOut)}</>;
}

function SignInScreen(props: { onSignedIn: (user: User) => void }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const signingUp = mode === "signup";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const data = await call<{ user: User }>(signingUp ? "/api/auth/signup" : "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      props.onSignedIn(data.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not reach the server. Check your connection and try again.");
      setBusy(false);
    }
  }

  function switchMode() {
    setMode(signingUp ? "signin" : "signup");
    setError("");
    setPassword("");
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gradient-to-br from-indigo-50 via-white to-sky-50 p-6">
      <div className="w-full max-w-sm rounded-2xl border border-slate-200/80 bg-white p-8 shadow-xl shadow-indigo-500/5">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {signingUp ? "Create your account" : "Welcome back"}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {signingUp ? "It takes a few seconds." : "Sign in to continue."}
        </p>
        <form className="mt-6 space-y-4" onSubmit={submit} noValidate>
          <label className="block text-sm font-medium text-slate-700">
            Email
            <input
              className={inputClass}
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label className="block text-sm font-medium text-slate-700">
            Password
            <input
              className={inputClass}
              type="password"
              autoComplete={signingUp ? "new-password" : "current-password"}
              required
              minLength={8}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            {signingUp && <span className="mt-1.5 block text-xs font-normal text-slate-500">Use at least 8 characters.</span>}
          </label>
          {error && (
            <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-700">
              {error}
            </p>
          )}
          <button className={buttonClass} type="submit" disabled={busy}>
            {busy ? "Please wait..." : signingUp ? "Create account" : "Sign in"}
          </button>
        </form>
        <p className="mt-5 text-center text-sm text-slate-500">
          {signingUp ? "Already have an account?" : "New here?"}{" "}
          <button type="button" className="font-semibold text-indigo-600 hover:text-indigo-500" onClick={switchMode}>
            {signingUp ? "Sign in" : "Create an account"}
          </button>
        </p>
      </div>
    </main>
  );
}
`,
	},
	{
		path: "src/App.tsx",
		content: String.raw`import { AuthGate } from "./auth/AuthGate";
import { Home } from "./Home";

// Protected shell: the sign-in gate around the signed-in home screen. Feature screens live in src/Home.tsx.
export default function App() {
  return <AuthGate>{(user, signOut) => <Home user={user} onSignOut={signOut} />}</AuthGate>;
}
`,
	},
	{
		path: "src/Home.tsx",
		content: String.raw`import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { call, type User } from "./lib/api";

// Model-owned: the signed-in home screen. Replace or extend it with this app's features.
type Item = { id: number; name: string; description: string };
type StoredFile = { id: string; name: string; mime_type: string; size: number; created_at: string };

const inputClass =
  "w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 shadow-sm outline-none transition placeholder:text-slate-400 focus:border-indigo-500 focus:ring-4 focus:ring-indigo-500/15";
const buttonClass =
  "inline-flex items-center justify-center rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus-visible:ring-4 focus-visible:ring-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-60";

function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function Card(props: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-slate-200/80 bg-white p-6 shadow-sm">
      <h2 className="mb-4 text-base font-semibold text-slate-900">{props.title}</h2>
      {props.children}
    </section>
  );
}

export function Home(props: { user: User; onSignOut: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [files, setFiles] = useState<StoredFile[] | null>(null);
  const [itemName, setItemName] = useState("");
  const [itemDescription, setItemDescription] = useState("");
  const [message, setMessage] = useState("");
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const loadItems = useCallback(async () => {
    setItems(await call<Item[]>("/api/items"));
  }, []);

  const loadFiles = useCallback(async () => {
    setFiles(await call<StoredFile[]>("/api/files"));
  }, []);

  useEffect(() => {
    loadItems().catch((err) => setMessage(err instanceof Error ? err.message : "Could not load items"));
    loadFiles().catch((err) => setMessage(err instanceof Error ? err.message : "Could not load files"));
  }, [loadItems, loadFiles]);

  async function addItem(event: { preventDefault(): void }) {
    event.preventDefault();
    if (!itemName.trim()) return;
    try {
      await call("/api/items", { method: "POST", body: JSON.stringify({ name: itemName, description: itemDescription }) });
      setItemName("");
      setItemDescription("");
      await loadItems();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not save the item");
    }
  }

  async function removeItem(id: number) {
    try {
      await call("/api/items/" + id, { method: "DELETE" });
      await loadItems();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not delete the item");
    }
  }

  async function uploadFile(event: { preventDefault(): void }) {
    event.preventDefault();
    const file = fileInput.current?.files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append("file", file);
    setUploading(true);
    try {
      await call("/api/files", { method: "POST", body: form });
      if (fileInput.current) fileInput.current.value = "";
      await loadFiles();
      setMessage("Uploaded " + file.name);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setUploading(false);
    }
  }

  async function removeFile(id: string) {
    try {
      await call("/api/files/" + id, { method: "DELETE" });
      await loadFiles();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Could not delete the file");
    }
  }

  return (
    <main className="min-h-screen bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white/80 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <p className="text-sm text-slate-500">
            Signed in as <span className="font-medium text-slate-900">{props.user.name || props.user.email}</span>
          </p>
          <button
            className="rounded-lg px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900"
            onClick={props.onSignOut}
          >
            Sign out
          </button>
        </div>
      </header>
      <div className="mx-auto grid max-w-5xl gap-6 px-6 py-8 md:grid-cols-2">
        {message && (
          <p role="status" className="rounded-xl bg-indigo-50 px-4 py-3 text-sm text-indigo-700 md:col-span-2">
            {message}
          </p>
        )}
        <Card title="Items">
          <form className="mb-5 space-y-3" onSubmit={addItem}>
            <input className={inputClass} placeholder="Item name" value={itemName} onChange={(e) => setItemName(e.target.value)} />
            <input
              className={inputClass}
              placeholder="Description (optional)"
              value={itemDescription}
              onChange={(e) => setItemDescription(e.target.value)}
            />
            <button className={buttonClass} type="submit">Add item</button>
          </form>
          {items === null && (
            <div className="space-y-2">
              <div className="h-12 animate-pulse rounded-xl bg-slate-100" />
              <div className="h-12 animate-pulse rounded-xl bg-slate-100" />
            </div>
          )}
          {items !== null && items.length === 0 && <p className="text-sm text-slate-500">No items yet. Add your first one above.</p>}
          <ul className="divide-y divide-slate-100">
            {(items ?? []).map((item) => (
              <li key={item.id} className="flex items-start justify-between gap-4 py-3">
                <div>
                  <p className="font-medium">{item.name}</p>
                  {item.description && <p className="text-sm text-slate-500">{item.description}</p>}
                </div>
                <button className="text-sm font-medium text-rose-600 hover:text-rose-500" onClick={() => removeItem(item.id)}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Files">
          <form className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center" onSubmit={uploadFile}>
            <input
              ref={fileInput}
              type="file"
              className="block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-indigo-50 file:px-3 file:py-2 file:font-medium file:text-indigo-700 hover:file:bg-indigo-100"
            />
            <button className={buttonClass} type="submit" disabled={uploading}>
              {uploading ? "Uploading..." : "Upload"}
            </button>
          </form>
          <p className="mb-3 text-xs text-slate-500">Images, PDF, text, CSV, or JSON up to 5 MB.</p>
          {files === null && <div className="h-12 animate-pulse rounded-xl bg-slate-100" />}
          {files !== null && files.length === 0 && <p className="text-sm text-slate-500">No files uploaded yet.</p>}
          <ul className="divide-y divide-slate-100">
            {(files ?? []).map((file) => (
              <li key={file.id} className="flex items-center justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">{file.name}</p>
                  <p className="text-xs text-slate-500">{formatBytes(file.size)}</p>
                </div>
                <div className="flex shrink-0 gap-4 text-sm font-medium">
                  <a className="text-indigo-600 hover:text-indigo-500" href={"/api/files/" + file.id}>Download</a>
                  <button className="text-rose-600 hover:text-rose-500" onClick={() => removeFile(file.id)}>Delete</button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </main>
  );
}
`,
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
	{
		path: "migrations/0002_auth_storage.sql",
		content: `CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions (user_id);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS files_owner_id_idx ON files (owner_id);
UPDATE app_meta SET value = '0002' WHERE key = 'schema';`,
	},
];

export const STARTER_TEMPLATES: Record<StarterTemplateId, StarterTemplate> = {
	"react-vite-tailwind": {
		id: "react-vite-tailwind",
		version: "1.0.0",
		name: "React + Vite + Tailwind CSS",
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
		version: "2.0.0",
		name: "Full-Stack Cloudflare (React + Hono + D1 + Auth + R2)",
		description:
			"Full-stack TypeScript app with a polished React UI, Hono Worker API, D1 data, email/password sessions, and R2 file storage.",
		files: FULLSTACK_FILES,
	},
	"fullstack-postgres": {
		id: "fullstack-postgres",
		version: "1.0.0",
		name: "Cloud Pro (React + Hono + PostgreSQL + Hyperdrive + Auth + R2)",
		description:
			"Full-stack PostgreSQL app backed by Cloudflare Hyperdrive in production and PGlite in browser preview.",
		files: [
			{
				path: "package.json",
				content: JSON.stringify(
					{
						name: "generated-cloud-pro-app",
						private: true,
						version: "0.1.0",
						type: "module",
						scripts: {
							dev: "wrangler dev",
							build: "tsc --noEmit && vite build",
							deploy: "wrangler deploy",
						},
						dependencies: {
							hono: PINNED_VERSIONS.hono,
							"lucide-react": PINNED_VERSIONS.lucideReact,
							postgres: PINNED_VERSIONS.postgres,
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
						hyperdrive: [{ binding: "HYPERDRIVE", id: "00000000000000000000000000000000" }],
						r2_buckets: [{ binding: "STORAGE", bucket_name: "generated-app-files" }],
					},
					null,
					2,
				),
			},
			{
				path: "src/server/pg.ts",
				content: String.raw`import postgres from "postgres";

export type PreviewPgBridge = {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
  exec: (sql: string, params?: unknown[]) => Promise<{ count: number }>;
  tx: <T>(fn: (q: {
    query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]>;
    one: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R | null>;
    exec: (sql: string, params?: unknown[]) => Promise<{ count: number }>;
  }) => Promise<T>) => Promise<T>;
};

export type Env = {
  HYPERDRIVE: { connectionString: string };
  STORAGE: R2Bucket;
  __HB_PG?: PreviewPgBridge;
};

type SqlParam = string | number | boolean | Date | null | undefined;

function normalizeParams(params: unknown[]): SqlParam[] {
  return params.map((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
    if (value instanceof Date) return value;
    return JSON.stringify(value);
  });
}

// Per-request Hyperdrive client avoids cross-request I/O errors in Cloudflare Workers while Hyperdrive handles pooling.
async function withHyperdrive<T>(
  env: Env,
  fn: (sql: ReturnType<typeof postgres>) => Promise<T>,
): Promise<T> {
  const conn = env.HYPERDRIVE?.connectionString;
  if (!conn) throw new Error("HYPERDRIVE binding is not configured.");
  const sql = postgres(conn, { max: 1, fetch_types: false, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined);
  }
}

export async function pgQuery<T = Record<string, unknown>>(
  env: Env,
  sqlText: string,
  params: unknown[] = [],
): Promise<T[]> {
  if (env.__HB_PG) return env.__HB_PG.query<T>(sqlText, params);
  return withHyperdrive(env, async (sql) => {
    const rows = await sql.unsafe(sqlText, normalizeParams(params) as never[]);
    return Array.from(rows) as unknown as T[];
  });
}

export async function pgOne<T = Record<string, unknown>>(
  env: Env,
  sqlText: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await pgQuery<T>(env, sqlText, params);
  return rows[0] ?? null;
}

export async function pgExec(
  env: Env,
  sqlText: string,
  params: unknown[] = [],
): Promise<{ count: number }> {
  if (env.__HB_PG) return env.__HB_PG.exec(sqlText, params);
  return withHyperdrive(env, async (sql) => {
    const res = await sql.unsafe(sqlText, normalizeParams(params) as never[]);
    return { count: Number((res as { count?: number }).count ?? res.length ?? 0) };
  });
}

export async function pgTx<T>(
  env: Env,
  fn: (tx: {
    query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]>;
    one: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R | null>;
    exec: (sql: string, params?: unknown[]) => Promise<{ count: number }>;
  }) => Promise<T>,
): Promise<T> {
  if (env.__HB_PG) return env.__HB_PG.tx(fn);
  return withHyperdrive(env, async (sql) =>
    sql.begin(async (txSql) => {
      const txRunner = {
        query: async <R = Record<string, unknown>>(sqlText: string, params: unknown[] = []): Promise<R[]> => {
          const rows = await (txSql as unknown as typeof sql).unsafe(sqlText, normalizeParams(params) as never[]);
          return Array.from(rows) as unknown as R[];
        },
        one: async <R = Record<string, unknown>>(sqlText: string, params: unknown[] = []): Promise<R | null> => {
          const rows = await (txSql as unknown as typeof sql).unsafe(sqlText, normalizeParams(params) as never[]);
          return (Array.from(rows)[0] as unknown as R | undefined) ?? null;
        },
        exec: async (sqlText: string, params: unknown[] = []): Promise<{ count: number }> => {
          const res = await (txSql as unknown as typeof sql).unsafe(sqlText, normalizeParams(params) as never[]);
          return { count: Number((res as { count?: number }).count ?? res.length ?? 0) };
        },
      };
      return fn(txRunner as never);
    }) as Promise<T>,
  );
}
`,
			},
			{
				path: "src/server/auth.ts",
				content: String.raw`import type { Context, Hono, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { type Env, pgExec, pgOne } from "./pg";

// Protected: PostgreSQL-backed email and password authentication with PBKDF2 hashes and HttpOnly cookies.
export type AuthUser = { id: string; email: string; name: string };
export type AppEnv = { Bindings: Env; Variables: { user: AuthUser } };
type AppContext = Context<AppEnv>;

const SESSION_COOKIE = "session";
const SESSION_DAYS = 14;
const PBKDF2_ITERATIONS = 100000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

async function derivePasswordHash(password: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key,
    256,
  );
  return toHex(new Uint8Array(bits));
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return toHex(salt) + ":" + (await derivePasswordHash(password, salt));
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, expected] = stored.split(":");
  if (!saltHex || !expected) return false;
  const actual = await derivePasswordHash(password, fromHex(saltHex));
  let diff = actual.length ^ expected.length;
  for (let i = 0; i < actual.length && i < expected.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function readBody(c: AppContext): Promise<Record<string, unknown>> {
  const parsed: unknown = await c.req.json().catch(() => null);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function currentUser(c: AppContext): Promise<AuthUser | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const row = await pgOne<AuthUser>(
    c.env,
    "SELECT users.id, users.email, users.name FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = $1 AND sessions.expires_at > NOW()",
    [await sha256Hex(token)],
  );
  return row ?? null;
}

export async function requireUser(c: AppContext, next: Next) {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "Sign in required" }, 401);
  c.set("user", user);
  await next();
}

async function startSession(c: AppContext, userId: string) {
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await pgExec(
    c.env,
    "INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, $3::timestamptz)",
    [await sha256Hex(token), userId, expiresAt],
  );
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 24 * 60 * 60,
  });
}

export function registerAuthRoutes(app: Hono<AppEnv>) {
  app.post("/api/auth/signup", async (c) => {
    const body = await readBody(c);
    const email = textField(body.email).trim().toLowerCase();
    const password = textField(body.password);
    const name = textField(body.name).trim().slice(0, 80);
    if (!EMAIL_PATTERN.test(email)) return c.json({ error: "Enter a valid email address" }, 400);
    if (password.length < 8) return c.json({ error: "Password must be at least 8 characters" }, 400);
    if (password.length > 200) return c.json({ error: "Password must be 200 characters or fewer" }, 400);
    const existing = await pgOne<{ id: string }>(c.env, "SELECT id FROM users WHERE email = $1", [email]);
    if (existing) return c.json({ error: "An account with this email already exists" }, 409);
    const id = crypto.randomUUID();
    const displayName = name || email.split("@")[0];
    await pgExec(
      c.env,
      "INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, $4)",
      [id, email, displayName, await hashPassword(password)],
    );
    await startSession(c, id);
    return c.json({ user: { id, email, name: displayName } }, 201);
  });

  app.post("/api/auth/login", async (c) => {
    const body = await readBody(c);
    const email = textField(body.email).trim().toLowerCase();
    const row = await pgOne<AuthUser & { password_hash: string }>(
      c.env,
      "SELECT id, email, name, password_hash FROM users WHERE email = $1",
      [email],
    );
    if (!row || !(await verifyPassword(textField(body.password), row.password_hash))) {
      return c.json({ error: "Email or password is incorrect" }, 401);
    }
    await startSession(c, row.id);
    return c.json({ user: { id: row.id, email: row.email, name: row.name } });
  });

  app.post("/api/auth/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) await pgExec(c.env, "DELETE FROM sessions WHERE id = $1", [await sha256Hex(token)]);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", async (c) => c.json({ user: await currentUser(c) }));
}
`,
			},
			{
				path: "src/worker.ts",
				content: String.raw`import { Hono } from "hono";
import { type AppEnv, registerAuthRoutes, requireUser } from "./server/auth";
import { pgExec, pgOne, pgQuery } from "./server/pg";
import { registerAppRoutes } from "./server/routes";

// Protected entry point: health, file storage, sign-in routes, then the app's own PostgreSQL routes.
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_FILE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
];

const app = new Hono<AppEnv>();

app.use("*", async (c, next) => {
  await next();
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "strict-origin-when-cross-origin");
});

app.get("/api/health", async (c) => {
  await pgOne(c.env, "SELECT 1 AS ok");
  return c.json({ status: "ok" });
});

registerAuthRoutes(app);

app.get("/api/files", requireUser, async (c) => {
  const user = c.get("user");
  const results = await pgQuery(
    c.env,
    "SELECT id, name, mime_type, size, created_at FROM files WHERE owner_id = $1 ORDER BY created_at DESC",
    [user.id],
  );
  return c.json(results);
});

app.post("/api/files", requireUser, async (c) => {
  const user = c.get("user");
  const form = await c.req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return c.json({ error: "Attach a file in the file field" }, 400);
  if (file.size === 0) return c.json({ error: "The file is empty" }, 400);
  if (file.size > MAX_FILE_BYTES) return c.json({ error: "Files must be 5 MB or smaller" }, 413);
  if (!ALLOWED_FILE_TYPES.includes(file.type)) return c.json({ error: "This file type is not allowed" }, 415);
  const id = crypto.randomUUID();
  const storageKey = "users/" + user.id + "/" + id;
  const name = file.name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 200) || "file";
  await c.env.STORAGE.put(storageKey, file.stream(), { httpMetadata: { contentType: file.type } });
  await pgExec(
    c.env,
    "INSERT INTO files (id, owner_id, name, mime_type, size, storage_key) VALUES ($1, $2, $3, $4, $5, $6)",
    [id, user.id, name, file.type, file.size, storageKey],
  );
  return c.json({ id, name, mime_type: file.type, size: file.size }, 201);
});

app.get("/api/files/:id", requireUser, async (c) => {
  const user = c.get("user");
  const row = await pgOne<{ name: string; mime_type: string; storage_key: string }>(
    c.env,
    "SELECT name, mime_type, storage_key FROM files WHERE id = $1 AND owner_id = $2",
    [c.req.param("id"), user.id],
  );
  if (!row) return c.json({ error: "Not found" }, 404);
  const object = await c.env.STORAGE.get(row.storage_key);
  if (!object) return c.json({ error: "Not found" }, 404);
  return new Response(object.body, {
    headers: {
      "content-type": row.mime_type,
      "content-disposition": 'attachment; filename="' + row.name + '"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});

app.delete("/api/files/:id", requireUser, async (c) => {
  const user = c.get("user");
  const row = await pgOne<{ storage_key: string }>(
    c.env,
    "SELECT storage_key FROM files WHERE id = $1 AND owner_id = $2",
    [c.req.param("id"), user.id],
  );
  if (!row) return c.json({ error: "Not found" }, 404);
  await c.env.STORAGE.delete(row.storage_key);
  await pgExec(c.env, "DELETE FROM files WHERE id = $1", [c.req.param("id")]);
  return c.json({ ok: true });
});

registerAppRoutes(app);

export default app;
`,
			},
			{
				path: "src/server/routes.ts",
				content: String.raw`import type { Hono } from "hono";
import { type AppEnv, requireUser } from "./auth";
import { pgExec, pgOne, pgQuery } from "./pg";

// Model-owned: this app's own PostgreSQL API routes using pgQuery/pgOne/pgExec/pgTx with $1, $2 parameters.
// Never expose users, sessions, files or app_meta tables through these routes.
export function registerAppRoutes(app: Hono<AppEnv>) {
  app.get("/api/items", async (c) => {
    const results = await pgQuery(c.env, "SELECT * FROM items ORDER BY id DESC");
    return c.json(results);
  });

  app.get("/api/items/:id", async (c) => {
    const item = await pgOne(c.env, "SELECT * FROM items WHERE id = $1", [Number(c.req.param("id"))]);
    return item ? c.json(item) : c.json({ error: "Not found" }, 404);
  });

  app.post("/api/items", requireUser, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; description?: string };
    if (!body.name?.trim()) return c.json({ error: "name is required" }, 400);
    const row = await pgOne(
      c.env,
      "INSERT INTO items (name, description) VALUES ($1, $2) RETURNING *",
      [body.name.trim(), body.description ?? ""],
    );
    return c.json(row, 201);
  });

  app.patch("/api/items/:id", requireUser, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string; description?: string };
    const row = await pgOne(
      c.env,
      "UPDATE items SET name = COALESCE($1, name), description = COALESCE($2, description) WHERE id = $3 RETURNING *",
      [body.name ?? null, body.description ?? null, Number(c.req.param("id"))],
    );
    return row ? c.json(row) : c.json({ error: "Not found" }, 404);
  });

  app.delete("/api/items/:id", requireUser, async (c) => {
    await pgExec(c.env, "DELETE FROM items WHERE id = $1", [Number(c.req.param("id"))]);
    return c.json({ ok: true });
  });
}
`,
			},
			FULLSTACK_FILES.find((f) => f.path === "src/lib/api.ts")!,
			FULLSTACK_FILES.find((f) => f.path === "src/auth/AuthGate.tsx")!,
			FULLSTACK_FILES.find((f) => f.path === "src/App.tsx")!,
			FULLSTACK_FILES.find((f) => f.path === "src/Home.tsx")!,
			{
				path: "migrations/0001_init.sql",
				content: `CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO app_meta (key, value) VALUES ('schema', '0001') ON CONFLICT (key) DO NOTHING;
CREATE TABLE IF NOT EXISTS items (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO items (name, description)
  SELECT 'Starter item', 'Replace with your own data.' WHERE NOT EXISTS (SELECT 1 FROM items);`,
			},
			{
				path: "migrations/0002_auth_storage.sql",
				content: `CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions (user_id);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS files_owner_id_idx ON files (owner_id);
UPDATE app_meta SET value = '0002' WHERE key = 'schema';`,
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

// Files that make up a template's app shell. A project that lacks any of them was built from another
// template (for example the React starter), so the shell must be restored before new screens are generated.
export function templateShellPaths(templateId: StarterTemplateId): string[] {
	switch (templateId) {
		case "fullstack-cloudflare":
			return ["src/worker.ts", "src/auth/AuthGate.tsx", "src/lib/api.ts"];
		case "fullstack-postgres":
			return ["src/worker.ts", "src/server/pg.ts", "src/auth/AuthGate.tsx", "src/lib/api.ts"];
		case "hono-api":
			return ["src/index.ts"];
		case "react-vite-tailwind":
			return ["index.html", "src/App.tsx"];
	}
}

export function hasFrontendOnlyOptOut(prompt: string): boolean {
	const lower = prompt.toLowerCase();
	if (
		/\b(frontend[-\s]*only|client[-\s]*side\s+only|ui[-\s]*only|static\s+(?:frontend|site|clone)|pure\s+react|no\s+backend\s+required)\b/.test(
			lower,
		)
	) {
		return true;
	}
	return /\b(?:do\s+not|don'?t|never|skip|without|no)\s+(?:(?:build|create|include|add|need|require|write|make|make\s+any|use)\s+)?(?:any\s+|real\s+)?(?:backend|back[-\s]*end|server[-\s]*side\s+(?:api|code|auth|storage)|server\b|database|api\s+calls?|api\s+routes?|backend\s+api)\b(?!\s+(?:errors?|issues?|latency|downtime|bugs?|delays?|warnings?|failures?|side\s+effects?))/i.test(
		lower,
	);
}

export function selectStackForPrompt(
	prompt: string,
	requestedTemplate: StarterTemplateId | "auto" = "auto",
	cloudTier: "normal" | "pro" = "normal",
): StackSelection {
	const lower = prompt.toLowerCase();
	const frontendOnly = hasFrontendOnlyOptOut(prompt);
	const isProTier = cloudTier === "pro" || requestedTemplate === "fullstack-postgres";
	const needsAuth =
		!frontendOnly && /\b(auth|login|sign ?in|sign ?up|account|user|session|role|rbac)\b/.test(lower);
	const optsOutOfAuth =
		frontendOnly ||
		/\b(no|without|skip|don'?t need|do not need)\s+(auth|authentication|login|log ?in|sign ?in|sign ?up|accounts?)\b|\b(public|anonymous|guest)\s+(only|access|app)\b/.test(
			lower,
		);
	const needsDb =
		!frontendOnly &&
		(needsAuth ||
			isProTier ||
			/\b(database|d1|sql|postgres|store|persist|crud|tracker|todo|booking|inventory|crm|messag(?:e|es|ing)|chat|inbox|conversations?|social|forum|blog|comments?|shop|cart|orders?|products?|customers?|members?|tickets?|invoices?|expenses?|journal|recipes?|notes?|tasks?|contacts?|users?)\b/.test(
				lower,
			));
	const needsPostgres = !frontendOnly && (isProTier || /\b(postgres|postgresql|hyperdrive)\b/.test(lower));
	const needsStorage =
		!frontendOnly && /\b(upload|file|image|avatar|pdf|bucket|r2|attachment)\b/.test(lower);
	const apiOnly =
		!frontendOnly &&
		/\b(rest api|api only|backend only|webhook|microservice)\b/.test(lower) &&
		!/\b(ui|page|dashboard|frontend|react|html)\b/.test(lower);

	const optionalServices: StackSelection["optionalServices"] = [];
	if (!frontendOnly) {
		if (/\b(queue|background job|async job|worker queue)\b/.test(lower)) optionalServices.push("queues");
		if (/\b(realtime|websocket|collaborat|chat room|durable object)\b/.test(lower)) {
			optionalServices.push("durable-objects");
		}
		if (/\b(cache|kv|key-value|rate limit)\b/.test(lower)) optionalServices.push("kv");
		if (/\b(workflow|multi-step|orchestrat)\b/.test(lower)) optionalServices.push("workflows");
		if (/\b(container|sandbox|docker|python|ffmpeg)\b/.test(lower)) optionalServices.push("containers");
	}

	let templateId: StarterTemplateId;
	if (requestedTemplate !== "auto") {
		templateId = requestedTemplate;
	} else if (frontendOnly) {
		templateId = "react-vite-tailwind";
	} else if (apiOnly) {
		templateId = "hono-api";
	} else if (isProTier) {
		templateId = "fullstack-postgres";
	} else if (needsAuth || needsDb || needsStorage) {
		templateId = "fullstack-cloudflare";
	} else {
		templateId = "react-vite-tailwind";
	}

	return {
		templateId,
		frontend: templateId !== "hono-api",
		backend: templateId !== "react-vite-tailwind",
		database: frontendOnly ? "none" : needsPostgres ? "hyperdrive-postgres" : needsDb ? "d1" : "none",
		auth: isFullstackTemplateId(templateId) ? !optsOutOfAuth : needsAuth,
		storage: !frontendOnly && needsStorage ? "r2" : "none",
		optionalServices,
	};
}
