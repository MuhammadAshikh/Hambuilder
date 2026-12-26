import {
	type BuildRecord,
	type CheckpointType,
	buildRecordSchema,
	isSourceFilePath,
	type ProjectFileMeta,
	type ProjectVersion,
} from "@hambuilder/shared-types";
import { assertSafeProjectFilePath, sha256Hex } from "@hambuilder/virtual-fs";
import { and, desc, eq, sql } from "drizzle-orm";
import {
	assertGenerationLockActive,
	GenerationCancelledError,
	getGenerationRun,
	StaleGenerationExecutionError,
} from "../ai/checkpoint-store";
import { MAX_FILES_PER_PROJECT } from "../ai/limits";
import { projectFile, projectHead, projectVersion } from "../db/schema";
import {
	MAX_PROJECT_STORAGE_BYTES,
	StorageQuotaExceededError,
	putDeduplicatedBlob,
	r2Keys,
} from "../storage/r2";
import { STARTER_TEMPLATES, type StarterTemplateId } from "../templates/registry";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;
const BLOB_UPLOAD_CONCURRENCY = 8;
// Rows per multi-row insert: 10 rows x 8 bound values stays under D1's 100-parameter limit.
const PROJECT_FILE_INSERT_ROWS = 10;

export function chunkRows<T>(rows: T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
	return chunks;
}

// The head moved since the caller read it (another tab or a parallel save). The caller should reload and retry.
export class RevisionConflictError extends Error {
	constructor(message = "The project changed in another session. Reload it, then save again.") {
		super(message);
		this.name = "RevisionConflictError";
	}
}

