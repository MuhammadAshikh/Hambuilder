// Preview database operations. Every preview table, row, SQL run, migration and backup is served from the
// browser's own database (see local-db/). The server is only asked to plan and write answers for questions.
import type { DatabaseBackup, ProjectDatabase, ProjectDatabaseTable } from "@hambuilder/shared-types";
import { splitSqlStatements, toSqlValue, type TableRowsOptions } from "@hambuilder/sql-tools";
import {
	prepareMigrations,
	applyPreparedMigrations,
	listTables,
	queryRows,
	readRow,
	readTable,
	insertRow,
	updateRow,
	deleteRow,
	runSql,
	runReadOnlySelect,
} from "./local-db/operations";
import { localDatabase } from "./local-db/engine";
import { LocalApiError } from "./local-db/errors";
import { listKeys, readValue, writeValue, deleteValue } from "./local-db/store";
import {
	deleteVirtualFile,
	deleteVirtualSecret,
	listVirtualFiles,
	listVirtualSecrets,
	readVirtualFile,
	readVirtualSecretsMap,
	saveVirtualFile,
	saveVirtualSecret,
	virtualUploadError,
} from "./local-db/cloud";
import type { Database } from "sql.js";
import { pgDatabase } from "./local-pg/engine";
import {
	applyPgPreparedMigrations,
	deletePgRow,
	insertPgRow,
	listPgTables,
	pgQueryRows,
	readPgRow,
	readPgTable,
	runPgReadOnlySelect,
	runPgSql,
	updatePgRow,
} from "./local-pg/operations";

export type PreviewDatabaseEngine = "sqlite" | "pglite";

const projectEngines = new Map<string, PreviewDatabaseEngine>();

export function setPreviewDatabaseEngine(projectId: string, engine: PreviewDatabaseEngine): void {
	projectEngines.set(projectId, engine);
}

export function getPreviewDatabaseEngine(projectId: string): PreviewDatabaseEngine {
	return projectEngines.get(projectId) ?? "sqlite";
}

export function inferPreviewEngineFromFiles(files: { path: string; content: string }[]): PreviewDatabaseEngine | null {
	if (
		files.some(
			(f) =>
				f.path === "src/server/pg.ts" ||
				(f.path === "wrangler.jsonc" && /"hyperdrive"\s*:/.test(f.content)) ||
				(f.path.startsWith("migrations/") && /\bTIMESTAMPTZ\b|\bGENERATED\s+ALWAYS\s+AS\s+IDENTITY\b|\bSERIAL\b/i.test(f.content)),
		)
	) {
		return "pglite";
	}
	if (files.some((f) => f.path === "src/worker.ts" && /\bc\.env\.DB\b/.test(f.content))) {
		return "sqlite";
	}
	return null;
}

const BACKUP_LIMIT = 20;
const LOCAL_BACKUP_PREFIX = "local:";
const LOCAL_PG_BACKUP_PREFIX = "local-pg:";

type LocalBackupRecord = { createdAt: string; bytes: Uint8Array; engine?: PreviewDatabaseEngine };

export async function summarizePreviewDatabase(projectId: string): Promise<ProjectDatabase> {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		const tables = await database.run((db) => listPgTables(db));
		return {
			provisioned: tables.length > 0,
			databaseName: tables.length > 0 ? "Browser PostgreSQL (PGlite)" : null,
			tables,
		};
	}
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
	const inferred = inferPreviewEngineFromFiles(files);
	if (inferred) setPreviewDatabaseEngine(projectId, inferred);
	const migrations = await prepareMigrations(files);
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		return database.run((db) => applyPgPreparedMigrations(db, migrations));
	}
	const database = await localDatabase(projectId);
	return database.run((db) => applyPreparedMigrations(db, migrations), { write: true });
}

export async function readPreviewTable(projectId: string, tableName: string, options: TableRowsOptions): Promise<ProjectDatabaseTable> {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		return database.run((db) => readPgTable(db, tableName, options));
	}
	const database = await localDatabase(projectId);
	return database.run((db) => readTable(db, tableName, options));
}

export async function readPreviewRow(projectId: string, tableName: string, rowKey: string) {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		const row = await database.run((db) => readPgRow(db, tableName, rowKey));
		if (!row) throw new LocalApiError(404, "Row not found.");
		return row;
	}
	const database = await localDatabase(projectId);
	const row = await database.run((db) => readRow(db, tableName, rowKey));
	if (!row) throw new LocalApiError(404, "Row not found.");
	return row;
}

export async function insertPreviewRow(projectId: string, tableName: string, values: Record<string, unknown>) {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		const row = await database.run((db) => insertPgRow(db, tableName, values));
		if (!row) throw new LocalApiError(404, `Table ${tableName} was not found.`);
		return row;
	}
	const database = await localDatabase(projectId);
	const row = await database.run((db) => insertRow(db, tableName, values), { write: true });
	if (!row) throw new LocalApiError(404, `Table ${tableName} was not found.`);
	return row;
}

