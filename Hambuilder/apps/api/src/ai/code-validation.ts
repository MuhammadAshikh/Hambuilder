import { parse, type ParserPlugin } from "@babel/parser";
import { importSpecifiersOf, isSourceFilePath, packageNameOfSpecifier } from "@hambuilder/shared-types";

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

const RESOLVE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".css", ".json"];
const RESOLVE_INDEX_FILES = ["index.tsx", "index.ts", "index.jsx", "index.js"];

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
// missing default exports on local source modules, and packages that package.json does not declare.
function resolveLocalModulePath(fromPath: string, specifier: string, knownPaths: ReadonlySet<string>): string | null {
	if (!specifier.startsWith("./") && !specifier.startsWith("../") && !specifier.startsWith("@/")) return null;
	const base = specifier.startsWith("@/")
		? normalizePath(`src/${specifier.slice(2)}`)
		: normalizePath(`${directoryOf(fromPath)}/${specifier}`);
	const candidates = [
		base,
		...RESOLVE_EXTENSIONS.map((extension) => `${base}${extension}`),
		...RESOLVE_INDEX_FILES.map((index) => `${base}/${index}`),
	];
	return candidates.find((candidate) => knownPaths.has(candidate)) ?? null;
}

function defaultImportedSpecifiers(file: { path: string; content: string }): string[] {
	const plugins = syntaxPluginsFor(file.path);
	if (!plugins) return [];
	try {
		const ast = parse(file.content, { sourceType: "module", plugins, errorRecovery: true });
		const specs: string[] = [];
		for (const node of ast.program.body) {
			if (node.type !== "ImportDeclaration") continue;
			if (node.importKind === "type") continue;
			const hasDefault = node.specifiers.some(
				(s) => s.type === "ImportDefaultSpecifier" && s.local.type === "Identifier",
			);
			if (hasDefault && typeof node.source.value === "string") {
				specs.push(node.source.value);
			}
		}
		return specs;
	} catch {
		return [];
	}
}

function moduleHasDefaultExport(filePath: string, content: string): boolean | null {
	const plugins = syntaxPluginsFor(filePath);
	if (!plugins) return null;
	try {
		const ast = parse(content, { sourceType: "module", plugins, errorRecovery: true });
		for (const node of ast.program.body) {
			if (node.type === "ExportDefaultDeclaration" || node.type === "ExportAllDeclaration") {
				return true;
			}
			if (node.type === "ExportNamedDeclaration") {
				for (const spec of node.specifiers) {
					if (spec.exported.type === "Identifier" && spec.exported.name === "default") return true;
					if (spec.exported.type === "StringLiteral" && spec.exported.value === "default") return true;
				}
			}
		}
		return false;
	} catch {
		return null;
	}
}

export function findImportProblems(
	file: { path: string; content: string },
	knownPaths: ReadonlySet<string>,
	declaredPackages: ReadonlySet<string> | null,
	filesByPath?: ReadonlyMap<string, string>,
): string[] {
	if (!isSourceFilePath(file.path)) return [];
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const { specifier, typeOnly } of importSpecifiersOf(file.content)) {
		// A type-only import and a run-time import of the same specifier are checked separately.
		const key = `${typeOnly ? "type" : "value"}:${specifier}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("@/")) {
			if (!resolveLocalModulePath(file.path, specifier, knownPaths)) {
				problems.push(`${file.path}: cannot find module "${specifier}". Create that file or fix the import path.`);
			}
			continue;
		}
		// Type-only imports are erased at compile time, so they never need a package at run time.
		const name = typeOnly ? null : packageNameOfSpecifier(specifier);
		if (name && declaredPackages && !declaredPackages.has(name)) {
			problems.push(`${file.path}: "${name}" is imported but not listed in package.json dependencies.`);
		}
	}
	if (filesByPath && filesByPath.size > 0) {
		for (const specifier of defaultImportedSpecifiers(file)) {
			const resolved = resolveLocalModulePath(file.path, specifier, knownPaths);
			if (!resolved || !isSourceFilePath(resolved) || resolved.endsWith(".d.ts")) continue;
			const targetContent = filesByPath.get(resolved);
			if (targetContent === undefined) continue;
			if (moduleHasDefaultExport(resolved, targetContent) === false) {
				problems.push(
					`${file.path}: imports default export from "${specifier}" (${resolved}), but ${resolved} has no default export. Switch to a named import or add export default in ${resolved}.`,
				);
			}
		}
	}
	return problems;
}
