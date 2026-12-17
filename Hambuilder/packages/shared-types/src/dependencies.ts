// Deterministic dependency resolution shared by the browser preview and the API build, so both
// load exactly the same package versions. Nothing here queries a registry or falls back to "latest".

// Versions for packages the builder knows about. A project may pin a different version in package.json;
// the manifest's pin wins for that project. react and react-dom always share one version.
export const CATALOG_VERSIONS: Readonly<Record<string, string>> = {
	react: "19.3.1",
	"react-dom": "19.3.1",
	"react-router-dom": "7.5.0",
	"lucide-react": "0.577.0",
	hono: "4.12.9",
	zod: "4.3.6",
};

export const MAX_MANIFEST_DEPENDENCIES = 80;

export class DependencyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DependencyError";
	}
}

export type ResolvedDependency = { version: string; source: "manifest" | "catalog" };

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
// "1.2.3", "^1.2.3" or "~1.2.3" with optional prerelease. Ranges pin to the version they name.
const VERSION_SPEC = /^[\^~]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

// Returns the exact version a manifest specifier pins to, or null when the specifier is not pinnable
// (for example "latest", "*", ">=1", "^5", a git URL or a file path).
export function pinnedVersionOf(spec: string): string | null {
	const match = VERSION_SPEC.exec(spec.trim());
	return match ? match[1] : null;
}

// Resolves the package versions a project uses. Throws DependencyError with a message the user can act on.
export function resolveDependencyVersions(manifest: Record<string, string> = {}): Map<string, ResolvedDependency> {
	const names = Object.keys(manifest);
	if (names.length > MAX_MANIFEST_DEPENDENCIES) {
		throw new DependencyError(`A project may list at most ${MAX_MANIFEST_DEPENDENCIES} dependencies.`);
	}
	const resolved = new Map<string, ResolvedDependency>();
	for (const name of names) {
		if (!PACKAGE_NAME.test(name)) throw new DependencyError(`"${name}" is not a valid package name.`);
		const version = pinnedVersionOf(manifest[name]);
		if (!version) {
			throw new DependencyError(
				`"${name}" uses version "${manifest[name]}", which cannot be pinned. Use an exact version such as "${CATALOG_VERSIONS[name] ?? "1.0.0"}".`,
			);
		}
		resolved.set(name, { version, source: "manifest" });
	}
	for (const [name, version] of Object.entries(CATALOG_VERSIONS)) {
		if (!resolved.has(name) && name !== "react-dom") resolved.set(name, { version, source: "catalog" });
	}
	const react = resolved.get("react");
	const reactDom = resolved.get("react-dom");
	const sharedVersion = react?.version ?? CATALOG_VERSIONS.react;
	if (!reactDom) {
		resolved.set("react-dom", { version: sharedVersion, source: react ? "manifest" : "catalog" });
	} else if (reactDom.version !== sharedVersion) {
		throw new DependencyError(`react-dom must use the same version as react (${sharedVersion}).`);
	}
	return resolved;
}

// Returns the exact version for a package the code imports, or throws when the package is not pinned.
export function requirePinnedVersion(resolved: Map<string, ResolvedDependency>, name: string): string {
	const dependency = resolved.get(name);
	if (!dependency) {
		throw new DependencyError(`The app imports "${name}", which is not listed in package.json with an exact version.`);
	}
	return dependency.version;
}

// Package name of an import specifier ("@scope/pkg/sub" -> "@scope/pkg").
export function packageNameOf(spec: string): string {
	const parts = spec.split("/");
	return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// Exact versions for every manifest entry, in name order. Used to write normalized manifests.
export function normalizeManifest(manifest: Record<string, string>): Record<string, string> {
	const resolved = resolveDependencyVersions(manifest);
	const names = Object.keys(manifest).sort();
	return Object.fromEntries(names.map((name) => [name, resolved.get(name)?.version ?? ""]));
}
