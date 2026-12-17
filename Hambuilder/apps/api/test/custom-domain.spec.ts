import { afterEach, describe, expect, it, vi } from "vitest";
import { customDomainSchema, deploymentCreateRequestSchema } from "@hambuilder/shared-types";
import {
	attachCustomHostname,
	DEFAULT_DISPATCH_NAMESPACE,
	DeploymentConfigError,
	resolveDispatchNamespace,
} from "../src/deploy/cloudflare";

const FETCH_CALLS: { url: string; method: string; body?: unknown }[] = [];

function mockCloudflare(handler: (url: string, method: string, body: unknown) => unknown) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init: RequestInit) => {
			const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
			FETCH_CALLS.push({ url, method: init.method ?? "GET", body });
			return new Response(JSON.stringify({ success: true, result: handler(url, init.method ?? "GET", body) }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}),
	);
}

const input = {
	apiToken: "token",
	zoneId: "zone-1",
	hostname: "app.example.com",
	workerName: "hb-demo-1234abcd",
	dispatchNamespace: DEFAULT_DISPATCH_NAMESPACE,
};

describe("custom domain validation", () => {
	it("accepts hostnames and normalizes case and whitespace", () => {
		expect(customDomainSchema.parse("  App.Example.COM ")).toBe("app.example.com");
		expect(customDomainSchema.safeParse("a-b.my-site.co.uk").success).toBe(true);
	});

	it("rejects apex-less, wildcard, IP, and malformed values", () => {
		for (const value of ["localhost", "*.example.com", "-bad.example.com", "http://example.com", "exa mple.com", "192.168.0.1"]) {
			expect(customDomainSchema.safeParse(value).success, value).toBe(false);
		}
	});

	it("only allows a custom domain on production deployments", () => {
		expect(
			deploymentCreateRequestSchema.safeParse({ environment: "production", customDomain: "app.example.com" }).success,
		).toBe(true);
		expect(
			deploymentCreateRequestSchema.safeParse({ environment: "preview", customDomain: "app.example.com" }).success,
		).toBe(false);
		expect(deploymentCreateRequestSchema.safeParse({ environment: "preview" }).success).toBe(true);
	});

	it("uses the generated-apps-production namespace unless configured", () => {
		expect(DEFAULT_DISPATCH_NAMESPACE).toBe("generated-apps-production");
		expect(resolveDispatchNamespace(undefined)).toBe("generated-apps-production");
		expect(resolveDispatchNamespace("  ")).toBe("generated-apps-production");
		expect(resolveDispatchNamespace("staging-apps")).toBe("staging-apps");
	});
});

describe("attachCustomHostname", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		FETCH_CALLS.length = 0;
	});

	it("creates a custom hostname with the worker name in its metadata", async () => {
		mockCloudflare((url, method) => (method === "GET" ? [] : { id: "host-1", hostname: "app.example.com" }));
		await expect(attachCustomHostname(input)).resolves.toEqual({ id: "host-1" });
		const create = FETCH_CALLS.find((call) => call.method === "POST");
		expect(create?.url).toBe("https://api.cloudflare.com/client/v4/zones/zone-1/custom_hostnames");
		expect(create?.body).toMatchObject({
			hostname: "app.example.com",
			custom_metadata: { workerName: "hb-demo-1234abcd", dispatchNamespace: "generated-apps-production" },
		});
	});

	it("refuses a hostname already attached to another project's worker", async () => {
		mockCloudflare(() => [
			{ id: "host-1", hostname: "app.example.com", custom_metadata: { workerName: "hb-other-99999999" } },
		]);
		await expect(attachCustomHostname(input)).rejects.toBeInstanceOf(DeploymentConfigError);
		expect(FETCH_CALLS.some((call) => call.method === "PATCH" || call.method === "POST")).toBe(false);
	});

	it("reuses this project's existing hostname and refreshes its metadata", async () => {
		mockCloudflare(() => [
			{ id: "host-1", hostname: "app.example.com", custom_metadata: { workerName: "hb-demo-1234abcd" } },
		]);
		await expect(attachCustomHostname(input)).resolves.toEqual({ id: "host-1" });
		expect(FETCH_CALLS.find((call) => call.method === "PATCH")?.url).toContain("/custom_hostnames/host-1");
	});
});
