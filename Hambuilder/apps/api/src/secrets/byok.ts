import type { ByokStatus } from "@hambuilder/shared-types";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { userAiKey } from "../db/schema";
import { decryptValue, encryptValue, SecretError } from "./service";

type Database = ReturnType<typeof drizzle>;

const ANTHROPIC_KEY_PATTERN = /^sk-ant-[A-Za-z0-9_-]{8,}$/;

export function validateAnthropicByokKey(rawKey: string): string {
	const trimmed = rawKey.trim();
	if (!ANTHROPIC_KEY_PATTERN.test(trimmed) || trimmed.length > 512) {
		throw new SecretError(400, "Enter a valid Anthropic API key starting with sk-ant-.");
	}
	return trimmed;
}

export function maskByokHint(apiKey: string): string {
	const suffix = apiKey.slice(-4);
	return `sk-ant-...${suffix}`;
}

export async function getUserByokStatus(db: Database, userId: string): Promise<ByokStatus> {
	const [row] = await db
		.select({
			provider: userAiKey.provider,
			maskedHint: userAiKey.maskedHint,
			enabled: userAiKey.enabled,
			updatedAt: userAiKey.updatedAt,
		})
		.from(userAiKey)
		.where(eq(userAiKey.userId, userId))
		.limit(1);

	if (!row) {
		return {
			configured: false,
			enabled: false,
			provider: "anthropic",
			maskedHint: null,
			updatedAt: null,
		};
	}

	return {
		configured: true,
		enabled: row.enabled,
		provider: row.provider,
		maskedHint: row.maskedHint,
		updatedAt: row.updatedAt.toISOString(),
	};
}

export async function saveUserByokKey(
	db: Database,
	rawEncryptionKey: string | undefined,
	input: { userId: string; apiKey: string; enabled?: boolean },
): Promise<ByokStatus> {
	const normalized = validateAnthropicByokKey(input.apiKey);
	const maskedHint = maskByokHint(normalized);
	const { ciphertext, iv } = await encryptValue(rawEncryptionKey, normalized);
	const now = new Date();
	const enabled = input.enabled ?? true;

	await db
		.insert(userAiKey)
		.values({
			userId: input.userId,
			provider: "anthropic",
			ciphertext,
			iv,
			maskedHint,
			enabled,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [userAiKey.userId],
			set: {
				ciphertext,
				iv,
				maskedHint,
				enabled,
				updatedAt: now,
			},
		});

	return {
		configured: true,
		enabled,
		provider: "anthropic",
		maskedHint,
		updatedAt: now.toISOString(),
	};
}

export async function setUserByokEnabled(db: Database, userId: string, enabled: boolean): Promise<ByokStatus | null> {
	const now = new Date();
	const updated = await db
		.update(userAiKey)
		.set({ enabled, updatedAt: now })
		.where(eq(userAiKey.userId, userId))
		.returning({
			provider: userAiKey.provider,
			maskedHint: userAiKey.maskedHint,
			enabled: userAiKey.enabled,
			updatedAt: userAiKey.updatedAt,
		});

	const row = updated[0];
	if (!row) return null;

	return {
		configured: true,
		enabled: row.enabled,
		provider: row.provider,
		maskedHint: row.maskedHint,
		updatedAt: row.updatedAt.toISOString(),
	};
}

export async function deleteUserByokKey(db: Database, userId: string): Promise<boolean> {
	const deleted = await db
		.delete(userAiKey)
		.where(eq(userAiKey.userId, userId))
		.returning({ userId: userAiKey.userId });
	return deleted.length > 0;
}

export async function resolveEffectiveAnthropicKey(
	db: Database,
	env: { ANTHROPIC_API_KEY?: string; SECRETS_ENCRYPTION_KEY?: string },
	userId: string,
): Promise<{ apiKey: string | undefined; isByok: boolean }> {
	const [row] = await db
		.select({
			ciphertext: userAiKey.ciphertext,
			iv: userAiKey.iv,
			enabled: userAiKey.enabled,
		})
		.from(userAiKey)
		.where(eq(userAiKey.userId, userId))
		.limit(1);

	if (row && row.enabled) {
		try {
			const apiKey = await decryptValue(env.SECRETS_ENCRYPTION_KEY, {
				ciphertext: row.ciphertext,
				iv: row.iv,
			});
			return { apiKey, isByok: true };
		} catch (error) {
			if (error instanceof SecretError) throw error;
			throw new SecretError(503, "Your saved BYOK key could not be decrypted. Remove and re-save it in settings.");
		}
	}

	return { apiKey: env.ANTHROPIC_API_KEY, isByok: false };
}
