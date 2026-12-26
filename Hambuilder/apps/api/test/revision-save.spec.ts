// Saving a revision keeps package.json in step with the imports it saves, refuses saves made on an old version, and
// keeps the dependency sync to members who may edit the project. Runs through the Worker with its D1 and R2 bindings.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/d1";
import { member } from "../src/db/schema";

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextTestIp = 200;

async function signUp(): Promise<{ cookie: string; userId: string; organizationId: string }> {
	const email = `saves-${crypto.randomUUID()}@example.test`;
	const signUpResponse = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `192.0.2.${nextTestIp++}`,
		},
		body: JSON.stringify({ name: "Saver", email, password: "a-strong-test-password-2026" }),
	});
	expect(signUpResponse.status).toBe(200);
	const signedUp = (await signUpResponse.json()) as { user: { id: string } };
	const cookie = (signUpResponse.headers.get("set-cookie") ?? "").split(";", 1)[0];
	const organizationResponse = await SELF.fetch(`${API_ORIGIN}/api/auth/organization/create`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
		body: JSON.stringify({ name: `Workspace ${crypto.randomUUID()}`, slug: `workspace-${crypto.randomUUID()}` }),
	});
	expect(organizationResponse.status).toBe(200);
	const organization = (await organizationResponse.json()) as { id: string };
	return { cookie, userId: signedUp.user.id, organizationId: organization.id };
}

async function createProject(owner: { cookie: string; organizationId: string }): Promise<string> {
	const response = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: owner.cookie },
		body: JSON.stringify({ organizationId: owner.organizationId, name: "Save project" }),
	});
	expect(response.status).toBe(201);
	return ((await response.json()) as { id: string }).id;
}

function commit(
	user: { cookie: string },
	projectId: string,
	body: Record<string, unknown>,
): Promise<Response> {
	return SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: user.cookie },
		body: JSON.stringify({ message: "Edit", ...body }),
	});
}

