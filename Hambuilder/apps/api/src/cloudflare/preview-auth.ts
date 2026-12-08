import type { PreviewAuthRequest, PreviewAuthResponse } from "@hambuilder/shared-types";
import { type CloudflareCredentials, executeD1Statement } from "./d1";

// Mirrors the auth in the fullstack template's src/worker.ts so the preview behaves like the deployed app.
const SESSION_DAYS = 14;
const PBKDF2_ITERATIONS = 100000;
const encoder = new TextEncoder();

export class PreviewAuthError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

type UserRow = { id: string; email: string; name: string };

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return bytes;
}

async function sha256Hex(value: string): Promise<string> {
	return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

async function derivePasswordHash(password: string, salt: Uint8Array): Promise<string> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
		key,
		256,
	);
	return toHex(new Uint8Array(bits));
}

async function hashPassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	return `${toHex(salt)}:${await derivePasswordHash(password, salt)}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const [saltHex, expected] = stored.split(":");
	if (!saltHex || !expected) return false;
	return (await derivePasswordHash(password, fromHex(saltHex))) === expected;
}

async function currentUser(
	credentials: CloudflareCredentials,
	databaseId: string,
	token: string | undefined,
): Promise<UserRow | null> {
	if (!token) return null;
	const [row] = await executeD1Statement(
		credentials,
		databaseId,
		"SELECT users.id, users.email, users.name FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = ? AND sessions.expires_at > ?",
		[await sha256Hex(token), new Date().toISOString()],
	);
	return (row as UserRow | undefined) ?? null;
}

async function startSession(credentials: CloudflareCredentials, databaseId: string, userId: string): Promise<string> {
	const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
	const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
	await executeD1Statement(credentials, databaseId, "INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)", [
		await sha256Hex(token),
		userId,
		expiresAt,
	]);
	return token;
}

// Runs one preview auth action against the project's preview database. Tokens are opaque session
// handles; only their SHA-256 hash is stored, as in the deployed worker.
export async function runPreviewAuth(
	credentials: CloudflareCredentials,
	databaseId: string,
	request: PreviewAuthRequest,
): Promise<PreviewAuthResponse> {
	if (request.action === "me") {
		const user = await currentUser(credentials, databaseId, request.token);
		return { user, token: null };
	}
	if (request.action === "logout") {
		if (request.token) {
			await executeD1Statement(credentials, databaseId, "DELETE FROM sessions WHERE id = ?", [
				await sha256Hex(request.token),
			]);
		}
		return { user: null, token: null };
	}

	const email = (request.email ?? "").trim().toLowerCase();
	const password = request.password ?? "";
	if (request.action === "signup") {
		if (!/^[^ @]+@[^ @]+\.[^ @]+$/.test(email)) throw new PreviewAuthError(400, "Enter a valid email address");
		if (password.length < 8) throw new PreviewAuthError(400, "Password must be at least 8 characters");
		const existing = await executeD1Statement(credentials, databaseId, "SELECT id FROM users WHERE email = ?", [email]);
		if (existing.length > 0) throw new PreviewAuthError(409, "An account with this email already exists");
		const id = crypto.randomUUID();
		const name = (request.name ?? "").trim().slice(0, 80) || email.split("@")[0];
		await executeD1Statement(
			credentials,
			databaseId,
			"INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)",
			[id, email, name, await hashPassword(password)],
		);
		const token = await startSession(credentials, databaseId, id);
		return { user: { id, email, name }, token };
	}

	const [row] = await executeD1Statement(
		credentials,
		databaseId,
		"SELECT id, email, name, password_hash FROM users WHERE email = ?",
		[email],
	);
	const account = row as (UserRow & { password_hash: string }) | undefined;
	if (!account || !(await verifyPassword(password, account.password_hash))) {
		throw new PreviewAuthError(401, "Email or password is incorrect");
	}
	const token = await startSession(credentials, databaseId, account.id);
	return { user: { id: account.id, email: account.email, name: account.name }, token };
}
