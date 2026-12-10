import { sha256Hex } from "@hambuilder/virtual-fs";
import { and, eq } from "drizzle-orm";
import { projectResource } from "../db/schema";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const CLOUDFLARE_REQUEST_TIMEOUT_MS = 30_000;
const MIGRATIONS_PREFIX = "migrations/";
const MIGRATION_TRACKING_TABLE = "hb_schema_migrations";

export type CloudflareCredentials = { accountId: string; apiToken: string };

export type DeploymentEnvironment = "preview" | "production";

export class D1ProvisioningError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "D1ProvisioningError";
	}
}

type CloudflareEnvelope<T> = {
	success: boolean;
	result: T;
	errors?: { message: string }[];
};

export async function cloudflareRequest<T>(
	credentials: CloudflareCredentials,
	path: string,
	body?: unknown,
	method: "GET" | "POST" = "POST",
): Promise<T> {
	const res = await fetch(
		`${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(credentials.accountId)}${path}`,
		{
			method,
			headers: {
				Authorization: `Bearer ${credentials.apiToken}`,
				"content-type": "application/json",
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(CLOUDFLARE_REQUEST_TIMEOUT_MS),
		},
	);
	const json = (await res.json().catch(() => null)) as CloudflareEnvelope<T> | null;
	if (!res.ok || !json?.success) {
		throw new D1ProvisioningError(
			`Cloudflare D1 API returned HTTP ${res.status}: ${json?.errors?.[0]?.message ?? "request failed"}`,
		);
	}
	return json.result;
}

export function buildD1DatabaseName(
	projectSlug: string,
	projectId: string,
	environment: DeploymentEnvironment,
) {
	const safeSlug = projectSlug.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32);
	return `hb-${safeSlug}-${projectId.slice(0, 8).toLowerCase()}-${environment}`;
}

const TRANSACTION_CONTROL_PATTERN = /^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

export function isTransactionControlStatement(statement: string): boolean {
	return TRANSACTION_CONTROL_PATTERN.test(statement.replace(/--[^\n]*/g, "").trim());
}

export class D1ReadOnlyError extends Error {}

const WRITE_KEYWORD_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE)\b|\bREPLACE\s+INTO\b/i;

// Accepts exactly one SELECT (or WITH ... SELECT) statement. Keywords inside string literals are ignored.
// This is a guard for model-written queries, not a full SQL parser.
export function assertReadOnlySelect(sql: string): string {
	const statements = splitSqlStatements(sql);
	if (statements.length !== 1) {
		throw new D1ReadOnlyError("Only a single SELECT statement is allowed.");
	}
	const scrubbed = statements[0]
		.replace(/--[^\n]*/g, " ")
		.replace(/'(?:[^']|'')*'/g, "''")
		.replace(/"(?:[^"]|"")*"/g, '""')
		.trim();
	if (!/^(SELECT|WITH)\b/i.test(scrubbed) || WRITE_KEYWORD_PATTERN.test(scrubbed)) {
		throw new D1ReadOnlyError("Only read-only SELECT queries are allowed.");
	}
	return statements[0];
}

// Splits migration SQL on statement-ending semicolons, ignoring semicolons inside
// quoted strings, quoted identifiers, and line comments.
export function splitSqlStatements(sql: string): string[] {
	const statements: string[] = [];
	let current = "";
	let quote: string | null = null;

	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i];
		if (quote) {
			current += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "-" && sql[i + 1] === "-") {
			const newline = sql.indexOf("\n", i);
			const end = newline === -1 ? sql.length : newline;
			current += sql.slice(i, end);
			i = end - 1;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === ";") {
			statements.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	statements.push(current);

	return statements
		.map((statement) => statement.trim())
		.filter((statement) => statement.replace(/--[^\n]*/g, "").trim() !== "");
}

type D1StatementResult = { success: boolean; results?: Record<string, unknown>[] };

export async function executeD1Statement(
	credentials: CloudflareCredentials,
	databaseId: string,
	sql: string,
	params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
	const [first] = await cloudflareRequest<D1StatementResult[]>(
		credentials,
		`/d1/database/${encodeURIComponent(databaseId)}/query`,
		{ sql, params },
	);
	return first?.results ?? [];
}

