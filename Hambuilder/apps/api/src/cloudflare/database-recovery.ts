import type { DatabaseBackup } from "@hambuilder/shared-types";
import { and, eq } from "drizzle-orm";
import { projectResource } from "../db/schema";
import { r2Keys } from "../storage/r2";
import {
	type CloudflareCredentials,
	type DeploymentEnvironment,
	exportD1Database,
	getD1Bookmark,
	restoreD1Bookmark,
} from "./d1";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export class DatabaseRecoveryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DatabaseRecoveryError";
	}
}

function backupPrefix(orgId: string, projectId: string) {
	return `tenants/${orgId}/projects/${projectId}/backups/`;
}

async function findProjectDatabaseId(
	db: Database,
	projectId: string,
	environment: DeploymentEnvironment,
): Promise<string> {
	const [row] = await db
		.select({ externalId: projectResource.externalId })
		.from(projectResource)
		.where(
			and(
				eq(projectResource.projectId, projectId),
				eq(projectResource.environment, environment),
				eq(projectResource.resourceType, "d1"),
			),
		)
		.limit(1);
	if (!row?.externalId) {
		throw new DatabaseRecoveryError(
			`No ${environment} database exists for this project yet. Deploy a worker first.`,
		);
	}
	return row.externalId;
}

// Stores a SQL export of the project database in the private backups prefix. The Time Travel
// bookmark taken at export start is kept in R2 metadata so the same state can be restored later.
export async function createDatabaseBackup(
	db: Database,
	bucket: R2Bucket,
	credentials: CloudflareCredentials,
	input: { orgId: string; projectId: string; environment: DeploymentEnvironment },
): Promise<DatabaseBackup> {
	const databaseId = await findProjectDatabaseId(db, input.projectId, input.environment);
	const { sql, bookmark } = await exportD1Database(credentials, databaseId);

	const createdAt = new Date();
	const timestamp = createdAt.toISOString().replace(/[:.]/g, "-");
	const key = r2Keys.backup(input.orgId, input.projectId, input.environment, timestamp);
	await bucket.put(key, sql, {
		httpMetadata: { contentType: "application/sql; charset=utf-8" },
		customMetadata: {
			orgId: input.orgId,
			projectId: input.projectId,
			environment: input.environment,
			bookmark,
			createdAt: createdAt.toISOString(),
		},
	});

	return {
		key,
		environment: input.environment,
		bytes: new TextEncoder().encode(sql).byteLength,
		createdAt: createdAt.toISOString(),
	};
}

export async function listDatabaseBackups(
	bucket: R2Bucket,
	input: { orgId: string; projectId: string },
): Promise<DatabaseBackup[]> {
	const listing = await bucket.list({ prefix: backupPrefix(input.orgId, input.projectId) });
	return listing.objects
		.filter((object) => object.key.endsWith(".sql"))
		.map((object): DatabaseBackup => ({
			key: object.key,
			environment: object.key.split("/").at(-2) === "production" ? "production" : "preview",
			bytes: object.size,
			createdAt: object.uploaded.toISOString(),
		}))
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Restores only the database. Source code and deployments are unaffected. The current state is
// bookmarked first and returned, so the restore itself can be undone.
export async function restoreDatabaseFromBackup(
	db: Database,
	bucket: R2Bucket,
	credentials: CloudflareCredentials,
	input: { orgId: string; projectId: string; backupKey: string },
): Promise<{ environment: DeploymentEnvironment; restoredBookmark: string; previousBookmark: string }> {
	if (!input.backupKey.startsWith(backupPrefix(input.orgId, input.projectId))) {
		throw new DatabaseRecoveryError("Backup not found.");
	}
	const object = await bucket.head(input.backupKey);
	const metadata = object?.customMetadata;
	if (!metadata || metadata.projectId !== input.projectId || metadata.orgId !== input.orgId || !metadata.bookmark) {
		throw new DatabaseRecoveryError("Backup not found.");
	}
	const environment = metadata.environment === "production" ? "production" : "preview";
	const databaseId = await findProjectDatabaseId(db, input.projectId, environment);

	const previousBookmark = await getD1Bookmark(credentials, databaseId);
	await restoreD1Bookmark(credentials, databaseId, metadata.bookmark);
	return { environment, restoredBookmark: metadata.bookmark, previousBookmark };
}
