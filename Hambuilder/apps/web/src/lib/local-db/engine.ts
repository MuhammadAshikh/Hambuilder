// The preview database: SQLite compiled to WebAssembly (sql.js), kept in memory and saved to IndexedDB.
// Works in every modern browser that supports WebAssembly, including Edge and Safari.
import initSqlJs, { type Database, type SqlJsStatic } from "sql.js";
import sqlWasmUrl from "sql.js/dist/sql-wasm-browser.wasm?url";
import { LocalApiError } from "./errors";
import { readValue, writeValue } from "./store";

export { LocalApiError };

const SAVE_DELAY_MS = 300;

let engine: Promise<SqlJsStatic> | null = null;

function loadEngine(): Promise<SqlJsStatic> {
	engine ??= initSqlJs({ locateFile: () => sqlWasmUrl });
	return engine;
}

const openDatabases = new Map<string, Promise<LocalDatabase>>();
const unsaved = new Set<LocalDatabase>();

export class LocalDatabase {
	private queue: Promise<unknown> = Promise.resolve();
	private timer: ReturnType<typeof setTimeout> | null = null;

	readonly projectId: string;
	private readonly sql: SqlJsStatic;
	private db: Database;

	private constructor(projectId: string, sql: SqlJsStatic, db: Database) {
		this.projectId = projectId;
		this.sql = sql;
		this.db = db;
	}

	static async load(projectId: string): Promise<LocalDatabase> {
		const [sql, bytes] = await Promise.all([loadEngine(), readValue<Uint8Array>("databases", projectId)]);
		return new LocalDatabase(projectId, sql, bytes ? new sql.Database(bytes) : new sql.Database());
	}

	// Operations run one at a time so reads and writes never interleave. Writes are saved shortly afterwards.
	run<T>(operation: (db: Database) => T, options: { write?: boolean } = {}): Promise<T> {
		const next = this.queue.then(() => operation(this.db));
		this.queue = next.catch(() => undefined);
		if (!options.write) return next;
		return next.finally(() => this.scheduleSave());
	}

	private scheduleSave(): void {
		unsaved.add(this);
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.save(), SAVE_DELAY_MS);
	}

	async save(): Promise<void> {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (!unsaved.has(this)) return;
		unsaved.delete(this);
		const bytes = await this.run((db) => db.export());
		await writeValue("databases", this.projectId, bytes);
	}

	snapshot(): Promise<Uint8Array> {
		return this.run((db) => db.export());
	}

	// Replaces the whole database, used when restoring a backup.
	async replace(bytes: Uint8Array): Promise<void> {
		await this.run(
			() => {
				this.db.close();
				this.db = new this.sql.Database(bytes);
			},
			{ write: true },
		);
		await this.save();
	}
}

export function localDatabase(projectId: string): Promise<LocalDatabase> {
	let existing = openDatabases.get(projectId);
	if (!existing) {
		existing = LocalDatabase.load(projectId);
		openDatabases.set(projectId, existing);
		existing.catch(() => openDatabases.delete(projectId));
	}
	return existing;
}

// Saves every database with unsaved changes. Runs when the tab is hidden or closed.
export async function flushPreviewDatabases(): Promise<void> {
	await Promise.all([...unsaved].map((database) => database.save()));
}

if (typeof window !== "undefined") {
	window.addEventListener("pagehide", () => void flushPreviewDatabases());
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "hidden") void flushPreviewDatabases();
	});
}
