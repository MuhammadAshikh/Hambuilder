// Host-side PostgreSQL preview engine powered by WebAssembly PGlite and persisted in IndexedDB.
// Dynamically imported only when a Cloud Pro project opens so Normal Cloud pays zero bundle overhead.
import type { PGlite } from "@electric-sql/pglite";

const openPgDatabases = new Map<string, Promise<LocalPgDatabase>>();

async function createPGliteInstance(projectId: string, loadDataDir?: Blob): Promise<PGlite> {
	const { PGlite: PGliteCtor } = await import("@electric-sql/pglite");
	const hasIdb = typeof indexedDB !== "undefined";
	const dataDir = hasIdb ? `idb://hambuilder-pg-${projectId}` : undefined;
	const instance = new PGliteCtor({
		...(dataDir ? { dataDir } : {}),
		...(loadDataDir ? { loadDataDir } : {}),
	});
	await instance.waitReady;
	return instance;
}

export class LocalPgDatabase {
	private queue: Promise<unknown> = Promise.resolve();
	readonly projectId: string;
	private db: PGlite;

	private constructor(projectId: string, db: PGlite) {
		this.projectId = projectId;
		this.db = db;
	}

	static async load(projectId: string): Promise<LocalPgDatabase> {
		const db = await createPGliteInstance(projectId);
		return new LocalPgDatabase(projectId, db);
	}

	run<T>(operation: (db: PGlite) => Promise<T> | T): Promise<T> {
		const next = this.queue.then(() => operation(this.db));
		this.queue = next.catch(() => undefined);
		return next;
	}

	async snapshot(): Promise<Uint8Array> {
		return this.run(async (db) => {
			const blob = await db.dumpDataDir("none");
			return new Uint8Array(await blob.arrayBuffer());
		});
	}

	async replace(bytes: Uint8Array): Promise<void> {
		await this.run(async () => {
			await this.db.close().catch(() => undefined);
			if (typeof indexedDB !== "undefined") {
				await new Promise<void>((resolve) => {
					const req = indexedDB.deleteDatabase(`/pglite/hambuilder-pg-${this.projectId}`);
					req.onsuccess = () => resolve();
					req.onerror = () => resolve();
					req.onblocked = () => resolve();
				});
			}
			const copy = new Uint8Array(bytes.byteLength);
			copy.set(bytes);
			this.db = await createPGliteInstance(this.projectId, new Blob([copy], { type: "application/x-tar" }));
		});
	}
}

export function pgDatabase(projectId: string): Promise<LocalPgDatabase> {
	let existing = openPgDatabases.get(projectId);
	if (!existing) {
		existing = LocalPgDatabase.load(projectId);
		openPgDatabases.set(projectId, existing);
		existing.catch(() => openPgDatabases.delete(projectId));
	}
	return existing;
}
