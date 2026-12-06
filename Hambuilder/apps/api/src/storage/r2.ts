export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_PROJECT_STORAGE_BYTES = 50 * 1024 * 1024;

export class StorageUnavailableError extends Error {
	constructor() {
		super("Object storage (R2) is not configured for this environment.");
		this.name = "StorageUnavailableError";
	}
}

export class StorageQuotaExceededError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StorageQuotaExceededError";
	}
}

export function requireStorageBucket(bucket: R2Bucket | undefined): R2Bucket {
	if (!bucket) {
		throw new StorageUnavailableError();
	}
	return bucket;
}

export const r2Keys = {
	blob(orgId: string, projectId: string, sha256: string) {
		return `tenants/${orgId}/projects/${projectId}/blobs/${sha256}`;
	},
	versionManifest(orgId: string, projectId: string, versionId: string) {
		return `tenants/${orgId}/projects/${projectId}/versions/${versionId}/manifest.json`;
	},
	buildArtifact(orgId: string, projectId: string, buildId: string, file: string) {
		return `tenants/${orgId}/projects/${projectId}/builds/${buildId}/${file}`;
	},
	backup(orgId: string, projectId: string, environment: string, timestamp: string) {
		return `tenants/${orgId}/projects/${projectId}/backups/${environment}/${timestamp}.sql`;
	},
	templateFile(templateId: string, version: string, path: string) {
		return `templates/${templateId}/${version}/${path}`;
	},
};

export async function putDeduplicatedBlob(
	bucket: R2Bucket,
	orgId: string,
	projectId: string,
	sha256: string,
	content: string,
): Promise<{ key: string; deduplicated: boolean; sizeBytes: number }> {
	const bytes = new TextEncoder().encode(content);
	if (bytes.byteLength > MAX_FILE_BYTES) {
		throw new StorageQuotaExceededError(
			`File exceeds maximum allowed size of ${MAX_FILE_BYTES} bytes.`,
		);
	}

	const key = r2Keys.blob(orgId, projectId, sha256);
	const existing = await bucket.head(key);
	if (existing) {
		return { key, deduplicated: true, sizeBytes: bytes.byteLength };
	}

	await bucket.put(key, bytes, {
		httpMetadata: { contentType: "text/plain; charset=utf-8" },
		customMetadata: { orgId, projectId, sha256 },
	});
	return { key, deduplicated: false, sizeBytes: bytes.byteLength };
}