// True when a D1 write failed on a unique index (drizzle wraps the driver error, so the cause chain is checked).
export function isUniqueViolation(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current; depth++) {
		if (current instanceof Error && /UNIQUE constraint failed/i.test(current.message)) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

// Removes a version that lost a race, with its file rows, so it never appears in history.
async function discardVersion(db: Database, projectId: string, versionId: string): Promise<void> {
	await db.delete(projectFile).where(and(eq(projectFile.projectId, projectId), eq(projectFile.versionId, versionId)));
	await db.delete(projectVersion).where(and(eq(projectVersion.projectId, projectId), eq(projectVersion.id, versionId)));
}

// Text of a revision's source and manifest files, for checks that need the whole project (such as dependency sync).
// Binary assets are not read.
export async function readRevisionSourceFiles(
	db: Database,
	bucket: R2Bucket,
	projectId: string,
	versionId: string | null,
): Promise<Map<string, string>> {
	const texts = new Map<string, string>();
	if (!versionId) return texts;
	const rows = await db
		.select()
		.from(projectFile)
		.where(and(eq(projectFile.projectId, projectId), eq(projectFile.versionId, versionId)));
	const wanted = rows.filter((row) => isSourceFilePath(row.path) || row.path === "package.json");
	await Promise.all(
		wanted.map(async (row) => {
			const object = await bucket.get(row.blobR2Key);
			if (object) texts.set(row.path, await object.text());
		}),
	);
	return texts;
}

export class VersionNotFoundError extends Error {
	constructor(message = "Version not found.") {
		super(message);
		this.name = "VersionNotFoundError";
	}
}

function parseBuildRecord(json: string | null): BuildRecord | null {
	if (!json) return null;
	try {
		const parsed = buildRecordSchema.safeParse(JSON.parse(json));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function toVersionDto(row: typeof projectVersion.$inferSelect): ProjectVersion {
	return {
		id: row.id,
		projectId: row.projectId,
		parentVersionId: row.parentVersionId,
		revisionNumber: row.revisionNumber,
		checkpointType: row.checkpointType,
		message: row.message,
		manifestHash: row.manifestHash,
		build: parseBuildRecord(row.buildJson),
		fileCount: row.fileCount,
		totalBytes: row.totalBytes,
		createdAt: row.createdAt.toISOString(),
	};
}

export async function getCurrentHead(db: Database, projectId: string) {
	const [head] = await db
		.select()
		.from(projectHead)
		.where(eq(projectHead.projectId, projectId))
		.limit(1);
	return head ?? null;
}

export async function listVersions(db: Database, projectId: string): Promise<ProjectVersion[]> {
	const rows = await db
		.select()
		.from(projectVersion)
		.where(eq(projectVersion.projectId, projectId))
		.orderBy(desc(projectVersion.revisionNumber));
	return rows.map(toVersionDto);
}

export async function getVersionFiles(
	db: Database,
	projectId: string,
	versionId: string,
): Promise<ProjectFileMeta[]> {
	const rows = await db
		.select()
		.from(projectFile)
		.where(and(eq(projectFile.projectId, projectId), eq(projectFile.versionId, versionId)));

	return rows
		.map((r) => ({
			path: r.path,
			sha256: r.sha256,
			sizeBytes: r.sizeBytes,
		}))
		.sort((a, b) => a.path.localeCompare(b.path));
}

export async function getFileContent(
	db: Database,
	bucket: R2Bucket,
	projectId: string,
	versionId: string,
	rawPath: string,
): Promise<{ path: string; sha256: string; sizeBytes: number; content: string }> {
	const safePath = assertSafeProjectFilePath(rawPath);
	const [file] = await db
		.select()
		.from(projectFile)
		.where(
			and(
				eq(projectFile.projectId, projectId),
				eq(projectFile.versionId, versionId),
				eq(projectFile.path, safePath),
			),
		)
		.limit(1);

	if (!file) {
		throw new VersionNotFoundError(`File "${safePath}" not found in version.`);
	}

	const object = await bucket.get(file.blobR2Key);
	if (!object) {
		throw new VersionNotFoundError(`Blob missing for "${safePath}".`);
	}

	return {
		path: file.path,
		sha256: file.sha256,
		sizeBytes: file.sizeBytes,
		content: await object.text(),
	};
}

export async function commitRevision(
	db: Database,
	bucket: R2Bucket,
	input: {
		orgId: string;
		projectId: string;
		userId: string;
		checkpointType: CheckpointType;
		message: string;
		upsertFiles: { path: string; content: string }[];
		build?: BuildRecord | null;
		deletePaths: string[];
		// The version the caller built this revision on. The commit fails with RevisionConflictError if the project
		// has moved on since. Omit it to commit on top of whatever the head is.
		expectedVersionId?: string | null;
		// When provided, binds version publication atomically to an active generation lock and run state.
		generationLock?: { runId: string; fencingToken: number };
	},
): Promise<{ version: ProjectVersion; deduplicatedCount: number }> {
	if (input.generationLock) {
		await assertGenerationLockActive(db, {
			projectId: input.projectId,
			runId: input.generationLock.runId,
			fencingToken: input.generationLock.fencingToken,
		});
	}
	const head = await getCurrentHead(db, input.projectId);
	const [latestRev] = await db
		.select({ revisionNumber: projectVersion.revisionNumber })
		.from(projectVersion)
		.where(eq(projectVersion.projectId, input.projectId))
		.orderBy(desc(projectVersion.revisionNumber))
		.limit(1);

	const nextRevision = (latestRev?.revisionNumber ?? 0) + 1;
	const parentVersionId = head?.currentVersionId ?? null;
	if (input.expectedVersionId !== undefined && input.expectedVersionId !== parentVersionId) {
		throw new RevisionConflictError();
	}

	const fileMap = new Map<
		string,
		{ path: string; sha256: string; sizeBytes: number; blobR2Key: string }
	>();

	if (parentVersionId) {
		const parentFiles = await db
			.select()
			.from(projectFile)
			.where(
				and(
					eq(projectFile.projectId, input.projectId),
					eq(projectFile.versionId, parentVersionId),
				),
			);
		for (const f of parentFiles) {
			fileMap.set(f.path, {
				path: f.path,
				sha256: f.sha256,
				sizeBytes: f.sizeBytes,
				blobR2Key: f.blobR2Key,
			});
		}
	}

	for (const del of input.deletePaths) {
		const safePath = assertSafeProjectFilePath(del);
		fileMap.delete(safePath);
	}

	let deduplicatedCount = 0;
	for (let offset = 0; offset < input.upsertFiles.length; offset += BLOB_UPLOAD_CONCURRENCY) {
		const batch = input.upsertFiles.slice(offset, offset + BLOB_UPLOAD_CONCURRENCY);
		const storedFiles = await Promise.all(
			batch.map(async (file) => {
				const safePath = assertSafeProjectFilePath(file.path);
				const sha256 = await sha256Hex(file.content);
				const stored = await putDeduplicatedBlob(
					bucket,
					input.orgId,
					input.projectId,
					sha256,
					file.content,
				);
				return { safePath, sha256, stored };
			}),
		);
		for (const { safePath, sha256, stored } of storedFiles) {
			if (stored.deduplicated) deduplicatedCount++;
			fileMap.set(safePath, {
				path: safePath,
				sha256,
				sizeBytes: stored.sizeBytes,
				blobR2Key: stored.key,
			});
		}
	}

	const entries = Array.from(fileMap.values()).sort((a, b) => a.path.localeCompare(b.path));
	if (entries.length > MAX_FILES_PER_PROJECT) {
		throw new StorageQuotaExceededError(
			`Project would reach ${entries.length} files, exceeding the ${MAX_FILES_PER_PROJECT}-file project limit.`,
		);
	}
	const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
	if (totalBytes > MAX_PROJECT_STORAGE_BYTES) {
		throw new StorageQuotaExceededError(
			`Project snapshot exceeds ${MAX_PROJECT_STORAGE_BYTES} byte limit.`,
		);
	}

	const versionId = crypto.randomUUID();
	const now = new Date();
	const manifestPayload = JSON.stringify({
		versionId,
		projectId: input.projectId,
		parentVersionId,
		revisionNumber: nextRevision,
		checkpointType: input.checkpointType,
		message: input.message,
		files: entries.map(({ path, sha256, sizeBytes }) => ({ path, sha256, sizeBytes })),
		createdAt: now.toISOString(),
	});
	const manifestHash = await sha256Hex(manifestPayload);
	const manifestR2Key = r2Keys.versionManifest(input.orgId, input.projectId, versionId);

	await bucket.put(manifestR2Key, manifestPayload, {
		httpMetadata: { contentType: "application/json; charset=utf-8" },
		customMetadata: { orgId: input.orgId, projectId: input.projectId, versionId, manifestHash },
	});

	// Two saves from the same base both pick the next revision number; the unique index lets only one of them in.
	try {
		await db.insert(projectVersion).values({
			id: versionId,
			projectId: input.projectId,
			parentVersionId,
			revisionNumber: nextRevision,
			checkpointType: input.checkpointType,
			message: input.message,
			manifestHash,
			manifestR2Key,
			fileCount: entries.length,
			totalBytes,
			buildJson: input.build ? JSON.stringify(input.build) : null,
			createdBy: input.userId,
			createdAt: now,
		});
	} catch (error) {
		if (isUniqueViolation(error)) throw new RevisionConflictError();
		throw error;
	}

	if (entries.length > 0) {
		// D1 allows 100 bound parameters per statement and each file row binds 8, so insert in chunks.
		for (const chunk of chunkRows(entries, PROJECT_FILE_INSERT_ROWS)) {
			await db.insert(projectFile).values(
				chunk.map((entry) => ({
					id: crypto.randomUUID(),
					projectId: input.projectId,
					versionId,
					path: entry.path,
					sha256: entry.sha256,
					sizeBytes: entry.sizeBytes,
					blobR2Key: entry.blobR2Key,
					createdAt: now,
				})),
			);
		}
	}

		// The head moves only if nobody else moved it AND (when generation-scoped) the run is still running and
		// holds the valid fencing lock. All updates commit or reject together atomically inside D1.
		let advanced = true;
		const lockNowMs = Date.now();
		try {
			if (input.generationLock) {
				const { runId, fencingToken } = input.generationLock;
				const client = db.$client;
				const headStmt = head
					? client
							.prepare(
								`UPDATE project_head
								SET current_version_id = ?, undo_version_id = ?, redo_version_id = NULL, updated_at = ?
								WHERE project_id = ?
									AND current_version_id = ?
									AND EXISTS (
										SELECT 1 FROM project_generation_lock l
										JOIN generation_run r ON r.id = l.run_id
										WHERE l.project_id = project_head.project_id
											AND l.run_id = ?
											AND l.fencing_token = ?
											AND l.locked_until > ?
											AND r.status = 'running'
									)
								RETURNING project_id`,
							)
							.bind(
								versionId,
								head.currentVersionId,
								lockNowMs,
								input.projectId,
								head.currentVersionId ?? "",
								runId,
								fencingToken,
								lockNowMs,
							)
					: client
							.prepare(
								`INSERT INTO project_head (project_id, current_version_id, undo_version_id, redo_version_id, updated_at)
								SELECT ?, ?, NULL, NULL, ?
								WHERE NOT EXISTS (SELECT 1 FROM project_head WHERE project_id = ?)
									AND EXISTS (
										SELECT 1 FROM project_generation_lock l
										JOIN generation_run r ON r.id = l.run_id
										WHERE l.project_id = ?
											AND l.run_id = ?
											AND l.fencing_token = ?
											AND l.locked_until > ?
											AND r.status = 'running'
									)
								RETURNING project_id`,
							)
							.bind(
								input.projectId,
								versionId,
								lockNowMs,
								input.projectId,
								input.projectId,
								runId,
								fencingToken,
								lockNowMs,
							);

				const completeRunStmt = client
					.prepare(
						`UPDATE generation_run
						SET status = 'completed',
							current_stage = 'completed',
							result_version_id = ?,
							reserved_input_tokens = 0,
							reserved_output_tokens = 0,
							reserved_retries = 0,
							updated_at = ?
						WHERE id = ?
							AND project_id = ?
							AND EXISTS (
								SELECT 1 FROM project_head h
								WHERE h.project_id = ? AND h.current_version_id = ?
							)`,
					)
					.bind(versionId, lockNowMs, runId, input.projectId, input.projectId, versionId);

				const releaseLockStmt = client
					.prepare(
						`UPDATE project_generation_lock
						SET locked_until = 0, fencing_token = fencing_token + 1, updated_at = ?
						WHERE project_id = ?
							AND run_id = ?
							AND EXISTS (
								SELECT 1 FROM project_head h
								WHERE h.project_id = ? AND h.current_version_id = ?
							)`,
					)
					.bind(lockNowMs, input.projectId, runId, input.projectId, versionId);

				const [headResult] = await client.batch<{ project_id: string }>([
					headStmt,
					completeRunStmt,
					releaseLockStmt,
				]);
				advanced = Array.isArray(headResult?.results) && headResult.results.length === 1;
			} else if (head) {
				const moved = await db
					.update(projectHead)
					.set({
						currentVersionId: versionId,
						undoVersionId: head.currentVersionId,
						redoVersionId: null,
						updatedAt: now,
					})
					.where(
						and(
							eq(projectHead.projectId, input.projectId),
							eq(projectHead.currentVersionId, head.currentVersionId ?? ""),
						),
					)
					.returning({ projectId: projectHead.projectId });
				advanced = moved.length === 1;
			} else {
				await db.insert(projectHead).values({
					projectId: input.projectId,
					currentVersionId: versionId,
					undoVersionId: null,
					redoVersionId: null,
					updatedAt: now,
				});
			}
		} catch (error) {
			if (!isUniqueViolation(error)) throw error;
			advanced = false;
		}
		if (!advanced) {
			await discardVersion(db, input.projectId, versionId);
			if (input.generationLock) {
				const currentHead = await getCurrentHead(db, input.projectId);
				if ((currentHead?.currentVersionId ?? null) !== parentVersionId) {
					throw new RevisionConflictError();
				}
				const run = await getGenerationRun(db, input.projectId, input.generationLock.runId);
				if (run?.status === "cancelled") {
					throw new GenerationCancelledError();
				}
				throw new StaleGenerationExecutionError();
			}
			throw new RevisionConflictError();
		}

	return {
		version: {
			id: versionId,
			projectId: input.projectId,
			parentVersionId,
			revisionNumber: nextRevision,
			checkpointType: input.checkpointType,
			message: input.message,
			manifestHash,
			fileCount: entries.length,
			totalBytes,
			createdAt: now.toISOString(),
		},
		deduplicatedCount,
	};
}

export async function initProjectFromTemplate(
	db: Database,
	bucket: R2Bucket,
	input: {
		orgId: string;
		projectId: string;
		userId: string;
		templateId: StarterTemplateId;
	},
) {
	const template = STARTER_TEMPLATES[input.templateId];
	return commitRevision(db, bucket, {
		orgId: input.orgId,
		projectId: input.projectId,
		userId: input.userId,
		checkpointType: "init",
		message: `Initialize from ${template.name} (${template.version})`,
		upsertFiles: template.files,
		deletePaths: [],
	});
}

export async function restoreVersion(
	db: Database,
	bucket: R2Bucket,
	input: {
		orgId: string;
		projectId: string;
		userId: string;
		targetVersionId: string;
	},
): Promise<ProjectVersion> {
	const [target] = await db
		.select()
		.from(projectVersion)
		.where(
			and(
				eq(projectVersion.id, input.targetVersionId),
				eq(projectVersion.projectId, input.projectId),
			),
		)
		.limit(1);

	if (!target) {
		throw new VersionNotFoundError("Target version not found.");
	}

	const targetFiles = await db
		.select()
		.from(projectFile)
		.where(
			and(
				eq(projectFile.projectId, input.projectId),
				eq(projectFile.versionId, input.targetVersionId),
			),
		);

	const head = await getCurrentHead(db, input.projectId);
	const currentFiles = head
		? await db
				.select({ path: projectFile.path })
				.from(projectFile)
				.where(
					and(
						eq(projectFile.projectId, input.projectId),
						eq(projectFile.versionId, head.currentVersionId),
					),
				)
		: [];

	const targetPaths = new Set(targetFiles.map((f) => f.path));
	const deletePaths = currentFiles.filter((f) => !targetPaths.has(f.path)).map((f) => f.path);

	const upsertFiles: { path: string; content: string }[] = [];
	for (const tf of targetFiles) {
		const obj = await bucket.get(tf.blobR2Key);
		if (!obj) {
			throw new VersionNotFoundError(`Missing blob for "${tf.path}" during restore.`);
		}
		upsertFiles.push({ path: tf.path, content: await obj.text() });
	}

	const { version } = await commitRevision(db, bucket, {
		orgId: input.orgId,
		projectId: input.projectId,
		userId: input.userId,
		checkpointType: "restore",
		message: `Restore revision #${target.revisionNumber}`,
		upsertFiles,
		deletePaths,
	});

	return version;
}

export async function diffVersions(
	db: Database,
	projectId: string,
	fromVersionId: string,
	toVersionId: string,
) {
	const [fromFiles, toFiles] = await Promise.all([
		getVersionFiles(db, projectId, fromVersionId),
		getVersionFiles(db, projectId, toVersionId),
	]);

	const fromMap = new Map(fromFiles.map((f) => [f.path, f.sha256]));
	const toMap = new Map(toFiles.map((f) => [f.path, f.sha256]));

	const added: string[] = [];
	const modified: string[] = [];
	const deleted: string[] = [];

	for (const [path, hash] of toMap) {
		const prevHash = fromMap.get(path);
		if (!prevHash) {
			added.push(path);
		} else if (prevHash !== hash) {
			modified.push(path);
		}
	}

	for (const path of fromMap.keys()) {
		if (!toMap.has(path)) {
			deleted.push(path);
		}
	}

	return { fromVersionId, toVersionId, added, modified, deleted };
}

export async function exportProjectBundle(
	db: Database,
	bucket: R2Bucket,
	projectId: string,
	versionId?: string,
) {
	const head = await getCurrentHead(db, projectId);
	const resolvedVersionId = versionId ?? head?.currentVersionId;
	if (!resolvedVersionId) {
		throw new VersionNotFoundError("Project has no versions yet.");
	}

	const rows = await db
		.select()
		.from(projectFile)
		.where(
			and(
				eq(projectFile.projectId, projectId),
				eq(projectFile.versionId, resolvedVersionId),
			),
		);

	const files: { path: string; sha256: string; content: string }[] = [];
	for (const row of rows.sort((a, b) => a.path.localeCompare(b.path))) {
		const obj = await bucket.get(row.blobR2Key);
		if (obj) {
			files.push({ path: row.path, sha256: row.sha256, content: await obj.text() });
		}
	}

	return { versionId: resolvedVersionId, files };
}