export async function updatePreviewRow(projectId: string, tableName: string, rowKey: string, values: Record<string, unknown>) {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		const row = await database.run((db) => updatePgRow(db, tableName, rowKey, values));
		if (!row) throw new LocalApiError(404, "Row not found.");
		return row;
	}
	const database = await localDatabase(projectId);
	const row = await database.run((db) => updateRow(db, tableName, rowKey, values), { write: true });
	if (!row) throw new LocalApiError(404, "Row not found.");
	return row;
}

export async function deletePreviewRow(projectId: string, tableName: string, rowKey: string) {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		const row = await database.run((db) => deletePgRow(db, tableName, rowKey));
		if (!row) throw new LocalApiError(404, "Row not found.");
		return row;
	}
	const database = await localDatabase(projectId);
	const row = await database.run((db) => deleteRow(db, tableName, rowKey), { write: true });
	if (!row) throw new LocalApiError(404, "Row not found.");
	return row;
}

export async function runPreviewSql(projectId: string, sql: string) {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		return database.run((db) => runPgSql(db, sql));
	}
	const database = await localDatabase(projectId);
	return database.run((db) => runSql(db, sql), { write: true });
}

// Column names for the first tables, sent to the server so it can plan a question.
export async function previewSchemaForQuestions(projectId: string) {
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		return database.run(async (db) => {
			const tables = (await listPgTables(db)).slice(0, 20);
			const out: { name: string; rowCount: number; columns: string[] }[] = [];
			for (const table of tables) {
				const loaded = await readPgTable(db, table.name, { limit: 1 });
				out.push({ name: table.name, rowCount: table.rowCount, columns: loaded.columns });
			}
			return out;
		});
	}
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
	if (getPreviewDatabaseEngine(projectId) === "pglite") {
		const database = await pgDatabase(projectId);
		return database.run((db) => runPgReadOnlySelect(db, sql));
	}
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
	const engine = getPreviewDatabaseEngine(projectId);
	const bytes =
		engine === "pglite"
			? await (await pgDatabase(projectId)).snapshot()
			: await (await localDatabase(projectId)).snapshot();
	const createdAt = new Date().toISOString();
	const storageKey = `${projectId}/${createdAt}-${crypto.randomUUID().slice(0, 8)}`;
	await writeValue("backups", storageKey, { createdAt, bytes, engine } satisfies LocalBackupRecord);

	// Keep only the newest backups for this project.
	const keys = (await listKeys("backups", `${projectId}/`)).sort();
	for (const old of keys.slice(0, Math.max(keys.length - BACKUP_LIMIT, 0))) await deleteValue("backups", old);

	const prefix = engine === "pglite" ? LOCAL_PG_BACKUP_PREFIX : LOCAL_BACKUP_PREFIX;
	return { key: `${prefix}${storageKey}`, environment: "preview", bytes: bytes.byteLength, createdAt };
}

export function isPreviewBackupKey(projectId: string, backupKey: string): boolean {
	return (
		backupKey.startsWith(`${LOCAL_BACKUP_PREFIX}${projectId}/`) ||
		backupKey.startsWith(`${LOCAL_PG_BACKUP_PREFIX}${projectId}/`)
	);
}

export async function restorePreviewBackup(projectId: string, backupKey: string): Promise<void> {
	const isPg = backupKey.startsWith(LOCAL_PG_BACKUP_PREFIX);
	const storageKey = backupKey.slice((isPg ? LOCAL_PG_BACKUP_PREFIX : LOCAL_BACKUP_PREFIX).length);
	const record = await readValue<LocalBackupRecord>("backups", storageKey);
	if (!record) throw new LocalApiError(404, "That backup no longer exists in this browser.");
	if (isPg || record.engine === "pglite") {
		const database = await pgDatabase(projectId);
		await database.replace(record.bytes);
		return;
	}
	const database = await localDatabase(projectId);
	await database.replace(record.bytes);
}

export async function runPreviewPgQuery(
	projectId: string,
	sql: string,
	params: unknown[] = [],
): Promise<{ rows: Record<string, unknown>[]; count: number; isWrite: boolean }> {
	const database = await pgDatabase(projectId);
	const isWrite = isSqlWriteQuery(sql);
	const res = await database.run((db) => pgQueryRows(db, sql, params));
	return { rows: res.rows, count: res.affectedRows, isWrite };
}

