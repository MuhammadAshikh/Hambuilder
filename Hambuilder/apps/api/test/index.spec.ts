import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import app from "../src/index";
import { member } from "../src/db/schema";
import {
	InvalidProjectPathError,
	normalizeProjectPath,
} from "@hambuilder/virtual-fs";
import { sendAuthEmail } from "../src/auth/email";
import { PROMPT_TOO_LONG_MESSAGE, MAX_PROMPT_CHARACTERS } from "@hambuilder/shared-types";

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
			error: "name: Enter a project name.",
		});
	});

	it("explains prompt, body, and JSON problems with the field that failed", async () => {
			const owner = await createAuthenticatedUser();
			const jsonHeaders = {
				"Content-Type": "application/json",
				Origin: APP_ORIGIN,
				Cookie: owner.cookie,
			};
			const created = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ organizationId: owner.organizationId, name: "Prompt checks" }),
			});
			expect(created.status).toBe(201);
			const { id: projectId } = (await created.json()) as { id: string };
			const post = (path: string, body: string) =>
				SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}${path}`, {
					method: "POST",
					headers: jsonHeaders,
					body,
				});
			// Without ANTHROPIC_API_KEY, a request that passes validation stops at the configuration check.
			const longPrompt = "🙂".repeat(MAX_PROMPT_CHARACTERS);
			const accepted = await post("/ai", JSON.stringify({ prompt: longPrompt }));
			expect(accepted.status).toBe(503);

			const tooLong = await post("/ai", JSON.stringify({ prompt: `${longPrompt}🙂` }));
			expect(tooLong.status).toBe(400);
			await expect(tooLong.json()).resolves.toEqual({ error: `prompt: ${PROMPT_TOO_LONG_MESSAGE}` });

			const batch = await post("/ai/batch", JSON.stringify({ prompts: ["short", "x".repeat(MAX_PROMPT_CHARACTERS + 1)] }));
			expect(batch.status).toBe(400);
			await expect(batch.json()).resolves.toEqual({ error: `prompts[1]: ${PROMPT_TOO_LONG_MESSAGE}` });

			// Ten long emoji prompts are about 800 KB of UTF-8, which fits the batch limit but not the default one.
			const fullBatch = await post("/ai/batch", JSON.stringify({ prompts: Array(10).fill(longPrompt) }));
			expect(fullBatch.status).toBe(503);

			const malformed = await post("/ai", "{not json");
			expect(malformed.status).toBe(400);
			await expect(malformed.json()).resolves.toEqual({ error: "Malformed JSON in request body." });

			const unknownField = await post("/generate/stream", JSON.stringify({ prompt: "Build a page", extra: true }));
			expect(unknownField.status).toBe(400);
			await expect(unknownField.json()).resolves.toEqual({ error: "Unrecognized field: extra." });

			const oversized = await post("/ai", JSON.stringify({ prompt: "x".repeat(600 * 1024) }));
			expect(oversized.status).toBe(413);
			await expect(oversized.json()).resolves.toEqual({
				error: "This request is too large. Send less than 512 KB.",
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
		expect((await aiRequest(owner.cookie, "x".repeat(MAX_PROMPT_CHARACTERS + 1))).status).toBe(400);
		const aiResponse = await aiRequest(editor.cookie, "Build a page");
		expect(aiResponse.status).toBe(503);
		await expect(aiResponse.json()).resolves.toEqual({
			error: "AI generation is not configured.",
		});

		const mockModelFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (target !== "https://api.anthropic.com/v1/messages") {
				throw new Error("Unexpected outbound request in AI test.");
			}
			const sent = JSON.parse(String(init?.body)) as { model: string };
			expect(sent.model).toBe("claude-haiku-5-5");
			expect(new Headers(init?.headers).get("x-api-key")).toBe("test-anthropic-key");
			return Response.json({
				content: [{ type: "text", text: "export default function Page() {}" }],
				stop_reason: "end_turn",
			});
		});
		vi.stubGlobal("fetch", mockModelFetch);
		try {
			const configured = await app.fetch(
				new Request(`${API_ORIGIN}/api/projects/${created.id}/ai`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Origin: APP_ORIGIN,
						Cookie: editor.cookie,
					},
					body: JSON.stringify({ prompt: "Build a page" }),
				}),
				{ ...env, ANTHROPIC_API_KEY: "test-anthropic-key" },
			);
			expect(configured.status).toBe(200);
			await expect(configured.json()).resolves.toEqual({
				text: "export default function Page() {}",
				finishReason: "end_turn",
			});
			expect(mockModelFetch).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}

		const batchPrompts = { ...env, ANTHROPIC_API_KEY: "test-anthropic-key" };
		const jsonHeaders = (cookie: string) => ({
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			Cookie: cookie,
		});
		let batchPolls = 0;
		const mockBatchFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const messagesUrl = "https://api.anthropic.com/v1/messages";
			const batchesUrl = `${messagesUrl}/batches`;
			if (target === messagesUrl) {
				const prompt = (JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0].content;
				if (prompt === "fail") {
					return new Response("overloaded", { status: 529 });
				}
				return Response.json({ content: [{ type: "text", text: `code for ${prompt}` }], stop_reason: "end_turn" });
			}
			if (target === batchesUrl) {
				return Response.json({ id: "msgbatch_1", processing_status: "in_progress", results_url: null });
			}
			if (target === `${batchesUrl}/msgbatch_1`) {
				batchPolls += 1;
				return Response.json({
					id: "msgbatch_1",
					processing_status: batchPolls < 2 ? "in_progress" : "ended",
					results_url: `${batchesUrl}/msgbatch_1/results`,
				});
			}
			if (target === `${batchesUrl}/msgbatch_1/results`) {
				const succeeded = { type: "succeeded", message: { content: [{ type: "text", text: "second" }], stop_reason: "end_turn" } };
				return new Response(
					[
						JSON.stringify({ custom_id: "prompt-1", result: succeeded }),
						JSON.stringify({ custom_id: "prompt-0", result: { type: "errored", error: {} } }),
					].join("\n"),
				);
			}
			throw new Error("Unexpected outbound request in AI batch test.");
		});
		vi.stubGlobal("fetch", mockBatchFetch);
		try {
			const batchUrl = `${API_ORIGIN}/api/projects/${created.id}/ai/batch`;
			const syncBatch = await app.fetch(
				new Request(batchUrl, {
					method: "POST",
					headers: jsonHeaders(editor.cookie),
					body: JSON.stringify({ prompts: ["a", "fail", "c"] }),
				}),
				batchPrompts,
			);
			expect(syncBatch.status).toBe(200);
			await expect(syncBatch.json()).resolves.toEqual({
				results: [
					{ index: 0, status: "succeeded", text: "code for a", finishReason: "end_turn" },
					{ index: 1, status: "failed", error: "AI generation failed." },
					{ index: 2, status: "succeeded", text: "code for c", finishReason: "end_turn" },
				],
			});

			const submitUrl = `${API_ORIGIN}/api/projects/${created.id}/ai/batch-jobs`;
			const submitted = await app.fetch(
				new Request(submitUrl, {
					method: "POST",
					headers: jsonHeaders(editor.cookie),
					body: JSON.stringify({ prompts: ["first", "second"] }),
				}),
				batchPrompts,
			);
			expect(submitted.status).toBe(202);
			const job = (await submitted.json()) as { id: string; status: string; promptCount: number };
			expect(job).toMatchObject({ status: "processing", promptCount: 2 });

			const jobUrl = `${submitUrl}/${job.id}`;
			const pending = await app.fetch(new Request(jobUrl, { headers: { Cookie: viewer.cookie } }), batchPrompts);
			await expect(pending.json()).resolves.toMatchObject({ id: job.id, status: "processing", results: null });

			const done = await app.fetch(new Request(jobUrl, { headers: { Cookie: viewer.cookie } }), batchPrompts);
			await expect(done.json()).resolves.toEqual({
				id: job.id,
				status: "completed",
				promptCount: 2,
				results: [
					{ index: 0, status: "failed", error: "AI generation did not complete." },
					{ index: 1, status: "succeeded", text: "second", finishReason: "end_turn" },
				],
			});

			const unrelated = await app.fetch(new Request(jobUrl, { headers: { Cookie: unrelatedUser.cookie } }), batchPrompts);
			expect(unrelated.status).toBe(404);
		} finally {
			vi.unstubAllGlobals();
		}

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
