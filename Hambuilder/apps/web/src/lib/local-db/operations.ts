// Table, row, SQL and migration operations on a preview database. The SQL rules are shared with the API
// through @hambuilder/sql-tools, so the browser and the server accept the same statements.
import {
	MIGRATION_TRACKING_TABLE,
	MIGRATIONS_PREFIX,
	USER_TABLE_FILTER,
	assertReadOnlySelect,
	buildTableRowsQuery,
	isTransactionControlStatement,
	quoteIdentifier,
	rowKeyClause,
	splitSqlStatements,
	toSqlValue,
	type TableRowsOptions,
	type UserTableInfo,
} from "@hambuilder/sql-tools";
import { sha256Hex } from "@hambuilder/virtual-fs";
import type { Database } from "sql.js";
import { LocalApiError } from "./errors";

export function queryRows(db: Database, sql: string, params: unknown[] = []): Record<string, unknown>[] {
	const statement = db.prepare(sql);
	try {
		statement.bind(params.map(toSqlValue) as never);
		const rows: Record<string, unknown>[] = [];
		while (statement.step()) rows.push(statement.getAsObject());
		return rows;
	} finally {
		statement.free();
	}
}

export function listTables(db: Database): { name: string; rowCount: number }[] {
	const names = queryRows(db, `SELECT name FROM sqlite_master WHERE ${USER_TABLE_FILTER} ORDER BY name`);
	return names.map((row) => {
		const name = String(row.name);
		const [counted] = queryRows(db, `SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`);
		return { name, rowCount: Number(counted?.count ?? 0) };
	});
}

function loadUserTable(db: Database, tableName: string): UserTableInfo | null {
	const [match] = queryRows(db, `SELECT name FROM sqlite_master WHERE ${USER_TABLE_FILTER} AND name = ?`, [tableName]);
	if (!match) return null;
	const name = String(match.name);
	const columnRows = queryRows(db, `PRAGMA table_info(${quoteIdentifier(name)})`);
	const keyColumns = columnRows.filter((row) => Number(row.pk) > 0);
	return {
		name,
		columns: columnRows.map((row) => String(row.name)),
		primaryKey: keyColumns.length === 1 ? String(keyColumns[0].name) : null,
	};
}

function requireTable(db: Database, tableName: string): UserTableInfo {
	const table = loadUserTable(db, tableName);
	if (!table) throw new LocalApiError(404, `Table ${tableName} was not found.`);
	return table;
}

function assertKnownColumns(table: UserTableInfo, values: Record<string, unknown>): string[] {
	const keys = Object.keys(values);
	const unknown = keys.filter((key) => !table.columns.includes(key));
	if (unknown.length > 0) {
		throw new LocalApiError(400, `Unknown column(s) for ${table.name}: ${unknown.join(", ")}.`);
	}
	return keys;
}

export function readTable(db: Database, tableName: string, options: TableRowsOptions = {}) {
	const table = requireTable(db, tableName);
	const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 100);
	const offset = Math.max(Math.floor(options.offset ?? 0), 0);
	const query = buildTableRowsQuery({
		table: table.name,
		columns: table.columns,
		primaryKey: table.primaryKey,
		limit,
		offset,
		search: options.search,
		sort: options.sort,
		direction: options.direction,
	});
	const [counted] = queryRows(db, query.countSql, query.params);
	return {
		name: table.name,
		columns: table.columns,
		primaryKey: table.primaryKey,
		rows: queryRows(db, query.sql, query.params),
		totalRows: Number(counted?.count ?? 0),
	};
}

export function readRow(db: Database, tableName: string, rowKey: string): Record<string, unknown> | null {
	const table = requireTable(db, tableName);
	const where = rowKeyClause(table, rowKey);
	return queryRows(db, `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${where.sql} LIMIT 1`, where.params)[0] ?? null;
}

export function insertRow(db: Database, tableName: string, values: Record<string, unknown>) {
	const table = requireTable(db, tableName);
	const keys = assertKnownColumns(table, values);
	const sql =
		keys.length === 0
			? `INSERT INTO ${quoteIdentifier(table.name)} DEFAULT VALUES RETURNING *`
			: `INSERT INTO ${quoteIdentifier(table.name)} (${keys.map(quoteIdentifier).join(", ")}) VALUES (${keys.map(() => "?").join(", ")}) RETURNING *`;
	return queryRows(db, sql, keys.map((key) => values[key]))[0] ?? null;
}