export async function runPreviewPgTxStatements(
	projectId: string,
	statements: { sql: string; params: unknown[] }[],
): Promise<{ results: { rows: Record<string, unknown>[]; count: number }[]; isWrite: boolean }> {
	const database = await pgDatabase(projectId);
	const isWrite = statements.some((s) => isSqlWriteQuery(s.sql));
	const results = await database.run((db) =>
		db.transaction(async (tx) => {
			const out: { rows: Record<string, unknown>[]; count: number }[] = [];
			for (const item of statements) {
				const res = await pgQueryRows(tx, item.sql, item.params);
				out.push({ rows: res.rows, count: res.affectedRows });
			}
			return out;
		}),
	);
	return { results, isWrite };
}

export type PreviewD1Mode = "first" | "all" | "run" | "raw";

function isSqlWriteQuery(sql: string): boolean {
	const cleaned = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
	if (/^(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|REINDEX)\b/i.test(cleaned)) return true;
	return /^(WITH)\b[\s\S]*\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(cleaned);
}

function execD1Statement(db: Database, sql: string, params: unknown[], mode: PreviewD1Mode) {
	const stmt = db.prepare(sql);
	try {
		stmt.bind(params.map(toSqlValue) as never);
		if (mode === "raw") {
			const rows: unknown[][] = [];
			while (stmt.step()) rows.push(stmt.get());
			return rows;
		}
		const rows: Record<string, unknown>[] = [];
		while (stmt.step()) rows.push(stmt.getAsObject());
		if (mode === "first") {
			return rows[0] ?? null;
		}
		const changes = db.getRowsModified();
		const [lastRow] = queryRows(db, "SELECT last_insert_rowid() AS id");
		return {
			results: rows,
			success: true,
			meta: {
				duration: 0,
				changes,
				last_row_id: Number(lastRow?.id ?? 0),
				rows_read: rows.length,
				rows_written: changes,
			},
		};
	} finally {
		stmt.free();
	}
}

export async function runPreviewD1Statement(
	projectId: string,
	sql: string,
	params: unknown[],
	mode: PreviewD1Mode,
): Promise<{ result: unknown; isWrite: boolean }> {
	const database = await localDatabase(projectId);
	const write = isSqlWriteQuery(sql);
	const result = await database.run((db) => execD1Statement(db, sql, params, mode), { write });
	return { result, isWrite: write };
}

export async function runPreviewD1Batch(
	projectId: string,
	items: { sql: string; params: unknown[]; mode: PreviewD1Mode }[],
): Promise<{ results: unknown[]; isWrite: boolean }> {
	const database = await localDatabase(projectId);
	const isWrite = items.some((item) => isSqlWriteQuery(item.sql));
	const results = await database.run(
		(db) => {
			db.exec("BEGIN");
			try {
				const out = items.map((item) => execD1Statement(db, item.sql, item.params, item.mode));
				db.exec("COMMIT");
				return out;
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// Preserve original error
				}
				throw error;
			}
		},
		{ write: isWrite },
	);
	return { results, isWrite };
}

export async function runPreviewD1Exec(projectId: string, sql: string): Promise<{ count: number; duration: number }> {
	const database = await localDatabase(projectId);
	const statements = splitSqlStatements(sql);
	await database.run(
		(db) => {
			for (const statement of statements) db.exec(statement);
		},
		{ write: true },
	);
	return { count: statements.length, duration: 0 };
}

export async function readPreviewSecretsForWorker(projectId: string): Promise<Record<string, string>> {
	return readVirtualSecretsMap(projectId);
}

type R2PreviewObject = { bytes: Uint8Array; contentType?: string; key: string; uploaded: string };

export async function putPreviewR2Object(
	projectId: string,
	key: string,
	bytes: Uint8Array,
	contentType?: string,
): Promise<{ key: string; size: number }> {
	const record: R2PreviewObject = {
		key,
		bytes,
		contentType,
		uploaded: new Date().toISOString(),
	};
	await writeValue("files", `r2:${projectId}/${key}`, record);
	return { key, size: bytes.byteLength };
}

export async function getPreviewR2Object(
	projectId: string,
	key: string,
): Promise<{ key: string; bytes: Uint8Array; contentType?: string } | null> {
	const record = await readValue<R2PreviewObject>("files", `r2:${projectId}/${key}`);
	return record ? { key: record.key, bytes: record.bytes, contentType: record.contentType } : null;
}

export async function deletePreviewR2Object(projectId: string, key: string): Promise<void> {
	await deleteValue("files", `r2:${projectId}/${key}`);
}

export async function listPreviewR2Objects(
	projectId: string,
	prefix = "",
): Promise<{ key: string; size: number; uploaded: string }[]> {
	const keys = await listKeys("files", `r2:${projectId}/${prefix}`);
	const records = await Promise.all(keys.map((k) => readValue<R2PreviewObject>("files", k)));
	return records
		.filter((r): r is R2PreviewObject => Boolean(r))
		.map((r) => ({ key: r.key, size: r.bytes.byteLength, uploaded: r.uploaded }));
}

