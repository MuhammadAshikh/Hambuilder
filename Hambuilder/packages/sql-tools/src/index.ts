// SQL helpers shared by the Worker and the browser preview engine. Pure functions only.

export const MIGRATIONS_PREFIX = "migrations/";
export const MIGRATION_TRACKING_TABLE = "hb_schema_migrations";

const TRANSACTION_CONTROL_PATTERN = /^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

function stripSqlComments(statement: string): string {
	return statement
		.replace(/--[^\n]*/g, "")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.trim();
}

export function isTransactionControlStatement(statement: string): boolean {
	return TRANSACTION_CONTROL_PATTERN.test(stripSqlComments(statement));
}

function isTriggerStart(words: string[]): boolean {
	return (
		words.length >= 2 &&
		words[0] === "CREATE" &&
		(words[1] === "TRIGGER" || ((words[1] === "TEMP" || words[1] === "TEMPORARY") && words[2] === "TRIGGER"))
	);
}

export function splitSqlStatements(sql: string): string[] {
	const statements: string[] = [];
	let current = "";
	let quote: string | null = null;
	let inBracketIdent = false;
	let headWords: string[] = [];
	let isTriggerStatement = false;
	let inTriggerBody = false;
	let triggerEnded = false;
	let triggerCaseDepth = 0;

	const resetStatementState = () => {
		current = "";
		headWords = [];
		isTriggerStatement = false;
		inTriggerBody = false;
		triggerEnded = false;
		triggerCaseDepth = 0;
	};

	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i];
		if (quote) {
			current += ch;
			if (ch === quote) {
				if (sql[i + 1] === quote) {
					current += sql[i + 1];
					i++;
				} else {
					quote = null;
				}
			}
			continue;
		}
		if (inBracketIdent) {
			current += ch;
			if (ch === "]") inBracketIdent = false;
			continue;
		}
		if (ch === "-" && sql[i + 1] === "-") {
			const newline = sql.indexOf("\n", i);
			const end = newline === -1 ? sql.length : newline;
			current += sql.slice(i, end);
			i = end - 1;
			continue;
		}
		if (ch === "/" && sql[i + 1] === "*") {
			const closeIdx = sql.indexOf("*/", i + 2);
			const end = closeIdx === -1 ? sql.length : closeIdx + 2;
			current += sql.slice(i, end);
			i = end - 1;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "[") {
			inBracketIdent = true;
			current += ch;
			continue;
		}
		if (/[A-Za-z_]/.test(ch)) {
			let j = i + 1;
			while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
			const word = sql.slice(i, j);
			const upper = word.toUpperCase();
			current += word;
			i = j - 1;

			if (headWords.length < 3) {
				headWords.push(upper);
				if (isTriggerStart(headWords)) isTriggerStatement = true;
			}
			if (isTriggerStatement && !triggerEnded) {
				if (!inTriggerBody && upper === "BEGIN") {
					inTriggerBody = true;
					triggerCaseDepth = 0;
				} else if (inTriggerBody) {
					if (upper === "CASE") {
						triggerCaseDepth++;
					} else if (upper === "END") {
						if (triggerCaseDepth > 0) {
							triggerCaseDepth--;
						} else {
							inTriggerBody = false;
							triggerEnded = true;
						}
					}
				}
			}
			continue;
		}
		if (ch === ";" && !inTriggerBody) {
			statements.push(current);
			resetStatementState();
			continue;
		}
		current += ch;
	}
	statements.push(current);

	return statements
		.map((statement) => statement.trim())
		.filter((statement) => stripSqlComments(statement) !== "");
}

export const USER_TABLE_FILTER = `type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> '${MIGRATION_TRACKING_TABLE.replace(/'/g, "''")}'`;

export type TableRowsOptions = {
	limit?: number;
	offset?: number;
	search?: string;
	sort?: string;
	direction?: "asc" | "desc";
};

// Builds the page and count queries for a table. Search matches any column as text. Sort only accepts real
// column names; otherwise rows are ordered by primary key so pages are stable. Values are always bound, never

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

export function quoteIdentifier(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

export type UserTableInfo = { name: string; columns: string[]; primaryKey: string | null };

export function rowKeyClause(table: UserTableInfo, rowKey: string): { sql: string; params: unknown[] } {
	const column = table.primaryKey ? quoteIdentifier(table.primaryKey) : "rowid";
	return { sql: `${column} = ?`, params: [rowKey] };
}

// Converts a JavaScript value into a bindable SQLite value. Booleans become 0 or 1; objects become JSON text.
export function toSqlValue(value: unknown): string | number | Uint8Array | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "number" || typeof value === "string") return value;
	return JSON.stringify(value);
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

const NUMBERED_MIGRATION = /^migrations\/(\d{4})_[a-z0-9_]+\.sql$/;
const MAX_MIGRATION_NUMBER = 9999;

// Returns the path of the next numbered migration, e.g. migrations/0003_add_notes.sql after 0002 exists.
// Existing migrations are never renamed or edited; a new change always gets a higher number.
export function nextMigrationPath(existingPaths: string[], name: string): string {
	let highest = 0;
	for (const path of existingPaths) {
		const match = NUMBERED_MIGRATION.exec(path);
		if (match) highest = Math.max(highest, Number(match[1]));
	}
	const next = highest + 1;
	if (next > MAX_MIGRATION_NUMBER) {
		throw new Error("This project has too many migrations to add another.");
	}
	return `migrations/${String(next).padStart(4, "0")}_${name}.sql`;
}

export const PG_USER_TABLE_FILTER = `schemaname = 'public' AND tablename <> '${MIGRATION_TRACKING_TABLE.replace(/'/g, "''")}'`;

// PostgreSQL row & pagination query builder ($1, $2, ... parameters; casts columns to TEXT for search).
export function buildPgTableRowsQuery(input: {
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
		const pattern = `%${escaped}%`;
		const conditions = input.columns.map((column, index) => {
			params.push(pattern);
			return `CAST(${quoteIdentifier(column)} AS TEXT) LIKE $${index + 1} ESCAPE '\\'`;
		});
		where = ` WHERE ${conditions.join(" OR ")}`;
	}
	const sortColumn = input.sort && input.columns.includes(input.sort) ? input.sort : input.primaryKey;
	const order = sortColumn
		? ` ORDER BY ${quoteIdentifier(sortColumn)} ${input.direction === "desc" ? "DESC" : "ASC"}`
		: "";
	return {
		sql: `SELECT * FROM ${quoted}${where}${order} LIMIT ${input.limit} OFFSET ${input.offset}`,
		params,
		countSql: `SELECT COUNT(*)::int AS count FROM ${quoted}${where}`,
	};
}

export function pgRowKeyClause(table: UserTableInfo, rowKey: string): { sql: string; params: unknown[] } {
	const column = table.primaryKey ? quoteIdentifier(table.primaryKey) : quoteIdentifier(table.columns[0] ?? "id");
	return { sql: `CAST(${column} AS TEXT) = $1`, params: [rowKey] };
}

export function toPgValue(value: unknown): string | number | boolean | Uint8Array | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") return value;
	if (value instanceof Uint8Array) return value;
	return JSON.stringify(value);
}