export function updateRow(db: Database, tableName: string, rowKey: string, values: Record<string, unknown>) {
	const table = requireTable(db, tableName);
	const keys = assertKnownColumns(table, values);
	if (keys.length === 0) throw new LocalApiError(400, "No columns to update.");
	const where = rowKeyClause(table, rowKey);
	const assignments = keys.map((key) => `${quoteIdentifier(key)} = ?`).join(", ");
	return (
		queryRows(
			db,
			`UPDATE ${quoteIdentifier(table.name)} SET ${assignments} WHERE ${where.sql} RETURNING *`,
			[...keys.map((key) => values[key]), ...where.params],
		)[0] ?? null
	);
}

export function deleteRow(db: Database, tableName: string, rowKey: string) {
	const table = requireTable(db, tableName);
	const where = rowKeyClause(table, rowKey);
	return queryRows(db, `DELETE FROM ${quoteIdentifier(table.name)} WHERE ${where.sql} RETURNING *`, where.params)[0] ?? null;
}

// Runs every statement in order and returns the last statement's rows, like the SQL editor on the server did.
export function runSql(db: Database, sql: string) {
	const statements = splitSqlStatements(sql);
	if (statements.some(isTransactionControlStatement)) {
		throw new LocalApiError(400, "Transactions are not supported in the SQL editor.");
	}
	let rows: Record<string, unknown>[] = [];
	for (const statement of statements) rows = queryRows(db, statement);
	return {
		statements: statements.length,
		columns: rows[0] ? Object.keys(rows[0]) : [],
		rows: rows.slice(0, 100),
	};
}

// Runs a question's planned SELECT. Only one read-only SELECT is allowed; the check throws otherwise.
export function runReadOnlySelect(db: Database, sql: string) {
	const checked = assertReadOnlySelect(sql);
	const rows = queryRows(db, checked);
	return { sql: checked, columns: rows[0] ? Object.keys(rows[0]) : [], rows: rows.slice(0, 100) };
}

export type PreparedMigration = { path: string; content: string; sha256: string };

export async function prepareMigrations(files: { path: string; content: string }[]): Promise<PreparedMigration[]> {
	const migrations = files
		.filter((file) => file.path.startsWith(MIGRATIONS_PREFIX) && file.path.endsWith(".sql"))
		.sort((a, b) => a.path.localeCompare(b.path));
	return Promise.all(
		migrations.map(async (migration) => ({
			path: migration.path,
			content: migration.content,
			sha256: await sha256Hex(migration.content),
		})),
	);
}

// Applies migrations that are not yet recorded, in one transaction. A failing migration rolls everything back.
// Returns the paths that were applied now.
export function applyPreparedMigrations(db: Database, migrations: PreparedMigration[]): string[] {
	db.exec(
		`CREATE TABLE IF NOT EXISTS ${MIGRATION_TRACKING_TABLE} (name TEXT PRIMARY KEY NOT NULL, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`,
	);
	const recorded = new Map(
		queryRows(db, `SELECT name, sha256 FROM ${MIGRATION_TRACKING_TABLE}`).map((row) => [String(row.name), String(row.sha256)]),
	);
	const applied: string[] = [];
	db.exec("BEGIN");
	try {
		for (const migration of migrations) {
			const previous = recorded.get(migration.path);
			if (previous) {
				if (previous !== migration.sha256) {
					throw new LocalApiError(
						409,
						`Migration "${migration.path}" was edited after it was applied. Add a new migration instead.`,
					);
				}
				continue;
			}
			for (const statement of splitSqlStatements(migration.content)) {
				if (isTransactionControlStatement(statement)) continue;
				db.exec(statement);
			}
			queryRows(db, `INSERT INTO ${MIGRATION_TRACKING_TABLE} (name, sha256) VALUES (?, ?)`, [migration.path, migration.sha256]);
			applied.push(migration.path);
		}
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// The failing statement may already have ended the transaction; the original error is what matters.
		}
		throw error;
	}
	return applied;
}
