// Browser storage for preview databases and their backups. IndexedDB is available in Chrome, Edge, Firefox and
// Safari. If it cannot be opened (some private windows), data is kept in memory for this tab only.

export type StoreName = "databases" | "backups" | "secrets" | "files";

const DB_NAME = "hambuilder-local";
// Version 2 added the secrets and files stores for the virtual cloud.
const DB_VERSION = 2;
const STORES: StoreName[] = ["databases", "backups", "secrets", "files"];

const memory: Record<StoreName, Map<string, unknown>> = {
	databases: new Map(),
	backups: new Map(),
	secrets: new Map(),
	files: new Map(),
};

let opening: Promise<IDBDatabase | null> | null = null;
let fellBack = false;
let persistRequested = false;

function openDatabase(): Promise<IDBDatabase | null> {
	if (fellBack || typeof indexedDB === "undefined") {
		fellBack = true;
		return Promise.resolve(null);
	}
	opening ??= new Promise<IDBDatabase | null>((resolve) => {
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.open(DB_NAME, DB_VERSION);
		} catch {
			fellBack = true;
			resolve(null);
			return;
		}
		request.onupgradeneeded = () => {
			for (const name of STORES) {
				if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => {
			fellBack = true;
			resolve(null);
		};
		request.onblocked = () => {
			fellBack = true;
			resolve(null);
		};
	});
	return opening;
}

// Asks the browser to keep this origin's data (Safari and Firefox may otherwise clear it under storage pressure).
async function requestPersistence(): Promise<void> {
	if (persistRequested) return;
	persistRequested = true;
	await navigator.storage?.persist?.().catch(() => false);
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

export async function storageMode(): Promise<"indexeddb" | "memory"> {
	return (await openDatabase()) ? "indexeddb" : "memory";
}

export async function readValue<T>(store: StoreName, key: string): Promise<T | undefined> {
	const db = await openDatabase();
	if (!db) return memory[store].get(key) as T | undefined;
	const transaction = db.transaction(store, "readonly");
	return requestResult(transaction.objectStore(store).get(key)) as Promise<T | undefined>;
}

export async function writeValue(store: StoreName, key: string, value: unknown): Promise<void> {
	await requestPersistence();
	const db = await openDatabase();
	if (!db) {
		memory[store].set(key, value);
		return;
	}
	const transaction = db.transaction(store, "readwrite");
	const finished = new Promise<void>((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onerror = () => reject(transaction.error);
		transaction.onabort = () => reject(transaction.error);
	});
	transaction.objectStore(store).put(value, key);
	await finished;
}

export async function deleteValue(store: StoreName, key: string): Promise<void> {
	const db = await openDatabase();
	if (!db) {
		memory[store].delete(key);
		return;
	}
	const transaction = db.transaction(store, "readwrite");
	transaction.objectStore(store).delete(key);
	await new Promise<void>((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onerror = () => reject(transaction.error);
	});
}

export async function listKeys(store: StoreName, prefix: string): Promise<string[]> {
	const db = await openDatabase();
	if (!db) return [...memory[store].keys()].filter((key) => key.startsWith(prefix));
	const transaction = db.transaction(store, "readonly");
	const keys = (await requestResult(transaction.objectStore(store).getAllKeys())) as IDBValidKey[];
	return keys.map(String).filter((key) => key.startsWith(prefix));
}
