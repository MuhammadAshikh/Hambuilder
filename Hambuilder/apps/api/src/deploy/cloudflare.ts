import type { ProjectDeployment } from "@hambuilder/shared-types";
import { and, desc, eq } from "drizzle-orm";
import { projectDeployment, projectResource } from "../db/schema";
import { exportProjectBundle } from "../vcs/service";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export class DeploymentConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeploymentConfigError";
	}
}

export class DeploymentFailedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeploymentFailedError";
	}
}

function toDeploymentDto(row: typeof projectDeployment.$inferSelect): ProjectDeployment {
	return {
		id: row.id,
		projectId: row.projectId,
		versionId: row.versionId,
		environment: row.environment,
		status: row.status,
		url: row.url,
		workerName: row.workerName,
		errorMessage: row.errorMessage,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

export function buildWorkerName(projectSlug: string, projectId: string, environment: "preview" | "production") {
	const safeSlug = projectSlug.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32);
	const suffix = projectId.slice(0, 8).toLowerCase();
	return environment === "preview"
		? `hb-${safeSlug}-${suffix}-preview`
		: `hb-${safeSlug}-${suffix}`;
}

export function validateBundleForDeployment(files: { path: string; content: string }[]) {
	if (files.length === 0) {
		throw new DeploymentConfigError("Cannot deploy an empty project.");
	}
	const hasEntry = files.some(
		(f) =>
			f.path === "index.html" ||
			f.path === "src/worker.ts" ||
			f.path === "src/index.ts" ||
			f.path === "src/App.tsx",
	);
	if (!hasEntry) {
		throw new DeploymentConfigError(
			"Deployment validation failed: project must contain index.html, src/App.tsx, src/worker.ts, or src/index.ts.",
		);
	}
}

async function uploadWorkerToCloudflare(input: {
	accountId: string;
	apiToken: string;
	workerName: string;
	workerModuleContent: string;
}): Promise<{ id: string; url: string }> {
	const form = new FormData();
	const metadata = {
		main_module: "worker.js",
		compatibility_date: "2026-12-02",
		compatibility_flags: ["nodejs_compat"],
	};
	form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
	form.append(
		"worker.js",
		new Blob([input.workerModuleContent], { type: "application/javascript+module" }),
		"worker.js",
	);

	const res = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(input.accountId)}/workers/scripts/${encodeURIComponent(input.workerName)}`,
		{
			method: "PUT",
			headers: { Authorization: `Bearer ${input.apiToken}` },
			body: form,
		},
	);

	if (!res.ok) {
		const body = await res.text().catch(() => "");
		throw new DeploymentFailedError(
			`Cloudflare Workers API returned HTTP ${res.status}: ${body.slice(0, 200)}`,
		);
	}

	const json = (await res.json()) as {
		success: boolean;
		result?: { id?: string };
		errors?: { message: string }[];
	};
	if (!json.success) {
		throw new DeploymentFailedError(
			json.errors?.[0]?.message ?? "Cloudflare Workers API rejected the deployment.",
		);
	}

	return {
		id: json.result?.id ?? input.workerName,
		url: `https://${input.workerName}.workers.dev`,
	};
}

function buildWorkerBundleScript(files: { path: string; content: string }[]): string {
	const indexHtml = files.find((f) => f.path === "index.html")?.content;
	if (indexHtml) {
		const escaped = JSON.stringify(indexHtml);
		return `export default {
  async fetch() {
    return new Response(${escaped}, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin"
      }
    });
  }
};`;
	}

	const workerSrc =
		files.find((f) => f.path === "src/worker.ts" || f.path === "src/index.ts")?.content ??
		`export default { fetch() { return new Response("OK"); } };`;
	return workerSrc;
}

export async function deployProjectVersion(
	db: Database,
	bucket: R2Bucket,
	input: {
		accountId?: string;
		apiToken?: string;
		projectId: string;
		projectSlug: string;
		userId: string;
		environment: "preview" | "production";
		versionId?: string;
	},
): Promise<ProjectDeployment> {
	if (!input.accountId || !input.apiToken) {
		throw new DeploymentConfigError(
			"Cloudflare deployment credentials (CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN) are not configured.",
		);
	}

	const bundle = await exportProjectBundle(db, bucket, input.projectId, input.versionId);
	validateBundleForDeployment(bundle.files);

	const workerName = buildWorkerName(input.projectSlug, input.projectId, input.environment);
	const deploymentId = crypto.randomUUID();
	const now = new Date();

	await db.insert(projectDeployment).values({
		id: deploymentId,
		projectId: input.projectId,
		versionId: bundle.versionId,
		environment: input.environment,
		status: "building",
		url: null,
		cfDeploymentId: null,
		workerName,
		errorMessage: null,
		deployedBy: input.userId,
		createdAt: now,
		updatedAt: now,
	});

	try {
		const script = buildWorkerBundleScript(bundle.files);
		const result = await uploadWorkerToCloudflare({
			accountId: input.accountId,
			apiToken: input.apiToken,
			workerName,
			workerModuleContent: script,
		});

		const updatedAt = new Date();
		await db
			.update(projectDeployment)
			.set({
				status: "live",
				url: result.url,
				cfDeploymentId: result.id,
				updatedAt,
			})
			.where(eq(projectDeployment.id, deploymentId));

		await db.insert(projectResource).values({
			id: crypto.randomUUID(),
			projectId: input.projectId,
			environment: input.environment,
			resourceType: "worker",
			resourceName: workerName,
			externalId: result.id,
			configJson: JSON.stringify({ url: result.url }),
			createdAt: updatedAt,
		});

		const [row] = await db
			.select()
			.from(projectDeployment)
			.where(eq(projectDeployment.id, deploymentId))
			.limit(1);
		return toDeploymentDto(row);
	} catch (error) {
		const message =
			error instanceof Error ? error.message.slice(0, 500) : "Deployment failed.";
		await db
			.update(projectDeployment)
			.set({
				status: "failed",
				errorMessage: message,
				updatedAt: new Date(),
			})
			.where(eq(projectDeployment.id, deploymentId));
		throw error;
	}
}

export async function listDeployments(
	db: Database,
	projectId: string,
): Promise<ProjectDeployment[]> {
	const rows = await db
		.select()
		.from(projectDeployment)
		.where(eq(projectDeployment.projectId, projectId))
		.orderBy(desc(projectDeployment.createdAt));
	return rows.map(toDeploymentDto);
}

export async function rollbackDeployment(
	db: Database,
	bucket: R2Bucket,
	input: {
		accountId?: string;
		apiToken?: string;
		projectId: string;
		projectSlug: string;
		userId: string;
		targetDeploymentId: string;
	},
): Promise<ProjectDeployment> {
	const [target] = await db
		.select()
		.from(projectDeployment)
		.where(
			and(
				eq(projectDeployment.id, input.targetDeploymentId),
				eq(projectDeployment.projectId, input.projectId),
			),
		)
		.limit(1);

	if (!target) {
		throw new DeploymentConfigError("Target deployment not found.");
	}
	if (target.status !== "live" && target.status !== "rolled_back") {
		throw new DeploymentConfigError("Can only roll back to a previously live deployment.");
	}

	return deployProjectVersion(db, bucket, {
		accountId: input.accountId,
		apiToken: input.apiToken,
		projectId: input.projectId,
		projectSlug: input.projectSlug,
		userId: input.userId,
		environment: target.environment,
		versionId: target.versionId,
	});
}