export const MAX_D1_BACKUP_BYTES = 25 * 1024 * 1024;
const EXPORT_POLL_ATTEMPTS = 60;
const EXPORT_POLL_INTERVAL_MS = 1_000;

// A Time Travel bookmark identifies the database state at a point in time. It can be
// used later with restoreD1Bookmark within D1's retention window.
export async function getD1Bookmark(
	credentials: CloudflareCredentials,
	databaseId: string,
): Promise<string> {
	const result = await cloudflareRequest<{ bookmark: string }>(
		credentials,
		`/d1/database/${encodeURIComponent(databaseId)}/time_travel/bookmark`,
		undefined,
		"GET",
	);
	return result.bookmark;
}

export async function restoreD1Bookmark(
	credentials: CloudflareCredentials,
	databaseId: string,
	bookmark: string,
): Promise<void> {
	await cloudflareRequest<unknown>(
		credentials,
		`/d1/database/${encodeURIComponent(databaseId)}/time_travel/restore`,
		{ bookmark },
	);
}

type D1ExportResult = {
	status: string;
	at_bookmark?: string;
	signed_url?: string;
	error?: string;
};

// Exports the database as SQL using D1's polling export. The export is resolved by polling
// with the bookmark returned by the previous step until a signed download URL is available.
export async function exportD1Database(
	credentials: CloudflareCredentials,
	databaseId: string,
): Promise<{ sql: string; bookmark: string }> {
	const bookmark = await getD1Bookmark(credentials, databaseId);
	const exportPath = `/d1/database/${encodeURIComponent(databaseId)}/export`;

	let request: Record<string, unknown> = { output_format: "polling" };
	for (let attempt = 0; attempt < EXPORT_POLL_ATTEMPTS; attempt++) {
		const result = await cloudflareRequest<D1ExportResult>(credentials, exportPath, request);
		if (result.status === "error") {
			throw new D1ProvisioningError(`D1 export failed: ${result.error ?? "unknown error"}`);
		}
		if (result.status === "complete" && result.signed_url) {
			const res = await fetch(result.signed_url, {
				signal: AbortSignal.timeout(CLOUDFLARE_REQUEST_TIMEOUT_MS),
			});
			if (!res.ok) {
				throw new D1ProvisioningError(`D1 export download failed with HTTP ${res.status}.`);
			}
			const sql = await res.text();
			if (new TextEncoder().encode(sql).byteLength > MAX_D1_BACKUP_BYTES) {
				throw new D1ProvisioningError("Database backup exceeds the 25 MB limit.");
			}
			return { sql, bookmark };
		}
		if (result.at_bookmark) {
			request = { output_format: "polling", current_bookmark: result.at_bookmark };
		}
		await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_INTERVAL_MS));
	}
	throw new D1ProvisioningError("D1 export did not complete in time. Try again later.");
}

// Returns the D1 database for a project environment, creating it on first use so projects
// that never deploy a worker do not consume database resources.
export async function ensureProjectDatabase(
	db: Database,
	credentials: CloudflareCredentials,
	input: { projectId: string; projectSlug: string; environment: DeploymentEnvironment },
): Promise<{ databaseId: string; databaseName: string }> {
	const [existing] = await db
		.select()
		.from(projectResource)
		.where(
			and(
				eq(projectResource.projectId, input.projectId),
				eq(projectResource.environment, input.environment),
				eq(projectResource.resourceType, "d1"),
			),
		)
		.limit(1);
	if (existing?.externalId) {
		return { databaseId: existing.externalId, databaseName: existing.resourceName };
	}

	const name = buildD1DatabaseName(input.projectSlug, input.projectId, input.environment);
	const created = await cloudflareRequest<{ uuid: string; name: string }>(
		credentials,
		"/d1/database",
		{ name },
	);

	await db.insert(projectResource).values({
		id: crypto.randomUUID(),
		projectId: input.projectId,
		environment: input.environment,
		resourceType: "d1",
		resourceName: created.name,
		externalId: created.uuid,
		configJson: null,
		createdAt: new Date(),
	});

	return { databaseId: created.uuid, databaseName: created.name };
}

