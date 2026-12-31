import type { ProjectDeployment } from "@hambuilder/shared-types";
import { and, desc, eq } from "drizzle-orm";
import {
	applyD1Migrations,
	type CloudflareCredentials,
	D1ProvisioningError,
	ensureProjectDatabase,
	getD1Bookmark,
	restoreD1Bookmark,
} from "../cloudflare/d1";
import {
	applyPostgresMigrations,
	ensureProjectPostgresDatabase,
	PostgresProvisioningError,
} from "../cloudflare/hyperdrive";
import { ensureProjectBucket } from "../cloudflare/r2";
import { type DependencyLock, BuildFailedError, buildDeployableWorkerWithLock, type ModuleCache, verifyStoredBuild } from "../build/bundle";
import { cachedMetadataLookup, fetchPackageMetadata, type MetadataLookup, r2MetadataCache } from "../build/dependency-sync";
import { r2Keys, r2ModuleCache } from "../storage/r2";
import { projectDeployment, projectResource } from "../db/schema";
import { loadSecretBindings } from "../secrets/service";
import { exportProjectBundle } from "../vcs/service";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export class DeploymentConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeploymentConfigError";
	}
}

// The project's source did not build. The message says which file and line to fix.
export class DeploymentBuildError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DeploymentBuildError";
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
		customDomain: row.customDomain,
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

type DeploymentPlan =
	| { kind: "static"; html: string }
	| { kind: "worker"; script: string }
	// Source files that still need the build step (see compileProjectSource).
	| { kind: "source" };

// Only pre-built output is deployable. TypeScript sources cannot run as a Worker module,
// so source-only projects are rejected before any deployment row is written.
export function resolveDeploymentPlan(files: { path: string; content: string }[]): DeploymentPlan {
	if (files.length === 0) {
		throw new DeploymentConfigError("Cannot deploy an empty project.");
	}
	const workerBuild = files.find((f) => f.path === "dist/worker.js");
	if (workerBuild) {
		return { kind: "worker", script: workerBuild.content };
	}
	const indexHtml = files.find((f) => f.path === "index.html");
	if (indexHtml) {
		return { kind: "static", html: indexHtml.content };
	}
	if (files.some((file) => file.path.startsWith("src/"))) {
		return { kind: "source" };
	}
	throw new DeploymentConfigError("Nothing to deploy. The project has no source files under src/ and no built output.");
}

// Builds the project's source into its Worker script. Build problems are shown to the user as-is.
// Loads the script and lock a deployment stored. A script whose hash does not match its lock is discarded.
async function loadStoredBuild(
	bucket: R2Bucket,
	projectId: string,
	deploymentId: string,
): Promise<{ script?: string; lock?: DependencyLock } | undefined> {
	const lockObject = await bucket.get(r2Keys.deploymentLock(projectId, deploymentId));
	if (!lockObject) return undefined;
	let lock: DependencyLock;
	try {
		lock = JSON.parse(await lockObject.text()) as DependencyLock;
	} catch {
		return undefined;
	}
	const scriptObject = await bucket.get(r2Keys.deploymentScript(projectId, deploymentId));
	if (!scriptObject) return { lock };
	const script = await scriptObject.text();
	return (await verifyStoredBuild(script, lock)) ? { script, lock } : { lock };
}

export async function compileProjectSource(
	files: { path: string; content: string }[],
	options: { moduleCache?: ModuleCache; previousLock?: DependencyLock; lookupPackage?: MetadataLookup } = {},
): Promise<{ script: string; lock: DependencyLock }> {
	try {
		return await buildDeployableWorkerWithLock(files, options);
	} catch (error) {
		if (error instanceof BuildFailedError) throw new DeploymentBuildError(error.message);
		throw error;
	}
}

// Worker bindings replace the whole set on every upload, so callers must pass every binding.
type WorkerBinding =
	| { type: "d1"; name: string; id: string }
	| { type: "hyperdrive"; name: string; id: string }
	| { type: "r2_bucket"; name: string; bucket_name: string }
	| { type: "secret_text"; name: string; text: string };

// Custom-domain production Workers live in this Workers for Platforms dispatch namespace.
export const DEFAULT_DISPATCH_NAMESPACE = "generated-apps-production";

export function resolveDispatchNamespace(configured: string | undefined): string {
	const value = configured?.trim();
	return value ? value : DEFAULT_DISPATCH_NAMESPACE;
}

