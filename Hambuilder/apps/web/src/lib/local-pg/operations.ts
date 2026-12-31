import type { PGlite, Transaction } from "@electric-sql/pglite";
import {
	MIGRATION_TRACKING_TABLE,
	PG_USER_TABLE_FILTER,
	assertReadOnlySelect,
	buildPgTableRowsQuery,
	isTransactionControlStatement,
	pgRowKeyClause,
	quoteIdentifier,
	splitSqlStatements,
	toPgValue,
	type TableRowsOptions,
	type UserTableInfo,
} from "@hambuilder/sql-tools";
import { LocalApiError } from "../local-db/errors";
import type { PreparedMigration } from "../local-db/operations";

type Queryable = Pick<PGlite, "query"> | Pick<Transaction, "query">;

export async function pgQueryRows(
	db: Queryable,
	sql: string,
	params: unknown[] = [],
): Promise<{ rows: Record<string, unknown>[]; affectedRows: number; columns: string[] }> {
	const res = await db.query<Record<string, unknown>>(sql, params.map(toPgValue));
	const columns =
		res.fields && res.fields.length > 0
			? res.fields.map((f) => String(f.name))
			: res.rows[0]
				? Object.keys(res.rows[0])
				: [];
	return {
		rows: res.rows ?? [],
		affectedRows: Number(res.affectedRows ?? res.rows?.length ?? 0),
		columns,
	};
}

export async function listPgTables(db: PGlite): Promise<{ name: string; rowCount: number }[]> {
	const { rows } = await pgQueryRows(
		db,
		`SELECT tablename AS name FROM pg_tables WHERE ${PG_USER_TABLE_FILTER} ORDER BY tablename`,
	);
	const out: { name: string; rowCount: number }[] = [];
	for (const row of rows) {
		const name = String(row.name);
		const counted = await pgQueryRows(db, `SELECT COUNT(*)::int AS count FROM ${quoteIdentifier(name)}`);
		out.push({ name, rowCount: Number(counted.rows[0]?.count ?? 0) });
	}
	return out;
}

