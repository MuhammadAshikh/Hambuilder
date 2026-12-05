const MAX_PROJECT_PATH_BYTES = 1024;
const encoder = new TextEncoder();

const FORBIDDEN_PATH_PATTERNS = [
	/^node_modules(\/|$)/i,
	/\/node_modules(\/|$)/i,
	/^\.git(\/|$)/i,
	/^\.wrangler(\/|$)/i,
	/(^|\/)\.env(\.|$)/i,
	/\.pem$/i,
	/\.key$/i,
];

export class InvalidProjectPathError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidProjectPathError";
	}
}

export function normalizeProjectPath(path: unknown): string {
	if (typeof path !== "string") {
		throw new InvalidProjectPathError("Project paths must be strings.");
	}

	if (path.length === 0) {
		throw new InvalidProjectPathError("Project paths cannot be empty.");
	}

	if (
		path.length > MAX_PROJECT_PATH_BYTES ||
		encoder.encode(path).byteLength > MAX_PROJECT_PATH_BYTES
	) {
		throw new InvalidProjectPathError("Project path exceeds 1024 bytes.");
	}

	if (
		path.startsWith("/") ||
		path.includes("\\") ||
		/[\u0000-\u001f\u007f]/u.test(path) ||
		/^[a-z]:/iu.test(path)
	) {
		throw new InvalidProjectPathError("Project paths must be relative POSIX paths.");
	}

	const segments = path.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
		throw new InvalidProjectPathError("Project paths cannot contain empty or dot segments.");
	}

	return segments.join("/");
}

export function assertSafeProjectFilePath(path: unknown): string {
	const normalized = normalizeProjectPath(path);
	if (FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) {
		throw new InvalidProjectPathError(
			`Path "${normalized}" is not allowed in source snapshots.`,
		);
	}
	return normalized;
}

export async function sha256Hex(content: string | Uint8Array): Promise<string> {
	const bytes = typeof content === "string" ? encoder.encode(content) : content;
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const digest = await crypto.subtle.digest("SHA-256", copy);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