// Read-only counterpart of ensureProjectDatabase: never creates a database.
export async function findProjectDatabase(
	db: Database,
	input: { projectId: string; environment: DeploymentEnvironment },
): Promise<{ databaseId: string; databaseName: string } | null> {
	const [existing] = await db
		.select()
		.from(projectResource)
		.where(
			and(
				eq(projectResource.projectId, input.projectId),
				eq(projectResource.environment, input.environment),
				eq(projectResource.resourceType, "d1"),
			),
		)
		.limit(1);
	if (!existing?.externalId) return null;
	return { databaseId: existing.externalId, databaseName: existing.resourceName };
}

// Hides SQLite internals, D1's reserved _cf_ tables, and the migration tracker.
const USER_TABLE_FILTER = `type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> '${MIGRATION_TRACKING_TABLE.replace(/'/g, "''")}'`;
const D1_TABLE_ROW_LIMIT = 100;

// Lists user tables with their row counts.
export async function listD1Tables(
	credentials: CloudflareCredentials,
	databaseId: string,
): Promise<{ name: string; rowCount: number }[]> {
	const rows = await executeD1Statement(
		credentials,
		databaseId,
		`SELECT name FROM sqlite_master WHERE ${USER_TABLE_FILTER} ORDER BY name`,
	);
	const tables: { name: string; rowCount: number }[] = [];
	for (const row of rows) {
		const name = String(row.name);
		const [counted] = await executeD1Statement(
			credentials,
			databaseId,
			`SELECT COUNT(*) AS count FROM "${name.replace(/"/g, '""')}"`,
		);
		tables.push({ name, rowCount: Number(counted?.count ?? 0) });
	}
	return tables;
}

export type TableRowsOptions = {
	limit?: number;
	offset?: number;
	search?: string;
	sort?: string;
	direction?: "asc" | "desc";
};

// Builds the page and count queries for a table. Search matches any column as text. Sort only accepts real
// column names; otherwise rows are ordered by primary key so pages are stable. Values are always bound, never
// interpolated, and LIKE wildcards in the search text are escaped.
export function buildTableRowsQuery(input: {
	table: string;
	columns: string[];
	primaryKey: string | null;
	limit: number;
	offset: number;
	search?: string;
	sort?: string;
	direction?: "asc" | "desc";
}): { sql: string; params: unknown[]; countSql: string } {
	const quoted = quoteIdentifier(input.table);
	const term = input.search?.trim() ?? "";
	const params: unknown[] = [];
	let where = "";
	if (term && input.columns.length > 0) {
		const escaped = term.replace(/[\\%_]/g, (character) => `\\${character}`);
		where = ` WHERE ${input.columns.map((column) => `CAST(${quoteIdentifier(column)} AS TEXT) LIKE ? ESCAPE '\\'`).join(" OR ")}`;
		for (let index = 0; index < input.columns.length; index++) params.push(`%${escaped}%`);
	}
	const sortColumn = input.sort && input.columns.includes(input.sort) ? input.sort : input.primaryKey;
	const order = sortColumn
		? ` ORDER BY ${quoteIdentifier(sortColumn)} ${input.direction === "desc" ? "DESC" : "ASC"}`
		: "";
	return {
		sql: `SELECT * FROM ${quoted}${where}${order} LIMIT ${input.limit} OFFSET ${input.offset}`,
		params,
		countSql: `SELECT COUNT(*) AS count FROM ${quoted}${where}`,
	};
}

