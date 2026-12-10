// Bindings that the platform provides on every deploy. These are not user secrets.
const PLATFORM_BINDINGS = new Set(["DB", "STORAGE", "SANDBOX", "EMAIL", "ASSETS", "APP_ENV", "EMAIL_FROM"]);

// Names the project's server code reads from the Worker environment (c.env.NAME or env.NAME),
// excluding platform bindings. These are the secrets the Cloud Secret section should provide.
export function requiredSecretNames(files: Record<string, string>): string[] {
	const names = new Set<string>();
	for (const [path, content] of Object.entries(files)) {
		if (!/\.(ts|tsx|js|jsx|mjs)$/.test(path) || path.startsWith("node_modules/")) continue;
		// Matches c.env.NAME or a bare env.NAME, but not process.env.NAME.
		for (const match of content.matchAll(/(?<![\w.])(?:c\.)?env\.([A-Z][A-Z0-9_]*)\b/g)) {
			const name = match[1];
			if (!PLATFORM_BINDINGS.has(name)) names.add(name);
		}
	}
	return [...names].sort();
}

// True when the project's code calls the built-in email/password auth routes.
export function usesAuthRoutes(files: Record<string, string>): boolean {
	return Object.values(files).some((content) => content.includes("/api/auth/"));
}

// True when the project's server code reads the R2 storage binding.
export function usesStorageBinding(files: Record<string, string>): boolean {
	return Object.values(files).some((content) => /\benv\.STORAGE\b/.test(content));
}
