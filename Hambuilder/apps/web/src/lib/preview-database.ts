// Preview database operations. Every preview table, row, SQL run, migration and backup is served from the
// browser's own database (see local-db/). The server is only asked to plan and write answers for questions.
import type { DatabaseBackup, ProjectDatabase, ProjectDatabaseTable } from "@hambuilder/shared-types";
import { prepareMigrations, applyPreparedMigrations, listTables, readRow, readTable, insertRow, updateRow, deleteRow, runSql, runReadOnlySelect } from "./local-db/operations";
import { localDatabase } from "./local-db/engine";
import { LocalApiError } from "./local-db/errors";
import { listKeys, readValue, writeValue, deleteValue } from "./local-db/store";
import {
	deleteVirtualFile,
	deleteVirtualSecret,
	listVirtualFiles,
	listVirtualSecrets,
	readVirtualFile,
	saveVirtualFile,
	saveVirtualSecret,
	virtualUploadError,
} from "./local-db/cloud";
import type { TableRowsOptions } from "@hambuilder/sql-tools";

const BACKUP_LIMIT = 20;
const LOCAL_BACKUP_PREFIX = "local:";

type LocalBackupRecord = { createdAt: string; bytes: Uint8Array };

export async function summarizePreviewDatabase(projectId: string): Promise<ProjectDatabase> {
	const database = await localDatabase(projectId);
	const tables = await database.run((db) => listTables(db));
	return {
		provisioned: tables.length > 0,
		databaseName: tables.length > 0 ? "Browser database" : null,
		tables,
	};
}

// Applies the project's migrations to the browser database. Throws, and leaves the database unchanged, when a
// migration fails.
export async function syncPreviewMigrations(projectId: string, files: { path: string; content: string }[]): Promise<string[]> {
	const migrations = await prepareMigrations(files);
	const database = await localDatabase(projectId);
	return database.run((db) => applyPreparedMigrations(db, migrations), { write: true });
}

export async function readPreviewTable(projectId: string, tableName: string, options: TableRowsOptions): Promise<ProjectDatabaseTable> {
	const database = await localDatabase(projectId);
	return database.run((db) => readTable(db, tableName, options));
}

export async function readPreviewRow(projectId: string, tableName: string, rowKey: string) {
	const database = await localDatabase(projectId);
	const row = await database.run((db) => readRow(db, tableName, rowKey));
	if (!row) throw new LocalApiError(404, "Row not found.");
	return row;
}

export async function insertPreviewRow(projectId: string, tableName: string, values: Record<string, unknown>) {
	const database = await localDatabase(projectId);
	const row = await database.run((db) => insertRow(db, tableName, values), { write: true });
	if (!row) throw new LocalApiError(404, `Table ${tableName} was not found.`);
	return row;
}

export async function updatePreviewRow(projectId: string, tableName: string, rowKey: string, values: Record<string, unknown>) {
	const database = await localDatabase(projectId);
	const row = await database.run((db) => updateRow(db, tableName, rowKey, values), { write: true });
	if (!row) throw new LocalApiError(404, "Row not found.");
	return row;
}

export async function deletePreviewRow(projectId: string, tableName: string, rowKey: string) {
	const database = await localDatabase(projectId);
	const row = await database.run((db) => deleteRow(db, tableName, rowKey), { write: true });
	if (!row) throw new LocalApiError(404, "Row not found.");
	return row;
}

export async function runPreviewSql(projectId: string, sql: string) {
	const database = await localDatabase(projectId);
	return database.run((db) => runSql(db, sql), { write: true });
}

// Column names for the first tables, sent to the server so it can plan a question.
export async function previewSchemaForQuestions(projectId: string) {
	const database = await localDatabase(projectId);
	return database.run((db) =>
		listTables(db)
			.slice(0, 20)
			.map((table) => ({
				name: table.name,
				rowCount: table.rowCount,
				columns: readTable(db, table.name, { limit: 1 }).columns,
			})),
	);
}

export async function runPreviewQuestion(projectId: string, sql: string) {
	const database = await localDatabase(projectId);
	return database.run((db) => runReadOnlySelect(db, sql));
}

// Virtual cloud: secrets and files kept in this browser for the preview.
export async function listPreviewSecrets(projectId: string) {
	return listVirtualSecrets(projectId);
}

export async function savePreviewSecret(projectId: string, name: string, value: string) {
	return saveVirtualSecret(projectId, name, value);
}

export async function deletePreviewSecret(projectId: string, name: string) {
	return deleteVirtualSecret(projectId, name);
}

export async function listPreviewFiles(projectId: string) {
	return listVirtualFiles(projectId);
}

export async function uploadPreviewFile(projectId: string, file: File) {
	const rejected = virtualUploadError(file.size, file.type);
	if (rejected) throw new LocalApiError(rejected.status, rejected.message);
	const bytes = new Uint8Array(await file.arrayBuffer());
	const name = file.name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 200) || "file";
	return saveVirtualFile(projectId, { name, mimeType: file.type, bytes });
}

export async function downloadPreviewFile(projectId: string, id: string): Promise<{ name: string; blob: Blob }> {
	const file = await readVirtualFile(projectId, id);
	if (!file) throw new LocalApiError(404, "That file no longer exists in this browser.");
	return { name: file.name, blob: new Blob([file.bytes as BlobPart], { type: file.mime_type }) };
}

export async function deletePreviewFile(projectId: string, id: string) {
	if (!(await deleteVirtualFile(projectId, id))) throw new LocalApiError(404, "That file no longer exists in this browser.");
}

export async function listPreviewBackups(projectId: string): Promise<DatabaseBackup[]> {
	const keys = await listKeys("backups", `${projectId}/`);
	const records = await Promise.all(
		keys.map(async (key) => ({ key, record: await readValue<LocalBackupRecord>("backups", key) })),
	);
	return records
		.filter((item): item is { key: string; record: LocalBackupRecord } => Boolean(item.record))
		.map(({ key, record }) => ({
			key: `${LOCAL_BACKUP_PREFIX}${key}`,
			environment: "preview" as const,
			bytes: record.bytes.byteLength,
			createdAt: record.createdAt,
		}))
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function createPreviewBackup(projectId: string): Promise<DatabaseBackup> {
	const database = await localDatabase(projectId);
	const bytes = await database.snapshot();
	const createdAt = new Date().toISOString();
	const storageKey = `${projectId}/${createdAt}-${crypto.randomUUID().slice(0, 8)}`;
	await writeValue("backups", storageKey, { createdAt, bytes } satisfies LocalBackupRecord);

	// Keep only the newest backups for this project.
	const keys = (await listKeys("backups", `${projectId}/`)).sort();
	for (const old of keys.slice(0, Math.max(keys.length - BACKUP_LIMIT, 0))) await deleteValue("backups", old);

	return { key: `${LOCAL_BACKUP_PREFIX}${storageKey}`, environment: "preview", bytes: bytes.byteLength, createdAt };
}

export function isPreviewBackupKey(projectId: string, backupKey: string): boolean {
	return backupKey.startsWith(`${LOCAL_BACKUP_PREFIX}${projectId}/`);
}

export async function restorePreviewBackup(projectId: string, backupKey: string): Promise<void> {
	const storageKey = backupKey.slice(LOCAL_BACKUP_PREFIX.length);
	const record = await readValue<LocalBackupRecord>("backups", storageKey);
	if (!record) throw new LocalApiError(404, "That backup no longer exists in this browser.");
	const database = await localDatabase(projectId);
	await database.replace(record.bytes);
}

