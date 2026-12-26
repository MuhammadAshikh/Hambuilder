// Rolling back a deployment that was built from source. The first build stores its Worker script and lock. A rollback
// must ship those exact bytes, after checking them against the lock, without fetching any package again.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { r2Keys } from "../src/storage/r2";

const API_ORIGIN = "https://builder.test";
const APP_ORIGIN = "http://localhost";
let nextTestIp = 400;

async function signUpWithProject(): Promise<{ cookie: string; projectId: string }> {
	const email = `rollback-${crypto.randomUUID()}@example.test`;
	const signUp = await SELF.fetch(`${API_ORIGIN}/api/auth/sign-up/email`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: APP_ORIGIN,
			"CF-Connecting-IP": `192.0.2.${nextTestIp++}`,
		},
		body: JSON.stringify({ name: "Rollback", email, password: "a-strong-test-password-2026" }),
	});
	expect(signUp.status).toBe(200);
	const cookie = (signUp.headers.get("set-cookie") ?? "").split(";", 1)[0];
	const org = await SELF.fetch(`${API_ORIGIN}/api/auth/organization/create`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
		body: JSON.stringify({ name: `Workspace ${crypto.randomUUID()}`, slug: `workspace-${crypto.randomUUID()}` }),
	});
	const organization = (await org.json()) as { id: string };
	const project = await SELF.fetch(`${API_ORIGIN}/api/projects`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
		body: JSON.stringify({ organizationId: organization.id, name: "Rollback app" }),
	});
	expect(project.status).toBe(201);
	const projectId = ((await project.json()) as { id: string }).id;
	const init = await SELF.fetch(`${API_ORIGIN}/api/projects/${projectId}/init`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie },
		body: JSON.stringify({ templateId: "hono-api" }),
	});
	expect(init.status).toBe(201);
	return { cookie, projectId };
}

describe("rollback of a source-built deployment", () => {
	it("ships the first build's stored script and lock again, fetching no package", async () => {
		const { cookie, projectId } = await signUpWithProject();
		const deployEnv = { ...env, CLOUDFLARE_ACCOUNT_ID: "test-account-id", CLOUDFLARE_API_TOKEN: "test-api-token" };
		const headers = { "Content-Type": "application/json", Origin: APP_ORIGIN, Cookie: cookie };

		const packageFetches: string[] = [];
		let uploads = 0;
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			// The build looks up declared packages in the registry; the test registry knows none of them.
			if (url.startsWith("https://registry.npmjs.org/")) return new Response("Not found", { status: 404 });
			if (url.startsWith("https://esm.sh/")) {
				packageFetches.push(url);
				return new Response("export default {}; export const Hono = class {};", {
					status: 200,
					headers: { "content-type": "text/javascript" },
				});
			}
			uploads += 1;
			// The second upload fails, so the live deployment stays the first one.
			if (uploads === 2) return new Response("Upstream error", { status: 500 });
			return new Response(JSON.stringify({ success: true, result: { id: `cf-upload-${uploads}` } }), { status: 200 });
		});

		try {
			const deploy = () =>
				app.request(
					`${API_ORIGIN}/api/projects/${projectId}/deployments`,
					{ method: "POST", headers, body: JSON.stringify({ environment: "production" }) },
					deployEnv,
				);
			const first = await deploy();
			expect(first.status).toBe(201);
			const firstDeployment = (await first.json()) as { id: string; status: string };
			expect(firstDeployment.status).toBe("live");
			expect(packageFetches.length).toBeGreaterThan(0);

			expect((await deploy()).status).toBe(502);
			const fetchesBeforeRollback = packageFetches.length;
			// Empty the package store. A rebuild would now have to download every package again, so a rollback that
			// succeeds with no download can only have reused the stored script.
			for (const object of (await deployEnv.STORAGE.list({ prefix: "packages/" })).objects) {
				await deployEnv.STORAGE.delete(object.key);
			}

			const rollback = await app.request(
				`${API_ORIGIN}/api/projects/${projectId}/deployments/rollback`,
				{ method: "POST", headers, body: JSON.stringify({ targetDeploymentId: firstDeployment.id }) },
				deployEnv,
			);
			expect(rollback.status).toBe(201);
			const rolled = (await rollback.json()) as { id: string; status: string };
			expect(rolled.status).toBe("live");

			// Nothing was downloaded for the rollback: the stored script was used after the lock check.
			expect(packageFetches.length).toBe(fetchesBeforeRollback);

			const storedScript = async (deploymentId: string) =>
				(await deployEnv.STORAGE.get(r2Keys.deploymentScript(projectId, deploymentId)))?.text();
			const storedLock = async (deploymentId: string) => {
				const object = await deployEnv.STORAGE.get(r2Keys.deploymentLock(projectId, deploymentId));
				return object ? (JSON.parse(await object.text()) as { scriptSha256: string; dependencies: unknown }) : null;
			};
			const originalScript = await storedScript(firstDeployment.id);
			expect(originalScript).toBeTruthy();
			expect(await storedScript(rolled.id)).toBe(originalScript);
			expect((await storedLock(rolled.id))?.scriptSha256).toBe((await storedLock(firstDeployment.id))?.scriptSha256);
		} finally {
			fetchMock.mockRestore();
		}
	});
});
