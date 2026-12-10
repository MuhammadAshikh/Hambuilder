import { parse, type ParserPlugin } from "@babel/parser";

// Parses generated source files so syntax errors are caught before a revision is saved.
export function findSyntaxErrors(files: { path: string; content: string }[]): string[] {
	const errors: string[] = [];
	for (const file of files) {
		const plugins = syntaxPluginsFor(file.path);
		if (!plugins) continue;
		try {
			parse(file.content, { sourceType: "module", plugins, errorRecovery: false });
		} catch (error) {
			const message = error instanceof Error ? error.message : "syntax error";
			errors.push(`${file.path}: ${message}`);
		}
	}
	return errors;
}

function syntaxPluginsFor(path: string): ParserPlugin[] | null {
	if (path.endsWith(".tsx")) return ["typescript", "jsx"];
	if (path.endsWith(".ts")) return ["typescript"];
	if (path.endsWith(".jsx") || path.endsWith(".js")) return ["jsx"];
	return null;
}

const SOURCE_PATTERN = /\.(tsx?|jsx?|mjs)$/;
const RESOLVE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".css", ".json"];
const RESOLVE_INDEX_FILES = ["index.tsx", "index.ts", "index.jsx", "index.js"];
const IMPORT_SPECIFIER_PATTERN =
	/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"'\n]+)["']/g;

function directoryOf(path: string): string {
	const index = path.lastIndexOf("/");
	return index === -1 ? "" : path.slice(0, index);
}

function normalizePath(path: string): string {
	const out: string[] = [];
	for (const segment of path.split("/")) {
		if (!segment || segment === ".") continue;
		if (segment === "..") out.pop();
		else out.push(segment);
	}
	return out.join("/");
}

// Package name for a bare import such as "react-router-dom/x" or "@scope/pkg". Null for relative and alias paths.
export function packageNameOfSpecifier(specifier: string): string | null {
	if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("@/")) return null;
	if (specifier.startsWith("node:")) return null;
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// Names declared in a package.json's dependencies and devDependencies, or null when there is no package.json.
export function declaredPackageNames(packageJson: string | null | undefined): Set<string> | null {
	if (!packageJson) return null;
	try {
		const parsed = JSON.parse(packageJson) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
		return new Set([...Object.keys(parsed.dependencies ?? {}), ...Object.keys(parsed.devDependencies ?? {})]);
	} catch {
		return null;
	}
}

// Finds imports in one source file that cannot be satisfied: relative or "@/" paths with no matching project file,
// and packages that package.json does not declare. Generated apps must not ship broken imports.
export function findImportProblems(
	file: { path: string; content: string },
	knownPaths: ReadonlySet<string>,
	declaredPackages: ReadonlySet<string> | null,
): string[] {
	if (!SOURCE_PATTERN.test(file.path)) return [];
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const match of file.content.matchAll(IMPORT_SPECIFIER_PATTERN)) {
		const specifier = match[1];
		if (seen.has(specifier)) continue;
		seen.add(specifier);
		if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("@/")) {
			const base = specifier.startsWith("@/")
				? normalizePath(`src/${specifier.slice(2)}`)
				: normalizePath(`${directoryOf(file.path)}/${specifier}`);
			const candidates = [
				base,
				...RESOLVE_EXTENSIONS.map((extension) => `${base}${extension}`),
				...RESOLVE_INDEX_FILES.map((index) => `${base}/${index}`),
			];
			if (!candidates.some((candidate) => knownPaths.has(candidate))) {
				problems.push(`${file.path}: cannot find module "${specifier}". Create that file or fix the import path.`);
			}
			continue;
		}
		const name = packageNameOfSpecifier(specifier);
		if (name && declaredPackages && !declaredPackages.has(name)) {
			problems.push(`${file.path}: "${name}" is imported but not listed in package.json dependencies.`);
		}
	}
	return problems;
}
