// The preview's virtual cloud: secrets and uploaded files kept in the browser, next to the preview database.
// Nothing here leaves the browser. Secret values are stored as typed; they are never sent to the server.
import type { ProjectSecret } from "@hambuilder/shared-types";
import { listKeys, readValue, writeValue, deleteValue } from "./store";

export const VIRTUAL_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const VIRTUAL_ALLOWED_FILE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"application/pdf",
	"text/plain",
	"text/csv",
	"application/json",
];

type SecretRecord = { value: string; updatedAt: string };
type FileRecord = { id: string; name: string; mimeType: string; size: number; createdAt: string; bytes: Uint8Array };

// The checks the deployed app's POST /api/files applies. Returns the error to show, or null when the upload is allowed.
export function virtualUploadError(size: number, mimeType: string): { status: number; message: string } | null {
	if (size === 0) return { status: 400, message: "The file is empty" };
	if (size > VIRTUAL_MAX_FILE_BYTES) return { status: 413, message: "Files must be 5 MB or smaller" };
	if (!VIRTUAL_ALLOWED_FILE_TYPES.includes(mimeType)) return { status: 415, message: "This file type is not allowed" };
	return null;
}

// The same shape the deployed app's /api/files returns, so generated code reads it the same way.
export type VirtualFileMeta = { id: string; name: string; mime_type: string; size: number; created_at: string };

function fileMeta(record: FileRecord): VirtualFileMeta {
	return { id: record.id, name: record.name, mime_type: record.mimeType, size: record.size, created_at: record.createdAt };
}

// Secrets

export async function listVirtualSecrets(projectId: string): Promise<ProjectSecret[]> {
	const keys = await listKeys("secrets", `${projectId}/`);
	const records = await Promise.all(keys.map(async (key) => ({ key, record: await readValue<SecretRecord>("secrets", key) })));
	return records
		.flatMap(({ key, record }) => (record ? [{ name: key.slice(projectId.length + 1), updatedAt: record.updatedAt }] : []))
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Reads preview virtual secret values solely for in-browser Worker preview bindings. */
export async function readVirtualSecretsMap(projectId: string): Promise<Record<string, string>> {
	const keys = await listKeys("secrets", `${projectId}/`);
	const records = await Promise.all(keys.map(async (key) => ({ key, record: await readValue<SecretRecord>("secrets", key) })));
	const out: Record<string, string> = {};
	for (const { key, record } of records) {
		if (record) out[key.slice(projectId.length + 1)] = record.value;
	}
	return out;
}

export async function saveVirtualSecret(projectId: string, name: string, value: string): Promise<ProjectSecret> {
	const updatedAt = new Date().toISOString();
	await writeValue("secrets", `${projectId}/${name}`, { value, updatedAt } satisfies SecretRecord);
	return { name, updatedAt };
}

export async function deleteVirtualSecret(projectId: string, name: string): Promise<void> {
	await deleteValue("secrets", `${projectId}/${name}`);
}

// Files

export async function listVirtualFiles(projectId: string): Promise<VirtualFileMeta[]> {
	const keys = await listKeys("files", `${projectId}/`);
	const records = await Promise.all(keys.map((key) => readValue<FileRecord>("files", key)));
	return records
		.flatMap((record) => (record ? [fileMeta(record)] : []))
		.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export async function saveVirtualFile(
	projectId: string,
	input: { name: string; mimeType: string; bytes: Uint8Array },
): Promise<VirtualFileMeta> {
	const id = crypto.randomUUID();
	const record: FileRecord = {
		id,
		name: input.name,
		mimeType: input.mimeType,
		size: input.bytes.byteLength,
		createdAt: new Date().toISOString(),
		bytes: input.bytes,
	};
	await writeValue("files", `${projectId}/${id}`, record);
	return fileMeta(record);
}

export async function readVirtualFile(projectId: string, id: string): Promise<(VirtualFileMeta & { bytes: Uint8Array }) | null> {
	const record = await readValue<FileRecord>("files", `${projectId}/${id}`);
	return record ? { ...fileMeta(record), bytes: record.bytes } : null;
}

export async function deleteVirtualFile(projectId: string, id: string): Promise<boolean> {
	const key = `${projectId}/${id}`;
	if (!(await readValue("files", key))) return false;
	await deleteValue("files", key);
	return true;
}
