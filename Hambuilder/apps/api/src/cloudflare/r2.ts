import { and, eq } from "drizzle-orm";
import { projectResource } from "../db/schema";
import { type CloudflareCredentials, cloudflareRequest, type DeploymentEnvironment } from "./d1";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

// R2 bucket names are lowercase, 3 to 63 characters.
export function buildR2BucketName(projectSlug: string, projectId: string, environment: DeploymentEnvironment) {
	const slug = projectSlug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "project";
	const suffix = projectId.replace(/-/g, "").slice(0, 8);
	const env = environment === "production" ? "" : "-preview";
	return `hb-${slug}-${suffix}${env}-files`.slice(0, 63).replace(/-+$/g, "");
}

export async function findProjectBucket(
	db: Database,
	input: { projectId: string; environment: DeploymentEnvironment },
): Promise<string | null> {
	const [existing] = await db
		.select({ resourceName: projectResource.resourceName })
		.from(projectResource)
		.where(
			and(
				eq(projectResource.projectId, input.projectId),
				eq(projectResource.environment, input.environment),
				eq(projectResource.resourceType, "r2"),
			),
		)
		.limit(1);
	return existing?.resourceName ?? null;
}

// Returns the project's R2 bucket for an environment, creating it on first use.
export async function ensureProjectBucket(
	db: Database,
	credentials: CloudflareCredentials,
	input: { projectId: string; projectSlug: string; environment: DeploymentEnvironment },
): Promise<string> {
	const existing = await findProjectBucket(db, input);
	if (existing) return existing;

	const name = buildR2BucketName(input.projectSlug, input.projectId, input.environment);
	try {
		await cloudflareRequest<unknown>(credentials, "/r2/buckets", { name });
	} catch (error) {
		// A bucket left behind by an earlier attempt is reused rather than failing the deploy.
		if (!(error instanceof Error) || !/already exists|already own/i.test(error.message)) throw error;
	}

	await db.insert(projectResource).values({
		id: crypto.randomUUID(),
		projectId: input.projectId,
		environment: input.environment,
		resourceType: "r2",
		resourceName: name,
		externalId: name,
		configJson: null,
		createdAt: new Date(),
	});
	return name;
}
