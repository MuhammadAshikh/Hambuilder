import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import app from "../src/index";
import { createAuth } from "../src/auth";
import { account, member } from "../src/db/schema";
import {
	InvalidProjectPathError,
	normalizeProjectPath,
} from "@hambuilder/virtual-fs";
import { sendAuthEmail } from "../src/auth/email";

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextTestIp = 1;

async function createAuthenticatedUser() {
	const email = `builder-${crypto.randomUUID()}@example.test`;
	const signUpResponse = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `192.0.2.${nextTestIp++}`,
		},
		body: JSON.stringify({
			name: "Workspace Owner",
			email,
			password: "a-strong-test-password-2026",
		}),
	});

	expect(signUpResponse.status).toBe(200);
	const signedUp = (await signUpResponse.json()) as {
		user: { id: string };
	};
	const setCookie = signUpResponse.headers.get("set-cookie");
	expect(setCookie).toBeTruthy();
	const cookie = setCookie?.split(";", 1)[0];
	expect(cookie).toContain("=");

	const organizationResponse = await SELF.fetch(
		`${API_ORIGIN}/api/auth/organization/create`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: cookie ?? "",
			},
			body: JSON.stringify({
				name: `Workspace ${crypto.randomUUID()}`,
				slug: `workspace-${crypto.randomUUID()}`,
			}),
		},
	);

	expect(organizationResponse.status).toBe(200);
	const organization = (await organizationResponse.json()) as { id: string };

	return {
		cookie: cookie ?? "",
		organizationId: organization.id,
		userId: signedUp.user.id,
		email,
	};
}

