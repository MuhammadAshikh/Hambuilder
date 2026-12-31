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
	postgres: "4.4.0",
	zod: "4.3.6",
};

export const MAX_MANIFEST_DEPENDENCIES = 80;

// "invalid": the manifest or a name is malformed. "unpinnable": a version range that cannot be pinned.
// "missing": a package is imported but not declared. "unresolvable": no trusted version exists for it.
// "peer-conflict": a package's React peer range excludes the app's React version.
export type DependencyErrorCode = "invalid" | "unpinnable" | "missing" | "unresolvable" | "peer-conflict" | "limit";

export class DependencyError extends Error {
	readonly code: DependencyErrorCode;
	constructor(message: string, code: DependencyErrorCode = "invalid") {
		super(message);
		this.name = "DependencyError";
		this.code = code;
	}
}

export type ResolvedDependency = { version: string; source: "manifest" | "catalog" };

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

export function isValidPackageName(name: string): boolean {
	return PACKAGE_NAME.test(name);
}
// "1.2.3", "^1.2.3" or "~1.2.3" with optional prerelease. Ranges pin to the version they name.
const VERSION_SPEC = /^[\^~]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

// Returns the exact version a manifest specifier pins to, or null when the specifier is not pinnable
// (for example "latest", "*", ">=1", "^5", a git URL or a file path).
export function pinnedVersionOf(spec: unknown): string | null {
	if (typeof spec !== "string") return null;
	const match = VERSION_SPEC.exec(spec.trim());
	return match ? match[1] : null;
}

// Resolves the package versions a project uses. Throws DependencyError with a message the user can act on.
export function resolveDependencyVersions(manifest: Record<string, string> = {}): Map<string, ResolvedDependency> {
	const names = Object.keys(manifest);
	if (names.length > MAX_MANIFEST_DEPENDENCIES) {
		throw new DependencyError(`A project may list at most ${MAX_MANIFEST_DEPENDENCIES} dependencies.`, "limit");
	}
	const resolved = new Map<string, ResolvedDependency>();
	for (const name of names) {
		if (!PACKAGE_NAME.test(name)) throw new DependencyError(`"${name}" is not a valid package name.`, "invalid");
		const version = pinnedVersionOf(manifest[name]);
		if (!version) {
			throw new DependencyError(
				`"${name}" uses version "${manifest[name]}", which cannot be pinned. Use an exact version such as "${CATALOG_VERSIONS[name] ?? "1.0.0"}".`,
				"unpinnable",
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
		throw new DependencyError(`react-dom must use the same version as react (${sharedVersion}).`, "peer-conflict");
	}
	return resolved;
}

// Returns the exact version for a package the code imports, or throws when the package is not pinned.
export function requirePinnedVersion(resolved: Map<string, ResolvedDependency>, name: string): string {
	const dependency = resolved.get(name);
	if (!dependency) {
		throw new DependencyError(`The app imports "${name}", which is not listed in package.json with an exact version.`, "missing");
	}
	return dependency.version;
}

// Package name of an import specifier ("@scope/pkg/sub" -> "@scope/pkg").
export function packageNameOf(spec: string): string {
	const parts = spec.split("/");
	return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// Package name for a bare import such as "react-router/x" or "@scope/pkg". Null for relative, alias,
// absolute, URL and Node built-in specifiers.
export function packageNameOfSpecifier(specifier: string): string | null {
	if (/^(\.{1,2}(\/|$)|\/|@\/|~\/|node:|https?:|data:|blob:)/.test(specifier)) return null;
	const name = packageNameOf(specifier);
	return isValidPackageName(name) ? name : null;
}

const SOURCE_FILE = /\.(tsx?|jsx?|mjs)$/;
// Static import, re-export and side-effect import statements ("import 'x'" has no "from" clause, which the optional
// group allows). "import type" and "export type" are erased by the compiler, so they are flagged for callers that
// only need run-time packages.
const STATIC_IMPORT = /\b(import|export)\s+(type\s+)?(?:[\w*{}\s,$]*?\s+from\s+)?["']([^"'\n]+)["']/g;
const DYNAMIC_IMPORT = /\bimport\(\s*["']([^"'\n]+)["']\s*\)/g;

export type ImportSpecifier = { specifier: string; typeOnly: boolean };

// Every module specifier a source file references: static imports and re-exports, side-effect imports and
// dynamic import(). The one parser shared by the builder, the sync and the generation checks.
export function importSpecifiersOf(content: string): ImportSpecifier[] {
	const found: ImportSpecifier[] = [];
	for (const match of content.matchAll(STATIC_IMPORT)) found.push({ specifier: match[3], typeOnly: Boolean(match[2]) });
	for (const match of content.matchAll(DYNAMIC_IMPORT)) found.push({ specifier: match[1], typeOnly: false });
	return found;
}

// True for files whose imports the builder reads (TypeScript and JavaScript sources).
export function isSourceFilePath(path: string): boolean {
	return SOURCE_FILE.test(path);
}

// Bare package names that the given source files import at run time. Type-only imports are ignored.
export function collectPackageImports(files: ReadonlyArray<{ path: string; content: string }>): Set<string> {
	const names = new Set<string>();
	for (const file of files) {
		if (!isSourceFilePath(file.path)) continue;
		for (const { specifier, typeOnly } of importSpecifiersOf(file.content)) {
			if (typeOnly) continue;
			const name = packageNameOfSpecifier(specifier);
			if (name) names.add(name);
		}
	}
	return names;
}

// Exact versions for every manifest entry, in name order. Used to write normalized manifests.
export function normalizeManifest(manifest: Record<string, string>): Record<string, string> {
	const resolved = resolveDependencyVersions(manifest);
	const names = Object.keys(manifest).sort();
	return Object.fromEntries(names.map((name) => [name, resolved.get(name)?.version ?? ""]));
}
