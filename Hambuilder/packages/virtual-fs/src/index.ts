const MAX_PROJECT_PATH_BYTES = 1024;
const encoder = new TextEncoder();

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