// Returns the columns and one page of rows of a user table, or null when no such user table exists.
export async function readD1TableRows(
	credentials: CloudflareCredentials,
	databaseId: string,
	tableName: string,
	options: TableRowsOptions = {},
): Promise<{
	name: string;
	columns: string[];
	primaryKey: string | null;
	rows: Record<string, unknown>[];
	totalRows: number;
} | null> {
	const limit = Math.min(Math.max(Math.floor(options.limit ?? D1_TABLE_ROW_LIMIT), 1), D1_TABLE_ROW_LIMIT);
	const offset = Math.max(Math.floor(options.offset ?? 0), 0);
	const escapedName = tableName.replace(/'/g, "''");
	const [match] = await executeD1Statement(
		credentials,
		databaseId,
		`SELECT name FROM sqlite_master WHERE ${USER_TABLE_FILTER} AND name = '${escapedName}'`,
	);
	if (!match) return null;

	const name = String(match.name);
	const columnRows = await executeD1Statement(credentials, databaseId, `PRAGMA table_info(${quoteIdentifier(name)})`);
	const keyColumns = columnRows.filter((row) => Number(row.pk) > 0);
	const columns = columnRows.map((row) => String(row.name));
	const primaryKey = keyColumns.length === 1 ? String(keyColumns[0].name) : null;
	const query = buildTableRowsQuery({
		table: name,
		columns,
		primaryKey,
		limit,
		offset,
		search: options.search,
		sort: options.sort,
		direction: options.direction,
	});
	const [counted] = await executeD1Statement(credentials, databaseId, query.countSql, query.params);
	const rows = await executeD1Statement(credentials, databaseId, query.sql, query.params);
	return {
		name,
		columns,
		primaryKey,
		totalRows: Number(counted?.count ?? 0),
		rows,
	};
}

export class D1RowError extends Error {}

function quoteIdentifier(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

type UserTableInfo = { name: string; columns: string[]; primaryKey: string | null };

async function loadUserTable(
	credentials: CloudflareCredentials,
	databaseId: string,
	tableName: string,
): Promise<UserTableInfo | null> {
	const escapedName = tableName.replace(/'/g, "''");
	const [match] = await executeD1Statement(
		credentials,
		databaseId,
		`SELECT name FROM sqlite_master WHERE ${USER_TABLE_FILTER} AND name = '${escapedName}'`,
	);
	if (!match) return null;

	const name = String(match.name);
	const columnRows = await executeD1Statement(credentials, databaseId, `PRAGMA table_info(${quoteIdentifier(name)})`);
	const keyColumns = columnRows.filter((row) => Number(row.pk) > 0);
	return {
		name,
		columns: columnRows.map((row) => String(row.name)),
		primaryKey: keyColumns.length === 1 ? String(keyColumns[0].name) : null,
	};
}

// Row writes address rows by primary key, falling back to SQLite's rowid for tables without one.
function rowKeyClause(table: UserTableInfo, rowKey: string): { sql: string; params: unknown[] } {
	const column = table.primaryKey ? quoteIdentifier(table.primaryKey) : "rowid";
	return { sql: `${column} = ?`, params: [rowKey] };
}

function toD1Value(value: unknown): string | number | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "number" || typeof value === "string") return value;
	return JSON.stringify(value);
}

// Column names come from the table's own schema and are checked before use, so values are the
// only user-controlled input and are sent as bound parameters.
function assertKnownColumns(table: UserTableInfo, values: Record<string, unknown>): string[] {
	const keys = Object.keys(values);
	const unknown = keys.filter((key) => !table.columns.includes(key));
	if (unknown.length > 0) {
		throw new D1RowError(`Unknown column(s) for ${table.name}: ${unknown.join(", ")}.`);
	}
	return keys;
}

export async function readD1Row(
	credentials: CloudflareCredentials,
	databaseId: string,
	tableName: string,
	rowKey: string,
): Promise<Record<string, unknown> | null> {
	const table = await loadUserTable(credentials, databaseId, tableName);
	if (!table) return null;
	const where = rowKeyClause(table, rowKey);
	const [row] = await executeD1Statement(
		credentials,
		databaseId,
		`SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${where.sql} LIMIT 1`,
		where.params,
	);
	return row ?? null;
}

// Returns null when the table does not exist. RETURNING gives back the stored row.
export async function insertD1Row(
	credentials: CloudflareCredentials,
	databaseId: string,
	tableName: string,
	values: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
	const table = await loadUserTable(credentials, databaseId, tableName);
	if (!table) return null;
	const keys = assertKnownColumns(table, values);
	const sql =
		keys.length === 0
			? `INSERT INTO ${quoteIdentifier(table.name)} DEFAULT VALUES RETURNING *`
			: `INSERT INTO ${quoteIdentifier(table.name)} (${keys.map(quoteIdentifier).join(", ")}) VALUES (${keys.map(() => "?").join(", ")}) RETURNING *`;
	const [row] = await executeD1Statement(credentials, databaseId, sql, keys.map((key) => toD1Value(values[key])));
	return row ?? null;
}

// Returns null when the table or row does not exist.
export async function updateD1Row(
	credentials: CloudflareCredentials,
	databaseId: string,
	tableName: string,
	rowKey: string,
	values: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
	const table = await loadUserTable(credentials, databaseId, tableName);
	if (!table) return null;
	const keys = assertKnownColumns(table, values);
	if (keys.length === 0) throw new D1RowError("No columns to update.");
	const where = rowKeyClause(table, rowKey);
	const assignments = keys.map((key) => `${quoteIdentifier(key)} = ?`).join(", ");
	const [row] = await executeD1Statement(
		credentials,
		databaseId,
		`UPDATE ${quoteIdentifier(table.name)} SET ${assignments} WHERE ${where.sql} RETURNING *`,
		[...keys.map((key) => toD1Value(values[key])), ...where.params],
	);
	return row ?? null;
}

// Returns the deleted row, or null when the table or row does not exist.
export async function deleteD1Row(
	credentials: CloudflareCredentials,
	databaseId: string,
	tableName: string,
	rowKey: string,
): Promise<Record<string, unknown> | null> {
	const table = await loadUserTable(credentials, databaseId, tableName);
	if (!table) return null;
	const where = rowKeyClause(table, rowKey);
	const [row] = await executeD1Statement(
		credentials,
		databaseId,
		`DELETE FROM ${quoteIdentifier(table.name)} WHERE ${where.sql} RETURNING *`,
		where.params,
	);
	return row ?? null;
}

// Applies migrations/*.sql in filename order. Each applied migration is recorded with its
// SHA-256, so reruns are no-ops and an edited, already-applied migration is rejected.
// D1's REST API has no transactional batch, so atomicity is provided by a Time Travel
// bookmark taken before the first statement: if any statement fails, the database is
// restored to that bookmark and the error is rethrown.
export type D1MigrationResult = {
	applied: string[];
	beforeBookmark: string;
	afterBookmark: string;
};

export async function applyD1Migrations(
	credentials: CloudflareCredentials,
	databaseId: string,
	files: { path: string; content: string }[],
): Promise<D1MigrationResult> {
	const migrations = files
		.filter((f) => f.path.startsWith(MIGRATIONS_PREFIX) && f.path.endsWith(".sql"))
		.sort((a, b) => a.path.localeCompare(b.path));
	const beforeBookmark = await getD1Bookmark(credentials, databaseId);
	if (migrations.length === 0) {
		return { applied: [], beforeBookmark, afterBookmark: beforeBookmark };
	}

	const applied: string[] = [];
	try {
		await executeD1Statement(
			credentials,
			databaseId,
			`CREATE TABLE IF NOT EXISTS ${MIGRATION_TRACKING_TABLE} (name TEXT PRIMARY KEY NOT NULL, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`,
		);
		const rows = await executeD1Statement(
			credentials,
			databaseId,
			`SELECT name, sha256 FROM ${MIGRATION_TRACKING_TABLE}`,
		);
		const appliedHashes = new Map(rows.map((row) => [String(row.name), String(row.sha256)]));

		for (const migration of migrations) {
			const sha256 = await sha256Hex(migration.content);
			const previous = appliedHashes.get(migration.path);
			if (previous) {
				if (previous !== sha256) {
					throw new D1ProvisioningError(
						`Migration "${migration.path}" was edited after it was applied. Add a new migration instead.`,
					);
				}
				continue;
			}

			for (const statement of splitSqlStatements(migration.content)) {
				// D1's REST API rejects transaction control with SQLITE_AUTH; the bookmark restore provides atomicity.
				if (isTransactionControlStatement(statement)) continue;
				await executeD1Statement(credentials, databaseId, statement);
			}
			await executeD1Statement(
				credentials,
				databaseId,
				`INSERT INTO ${MIGRATION_TRACKING_TABLE} (name, sha256) VALUES (?, ?)`,
				[migration.path, sha256],
			);
			applied.push(migration.path);
		}
	} catch (error) {
		const reason = error instanceof Error ? error.message : "unknown error";
		try {
			await restoreD1Bookmark(credentials, databaseId, beforeBookmark);
		} catch (restoreError) {
			const restoreReason =
				restoreError instanceof Error ? restoreError.message : "unknown error";
			throw new D1ProvisioningError(
				`Migration failed (${reason}) and automatic restore failed (${restoreReason}). Restore the database manually to bookmark ${beforeBookmark}.`,
			);
		}
		throw new D1ProvisioningError(
			`Migration failed and the database was restored to its pre-migration state: ${reason}`,
		);
	}

	const afterBookmark = await getD1Bookmark(credentials, databaseId);
	return { applied, beforeBookmark, afterBookmark };
}