async function listVersions(user: { cookie: string }, projectId: string) {
	const response = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/versions`, {
		headers: { Origin: APP_ORIGIN, Cookie: user.cookie },
	});
	return (await response.json()) as { currentVersionId: string | null; versions: { id: string; revisionNumber: number }[] };
}

describe("saving a revision", () => {
	it("refuses a save made on a version the project has moved past, and keeps history unchanged", async () => {
		const owner = await signUp();
		const projectId = await createProject(owner);

		const first = await commit(owner, projectId, {
			upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return null; }" }],
			expectedVersionId: null,
		});
		expect(first.status).toBe(201);
		const firstId = ((await first.json()) as { version: { id: string } }).version.id;

		const second = await commit(owner, projectId, {
			upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return 1; }" }],
			expectedVersionId: firstId,
		});
		expect(second.status).toBe(201);

		// A save still based on the first version is stale now.
		const stale = await commit(owner, projectId, {
			upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return 2; }" }],
			expectedVersionId: firstId,
		});
		expect(stale.status).toBe(409);

		const history = await listVersions(owner, projectId);
		expect(history.versions).toHaveLength(2);
	});

	it("lets only one of two saves from the same version through", async () => {
		const owner = await signUp();
		const projectId = await createProject(owner);
		const base = await commit(owner, projectId, {
			upsertFiles: [{ path: "src/App.tsx", content: "export default function App() { return null; }" }],
			expectedVersionId: null,
		});
		const baseId = ((await base.json()) as { version: { id: string } }).version.id;

		const [a, b] = await Promise.all([
			commit(owner, projectId, {
				upsertFiles: [{ path: "src/App.tsx", content: "a" }],
				expectedVersionId: baseId,
			}),
			commit(owner, projectId, {
				upsertFiles: [{ path: "src/App.tsx", content: "b" }],
				expectedVersionId: baseId,
			}),
		]);
		expect([a.status, b.status].sort()).toEqual([201, 409]);

		const history = await listVersions(owner, projectId);
		// The losing save leaves no revision behind, so the numbers stay contiguous.
		expect(history.versions.map((version) => version.revisionNumber).sort()).toEqual([1, 2]);
	});

	it("adds a catalog package the saved code imports, and returns the package.json it saved", async () => {
		const owner = await signUp();
		const projectId = await createProject(owner);
		const response = await commit(owner, projectId, {
			upsertFiles: [
				{ path: "src/schema.ts", content: 'import { z } from "zod";\nexport const Item = z.object({ id: z.string() });' },
			],
			expectedVersionId: null,
		});
		expect(response.status).toBe(201);
		const body = (await response.json()) as {
			dependencies: { added: { name: string; version: string }[]; packageJson: string | null };
		};
		expect(body.dependencies.added).toEqual([{ name: "zod", version: "4.3.6", source: "catalog" }]);
		const manifest = JSON.parse(body.dependencies.packageJson ?? "{}") as { dependencies: Record<string, string> };
		expect(manifest.dependencies.zod).toBe("4.3.6");
	});

	it("refuses a save whose package.json pin cannot be resolved, rather than saving a revision that cannot build", async () => {
		const owner = await signUp();
		const projectId = await createProject(owner);
		const response = await commit(owner, projectId, {
			upsertFiles: [
				{ path: "package.json", content: JSON.stringify({ dependencies: { zod: "latest" } }) },
				{ path: "src/App.tsx", content: "export default function App() { return null; }" },
			],
			expectedVersionId: null,
		});
		expect(response.status).toBe(422);
		const body = (await response.json()) as { error: string };
		expect(body.error).toMatch(/cannot be pinned/);
		expect((await listVersions(owner, projectId)).versions).toHaveLength(0);
	});

	it("does not run the dependency sync for a save with no source or manifest change", async () => {
		const owner = await signUp();
		const projectId = await createProject(owner);
		const response = await commit(owner, projectId, {
			upsertFiles: [{ path: "docs/notes.txt", content: "hello" }],
			expectedVersionId: null,
		});
		expect(response.status).toBe(201);
		const body = (await response.json()) as { dependencies: { added: unknown[]; packageJson: string | null } };
		expect(body.dependencies).toEqual({ added: [], packageJson: null });
	});

	it("refuses a save from a user with no access to the project", async () => {
		const owner = await signUp();
		const stranger = await signUp();
		const projectId = await createProject(owner);
		const response = await commit(stranger, projectId, {
			upsertFiles: [{ path: "src/App.tsx", content: "x" }],
			expectedVersionId: null,
		});
		expect(response.status).toBe(404);
	});
});

describe("dependency sync endpoint", () => {
	it("is limited to members who can edit the project", async () => {
		const owner = await signUp();
		const viewer = await signUp();
		const projectId = await createProject(owner);
		await drizzle(env.DB).insert(member).values({
			id: crypto.randomUUID(),
			organizationId: owner.organizationId,
			userId: viewer.userId,
			role: "member",
			createdAt: new Date(),
		});
		const grant = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/members`, {
			method: "PUT",
			headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: owner.cookie },
			body: JSON.stringify({ userId: viewer.userId, role: "viewer" }),
		});
		expect(grant.status).toBe(200);

		const sync = (user: { cookie: string }) =>
			SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/dependencies/sync`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: user.cookie },
				body: JSON.stringify({ files: [{ path: "src/App.tsx", content: 'import { z } from "zod";' }] }),
			});

		expect((await sync(viewer)).status).toBe(403);
		const allowed = await sync(owner);
		expect(allowed.status).toBe(200);
		const body = (await allowed.json()) as { changed: boolean; upsertFiles: { path: string }[] };
		expect(body.changed).toBe(true);
		expect(body.upsertFiles.map((file) => file.path)).toEqual(["package.json"]);
	});

	it("refuses an unauthenticated request", async () => {
		const owner = await signUp();
		const projectId = await createProject(owner);
		const response = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/dependencies/sync`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: APP_ORIGIN },
			body: JSON.stringify({ files: [] }),
		});
		expect(response.status).toBe(401);
	});
});
