// Sign-up, sign-in and sessions for the preview. Same behaviour as the deployed app's /api/auth routes:
// email and password, PBKDF2 password hashes, and sessions stored hashed in the users and sessions tables.
import type { PreviewAuthRequest, PreviewAuthResponse } from "@hambuilder/shared-types";
import { sha256Hex } from "@hambuilder/virtual-fs";
import type { Database } from "sql.js";
import { queryRows } from "./operations";
import { LocalApiError } from "./errors";
import { localDatabase, type LocalDatabase } from "./engine";

const PBKDF2_ITERATIONS = 100_000;
const SESSION_DAYS = 14;
const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
	return Uint8Array.from(hex.match(/.{2}/g) ?? [], (pair) => parseInt(pair, 16));
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
		key,
		256,
	);
	return new Uint8Array(bits);
}

async function hashPassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const hash = await derive(password, salt, PBKDF2_ITERATIONS);
	return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(hash)}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const [scheme, iterations, saltHex, hashHex] = stored.split("$");
	if (scheme !== "pbkdf2-sha256" || !iterations || !saltHex || !hashHex) return false;
	const actual = await derive(password, fromHex(saltHex), Number(iterations));
	const expected = fromHex(hashHex);
	if (actual.length !== expected.length) return false;
	let difference = 0;
	for (let index = 0; index < actual.length; index++) difference |= actual[index] ^ expected[index];
	return difference === 0;
}

function requireAuthTables(db: Database): void {
	const found = queryRows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'sessions')");
	if (found.length < 2) {
		throw new LocalApiError(404, "Sign-in is not set up in this app yet. Ask the builder to add sign-in.");
	}
}

function userFromRow(row: Record<string, unknown>) {
	return { id: String(row.id), email: String(row.email), name: String(row.name) };
}

async function startSession(database: LocalDatabase, userId: string): Promise<string> {
	const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
	const sessionId = await sha256Hex(token);
	const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
	await database.run(
		(db) => queryRows(db, "INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)", [sessionId, userId, expiresAt]),
		{ write: true },
	);
	return token;
}

export async function runLocalAuth(projectId: string, request: PreviewAuthRequest): Promise<PreviewAuthResponse> {
	const database = await localDatabase(projectId);

	if (request.action === "me") {
		if (!request.token) return { user: null, token: null };
		const sessionId = await sha256Hex(request.token);
		const row = await database.run((db) => {
			requireAuthTables(db);
			return queryRows(
				db,
				"SELECT users.id, users.email, users.name FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = ? AND sessions.expires_at > ?",
				[sessionId, new Date().toISOString()],
			)[0];
		});
		return { user: row ? userFromRow(row) : null, token: null };
	}

	if (request.action === "logout") {
		if (request.token) {
			const sessionId = await sha256Hex(request.token);
			await database.run((db) => queryRows(db, "DELETE FROM sessions WHERE id = ?", [sessionId]), { write: true });
		}
		return { user: null, token: null };
	}

	const email = (request.email ?? "").trim().toLowerCase();
	const password = request.password ?? "";

	if (request.action === "signup") {
		if (!/^[^ @]+@[^ @]+\.[^ @]+$/.test(email)) throw new LocalApiError(400, "Enter a valid email address");
		if (password.length < 8) throw new LocalApiError(400, "Password must be at least 8 characters");
		const passwordHash = await hashPassword(password);
		const id = crypto.randomUUID();
		const name = (request.name ?? "").trim().slice(0, 80) || email.split("@")[0];
		await database.run(
			(db) => {
				requireAuthTables(db);
				const existing = queryRows(db, "SELECT id FROM users WHERE email = ?", [email]);
				if (existing.length > 0) throw new LocalApiError(409, "An account with this email already exists");
				queryRows(db, "INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, ?)", [id, email, name, passwordHash]);
			},
			{ write: true },
		);
		const token = await startSession(database, id);
		return { user: { id, email, name }, token };
	}

	const row = await database.run((db) => {
		requireAuthTables(db);
		return queryRows(db, "SELECT id, email, name, password_hash FROM users WHERE email = ?", [email])[0];
	});
	if (!row || !(await verifyPassword(password, String(row.password_hash)))) {
		throw new LocalApiError(401, "Email or password is incorrect");
	}
	const token = await startSession(database, String(row.id));
	return { user: userFromRow(row), token };
}