async function loadPgTable(db: PGlite, tableName: string): Promise<UserTableInfo | null> {
	const { rows: matches } = await pgQueryRows(
		db,
		`SELECT tablename AS name FROM pg_tables WHERE ${PG_USER_TABLE_FILTER} AND tablename = $1`,
		[tableName],
	);
	if (matches.length === 0) return null;
	const name = String(matches[0].name);
	const { rows: cols } = await pgQueryRows(
		db,
		`SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
		[name],
	);
	const { rows: pks } = await pgQueryRows(
		db,
		`SELECT a.attname AS name
		 FROM pg_index i
		 JOIN pg_class c ON c.oid = i.indrelid
		 JOIN pg_namespace n ON n.oid = c.relnamespace
		 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
		 WHERE i.indisprimary AND n.nspname = 'public' AND c.relname = $1`,
		[name],
	);
	return {
		name,
		columns: cols.map((r) => String(r.name)),
		primaryKey: pks.length === 1 ? String(pks[0].name) : null,
	};
}

async function requirePgTable(db: PGlite, tableName: string): Promise<UserTableInfo> {
	const table = await loadPgTable(db, tableName);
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

export async function readPgTable(db: PGlite, tableName: string, options: TableRowsOptions = {}) {
	const table = await requirePgTable(db, tableName);
	const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 100);
	const offset = Math.max(Math.floor(options.offset ?? 0), 0);
	const query = buildPgTableRowsQuery({
		table: table.name,
		columns: table.columns,
		primaryKey: table.primaryKey,
		limit,
		offset,
		search: options.search,
		sort: options.sort,
		direction: options.direction,
	});
	const [{ rows: countRows }, { rows }] = await Promise.all([
		pgQueryRows(db, query.countSql, query.params),
		pgQueryRows(db, query.sql, query.params),
	]);
	return {
		name: table.name,
		columns: table.columns,
		primaryKey: table.primaryKey,
		rows,
		totalRows: Number(countRows[0]?.count ?? 0),
	};
}

export async function readPgRow(db: PGlite, tableName: string, rowKey: string): Promise<Record<string, unknown> | null> {
	const table = await requirePgTable(db, tableName);
	const where = pgRowKeyClause(table, rowKey);
	const { rows } = await pgQueryRows(
		db,
		`SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${where.sql} LIMIT 1`,
		where.params,
	);
	return rows[0] ?? null;
}

export async function insertPgRow(db: PGlite, tableName: string, values: Record<string, unknown>) {
	const table = await requirePgTable(db, tableName);
	const keys = assertKnownColumns(table, values);
	const sql =
		keys.length === 0
			? `INSERT INTO ${quoteIdentifier(table.name)} DEFAULT VALUES RETURNING *`
			: `INSERT INTO ${quoteIdentifier(table.name)} (${keys.map(quoteIdentifier).join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`;
	const { rows } = await pgQueryRows(db, sql, keys.map((key) => values[key]));
	return rows[0] ?? null;
}

export async function updatePgRow(db: PGlite, tableName: string, rowKey: string, values: Record<string, unknown>) {
	const table = await requirePgTable(db, tableName);
	const keys = assertKnownColumns(table, values);
	if (keys.length === 0) throw new LocalApiError(400, "No columns to update.");
	const where = pgRowKeyClause(table, rowKey);
	const assignments = keys.map((key, idx) => `${quoteIdentifier(key)} = $${idx + 1}`).join(", ");
	const whereSql = where.sql.replace("$1", `$${keys.length + 1}`);
	const { rows } = await pgQueryRows(
		db,
		`UPDATE ${quoteIdentifier(table.name)} SET ${assignments} WHERE ${whereSql} RETURNING *`,
		[...keys.map((key) => values[key]), ...where.params],
	);
	return rows[0] ?? null;
}

export async function deletePgRow(db: PGlite, tableName: string, rowKey: string) {
	const table = await requirePgTable(db, tableName);
	const where = pgRowKeyClause(table, rowKey);
	const { rows } = await pgQueryRows(
		db,
		`DELETE FROM ${quoteIdentifier(table.name)} WHERE ${where.sql} RETURNING *`,
		where.params,
	);
	return rows[0] ?? null;
}

export async function runPgSql(db: PGlite, sql: string) {
	const statements = splitSqlStatements(sql);
	if (statements.some(isTransactionControlStatement)) {
		throw new LocalApiError(400, "Transactions are not supported in the SQL editor.");
	}
	let lastRows: Record<string, unknown>[] = [];
	let lastColumns: string[] = [];
	for (const statement of statements) {
		const res = await pgQueryRows(db, statement);
		lastRows = res.rows;
		lastColumns = res.columns;
	}
	return {
		statements: statements.length,
		columns: lastColumns.length > 0 ? lastColumns : lastRows[0] ? Object.keys(lastRows[0]) : [],
		rows: lastRows.slice(0, 100),
	};
}

export async function runPgReadOnlySelect(db: PGlite, sql: string) {
	const checked = assertReadOnlySelect(sql);
	const res = await pgQueryRows(db, checked);
	return {
		sql: checked,
		columns: res.columns.length > 0 ? res.columns : res.rows[0] ? Object.keys(res.rows[0]) : [],
		rows: res.rows.slice(0, 100),
	};
}

export async function applyPgPreparedMigrations(db: PGlite, migrations: PreparedMigration[]): Promise<string[]> {
	await db.query(
		`CREATE TABLE IF NOT EXISTS ${MIGRATION_TRACKING_TABLE} (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
	);
	const recordedRes = await pgQueryRows(db, `SELECT name, sha256 FROM ${MIGRATION_TRACKING_TABLE}`);
	const recorded = new Map(recordedRes.rows.map((row) => [String(row.name), String(row.sha256)]));
	const applied: string[] = [];

	await db.transaction(async (tx) => {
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
				await tx.query(statement);
			}
			await tx.query(`INSERT INTO ${MIGRATION_TRACKING_TABLE} (name, sha256) VALUES ($1, $2)`, [
				migration.path,
				migration.sha256,
			]);
			applied.push(migration.path);
		}
	});
	return applied;
}
