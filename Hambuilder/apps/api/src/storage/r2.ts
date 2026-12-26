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
	generationPrefix(orgId: string, projectId: string, runId: string) {
		return `tenants/${orgId}/projects/${projectId}/generations/${runId}`;
	},
	generationRequest(orgId: string, projectId: string, runId: string) {
		return `tenants/${orgId}/projects/${projectId}/generations/${runId}/request.json`;
	},
	generationPhase(orgId: string, projectId: string, runId: string, phaseKey: string) {
		return `tenants/${orgId}/projects/${projectId}/generations/${runId}/phases/${phaseKey}.json`;
	},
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
	deploymentLock(projectId: string, deploymentId: string) {
		return `projects/${projectId}/deployments/${deploymentId}/dependency-lock.json`;
	},
	deploymentScript(projectId: string, deploymentId: string) {
		return `projects/${projectId}/deployments/${deploymentId}/worker.js`;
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

// Package files fetched from the ESM CDN. Content is stored once per SHA-256 (immutable blobs), and a separate
// index maps each source URL to its hash. Public npm code only: no tenant data is stored here, so the store is shared.
// Every read re-hashes the blob, so corrupted or swapped objects are treated as misses and fetched again.
type ObjectStore = Pick<R2Bucket, "get" | "put" | "head">;

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const packageStoreKeys = {
	blob(sha256: string) {
		return `packages/sha256/${sha256}.js`;
	},
	async index(url: string) {
		return `packages/index/${await sha256Hex(url)}.json`;
	},
};

export function r2ModuleCache(bucket: ObjectStore) {
	return {
		async get(url: string): Promise<string | undefined> {
			const indexObject = await bucket.get(await packageStoreKeys.index(url));
			if (!indexObject) return undefined;
			let sha256: unknown;
			try {
				sha256 = (JSON.parse(await indexObject.text()) as { sha256?: unknown }).sha256;
			} catch {
				return undefined;
			}
			if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return undefined;
			const blob = await bucket.get(packageStoreKeys.blob(sha256));
			if (!blob) return undefined;
			const text = await blob.text();
			return (await sha256Hex(text)) === sha256 ? text : undefined;
		},
		async put(url: string, text: string): Promise<void> {
			const sha256 = await sha256Hex(text);
			const key = packageStoreKeys.blob(sha256);
			// Write the blob only when it is missing or does not match, so a corrupted blob gets repaired.
			const existing = await bucket.get(key);
			if (!existing || (await sha256Hex(await existing.text())) !== sha256) {
				await bucket.put(key, text, {
					httpMetadata: { contentType: "text/javascript; charset=utf-8" },
					customMetadata: { sha256 },
				});
			}
			await bucket.put(await packageStoreKeys.index(url), JSON.stringify({ url, sha256 }), {
				httpMetadata: { contentType: "application/json" },
			});
		},
	};
}
