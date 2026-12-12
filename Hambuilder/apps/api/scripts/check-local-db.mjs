// Checks the browser preview database logic (the same operations the Builder runs in the browser) using sql.js.
// Run with: node scripts/check-local-db.mjs (after the bundle step below builds ops.mjs).
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import initSqlJs from "sql.js";

const ops = await import(pathToFileURL(resolve(import.meta.dirname, "local-db-ops.mjs")).href);
const SQL = await initSqlJs();
const fresh = () => new SQL.Database();

const migrations = [
	{ path: "migrations/0001_init.sql", content: "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER DEFAULT 0);" },
	{ path: "migrations/0002_seed.sql", content: "INSERT INTO notes (title) VALUES ('first'), ('second');" },
];
const checks = [];
const check = (name, fn) => checks.push({ name, fn });

check("applies migrations once and records them", async () => {
	const db = fresh();
	const prepared = await ops.prepareMigrations(migrations);
	assert.deepEqual(ops.applyPreparedMigrations(db, prepared), ["migrations/0001_init.sql", "migrations/0002_seed.sql"]);
	assert.deepEqual(ops.applyPreparedMigrations(db, prepared), []);
	assert.deepEqual(ops.listTables(db), [{ name: "notes", rowCount: 2 }]);
});

check("rejects a migration edited after it was applied", async () => {
	const db = fresh();
	ops.applyPreparedMigrations(db, await ops.prepareMigrations(migrations));
	const edited = await ops.prepareMigrations([{ ...migrations[0], content: "CREATE TABLE notes (id INTEGER PRIMARY KEY);" }]);
	assert.throws(() => ops.applyPreparedMigrations(db, edited), /edited after it was applied/);
});

check("rolls back a batch when one migration fails", async () => {
	const db = fresh();
	const broken = await ops.prepareMigrations([
		{ path: "migrations/0001_ok.sql", content: "CREATE TABLE ok_table (id INTEGER);" },
		{ path: "migrations/0002_bad.sql", content: "CREATE TABLE ok_table (id INTEGER);" },
	]);
	assert.throws(() => ops.applyPreparedMigrations(db, broken));
	assert.deepEqual(ops.listTables(db), []);
});

check("creates, reads, updates and deletes rows by primary key", async () => {
	const db = fresh();
	ops.applyPreparedMigrations(db, await ops.prepareMigrations(migrations));
	const created = ops.insertRow(db, "notes", { title: "third", done: true });
	assert.equal(created.title, "third");
	assert.equal(created.done, 1);
	const id = String(created.id);
	assert.equal(ops.readRow(db, "notes", id).title, "third");
	assert.equal(ops.updateRow(db, "notes", id, { done: 0 }).done, 0);
	assert.equal(ops.deleteRow(db, "notes", id).title, "third");
	assert.equal(ops.readRow(db, "notes", id), null);
});

check("rejects unknown columns", async () => {
	const db = fresh();
	ops.applyPreparedMigrations(db, await ops.prepareMigrations(migrations));
	assert.throws(() => ops.insertRow(db, "notes", { nope: 1 }), /Unknown column/);
});

check("pages and searches table rows", async () => {
	const db = fresh();
	ops.applyPreparedMigrations(db, await ops.prepareMigrations(migrations));
	const page = ops.readTable(db, "notes", { limit: 1, offset: 0, search: "sec" });
	assert.equal(page.rows.length, 1);
	assert.equal(page.totalRows, 1);
	assert.equal(page.primaryKey, "id");
});

check("runs SQL and returns the last statement's rows", async () => {
	const db = fresh();
	ops.applyPreparedMigrations(db, await ops.prepareMigrations(migrations));
	const result = ops.runSql(db, "SELECT title FROM notes ORDER BY id;");
	assert.deepEqual(result.columns, ["title"]);
	assert.deepEqual(result.rows, [{ title: "first" }, { title: "second" }]);
});

check("allows only one read-only SELECT for questions", async () => {
	const db = fresh();
	ops.applyPreparedMigrations(db, await ops.prepareMigrations(migrations));
	assert.deepEqual(ops.runReadOnlySelect(db, "SELECT COUNT(*) AS total FROM notes").rows, [{ total: 2 }]);
	assert.throws(() => ops.runReadOnlySelect(db, "DELETE FROM notes"));
});

let failed = 0;
for (const { name, fn } of checks) {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (error) {
		failed += 1;
		console.log(`FAIL ${name}\n     ${error.message}`);
	}
}
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