async function uploadWorkerToCloudflare(input: {
	accountId: string;
	apiToken: string;
	workerName: string;
	workerModuleContent: string;
	bindings: WorkerBinding[];
	dispatchNamespace?: string;
}): Promise<{ id: string; url: string }> {
	const form = new FormData();
	const metadata = {
		main_module: "worker.js",
		compatibility_date: "2026-12-02",
		compatibility_flags: ["nodejs_compat"],
		bindings: input.bindings,
	};
	form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
	form.append(
		"worker.js",
		new Blob([input.workerModuleContent], { type: "application/javascript+module" }),
		"worker.js",
	);

	const scriptPath = input.dispatchNamespace
		? `workers/dispatch/namespaces/${encodeURIComponent(input.dispatchNamespace)}/scripts/${encodeURIComponent(input.workerName)}`
		: `workers/scripts/${encodeURIComponent(input.workerName)}`;
	const res = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(input.accountId)}/${scriptPath}`,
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

type CustomHostnameRecord = {
	id: string;
	hostname: string;
	custom_metadata?: Record<string, string>;
};

async function zoneCustomHostnamesRequest<T>(
	input: { apiToken: string; zoneId: string },
	path: string,
	init: { method: "GET" | "POST" | "PATCH"; body?: unknown },
): Promise<T> {
	const res = await fetch(
		`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(input.zoneId)}/custom_hostnames${path}`,
		{
			method: init.method,
			headers: {
				Authorization: `Bearer ${input.apiToken}`,
				"content-type": "application/json",
			},
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
			signal: AbortSignal.timeout(30_000),
		},
	);
	const json = (await res.json().catch(() => null)) as {
		success: boolean;
		result: T;
		errors?: { message: string }[];
	} | null;
	if (!res.ok || !json?.success) {
		throw new DeploymentFailedError(
			`Cloudflare custom hostname API returned HTTP ${res.status}: ${json?.errors?.[0]?.message ?? "request failed"}`,
		);
	}
	return json.result;
}

// Registers the hostname as a Cloudflare for SaaS custom hostname. Its traffic is routed by the
// dispatcher Worker, which reads workerName and dispatchNamespace from custom_metadata.
// A hostname already attached to a different project's Worker is rejected, never reassigned.
export async function attachCustomHostname(input: {
	apiToken: string;
	zoneId: string;
	hostname: string;
	workerName: string;
	dispatchNamespace: string;
}): Promise<{ id: string }> {
	const metadata = { workerName: input.workerName, dispatchNamespace: input.dispatchNamespace };
	const existing = await zoneCustomHostnamesRequest<CustomHostnameRecord[]>(input, `?hostname=${encodeURIComponent(input.hostname)}`, {
		method: "GET",
	});
	const current = existing.find((record) => record.hostname === input.hostname);
	if (current) {
		const owner = current.custom_metadata?.workerName;
		if (owner && owner !== input.workerName) {
			throw new DeploymentConfigError(`${input.hostname} is already attached to another app. Choose a different domain.`);
		}
		await zoneCustomHostnamesRequest(input, `/${encodeURIComponent(current.id)}`, {
			method: "PATCH",
			body: { custom_metadata: metadata },
		});
		return { id: current.id };
	}
	const created = await zoneCustomHostnamesRequest<CustomHostnameRecord>(input, "", {
		method: "POST",
		body: {
			hostname: input.hostname,
			ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } },
			custom_metadata: metadata,
		},
	});
	return { id: created.id };
}

function buildStaticSiteScript(html: string): string {
	const escaped = JSON.stringify(html);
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

type PreparedWorkerDatabase = {
	// Database state after this deployment's migrations; stored for rollback.
	bookmark: string;
	// State to restore to if the Worker upload fails, so the live deployment keeps matching its database.
	rollbackPoint: string;
	changed: boolean;
};

// Restores the database to the target snapshot when requested, then applies migrations.
// If anything fails here, the database is returned to its state before this call.
async function prepareWorkerDatabase(
	credentials: CloudflareCredentials,
	databaseId: string,
	files: { path: string; content: string }[],
	restoreBookmark?: string,
): Promise<PreparedWorkerDatabase> {
	let preRestoreBookmark: string | null = null;
	try {
		if (restoreBookmark) {
			preRestoreBookmark = await getD1Bookmark(credentials, databaseId);
			await restoreD1Bookmark(credentials, databaseId, restoreBookmark);
		}
		const migrations = await applyD1Migrations(credentials, databaseId, files);
		return {
			bookmark: migrations.afterBookmark,
			rollbackPoint: preRestoreBookmark ?? migrations.beforeBookmark,
			changed: restoreBookmark !== undefined || migrations.applied.length > 0,
		};
	} catch (error) {
		if (preRestoreBookmark) {
			await restoreD1Bookmark(credentials, databaseId, preRestoreBookmark).catch(() => {
				throw new D1ProvisioningError(
					`Database restore failed and could not return to its previous state. Restore manually to bookmark ${preRestoreBookmark}.`,
				);
			});
		}
		throw error;
	}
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
		restoreDatabaseBookmark?: string;
		// A rollback passes its target deployment so the stored build is reused instead of rebuilt.
		reuseDeploymentId?: string;
		secretsKey?: string;
		postgresAdminUrl?: string;
		pgFactory?: Parameters<typeof applyPostgresMigrations>[2];
		// Custom-domain deployments (production only) upload to the dispatch namespace and register the hostname.
		customDomain?: string;
		dispatchNamespace?: string;
		saasZoneId?: string;
	},
): Promise<ProjectDeployment> {
	if (!input.accountId || !input.apiToken) {
		throw new DeploymentConfigError(
			"Cloudflare deployment credentials (CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN) are not configured.",
		);
	}
	if (input.customDomain) {
		if (input.environment !== "production") {
			throw new DeploymentConfigError("Custom domains are only available for production deployments.");
		}
		if (!input.saasZoneId) {
			throw new DeploymentConfigError(
				"Custom domains are not configured. Set CLOUDFLARE_SAAS_ZONE_ID to the zone that hosts custom hostnames.",
			);
		}
	}

	const bundle = await exportProjectBundle(db, bucket, input.projectId, input.versionId);
	const resolvedPlan = resolveDeploymentPlan(bundle.files);
	let dependencyLock: DependencyLock | undefined;
	let compiledScript: string | undefined;
	let plan: Exclude<DeploymentPlan, { kind: "source" }>;
	if (resolvedPlan.kind === "source") {
		// A rollback reuses the script the target deployment stored, after checking it against that deployment lock.
		const stored = input.reuseDeploymentId
			? await loadStoredBuild(bucket, input.projectId, input.reuseDeploymentId)
			: undefined;
		if (stored?.script && stored.lock) {
			plan = { kind: "worker", script: stored.script };
			dependencyLock = stored.lock;
		} else {
			const built = await compileProjectSource(bundle.files, {
				moduleCache: r2ModuleCache(bucket),
				previousLock: stored?.lock,
				lookupPackage: cachedMetadataLookup(fetchPackageMetadata, r2MetadataCache(bucket)),
			});
			plan = { kind: "worker", script: built.script };
			dependencyLock = built.lock;
		}
		compiledScript = plan.script;
	} else {
		plan = resolvedPlan;
	}

	const workerName = buildWorkerName(input.projectSlug, input.projectId, input.environment);
	const dispatchNamespace = input.customDomain ? resolveDispatchNamespace(input.dispatchNamespace) : undefined;
	const deploymentId = crypto.randomUUID();
	if (dependencyLock && compiledScript !== undefined) {
		// The lock and the script are stored per deployment, so a rollback can restore this exact build without esm.sh.
		await bucket.put(r2Keys.deploymentLock(input.projectId, deploymentId), JSON.stringify(dependencyLock, null, 2), {
			httpMetadata: { contentType: "application/json" },
		});
		await bucket.put(r2Keys.deploymentScript(input.projectId, deploymentId), compiledScript, {
			httpMetadata: { contentType: "text/javascript; charset=utf-8" },
		});
	}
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
		customDomain: input.customDomain ?? null,
		dispatchNamespace: dispatchNamespace ?? null,
		errorMessage: null,
		deployedBy: input.userId,
		createdAt: now,
		updatedAt: now,
	});

	const credentials: CloudflareCredentials = {
		accountId: input.accountId,
		apiToken: input.apiToken,
	};

	let dbBookmark: string | null = null;
	try {
		let result: { id: string; url: string };
		if (plan.kind === "static") {
			result = await uploadWorkerToCloudflare({
				...credentials,
				workerName,
				workerModuleContent: buildStaticSiteScript(plan.html),
				bindings: [],
				dispatchNamespace,
			});
		} else {
			// Secrets are decrypted before any resource changes, so a missing or wrong key fails cleanly.
			const secretBindings = await loadSecretBindings(db, input.secretsKey, input.projectId);
				// A database is prepared only when the Worker code accesses HYPERDRIVE or env.DB (esbuild may minify parameter `env` to `e`).
				const usesHyperdrive =
					/\.\s*HYPERDRIVE\b/.test(plan.script) ||
					bundle.files.some(
						(f) => (f.path === "src/worker.ts" || f.path.startsWith("src/server/")) && /\bHYPERDRIVE\b/.test(f.content),
					);
				const usesDatabase = !usesHyperdrive && /\benv\.DB\b/.test(plan.script);
				const hyperdriveDb = usesHyperdrive
					? await ensureProjectPostgresDatabase(db, credentials, {
							projectId: input.projectId,
							projectSlug: input.projectSlug,
							environment: input.environment,
							postgresAdminUrl: input.postgresAdminUrl,
							secretsKey: input.secretsKey,
							pgFactory: input.pgFactory,
						})
					: null;
				const database = usesDatabase
					? await ensureProjectDatabase(db, credentials, {
							projectId: input.projectId,
							projectSlug: input.projectSlug,
							environment: input.environment,
						})
					: null;
				const bindings: WorkerBinding[] = [];
				if (hyperdriveDb) {
					bindings.push({ type: "hyperdrive", name: "HYPERDRIVE", id: hyperdriveDb.hyperdriveId });
				} else if (database) {
					bindings.push({ type: "d1", name: "DB", id: database.databaseId });
				}
				if (/\benv\.STORAGE\b/.test(plan.script)) {
					const bucketName = await ensureProjectBucket(db, credentials, {
						projectId: input.projectId,
						projectSlug: input.projectSlug,
						environment: input.environment,
					});
					bindings.push({ type: "r2_bucket", name: "STORAGE", bucket_name: bucketName });
				}
				bindings.push(...secretBindings);
				if (hyperdriveDb) {
					await applyPostgresMigrations(hyperdriveDb.originUrl, bundle.files, input.pgFactory);
				}
				const prepared = database
					? await prepareWorkerDatabase(credentials, database.databaseId, bundle.files, input.restoreDatabaseBookmark)
					: null;
				try {
					result = await uploadWorkerToCloudflare({
						...credentials,
						workerName,
						workerModuleContent: plan.script,
						bindings,
						dispatchNamespace,
					});
				} catch (uploadError) {
					if (database && prepared?.changed) {
						await restoreD1Bookmark(credentials, database.databaseId, prepared.rollbackPoint).catch(
							() => {
								throw new DeploymentFailedError(
									`Worker upload failed and the database could not be restored. Restore manually to bookmark ${prepared.rollbackPoint}.`,
								);
							},
						);
					}
					throw uploadError;
				}
				dbBookmark = prepared?.bookmark ?? null;
		}

		if (input.customDomain && dispatchNamespace && input.saasZoneId) {
			await attachCustomHostname({
				apiToken: input.apiToken,
				zoneId: input.saasZoneId,
				hostname: input.customDomain,
				workerName,
				dispatchNamespace,
			});
			result = { id: result.id, url: `https://${input.customDomain}` };
		}

		const updatedAt = new Date();
		await db
			.update(projectDeployment)
			.set({
				status: "live",
				url: result.url,
				cfDeploymentId: result.id,
				dbBookmark,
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
		if (error instanceof D1ProvisioningError || error instanceof PostgresProvisioningError) {
			throw new DeploymentFailedError(message);
		}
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
		restoreDatabase?: boolean;
		secretsKey?: string;
		postgresAdminUrl?: string;
		dispatchNamespace?: string;
		saasZoneId?: string;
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
	if (input.restoreDatabase && !target.dbBookmark) {
		throw new DeploymentConfigError(
			"This deployment has no database snapshot. Roll back without restoring the database.",
		);
	}

	return deployProjectVersion(db, bucket, {
		accountId: input.accountId,
		apiToken: input.apiToken,
		projectId: input.projectId,
		projectSlug: input.projectSlug,
		userId: input.userId,
		environment: target.environment,
		versionId: target.versionId,
		reuseDeploymentId: target.id,
		restoreDatabaseBookmark: input.restoreDatabase ? (target.dbBookmark ?? undefined) : undefined,
		secretsKey: input.secretsKey,
		postgresAdminUrl: input.postgresAdminUrl,
		// A custom-domain target keeps its hostname, so rollback returns the domain to the same version.
		customDomain: target.customDomain ?? undefined,
		dispatchNamespace: input.dispatchNamespace,
		saasZoneId: input.saasZoneId,
	});
}
