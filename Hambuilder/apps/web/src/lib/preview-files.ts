// Answers the generated app's /api/files requests from the preview's virtual cloud (browser storage).
// Uploads arrive as the bridge's encoded form body; downloads go back as bytes the bridge turns into a Response.
import { deleteVirtualFile, listVirtualFiles, readVirtualFile, saveVirtualFile, virtualUploadError } from "./local-db/cloud";

type FormEntry = { value: string } | { file: true; name: string; type: string; size: number; base64: string };
type EncodedForm = { __formData: Record<string, FormEntry> };

export type FilesApiResult = { status: number; body: unknown };

function decodeBase64(base64: string): Uint8Array {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

function parseForm(body: string | null): Record<string, FormEntry> | null {
	if (!body) return null;
	try {
		const parsed = JSON.parse(body) as Partial<EncodedForm>;
		return parsed.__formData ?? null;
	} catch {
		return null;
	}
}

// Same file-name rule as the deployed app: keep letters, digits, dots, spaces, dashes and underscores.
function safeName(name: string): string {
	return name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 200) || "file";
}

export async function answerPreviewFilesRequest(
	projectId: string,
	method: string,
	id: string | undefined,
	body: string | null,
): Promise<FilesApiResult> {
	if (id === undefined) {
		if (method === "GET") return { status: 200, body: await listVirtualFiles(projectId) };
		if (method !== "POST") return { status: 405, body: { error: `${method} is not supported for /api/files.` } };

		const form = parseForm(body);
		const entry = form?.file;
		if (!entry || !("file" in entry)) {
			return { status: 400, body: { error: "Attach a file in the file field" } };
		}
		const rejected = virtualUploadError(entry.size, entry.type);
		if (rejected) return { status: rejected.status, body: { error: rejected.message } };

		const saved = await saveVirtualFile(projectId, {
			name: safeName(entry.name),
			mimeType: entry.type,
			bytes: decodeBase64(entry.base64),
		});
		return { status: 201, body: { id: saved.id, name: saved.name, mime_type: saved.mime_type, size: saved.size } };
	}

	if (method === "GET") {
		const file = await readVirtualFile(projectId, id);
		if (!file) return { status: 404, body: { error: "Not found" } };
		// The bridge turns this into the file's bytes with the stored content type.
		let binary = "";
		for (let index = 0; index < file.bytes.length; index += 0x8000) {
			binary += String.fromCharCode(...file.bytes.subarray(index, index + 0x8000));
		}
		return { status: 200, body: { __binary: true, name: file.name, mimeType: file.mime_type, base64: btoa(binary) } };
	}
	if (method === "DELETE") {
		if (!(await deleteVirtualFile(projectId, id))) return { status: 404, body: { error: "Not found" } };
		return { status: 200, body: { ok: true } };
	}
	return { status: 405, body: { error: `${method} is not supported for /api/files/${id}.` } };
}
