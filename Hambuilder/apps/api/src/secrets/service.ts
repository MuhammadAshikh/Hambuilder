import { type ProjectSecret, projectSecretNamePattern } from "@hambuilder/shared-types";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { projectSecret } from "../db/schema";

type Database = ReturnType<typeof drizzle>;

export const MAX_SECRETS_PER_PROJECT = 50;

// Bindings the deploy already declares. A secret with one of these names would collide with them.
const RESERVED_SECRET_NAMES = new Set(["DB", "HYPERDRIVE", "STORAGE", "SANDBOX", "ASSETS", "APP_ENV"]);

export class SecretError extends Error {
	constructor(
		readonly status: 400 | 503,
		message: string,
	) {
		super(message);
		this.name = "SecretError";
	}
}

export function validateSecretName(name: string): string | null {
	if (!projectSecretNamePattern.test(name)) {
		return "Secret names use uppercase letters, digits, and underscores, and start with a letter.";
	}
	if (RESERVED_SECRET_NAMES.has(name)) {
		return `${name} is reserved by Askanz. Choose another name.`;
	}
	return null;
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
	return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function importEncryptionKey(rawKey: string | undefined): Promise<CryptoKey> {
	if (!rawKey) {
		throw new SecretError(503, "Secrets are not configured. Set SECRETS_ENCRYPTION_KEY on the API Worker.");
	}
	let bytes: Uint8Array;
	try {
		bytes = fromBase64(rawKey);
	} catch {
		throw new SecretError(503, "SECRETS_ENCRYPTION_KEY must be base64 encoded.");
	}
	if (bytes.length !== 32) {
		throw new SecretError(503, "SECRETS_ENCRYPTION_KEY must decode to 32 bytes.");
	}
	return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptValue(rawKey: string | undefined, value: string) {
	const key = await importEncryptionKey(rawKey);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
	return { ciphertext: toBase64(new Uint8Array(encrypted)), iv: toBase64(iv) };
}

export async function decryptValue(rawKey: string | undefined, row: { ciphertext: string; iv: string }): Promise<string> {
	const key = await importEncryptionKey(rawKey);
	const decrypted = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: fromBase64(row.iv) },
		key,
		fromBase64(row.ciphertext),
	);
	return new TextDecoder().decode(decrypted);
}

export async function listProjectSecrets(db: Database, projectId: string): Promise<ProjectSecret[]> {
	const rows = await db
		.select({ name: projectSecret.name, updatedAt: projectSecret.updatedAt })
		.from(projectSecret)
		.where(eq(projectSecret.projectId, projectId))
		.orderBy(asc(projectSecret.name));
	return rows.map((row) => ({ name: row.name, updatedAt: row.updatedAt.toISOString() }));
}

export async function saveProjectSecret(
	db: Database,
	rawKey: string | undefined,
	input: { projectId: string; name: string; value: string },
): Promise<ProjectSecret> {
	const nameError = validateSecretName(input.name);
	if (nameError) throw new SecretError(400, nameError);

	const existing = await listProjectSecrets(db, input.projectId);
	const isNew = !existing.some((secret) => secret.name === input.name);
	if (isNew && existing.length >= MAX_SECRETS_PER_PROJECT) {
		throw new SecretError(400, `A project can have at most ${MAX_SECRETS_PER_PROJECT} secrets.`);
	}

	const { ciphertext, iv } = await encryptValue(rawKey, input.value);
	const now = new Date();
	await db
		.insert(projectSecret)
		.values({
			id: crypto.randomUUID(),
			projectId: input.projectId,
			name: input.name,
			ciphertext,
			iv,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [projectSecret.projectId, projectSecret.name],
			set: { ciphertext, iv, updatedAt: now },
		});
	return { name: input.name, updatedAt: now.toISOString() };
}

export async function deleteProjectSecret(db: Database, projectId: string, name: string): Promise<boolean> {
	const deleted = await db
		.delete(projectSecret)
		.where(and(eq(projectSecret.projectId, projectId), eq(projectSecret.name, name)))
		.returning({ id: projectSecret.id });
	return deleted.length > 0;
}

// Decrypts every secret for a deploy. Worker bindings replace the previous set on upload, so each
// deploy must carry all of the project's secrets, not only the ones that changed.
export async function loadSecretBindings(
	db: Database,
	rawKey: string | undefined,
	projectId: string,
): Promise<{ type: "secret_text"; name: string; text: string }[]> {
	const rows = await db
		.select({ name: projectSecret.name, ciphertext: projectSecret.ciphertext, iv: projectSecret.iv })
		.from(projectSecret)
		.where(eq(projectSecret.projectId, projectId));
	return Promise.all(
		rows.map(async (row) => ({
			type: "secret_text" as const,
			name: row.name,
			text: await decryptValue(rawKey, row),
		})),
	);
}
