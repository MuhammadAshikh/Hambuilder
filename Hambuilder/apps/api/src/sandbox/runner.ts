import { DurableObject } from "cloudflare:workers";
import type { SandboxBuildResponse } from "@hambuilder/shared-types";
import { exportProjectBundle } from "../vcs/service";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export class SandboxUnavailableError extends Error {
	constructor() {
		super("Cloudflare Container Sandbox (SANDBOX) is not bound in this environment.");
		this.name = "SandboxUnavailableError";
	}
}

export class BuildSandboxContainer extends DurableObject {
	async fetch(request: Request): Promise<Response> {
		const container = this.ctx.container;
		if (!container) {
			return Response.json(
				{ error: "Container runtime is unavailable on this Durable Object." },
				{ status: 503 },
			);
		}

		if (!container.running) {
			container.start({ enableInternet: true });
			await this.ctx.storage.setAlarm(Date.now() + 120_000);
		}

		const port = container.getTcpPort(8080);
		return port.fetch(request);
	}

	async alarm() {
		const container = this.ctx.container;
		if (container?.running) {
			await container.destroy();
		}
	}
}

export async function runSandboxBuild(
	db: Database,
	bucket: R2Bucket,
	sandboxNamespace: DurableObjectNamespace | undefined,
	input: { projectId: string; versionId?: string },
): Promise<SandboxBuildResponse & { versionId: string }> {
	if (!sandboxNamespace) {
		throw new SandboxUnavailableError();
	}

	const bundle = await exportProjectBundle(db, bucket, input.projectId, input.versionId);
	const id = sandboxNamespace.idFromName(input.projectId);
	const stub = sandboxNamespace.get(id);

	const res = await stub.fetch("https://sandbox.internal/run", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			files: bundle.files.map((f) => ({ path: f.path, content: f.content })),
		}),
	});

	if (!res.ok) {
		throw new Error(`Sandbox returned HTTP ${res.status}`);
	}

	const result = (await res.json()) as SandboxBuildResponse;
	return { ...result, versionId: bundle.versionId };
}