describe("API", () => {
	it("verifies local accounts through the Cloudflare email binding before sign-in", async () => {
		const origin = "http://127.0.0.1:5173";
		const apiOrigin = "http://127.0.0.1:8787";
		const send = vi.fn(async (_message: EmailMessage | EmailMessageBuilder) => ({
			messageId: "synthetic-message-id",
		}));
		const localEnv = {
			...env,
			APP_ENV: "development",
			APP_ORIGIN: origin,
			EMAIL: { send },
			EMAIL_FROM: "no-reply@example.test",
		};
		const email = `synthetic-${crypto.randomUUID()}@example.test`;
		const password = "synthetic-test-password";
		const signUp = (requestOrigin: string) => app.fetch(
			new Request(`${apiOrigin}/api/auth/sign-up/email`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: requestOrigin,
					"Sec-Fetch-Site": "same-origin",
				},
				body: JSON.stringify({ name: "Synthetic User", email, password, callbackURL: "/" }),
			}),
			localEnv,
		);

		expect((await signUp(apiOrigin)).status).toBe(403);
		expect((await signUp(origin)).status).toBe(200);
		expect(send).toHaveBeenCalledTimes(1);
		const sent = send.mock.calls[0][0];
		if (!("text" in sent) || typeof sent.text !== "string") {
			throw new Error("Verification email did not contain text.");
		}
		const verificationLink = sent.text.match(/https?:\/\/\S+/u)?.[0];
		expect(verificationLink).toBeTruthy();
		if (!verificationLink) throw new Error("Verification link was not found.");
		expect(new URL(verificationLink).origin).toBe(origin);

		const signIn = () => app.fetch(
			new Request(`${apiOrigin}/api/auth/sign-in/email`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					"Sec-Fetch-Site": "same-origin",
				},
				body: JSON.stringify({ email, password }),
			}),
			localEnv,
		);
		expect((await signIn()).status).toBe(403);
		expect((await app.fetch(new Request(verificationLink), localEnv)).status).toBe(302);
		const signedIn = await signIn();
		expect(signedIn.status).toBe(200);
		expect(signedIn.headers.get("set-cookie")).toBeTruthy();
	}, 30_000);

	it("sends authentication mail through the Cloudflare binding and suppresses test delivery", async () => {
		const send = vi.fn(async () => ({ messageId: "synthetic-message-id" }));
		const message = {
			to: "user@example.test",
			subject: "Verify your account",
			text: "Synthetic verification message",
		};
		const productionEnv = {
			...env,
			APP_ENV: "production",
			EMAIL_FROM: "no-reply@example.test",
			EMAIL: { send },
		};

		await sendAuthEmail(productionEnv, message);
		expect(send).toHaveBeenCalledWith({
			from: "no-reply@example.test",
			to: message.to,
			subject: message.subject,
			text: message.text,
		});

		const testSend = vi.fn(async () => ({ messageId: "must-not-send" }));
		await sendAuthEmail(
			{ ...productionEnv, APP_ENV: "test", EMAIL: { send: testSend } },
			message,
		);
		expect(testSend).not.toHaveBeenCalled();
	});

	it("reports health through the Worker entry point", async () => {
		const response = await SELF.fetch("https://builder.test/api/health");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		await expect(response.json()).resolves.toMatchObject({
			status: "ok",
			service: "builder-api",
		});
	});

	it("returns a JSON 404 for unknown API endpoints", async () => {
		const response = await SELF.fetch("https://builder.test/api/unknown");
		expect(response.status).toBe(404);
		await expect(response.json()).resolves.toEqual({ error: "Not found." });
	});

	it("requires an authenticated session for project access", async () => {
		const response = await SELF.fetch(`${API_ORIGIN}/api/projects`);
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({
			error: "Authentication required.",
		});
	});

	it("starts GitHub linking only for an authenticated user with complete OAuth configuration", async () => {
		const user = await createAuthenticatedUser();
		const link = (cookie: string, extraEnv: Partial<Env>, origin = APP_ORIGIN) =>
			app.fetch(
				new Request(`${API_ORIGIN}/api/auth/link-social`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: origin,
						Cookie: cookie,
					},
					body: JSON.stringify({
						provider: "github",
						callbackURL: "/",
						disableRedirect: true,
					}),
				}),
				{ ...env, ...extraEnv },
			);
		const github = {
			GITHUB_CLIENT_ID: "test-client-id",
			GITHUB_CLIENT_SECRET: "test-client-secret",
		};

		expect((await link("", github)).status).toBe(401);
		expect((await link(user.cookie, { GITHUB_CLIENT_ID: "test-client-id" })).status).toBe(503);
		expect((await link(user.cookie, github, "https://attacker.example")).status).toBe(403);

		const response = await link(user.cookie, github);
		expect(response.status).toBe(200);
		const result = (await response.json()) as { url: string };
		const authorizationUrl = new URL(result.url);
		expect(authorizationUrl.origin).toBe("https://github.com");
		expect(authorizationUrl.pathname).toBe("/login/oauth/authorize");
		expect(authorizationUrl.searchParams.get("client_id")).toBe("test-client-id");
		expect(authorizationUrl.searchParams.get("state")).toBeTruthy();
		expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
			`${APP_ORIGIN}/api/auth/callback/github`,
		);
		expect(result.url).not.toContain("test-client-secret");
	});

	it("links the user's GitHub identity and encrypts its token", async () => {
		const user = await createAuthenticatedUser();
		const other = await createAuthenticatedUser();
		const githubEnv = {
			...env,
			GITHUB_CLIENT_ID: "test-client-id",
			GITHUB_CLIENT_SECRET: "test-client-secret",
		};
		const start = await app.fetch(
			new Request(`${API_ORIGIN}/api/auth/link-social`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: user.cookie,
				},
				body: JSON.stringify({ provider: "github", callbackURL: "/", disableRedirect: true }),
			}),
			githubEnv,
		);
		expect(start.status).toBe(200);
		const { url } = (await start.json()) as { url: string };
		const state = new URL(url).searchParams.get("state");
		const stateCookie = start.headers.get("set-cookie")?.split(";", 1)[0];
		expect(state).toBeTruthy();
		expect(stateCookie).toBeTruthy();

		const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
			const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (target === "https://github.com/login/oauth/access_token") {
				return Response.json({ access_token: "synthetic-oauth-token", token_type: "bearer" });
			}
			if (target === "https://api.github.com/user") {
				return Response.json({ id: 12345, login: "test-user", email: user.email });
			}
			if (target === "https://api.github.com/user/emails") {
				return Response.json([{ email: user.email, primary: true, verified: true }]);
			}
			throw new Error("Unexpected outbound request in OAuth test.");
		});
		vi.stubGlobal("fetch", mockFetch);
		try {
			const callback = await app.fetch(
				new Request(`${API_ORIGIN}/api/auth/callback/github?code=synthetic-code&state=${state}`, {
					headers: { Cookie: `${user.cookie}; ${stateCookie}` },
				}),
				githubEnv,
			);
			expect(callback.status).toBe(302);
			expect(callback.headers.get("location")).toBe("/");
			expect(mockFetch).toHaveBeenCalledTimes(3);
		} finally {
			vi.unstubAllGlobals();
		}

		const db = drizzle(env.DB);
		const linked = await db.select().from(account).where(
			and(eq(account.userId, user.userId), eq(account.providerId, "github")),
		).get();
		expect(linked?.accountId).toBe("12345");
		expect(linked?.accessToken).toBeTruthy();
		expect(linked?.accessToken).not.toBe("synthetic-oauth-token");
		expect(linked).toBeDefined();
		if (!linked) throw new Error("Linked GitHub account not found.");
		for (const path of ["get-access-token", "refresh-token"]) {
			const response = await app.fetch(
				new Request(`${API_ORIGIN}/api/auth/${path}`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Cookie: user.cookie,
					},
					body: JSON.stringify({ accountId: linked.id }),
				}),
				githubEnv,
			);
			expect(response.status).toBe(404);
		}
		const token = await createAuth(githubEnv).api.getAccessToken({
			body: { accountId: linked.id, userId: user.userId },
		});
		expect(token.accessToken).toBe("synthetic-oauth-token");
		await expect(createAuth(githubEnv).api.getAccessToken({
			body: { accountId: linked.id, userId: other.userId },
		})).rejects.toThrow();
		const otherGithubAccounts = await db.select().from(account).where(
			and(eq(account.userId, other.userId), eq(account.providerId, "github")),
		);
		expect(otherGithubAccounts).toHaveLength(0);
	});

	it("creates and updates projects only within the authenticated user's scope", async () => {
		const owner = await createAuthenticatedUser();
		const otherUser = await createAuthenticatedUser();
		const projectResponse = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: owner.cookie,
			},
			body: JSON.stringify({
				organizationId: owner.organizationId,
				name: "First application",
				description: "A private project",
			}),
		});

		expect(projectResponse.status).toBe(201);
		const created = (await projectResponse.json()) as {
			id: string;
			name: string;
			organizationId: string;
		};
		expect(created.organizationId).toBe(owner.organizationId);

		const ownerRead = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{ headers: { Cookie: owner.cookie } },
		);
		expect(ownerRead.status).toBe(200);

		const otherUserRead = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{ headers: { Cookie: otherUser.cookie } },
		);
		expect(otherUserRead.status).toBe(404);

		const otherUserUpdate = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: otherUser.cookie,
				},
				body: JSON.stringify({ name: "Unauthorized update" }),
			},
		);
		expect(otherUserUpdate.status).toBe(404);

		const otherUserDelete = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "DELETE",
				headers: { Origin: APP_ORIGIN, Cookie: otherUser.cookie },
			},
		);
		expect(otherUserDelete.status).toBe(404);

		const otherUserList = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			headers: { Cookie: otherUser.cookie },
		});
		expect(await otherUserList.json()).toEqual([]);

		const ownerUpdate = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: owner.cookie,
				},
				body: JSON.stringify({ name: "Updated application" }),
			},
		);
		expect(ownerUpdate.status).toBe(200);
		await expect(ownerUpdate.json()).resolves.toMatchObject({
			id: created.id,
			name: "Updated application",
		});

		const crossOriginUpdate = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Origin: "https://attacker.example",
					Cookie: owner.cookie,
				},
				body: JSON.stringify({ name: "Cross-origin update" }),
			},
		);
		expect(crossOriginUpdate.status).toBe(403);

		const ownerDelete = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "DELETE",
				headers: { Origin: APP_ORIGIN, Cookie: owner.cookie },
			},
		);
		expect(ownerDelete.status).toBe(204);
	});

	it("does not allow a user to create projects in an unrelated organization", async () => {
		const owner = await createAuthenticatedUser();
		const response = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: owner.cookie,
			},
			body: JSON.stringify({
				organizationId: crypto.randomUUID(),
				name: "Cross-tenant project",
			}),
		});

		expect(response.status).toBe(404);
		await expect(response.json()).resolves.toEqual({
			error: "Organization not found.",
		});
	});

	it("rejects malformed project creation requests", async () => {
		const owner = await createAuthenticatedUser();
		const response = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: owner.cookie,
			},
			body: JSON.stringify({
				organizationId: owner.organizationId,
				name: "    ",
				untrustedField: "ignored",
			}),
		});

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({
			error: "Invalid request body.",
		});
	});

	it("enforces project-member roles and organization membership", async () => {
		const owner = await createAuthenticatedUser();
		const viewer = await createAuthenticatedUser();
		const editor = await createAuthenticatedUser();
		const unrelatedUser = await createAuthenticatedUser();
		const db = drizzle(env.DB);
		await db.insert(member).values(
			[viewer, editor].map(({ userId }) => ({
				id: crypto.randomUUID(),
				organizationId: owner.organizationId,
				userId,
				role: "member",
				createdAt: new Date(),
			})),
		);

		const projectResponse = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: owner.cookie,
			},
			body: JSON.stringify({
				organizationId: owner.organizationId,
				name: "Shared project",
			}),
		});
		expect(projectResponse.status).toBe(201);
		const created = (await projectResponse.json()) as { id: string };

		const grant = async (target: string, role: string) =>
			SELF.fetch(`${API_ORIGIN}/api/projects/${created.id}/members`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: owner.cookie,
				},
				body: JSON.stringify({ userId: target, role }),
			});

		expect((await grant(unrelatedUser.userId, "viewer")).status).toBe(404);
		expect((await grant(viewer.userId, "viewer")).status).toBe(200);
		expect((await grant(editor.userId, "editor")).status).toBe(200);

		const aiRequest = (cookie: string, prompt: unknown, origin = APP_ORIGIN) =>
			SELF.fetch(`${API_ORIGIN}/api/projects/${created.id}/ai`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					Cookie: cookie,
				},
				body: JSON.stringify({ prompt }),
			});

		expect((await aiRequest("", "hello")).status).toBe(401);
		expect((await aiRequest(unrelatedUser.cookie, "hello")).status).toBe(404);
		expect((await aiRequest(viewer.cookie, "hello")).status).toBe(403);
		expect((await aiRequest(owner.cookie, "hello", "https://attacker.example")).status).toBe(403);
		expect((await aiRequest(owner.cookie, " ")).status).toBe(400);
		expect((await aiRequest(owner.cookie, "x".repeat(8001))).status).toBe(400);
		const aiResponse = await aiRequest(editor.cookie, "Build a page");
		expect(aiResponse.status).toBe(503);
		await expect(aiResponse.json()).resolves.toEqual({
			error: "Copilot generation is not configured.",
		});

		const viewerRead = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{ headers: { Cookie: viewer.cookie } },
		);
		expect(viewerRead.status).toBe(200);

		const viewerUpdate = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: viewer.cookie,
				},
				body: JSON.stringify({ name: "Viewer edit" }),
			},
		);
		expect(viewerUpdate.status).toBe(403);

		const editorUpdate = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: editor.cookie,
				},
				body: JSON.stringify({ name: "Editor update" }),
			},
		);
		expect(editorUpdate.status).toBe(200);

		const editorDelete = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{
				method: "DELETE",
				headers: { Origin: APP_ORIGIN, Cookie: editor.cookie },
			},
		);
		expect(editorDelete.status).toBe(403);

		const viewerGrant = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}/members`,
			{
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: viewer.cookie,
				},
				body: JSON.stringify({ userId: unrelatedUser.userId, role: "viewer" }),
			},
		);
		expect(viewerGrant.status).toBe(403);

		const ownerRemoval = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}/members/${owner.userId}`,
			{
				method: "DELETE",
				headers: { Origin: APP_ORIGIN, Cookie: owner.cookie },
			},
		);
		expect(ownerRemoval.status).toBe(403);

		const memberRemoval = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}/members/${viewer.userId}`,
			{
				method: "DELETE",
				headers: { Origin: APP_ORIGIN, Cookie: owner.cookie },
			},
		);
		expect(memberRemoval.status).toBe(204);
		expect((await aiRequest(viewer.cookie, "hello")).status).toBe(404);

		const removedMemberRead = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{ headers: { Cookie: viewer.cookie } },
		);
		expect(removedMemberRead.status).toBe(404);
	}, 30_000);

	it("revokes project access when an organization member is removed", async () => {
		const owner = await createAuthenticatedUser();
		const formerMember = await createAuthenticatedUser();
		const db = drizzle(env.DB);
		await db.insert(member).values({
			id: crypto.randomUUID(),
			organizationId: owner.organizationId,
			userId: formerMember.userId,
			role: "member",
			createdAt: new Date(),
		});

		const projectResponse = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: owner.cookie,
			},
			body: JSON.stringify({
				organizationId: owner.organizationId,
				name: "Membership revocation",
			}),
		});
		expect(projectResponse.status).toBe(201);
		const created = (await projectResponse.json()) as { id: string };
		const grantResponse = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}/members`,
			{
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Origin: APP_ORIGIN,
					Cookie: owner.cookie,
				},
				body: JSON.stringify({ userId: formerMember.userId, role: "editor" }),
			},
		);
		expect(grantResponse.status).toBe(200);

		await db
			.delete(member)
			.where(
				and(
					eq(member.organizationId, owner.organizationId),
					eq(member.userId, formerMember.userId),
				),
			);

		const response = await SELF.fetch(
			`${API_ORIGIN}/api/projects/${created.id}`,
			{ headers: { Cookie: formerMember.cookie } },
		);
		expect(response.status).toBe(404);
	});
});

describe("normalizeProjectPath", () => {
	it.each(["src/App.tsx", "assets/logo.svg", "資料/首頁.tsx"])(
		"accepts a safe relative project path: %s",
		(path) => {
			expect(normalizeProjectPath(path)).toBe(path);
		},
	);

	it.each([
		"",
		"/etc/passwd",
		"../secrets.txt",
		"src/../../secrets.txt",
		"src/./App.tsx",
		"src//App.tsx",
		"src\\..\\secrets.txt",
		"C:\\Windows\\win.ini",
		"src/\u0000App.tsx",
		"a".repeat(1025),
		"é".repeat(513),
		null,
		42,
	])("rejects unsafe project paths: %s", (path) => {
		expect(() => normalizeProjectPath(path)).toThrow(InvalidProjectPathError);
	});
});
