import { parse, type ParserPlugin } from "@babel/parser";
import { importSpecifiersOf, isSourceFilePath, packageNameOfSpecifier } from "@hambuilder/shared-types";
import { splitSqlStatements } from "@hambuilder/sql-tools";
import { RESERVED_TABLE_NAMES } from "../templates/registry";

// Parses generated source files and CSS stylesheets so syntax errors are caught before a revision is saved.
export function findSyntaxErrors(files: { path: string; content: string }[]): string[] {
	const errors: string[] = [];
	for (const file of files) {
		if (file.path.endsWith(".css")) {
			const cssErr = findCssSyntaxError(file.path, file.content);
			if (cssErr) errors.push(cssErr);
			continue;
		}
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

function findCssSyntaxError(path: string, content: string): string | null {
	let depth = 0;
	let quote: string | null = null;
	let inComment = false;
	for (let i = 0; i < content.length; i++) {
		const ch = content[i];
		const next = content[i + 1];
		if (inComment) {
			if (ch === "*" && next === "/") {
				inComment = false;
				i++;
			}
			continue;
		}
		if (quote) {
			if (ch === "\\") {
				i++;
				continue;
			}
			if (ch === "\n" || ch === "\r") {
				return `${path}: unclosed CSS string (${quote}) crossing line break — fix broken @import url(...) or string literal.`;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "/" && next === "*") {
			inComment = true;
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth < 0) return `${path}: unexpected closing '}' in CSS.`;
		}
	}
	if (quote) return `${path}: unclosed CSS string (${quote}) — fix broken @import url(...) or string literal.`;
	if (depth !== 0) return `${path}: unbalanced CSS braces ({ / }). Check @import lines and rule blocks.`;
	// Catch unclosed @import url(...) whose inner string/parens accidentally swallowed CSS rules.
	if (/@import\s+(?:url\()?[^;]*\{/i.test(content)) {
		return `${path}: malformed CSS @import spans into a rule block. Close the @import statement with ';', or move Google Fonts into index.html <link>.`;
	}
	return null;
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

type ImportedValueBinding = {
	specifier: string;
	importedName: string;
	kind: "default" | "named";
};

function collectLocalValueImports(file: { path: string; content: string }): ImportedValueBinding[] {
	const plugins = syntaxPluginsFor(file.path);
	if (!plugins) return [];
	try {
		const ast = parse(file.content, { sourceType: "module", plugins, errorRecovery: true });
		const out: ImportedValueBinding[] = [];
		for (const node of ast.program.body) {
			if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
			const specifier = typeof node.source.value === "string" ? node.source.value : "";
			if (!specifier) continue;
			for (const s of node.specifiers) {
				if (s.type === "ImportDefaultSpecifier" && s.local.type === "Identifier") {
					out.push({ specifier, importedName: "default", kind: "default" });
				} else if (s.type === "ImportSpecifier" && s.importKind !== "type") {
					const name =
						s.imported.type === "Identifier"
							? s.imported.name
							: s.imported.type === "StringLiteral"
								? s.imported.value
								: "";
					if (name) out.push({ specifier, importedName: name, kind: "named" });
				}
			}
		}
		return out;
	} catch {
		return [];
	}
}

function collectPatternIdentifiers(pattern: unknown, out: Set<string>): void {
	if (!pattern || typeof pattern !== "object") return;
	const p = pattern as {
		type?: string;
		name?: string;
		left?: unknown;
		argument?: unknown;
		properties?: Array<{ type?: string; value?: unknown; argument?: unknown }>;
		elements?: Array<unknown>;
	};
	switch (p.type) {
		case "Identifier":
			if (p.name) out.add(p.name);
			return;
		case "AssignmentPattern":
			collectPatternIdentifiers(p.left, out);
			return;
		case "RestElement":
			collectPatternIdentifiers(p.argument, out);
			return;
		case "ObjectPattern":
			for (const prop of p.properties ?? []) {
				if (prop.type === "RestElement") collectPatternIdentifiers(prop.argument, out);
				else if (prop.value) collectPatternIdentifiers(prop.value, out);
			}
			return;
		case "ArrayPattern":
			for (const el of p.elements ?? []) collectPatternIdentifiers(el, out);
			return;
	}
}

type ModuleExportsSummary = {
	hasDefault: boolean;
	hasStarReexport: boolean;
	names: Set<string>;
};

function moduleExportsSummary(filePath: string, content: string): ModuleExportsSummary | null {
	const plugins = syntaxPluginsFor(filePath);
	if (!plugins) return null;
	try {
		const ast = parse(content, { sourceType: "module", plugins, errorRecovery: true });
		let hasDefault = false;
		let hasStarReexport = false;
		const names = new Set<string>();
		for (const node of ast.program.body) {
			if (node.type === "ExportDefaultDeclaration") {
				hasDefault = true;
				continue;
			}
			if (node.type === "ExportAllDeclaration") {
				hasDefault = true;
				hasStarReexport = true;
				continue;
			}
			if (node.type !== "ExportNamedDeclaration") continue;
			if (node.declaration) {
				const decl = node.declaration as {
					type?: string;
					id?: { name?: string } | null;
					declarations?: Array<{ id?: unknown }>;
				};
				if (decl.id?.name) names.add(decl.id.name);
				if (Array.isArray(decl.declarations)) {
					for (const d of decl.declarations) collectPatternIdentifiers(d.id, names);
				}
			}
			for (const spec of node.specifiers) {
				const exported =
					spec.exported.type === "Identifier"
						? spec.exported.name
						: spec.exported.type === "StringLiteral"
							? spec.exported.value
							: "";
				if (!exported) continue;
				if (exported === "default") hasDefault = true;
				else names.add(exported);
			}
		}
		return { hasDefault, hasStarReexport, names };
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
		const exportCache = new Map<string, ModuleExportsSummary | null>();
		const getExports = (resolved: string) => {
			if (!exportCache.has(resolved)) {
				const targetContent = filesByPath.get(resolved);
				exportCache.set(resolved, targetContent === undefined ? null : moduleExportsSummary(resolved, targetContent));
			}
			return exportCache.get(resolved) ?? null;
		};
		for (const binding of collectLocalValueImports(file)) {
			const resolved = resolveLocalModulePath(file.path, binding.specifier, knownPaths);
			if (!resolved || !isSourceFilePath(resolved) || resolved.endsWith(".d.ts")) continue;
			const summary = getExports(resolved);
			if (/[^\x00-\x7F]/.test(binding.importedName)) {
				problems.push(
					`${file.path}: import specifier "${binding.importedName}" from "${binding.specifier}" contains non-ASCII characters. Replace with a valid ASCII English identifier.`,
				);
			}
			if (!summary) continue;
			if (binding.kind === "default") {
				if (!summary.hasDefault) {
					problems.push(
						`${file.path}: imports default export from "${binding.specifier}" (${resolved}), but ${resolved} has no default export. Switch to a named import or add export default in ${resolved}.`,
					);
				}
			} else if (!summary.hasStarReexport && !summary.names.has(binding.importedName)) {
				const available = [...summary.names];
				const availHint = available.length > 0 ? ` Available exports: ${available.slice(0, 20).join(", ")}.` : "";
				problems.push(
					`${file.path}: imports "${binding.importedName}" from "${binding.specifier}" (${resolved}), which does not export "${binding.importedName}". Fix the import in ${file.path} or export "${binding.importedName}" from ${resolved}.${availHint}`,
				);
			}
		}
	}
	for (const binding of collectLocalValueImports(file)) {
		if (!binding.specifier.startsWith("./") && !binding.specifier.startsWith("../") && !binding.specifier.startsWith("@/")) {
			if (/[^\x00-\x7F]/.test(binding.importedName)) {
				problems.push(
					`${file.path}: imports non-ASCII identifier "${binding.importedName}" from "${binding.specifier}". Replace with the valid ASCII English export name (e.g. Minus, Search, Check).`,
				);
			}
		}
	}
	return problems;
}

const SQL_RESERVED_TABLE_KEYWORDS = new Set([
	"order",
	"group",
	"user",
	"check",
	"index",
	"select",
	"table",
	"transaction",
	"key",
	"default",
	"primary",
	"foreign",
	"references",
	"values",
	"where",
]);

const RESERVED_PLATFORM_TABLES = new Set(RESERVED_TABLE_NAMES.map((t) => t.toLowerCase()));
const INTERNAL_SQLITE_TABLES = new Set([
	"sqlite_sequence",
	"sqlite_master",
	"sqlite_schema",
	"sqlite_temp_master",
	"sqlite_temp_schema",
	"d1_migrations",
	"hb_schema_migrations",
]);

function scrubSqlCommentsAndStrings(statement: string): string {
	return statement
		.replace(/--[^\n]*/g, " ")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/'(?:[^']|'')*'/g, "''");
}

function hasBalancedParentheses(statement: string): boolean {
	let depth = 0;
	let quote: string | null = null;
	for (let i = 0; i < statement.length; i++) {
		const ch = statement[i];
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "-" && statement[i + 1] === "-") {
			const nl = statement.indexOf("\n", i);
			if (nl === -1) break;
			i = nl;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth < 0) return false;
		}
	}
	return depth === 0;
}

function splitTopLevelSqlClauses(body: string): string[] {
	const clauses: string[] = [];
	let current = "";
	let depth = 0;
	let quote: string | null = null;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (quote) {
			current += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")" && depth > 0) depth--;
		else if (ch === "," && depth === 0) {
			clauses.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) clauses.push(current.trim());
	return clauses;
}

// Validates D1/SQLite OR Cloud Pro PostgreSQL DDL migrations so incompatible types, multiple primary keys,
// bad AUTOINCREMENT usage, unsafe reserved/internal table mutations, and missing ALTER DEFAULTs are caught.
export function findSqlMigrationProblems(
	file: { path: string; content: string },
	options?: { allowReservedTables?: boolean; dialect?: "d1" | "hyperdrive-postgres" },
): string[] {
	if (!file.path.startsWith("migrations/") || !file.path.endsWith(".sql")) return [];
	const isPostgres = options?.dialect === "hyperdrive-postgres";
	const errors: string[] = [];
	if (!hasBalancedParentheses(file.content)) {
		errors.push(`${file.path}: unbalanced parentheses in SQL statement.`);
	}
	const statements = splitSqlStatements(file.content);

	for (const rawStmt of statements) {
		const scrubbed = scrubSqlCommentsAndStrings(rawStmt).trim();
		if (!scrubbed) continue;

		if (isPostgres) {
			if (/\bAUTOINCREMENT\b/i.test(scrubbed)) {
				errors.push(`${file.path}: Cloud Pro uses PostgreSQL — use "INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY" or "SERIAL PRIMARY KEY" instead of SQLite "AUTOINCREMENT".`);
			}
			if (/\bINSERT\s+OR\s+(?:IGNORE|REPLACE)\b/i.test(scrubbed)) {
				errors.push(`${file.path}: Cloud Pro uses PostgreSQL — replace SQLite "INSERT OR IGNORE/REPLACE" with PostgreSQL "INSERT INTO ... ON CONFLICT DO NOTHING/UPDATE".`);
			}
			if (/\bdatetime\s*\(\s*\)/i.test(rawStmt) || /\bdatetime\s*\(\s*'now'\s*\)/i.test(rawStmt)) {
				errors.push(`${file.path}: Cloud Pro uses PostgreSQL — replace SQLite datetime('now') with PostgreSQL NOW() or CURRENT_TIMESTAMP.`);
			}
			if (/\bAUTO_INCREMENT\b/i.test(scrubbed) || /\bENGINE\s*=\s*\w+/i.test(scrubbed)) {
				errors.push(`${file.path}: Cloud Pro uses PostgreSQL DDL (never MySQL AUTO_INCREMENT or ENGINE=).`);
			}
		} else {
			// Disallow Postgres / MySQL DDL constructs that fail on Cloudflare D1 / SQLite.
			if (/\bAUTO_INCREMENT\b/i.test(scrubbed)) {
				errors.push(`${file.path}: use SQLite "INTEGER PRIMARY KEY AUTOINCREMENT" instead of MySQL "AUTO_INCREMENT".`);
			}
			if (/\b(?:BIG|SMALL)?SERIAL\b/i.test(scrubbed)) {
				errors.push(`${file.path}: use "INTEGER PRIMARY KEY AUTOINCREMENT" instead of Postgres SERIAL.`);
			}
			if (/\bENUM\s*\(/i.test(scrubbed)) {
				errors.push(`${file.path}: SQLite does not support ENUM(...); use TEXT with CHECK (col IN (...)).`);
			}
			if (/\bALTER\s+TABLE\b[\s\S]*\bMODIFY\s+COLUMN\b/i.test(scrubbed)) {
				errors.push(`${file.path}: SQLite does not support ALTER TABLE ... MODIFY COLUMN.`);
			}
			if (/\bON\s+UPDATE\s+CURRENT_TIMESTAMP\b/i.test(scrubbed) || /\bENGINE\s*=\s*\w+/i.test(scrubbed) || /\bCREATE\s+EXTENSION\b/i.test(scrubbed)) {
				errors.push(`${file.path}: unsupported non-SQLite DDL clause detected.`);
			}
		}

		// Check CREATE TABLE structure.
		const createMatch =
			/^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*)))\s*\(/i.exec(
				scrubbed,
			);
		if (createMatch) {
			const quoted = createMatch[1] ?? createMatch[2] ?? createMatch[3];
			const bare = createMatch[4];
			const tableName = (quoted ?? bare ?? "").trim();
			const normTable = tableName.toLowerCase();

			if (bare && SQL_RESERVED_TABLE_KEYWORDS.has(normTable)) {
				errors.push(
					`${file.path}: "${tableName}" is an unquoted SQL keyword; rename it (e.g. "${tableName}s") or quote "${tableName}".`,
				);
			}
			if (normTable.startsWith("sqlite_") || normTable.startsWith("_cf_") || normTable.startsWith("pg_") || INTERNAL_SQLITE_TABLES.has(normTable)) {
				errors.push(`${file.path}: migration cannot create or modify internal database table "${tableName}".`);
			} else if (!options?.allowReservedTables && RESERVED_PLATFORM_TABLES.has(normTable)) {
				errors.push(
					`${file.path}: migration cannot redefine reserved platform table "${tableName}". Use a custom table such as user_profiles or ALTER TABLE if needed.`,
				);
			}

			const openIdx = scrubbed.indexOf("(");
			const closeIdx = scrubbed.lastIndexOf(")");
			if (openIdx !== -1 && closeIdx > openIdx) {
				const inner = scrubbed.slice(openIdx + 1, closeIdx);
				const clauses = splitTopLevelSqlClauses(inner);
				let pkCount = 0;
				for (const clause of clauses) {
					const hasPk = /\bPRIMARY\s+KEY\b/i.test(clause);
					if (hasPk) pkCount++;
					if (!isPostgres && /\bAUTOINCREMENT\b/i.test(clause) && !/\bINTEGER\s+PRIMARY\s+KEY\b/i.test(clause)) {
						errors.push(
							`${file.path}: table "${tableName}" uses AUTOINCREMENT without "INTEGER PRIMARY KEY" (not allowed in SQLite).`,
						);
					}
				}
				if (pkCount > 1) {
					errors.push(
						`${file.path}: table "${tableName}" defines more than one PRIMARY KEY. Use a single column PRIMARY KEY or one composite PRIMARY KEY (...).`,
					);
				}
			}
			continue;
		}

		// Check DROP / ALTER targeting forbidden tables and unsafe ALTER TABLE ADD COLUMN NOT NULL.
		const alterOrDropMatch =
			/^\s*(?:DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?|ALTER\s+TABLE\s+)(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/i.exec(
				scrubbed,
			);
		if (alterOrDropMatch) {
			const tableName = (
				alterOrDropMatch[1] ??
				alterOrDropMatch[2] ??
				alterOrDropMatch[3] ??
				alterOrDropMatch[4] ??
				""
			).trim();
			const normTable = tableName.toLowerCase();
			if (normTable.startsWith("sqlite_") || normTable.startsWith("_cf_") || normTable.startsWith("pg_") || INTERNAL_SQLITE_TABLES.has(normTable)) {
				errors.push(`${file.path}: migration cannot alter or drop internal table "${tableName}".`);
			} else if (!options?.allowReservedTables && /^\s*DROP\s+TABLE\b/i.test(scrubbed) && RESERVED_PLATFORM_TABLES.has(normTable)) {
				errors.push(`${file.path}: migration cannot drop reserved platform table "${tableName}".`);
			}
			if (
				/^\s*ALTER\s+TABLE\b[\s\S]*\bADD\s+(?:COLUMN\s+)?/i.test(scrubbed) &&
				/\bNOT\s+NULL\b/i.test(scrubbed) &&
				!/\bDEFAULT\b|\bGENERATED\s+ALWAYS\b/i.test(scrubbed)
			) {
				errors.push(
					`${file.path}: ALTER TABLE "${tableName}" ADD COLUMN with NOT NULL requires a DEFAULT value.`,
				);
			}
		}
	}

	return errors;
}

const HTTP_ROUTE_DECL_RE = /\b(?:app|router|routes)\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*["']([^"']+)["']/g;
const SUBROUTER_MOUNT_RE = /\b(?:app|router|routes)\s*\.\s*route\s*\(\s*["']([^"']+)["']/g;
const EXPORTED_REGISTER_RE = /\bexport\s+(?:async\s+)?function\s+register\w+/;
const FRONTEND_API_CALL_RE = /\b(?:fetch|call|apiCall)\s*(?:<[^>()\n]*>)?\(\s*["'](\/api\/[^"'?#]+)["']/g;
const BUILTIN_API_EXACT = new Set(["/api/health", "/api/auth/me", "/api/auth/login", "/api/auth/signup", "/api/auth/logout"]);

function routePatternMatches(pattern: string, requestPath: string): boolean {
	const cleanPattern = pattern.replace(/\/+$/, "") || "/";
	const cleanPath = requestPath.replace(/\/+$/, "") || "/";
	if (cleanPattern === cleanPath) return true;
	const pSegs = cleanPattern.split("/");
	const rSegs = cleanPath.split("/");
	if (pSegs.length !== rSegs.length) return false;
	return pSegs.every((seg, i) => seg.startsWith(":") || seg === "*" || seg === rSegs[i]);
}

/**
 * Checks fullstack backend route wiring (no orphaned route modules in src/server/* or src/index.ts
 * left unmounted by src/server/routes.ts) and verifies static frontend /api/* calls match backend routes.
 */
export function findBackendIntegrationProblems(
	files: { path: string; content: string }[],
	options?: { dialect?: "d1" | "hyperdrive-postgres" },
): string[] {
	const byPath = new Map(files.map((f) => [f.path, f.content]));
	if (!byPath.has("src/worker.ts")) return [];
	const isPostgres =
		options?.dialect === "hyperdrive-postgres" ||
		byPath.has("src/server/pg.ts") ||
		/"hyperdrive"\s*:/.test(byPath.get("wrangler.jsonc") ?? "");

	const errors: string[] = [];
	const knownPaths = new Set(byPath.keys());

	// 1. Follow local imports starting from src/worker.ts and src/server/routes.ts.
	const reachable = new Set<string>();
	const queue: string[] = [];
	for (const entry of ["src/worker.ts", "src/server/routes.ts"]) {
		if (byPath.has(entry)) {
			reachable.add(entry);
			queue.push(entry);
		}
	}
	while (queue.length > 0) {
		const current = queue.shift()!;
		const content = byPath.get(current);
		if (!content) continue;
		for (const { specifier } of importSpecifiersOf(content)) {
			const resolved = resolveLocalModulePath(current, specifier, knownPaths);
			if (resolved && !reachable.has(resolved)) {
				reachable.add(resolved);
				queue.push(resolved);
			}
		}
	}

	// 2. Detect orphaned backend route files (and orphaned src/index.ts route registries).
	for (const file of files) {
		if (file.path === "src/worker.ts" || file.path === "src/server/auth.ts" || file.path === "src/server/routes.ts") {
			continue;
		}
		const hasHttpRoutes =
			new RegExp(HTTP_ROUTE_DECL_RE.source).test(file.content) ||
			new RegExp(SUBROUTER_MOUNT_RE.source).test(file.content) ||
			EXPORTED_REGISTER_RE.test(file.content);
		if (!hasHttpRoutes) continue;

		if (file.path.startsWith("src/server/") && !reachable.has(file.path)) {
			errors.push(
				`src/server/routes.ts: backend route module "${file.path}" defines routes or register functions but is not imported or mounted in registerAppRoutes(app).`,
			);
		} else if (file.path === "src/index.ts" && !reachable.has("src/index.ts") && /["']\/api\//.test(file.content)) {
			errors.push(
				`src/server/routes.ts: src/index.ts registers /api/* routes separately from src/worker.ts; import and mount all route modules inside registerAppRoutes(app) in src/server/routes.ts.`,
			);
		}
	}

	// 3. Collect declared backend /api/* routes across src/worker.ts + src/server/*.ts + migration table schemas.
	const declaredRoutes: string[] = [];
	const declaredSignatureSet = new Set<string>();
	const mountedPrefixes: string[] = [];
	for (const file of files) {
		if (file.path !== "src/worker.ts" && !file.path.startsWith("src/server/")) continue;
		for (const match of file.content.matchAll(HTTP_ROUTE_DECL_RE)) {
			const routeMethod = match[1].toUpperCase();
			const routePath = match[2];
			if (routePath.startsWith("/api/")) {
				declaredRoutes.push(routePath);
				declaredSignatureSet.add(`${routeMethod} ${routePath}`);
			}
		}
		for (const match of file.content.matchAll(SUBROUTER_MOUNT_RE)) {
			const prefix = match[1];
			if (prefix.startsWith("/api/")) {
				mountedPrefixes.push(prefix.replace(/\/+$/, ""));
				declaredSignatureSet.add(`ROUTE ${prefix}`);
			}
		}
	}
	const availableRoutesHint =
		declaredSignatureSet.size > 0
			? ` Available backend routes: ${[...declaredSignatureSet].slice(0, 14).join(", ")}.`
			: "";

	const tableSchemas = extractMigrationTableSchemas(files);
	const tableColumns = tableColumnsFromSchemas(tableSchemas);
	const tableNames = new Set(
		[...tableColumns.keys()].filter((name) => !RESERVED_TABLE_NAMES.includes(name as never)),
	);

	// 4. Verify explicit SQL queries in worker/server files and seed/migration scripts do not reference nonexistent columns
	// or violate SQLite INTEGER/TEXT types and CHECK constraints in seed INSERT statements.
	if (tableColumns.size > 0) {
		for (const file of files) {
			if (
				file.path !== "src/worker.ts" &&
				!file.path.startsWith("src/server/") &&
				!(file.path.startsWith("migrations/") && file.path.endsWith(".sql"))
			) {
				continue;
			}
			errors.push(...findServerSqlColumnProblems(file, tableColumns));
			if (file.path.startsWith("migrations/") && file.path.endsWith(".sql")) {
				errors.push(...findSqlInsertValueProblems(file, tableSchemas));
			}
		}
	}

	// 4a-pg. Enforce Cloud Pro PostgreSQL helper contract in src/server/*.ts when Hyperdrive/Postgres is active.
	if (isPostgres) {
		for (const file of files) {
			if (!file.path.startsWith("src/server/") || file.path === "src/server/pg.ts" || file.path === "src/server/auth.ts") {
				continue;
			}
			if (/\bc\.env\.DB\b|\benv\.DB\b|\bDB\s*\.\s*prepare\s*\(/.test(file.content)) {
				errors.push(
					`${file.path}: uses D1 "c.env.DB", but Cloud Pro uses PostgreSQL. Import { pgQuery, pgOne, pgExec, pgTx } from "./pg" with positional $1, $2 parameters.`,
				);
			}
			if (/\b(?:pgQuery|pgOne|pgExec)\s*(?:<[^>()\n]*>)?\([^)]*\?\s*(?:,|'|"|`|\bAND\b|\bOR\b|\bLIMIT\b|\bOFFSET\b)/i.test(file.content)) {
				errors.push(
					`${file.path}: uses SQLite "?" placeholders inside pgQuery/pgOne/pgExec instead of PostgreSQL "$1, $2" positional parameters.`,
				);
			}
		}
	}

	// 4b. Verify workspace/organization membership checks in server routes auto-provision or claim seed membership
	// because protected src/server/auth.ts only inserts into users/sessions on signup.
	errors.push(...findUnprovisionedMembershipProblems(files));

	// 4c. Ensure AuthGate / API client preserve signup/login contract safely without reading properties of undefined.
	const authGateFile = byPath.get("src/auth/AuthGate.tsx");
	const apiClientFile = byPath.get("src/lib/api.ts");
	if (authGateFile && apiClientFile) {
		const passesJsonProp = /\b(?:call|apiCall)\s*(?:<[^>()\n]*>)?\([^)]*\bjson\s*:/s.test(authGateFile);
		const apiSupportsJson = /\binit\?\.\s*json\b|\bjson\s*\?:/s.test(apiClientFile);
		if (passesJsonProp && !apiSupportsJson) {
			errors.push(
				`src/auth/AuthGate.tsx: passes "json:" to call() from src/lib/api.ts, which only reads "body:". Pass "body: JSON.stringify(...)" or add "json" support to call() in src/lib/api.ts.`,
			);
		}
		const apiHasFieldErrors = /\bfieldErrors\b/.test(apiClientFile);
		if (!apiHasFieldErrors) {
			for (const f of files) {
				if (isSourceFilePath(f.path) && /\bfieldErrors\s*\.\s*[A-Za-z_]/i.test(f.content)) {
					errors.push(
						`${f.path}: reads ".fieldErrors.<field>" directly, but src/lib/api.ts ApiError does not define fieldErrors. Default "readonly fieldErrors: Record<string, string> = {}" on ApiError or use optional chaining "?.fieldErrors?.".`,
					);
				}
			}
		}
		if (
			/\.(?:email|name|id)\b/.test(authGateFile) &&
			/call\s*(?:<[^>()\n]*>)?\(\s*(?:signingUp|[^,\n]*signup)/.test(authGateFile) &&
			!/\b(?:props\.onSignedIn\(|setUser\()/.test(authGateFile)
		) {
			errors.push(`src/auth/AuthGate.tsx: must invoke onSignedIn/setUser with the parsed user from /api/auth/signup and /api/auth/login.`);
		}
	}

	// 4d. Detect global /api/* or * middleware checking c.get("user") BEFORE requireUser has populated it.
	for (const file of files) {
		if (file.path !== "src/server/routes.ts" && (!file.path.startsWith("src/server/") || file.path === "src/server/auth.ts")) {
			continue;
		}
		const hasRouterLevelRequireUser = /\.use\(\s*['"](?:\/api\/\*|\*)['"]\s*,\s*requireUser\b/.test(file.content);
		const useMatches = file.content.matchAll(/\.use\(\s*(['"])((?:\/api\/\*|\*|\/api\/[^'"]+))\1\s*,/g);
		for (const m of useMatches) {
			const startIdx = m.index ?? 0;
			const snippet = file.content.slice(startIdx, Math.min(file.content.length, startIdx + 900));
			const getUserMatch = /c\.get\(\s*['"]user['"]\s*\)/.exec(snippet);
			if (!getUserMatch) continue;
			const prefixBeforeGet = snippet.slice(0, getUserMatch.index);
			const callsRequireBefore =
				/\brequireUser\b/.test(prefixBeforeGet) || /\bcurrentUser\s*\(/.test(prefixBeforeGet);
			const rejectsUnauthorized = /\b401\b|UNAUTHORIZED|Unauthorized/.test(snippet);
			if (!callsRequireBefore && !hasRouterLevelRequireUser && rejectsUnauthorized) {
				errors.push(
					`${file.path}: registers "${m[2]}" middleware checking c.get("user") BEFORE requireUser runs (protected src/worker.ts has NO global session middleware), causing every /api/* endpoint to fail with 401 Unauthorized. Remove the premature !c.get("user") check and pass requireUser from ./auth directly on protected routes/prefixes (keeping /api/health, /api/auth/*, and public GET routes accessible).`,
				);
				break;
			}
		}
	}

	const canResolvePreviewTable = (seg: string): boolean => {
		const raw = seg.trim();
		if (!raw) return false;
		const norm = raw.replace(/-/g, "_");
		const bases = norm === raw ? [raw] : [raw, norm];
		const cands: string[] = [];
		for (const base of bases) {
			const lower = base.toLowerCase();
			cands.push(lower);
			if (lower.endsWith("ies")) cands.push(`${lower.slice(0, -3)}y`);
			else if (lower.endsWith("s")) cands.push(lower.slice(0, -1));
			cands.push(lower.endsWith("y") ? `${lower.slice(0, -1)}ies` : `${lower}s`);
		}
		if (cands.some((c) => tableNames.has(c))) return true;
		const tables = [...tableNames];
		for (const c of cands) {
			if (tables.filter((t) => t.endsWith(`_${c}`)).length === 1) return true;
			if (tables.filter((t) => t.startsWith(`${c}_`)).length === 1) return true;
		}
		return false;
	};

	// 5. If explicit backend routes are declared, verify static frontend /api/... calls target an existing route or table.
	if (declaredRoutes.length > 0 || mountedPrefixes.length > 0) {
		for (const file of files) {
			if (
				!isSourceFilePath(file.path) ||
				file.path === "src/worker.ts" ||
				file.path === "src/index.ts" ||
				file.path.startsWith("src/server/") ||
				file.path === "src/lib/api.ts"
			) {
				continue;
			}
			// Built-in cloud alignment: require frontend /api/* calls to route through src/lib/api.ts call() when present
			// (skip AuthGate backward-compat or binary/download /api/files/ fetches).
			if (apiClientFile && file.path !== "src/auth/AuthGate.tsx") {
				const rawFetchRe = /\bfetch\(\s*(['"`])(\/api\/[^'"`?]+)(?:\?[^'"`]*)?\1/g;
				for (const fm of file.content.matchAll(rawFetchRe)) {
					const fetchedPath = fm[2];
					if (fetchedPath.startsWith("/api/files")) continue;
					errors.push(
						`${file.path}: calls raw fetch("${fetchedPath}") instead of call() from "./lib/api". Import { call, asArray } from "./lib/api" so credentials, Content-Type, and ApiError handling work identically in preview and deployed Worker.`,
					);
					break;
				}
			}
			for (const match of file.content.matchAll(FRONTEND_API_CALL_RE)) {
				const rawPath = match[1].replace(/\/+$/, "") || "/";
				if (BUILTIN_API_EXACT.has(rawPath) || rawPath === "/api/files" || rawPath.startsWith("/api/files/")) continue;
				if (rawPath.startsWith("/api/realtime/")) continue;
				const parts = rawPath.slice("/api/".length).split("/").filter(Boolean);
				const seg = parts[0]?.toLowerCase() ?? "";
				if (declaredRoutes.some((pattern) => routePatternMatches(pattern, rawPath))) {
					// When schema tables exist, endpoints whose root path segment does not map to any table break in live preview.
					if (tableNames.size > 0 && seg && !canResolvePreviewTable(seg)) {
						errors.push(
							`${file.path}: calls "${rawPath}" whose root segment "${seg}" has no matching SQLite table for live preview (available tables: ${[...tableNames].slice(0, 15).join(", ")}). Fetch directly from exact table endpoints (/api/<table_name>) and compute aggregates client-side so preview and production match.`,
						);
					}
					continue;
				}
				if (mountedPrefixes.some((prefix) => rawPath === prefix || rawPath.startsWith(`${prefix}/`))) continue;
				if (seg && canResolvePreviewTable(seg)) continue;
				errors.push(
					`${file.path}: calls "${rawPath}" which does not match any backend route declared in src/worker.ts or src/server/*.ts. Align the endpoint path or add the route in src/server/routes.ts.${availableRoutesHint}`,
				);
			}
		}
	}

	return errors;
}

const CONSTRAINT_CLAUSE_RE = /^(?:PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/i;

function unquoteSqlIdent(raw: string): string {
	return raw.trim().replace(/^[`"\[]|[`"\]]$/g, "").trim();
}

type SqlColumnSpec = {
	name: string;
	declaredType: string;
	notNull: boolean;
	hasDefault: boolean;
	checkBetween?: [number, number];
	checkInStrings?: Set<string>;
	checkInNumbers?: Set<number>;
	checkSummary?: string;
};

/** Formats migration table schemas as a compact type + CHECK reference for backend code generation and repair. */
export function formatMigrationSchemasSummary(files: { path: string; content: string }[]): string {
	const tableSchemas = extractMigrationTableSchemas(files);
	if (tableSchemas.size === 0) return "";
	const lines: string[] = [
		"Database tables and exact column schemas from migrations/*.sql (match exact column names, types, and CHECK constraints):",
	];
	let chars = lines[0].length;
	for (const [table, cols] of [...tableSchemas.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const formattedCols = [...cols.values()].map((c) => {
			const parts = [c.name, c.declaredType || "TEXT"];
			if (c.checkSummary) parts.push(c.checkSummary);
			return parts.join(" ");
		});
		const line = `- ${table}(${formattedCols.join(", ")})`;
		if (chars + line.length + 1 > 4000) break;
		lines.push(line);
		chars += line.length + 1;
	}
	return lines.join("\n");
}

function tableColumnsFromSchemas(tableSchemas: Map<string, Map<string, SqlColumnSpec>>): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	for (const [table, cols] of tableSchemas.entries()) {
		out.set(table, new Set(cols.keys()));
	}
	return out;
}

function applyCheckCondition(colSpec: SqlColumnSpec, expr: string): void {
	const betweenMatch = /\bBETWEEN\s+(-?\d+(?:\.\d+)?)\s+AND\s+(-?\d+(?:\.\d+)?)/i.exec(expr);
	if (betweenMatch) {
		const lo = Number(betweenMatch[1]);
		const hi = Number(betweenMatch[2]);
		if (Number.isFinite(lo) && Number.isFinite(hi)) {
			colSpec.checkBetween = [lo, hi];
			colSpec.checkSummary = `CHECK(${lo}..${hi})`;
			return;
		}
	}
	const inMatch = /\bIN\s*\(([^)]+)\)/i.exec(expr);
	if (inMatch) {
		const rawItems = splitTopLevelSqlClauses(inMatch[1]);
		const strs = new Set<string>();
		const nums = new Set<number>();
		for (const rawItem of rawItems) {
			const item = rawItem.trim();
			if (item.startsWith("'") && item.endsWith("'") && item.length >= 2) {
				strs.add(item.slice(1, -1).replace(/''/g, "'"));
			} else if (/^-?\d+(?:\.\d+)?$/.test(item)) {
				nums.add(Number(item));
			}
		}
		if (strs.size > 0) {
			colSpec.checkInStrings = strs;
			colSpec.checkSummary = `CHECK(IN '${[...strs].slice(0, 6).join("','")}'${strs.size > 6 ? ",..." : ""})`;
		} else if (nums.size > 0) {
			colSpec.checkInNumbers = nums;
			colSpec.checkSummary = `CHECK(IN ${[...nums].slice(0, 6).join(",")})`;
		}
	}
}

function extractMigrationTableSchemas(files: { path: string; content: string }[]): Map<string, Map<string, SqlColumnSpec>> {
	const tableSchemas = new Map<string, Map<string, SqlColumnSpec>>();
	const migrations = files
		.filter((f) => f.path.startsWith("migrations/") && f.path.endsWith(".sql"))
		.sort((a, b) => a.path.localeCompare(b.path));

	for (const file of migrations) {
		for (const rawStmt of splitSqlStatements(file.content)) {
			const withoutComments = rawStmt
				.replace(/--[^\n]*/g, " ")
				.replace(/\/\*[\s\S]*?\*\//g, " ")
				.trim();
			if (!withoutComments) continue;
			const createMatch =
				/^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s*\(/i.exec(
					withoutComments,
				);
			if (createMatch) {
				const tableName = (createMatch[1] ?? createMatch[2] ?? createMatch[3] ?? createMatch[4] ?? "").trim().toLowerCase();
				if (!tableName) continue;
				const openIdx = withoutComments.indexOf("(");
				const closeIdx = withoutComments.lastIndexOf(")");
				if (openIdx === -1 || closeIdx <= openIdx) continue;
				const cols = tableSchemas.get(tableName) ?? new Map<string, SqlColumnSpec>();
				const tableChecks: string[] = [];
				for (const clause of splitTopLevelSqlClauses(withoutComments.slice(openIdx + 1, closeIdx))) {
					const trimmed = clause.trim();
					if (!trimmed) continue;
					if (CONSTRAINT_CLAUSE_RE.test(trimmed)) {
						const tblCheck = /\bCHECK\s*\(([\s\S]+)\)/i.exec(trimmed);
						if (tblCheck) tableChecks.push(tblCheck[1]);
						continue;
					}
					const colMatch = /^(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\b([\s\S]*)$/i.exec(trimmed);
					const colName = (colMatch?.[1] ?? colMatch?.[2] ?? colMatch?.[3] ?? colMatch?.[4] ?? "").trim().toLowerCase();
					if (!colName) continue;
					const rest = colMatch?.[5] ?? "";
					const typeMatch = /^\s*(INTEGER|INT|BIGINT|SMALLINT|TINYINT|SERIAL|BIGSERIAL|SMALLSERIAL|TEXT|VARCHAR\s*\([^)]*\)|CHAR\s*\([^)]*\)|REAL|FLOAT|DOUBLE(?:\s+PRECISION)?|NUMERIC(?:\s*\([^)]*\))?|DECIMAL(?:\s*\([^)]*\))?|BLOB|BYTEA|BOOLEAN|BOOL|TIMESTAMPTZ|TIMESTAMP|DATE|UUID|JSONB|JSON)\b/i.exec(
						rest,
					);
					const declaredType = (typeMatch?.[1] ?? "TEXT").toUpperCase().replace(/\s*\([^)]*\)/, "");
					const spec: SqlColumnSpec = {
						name: colName,
						declaredType,
						notNull:
							/\bNOT\s+NULL\b/i.test(rest) &&
							!/\bPRIMARY\s+KEY\s+AUTOINCREMENT\b|\bGENERATED\s+ALWAYS\s+AS\s+IDENTITY\b|\bSERIAL\b/i.test(rest),
						hasDefault: /\bDEFAULT\b|\bSERIAL\b|\bGENERATED\s+ALWAYS\b/i.test(rest),
					};
					const inlineCheck = /\bCHECK\s*\(([^;]+)\)/i.exec(rest);
					if (inlineCheck) {
						applyCheckCondition(spec, inlineCheck[1]);
					}
					cols.set(colName, spec);
				}
				for (const checkExpr of tableChecks) {
					const targetMatch = /^\s*(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s+(?:BETWEEN|IN)\b/i.exec(
						checkExpr,
					);
					const targetCol = (targetMatch?.[1] ?? targetMatch?.[2] ?? targetMatch?.[3] ?? targetMatch?.[4] ?? "").toLowerCase();
					const spec = targetCol ? cols.get(targetCol) : undefined;
					if (spec) applyCheckCondition(spec, checkExpr);
				}
				tableSchemas.set(tableName, cols);
				continue;
			}
			const alterAddMatch =
				/^\s*ALTER\s+TABLE\s+(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s+ADD\s+(?:COLUMN\s+)?(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))([\s\S]*)$/i.exec(
					withoutComments,
				);
			if (alterAddMatch) {
				const tableName = (alterAddMatch[1] ?? alterAddMatch[2] ?? alterAddMatch[3] ?? alterAddMatch[4] ?? "").trim().toLowerCase();
				const colName = (alterAddMatch[5] ?? alterAddMatch[6] ?? alterAddMatch[7] ?? alterAddMatch[8] ?? "").trim().toLowerCase();
				const rest = alterAddMatch[9] ?? "";
				if (tableName && colName) {
					const cols = tableSchemas.get(tableName) ?? new Map<string, SqlColumnSpec>();
					const typeMatch = /^\s*(INTEGER|INT|BIGINT|SMALLINT|TINYINT|SERIAL|BIGSERIAL|TEXT|VARCHAR|REAL|FLOAT|DOUBLE(?:\s+PRECISION)?|NUMERIC|DECIMAL|BLOB|BYTEA|BOOLEAN|BOOL|TIMESTAMPTZ|TIMESTAMP|DATE|UUID|JSONB|JSON)\b/i.exec(rest);
					const spec: SqlColumnSpec = {
						name: colName,
						declaredType: (typeMatch?.[1] ?? "TEXT").toUpperCase(),
						notNull: /\bNOT\s+NULL\b/i.test(rest),
						hasDefault: /\bDEFAULT\b|\bSERIAL\b|\bGENERATED\s+ALWAYS\b/i.test(rest),
					};
					const inlineCheck = /\bCHECK\s*\(([^;]+)\)/i.exec(rest);
					if (inlineCheck) applyCheckCondition(spec, inlineCheck[1]);
					cols.set(colName, spec);
					tableSchemas.set(tableName, cols);
				}
			}
		}
	}
	return tableSchemas;
}

function splitSqlValueTuples(valuesClause: string): string[][] {
	const tuples: string[][] = [];
	let i = 0;
	const n = valuesClause.length;
	while (i < n) {
		while (i < n && valuesClause[i] !== "(") i++;
		if (i >= n) break;
		i++; // skip '('
		const start = i;
		let depth = 1;
		let inStr = false;
		while (i < n && depth > 0) {
			const ch = valuesClause[i];
			if (inStr) {
				if (ch === "'" && valuesClause[i + 1] === "'") {
					i += 2;
					continue;
				}
				if (ch === "'") inStr = false;
			} else {
				if (ch === "'") inStr = true;
				else if (ch === "(") depth++;
				else if (ch === ")") depth--;
			}
			i++;
		}
		if (depth === 0) {
			const inner = valuesClause.slice(start, i - 1);
			tuples.push(splitTopLevelSqlClauses(inner));
		}
	}
	return tuples;
}

const INTEGER_SQL_TYPES = new Set(["INTEGER", "INT", "BIGINT", "SMALLINT", "TINYINT", "BOOLEAN"]);

function findSqlInsertValueProblems(
	file: { path: string; content: string },
	tableSchemas: Map<string, Map<string, SqlColumnSpec>>,
): string[] {
	const errors: string[] = [];
	const seen = new Set<string>();
	const addErr = (msg: string) => {
		if (seen.has(msg) || errors.length >= 10) return;
		seen.add(msg);
		errors.push(msg);
	};

	for (const rawStmt of splitSqlStatements(file.content)) {
		const cleaned = rawStmt.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
		const match =
			/^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s*\(([^)]+)\)\s*VALUES\s*([\s\S]+)$/i.exec(
				cleaned,
			);
		if (!match) continue;
		const tableName = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").toLowerCase();
		const colsMap = tableSchemas.get(tableName);
		if (!colsMap) continue;
		const colNames = splitTopLevelSqlClauses(match[5]).map((c) => unquoteSqlIdent(c).toLowerCase());
		const tuples = splitSqlValueTuples(match[6]);
		for (const tuple of tuples) {
			if (tuple.length !== colNames.length) {
				addErr(
					`${file.path}: INSERT INTO "${tableName}" specifies ${colNames.length} column(s) but provides ${tuple.length} value(s).`,
				);
				continue;
			}
			for (let idx = 0; idx < colNames.length; idx++) {
				const colSpec = colsMap.get(colNames[idx]);
				if (!colSpec) continue;
				const rawVal = tuple[idx].trim();
				if (!rawVal || rawVal === "?" || rawVal.startsWith(":")) continue;

				if (/^NULL$/i.test(rawVal)) {
					if (colSpec.notNull && !colSpec.hasDefault) {
						addErr(
							`${file.path}: INSERT INTO "${tableName}" inserts NULL into NOT NULL column "${colSpec.name}".`,
						);
					}
					continue;
				}
				const isStr = rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2;
				const isNum = /^-?\d+(?:\.\d+)?$/.test(rawVal);

				if (isStr) {
					const strVal = rawVal.slice(1, -1).replace(/''/g, "'");
					if (INTEGER_SQL_TYPES.has(colSpec.declaredType)) {
						addErr(
							`${file.path}: INSERT INTO "${tableName}" inserts string literal '${strVal}' into ${colSpec.declaredType} column "${colSpec.name}"${colSpec.checkSummary ? ` (${colSpec.checkSummary})` : ""}. Use a valid integer instead.`,
						);
					} else if (colSpec.checkInStrings && !colSpec.checkInStrings.has(strVal)) {
						addErr(
							`${file.path}: INSERT INTO "${tableName}" inserts '${strVal}' into "${colSpec.name}", violating ${colSpec.checkSummary ?? "CHECK constraint"}.`,
						);
					}
				} else if (isNum) {
					const numVal = Number(rawVal);
					if (colSpec.checkBetween && (numVal < colSpec.checkBetween[0] || numVal > colSpec.checkBetween[1])) {
						addErr(
							`${file.path}: INSERT INTO "${tableName}" inserts ${rawVal} into "${colSpec.name}", violating CHECK (${colSpec.checkBetween[0]}..${colSpec.checkBetween[1]}).`,
						);
					} else if (colSpec.checkInNumbers && !colSpec.checkInNumbers.has(numVal)) {
						addErr(
							`${file.path}: INSERT INTO "${tableName}" inserts ${rawVal} into "${colSpec.name}", violating ${colSpec.checkSummary ?? "CHECK constraint"}.`,
						);
					}
				}
			}
		}
	}
	return errors;
}

const MEMBERSHIP_REJECT_RE = /\b(?:not a member|membership required|not belong to this workspace|workspace membership not found)\b/i;
const MEMBERSHIP_TABLE_WRITE_RE =
	/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE)\s+[`"[]?(?:members|workspace_members|org_members|organization_members|team_members)\b/i;
const PLAIN_MEMBERSHIP_INSERT_RE =
	/\bINSERT\s+INTO\s+[`"[]?(?:members|workspace_members|org_members|organization_members|team_members)\b([\s\S]{0,360})/gi;

function findUnprovisionedMembershipProblems(files: { path: string; content: string }[]): string[] {
	const serverFiles = files.filter((f) => f.path.startsWith("src/server/") && f.path !== "src/server/auth.ts");
	if (serverFiles.length === 0) return [];
	const errors: string[] = [];

	// Concurrent API calls on initial page load frequently invoke membership provisioning in parallel;
	// non-idempotent plain INSERT INTO fails the second call with UNIQUE constraint failed.
	for (const file of serverFiles) {
		for (const match of file.content.matchAll(PLAIN_MEMBERSHIP_INSERT_RE)) {
			const tail = match[1] ?? "";
			if (!/\bON\s+CONFLICT\b/i.test(tail)) {
				errors.push(
					`${file.path}: uses non-idempotent INSERT INTO on a membership table. Use INSERT OR IGNORE INTO ... (or ON CONFLICT DO NOTHING) followed by SELECT so concurrent startup requests never fail with UNIQUE constraint failed.`,
				);
				break;
			}
		}
	}

	const hasProvisionWrite = serverFiles.some((f) => MEMBERSHIP_TABLE_WRITE_RE.test(f.content));
	if (hasProvisionWrite) return errors;

	for (const file of serverFiles) {
		if (MEMBERSHIP_REJECT_RE.test(file.content)) {
			errors.push(
				`${file.path}: rejects authenticated users with a workspace membership error, yet src/server/auth.ts is read-only and never inserts into members on signup. Auto-link an unlinked seeded member (user_id IS NULL) or auto-provision default membership in ${file.path} on first authenticated access.`,
			);
		}
	}
	return errors;
}

function findServerSqlColumnProblems(
	file: { path: string; content: string },
	tableColumns: Map<string, Set<string>>,
): string[] {
	const sqlLiterals: string[] = [];
	if (file.path.endsWith(".sql")) {
		sqlLiterals.push(file.content);
	} else {
		const plugins = syntaxPluginsFor(file.path);
		if (!plugins) return [];
		let ast: ReturnType<typeof parse>;
		try {
			ast = parse(file.content, { sourceType: "module", plugins, errorRecovery: true });
		} catch {
			return [];
		}

		const visit = (node: unknown) => {
			if (!node || typeof node !== "object") return;
			if (Array.isArray(node)) {
				for (const child of node) visit(child);
				return;
			}
			const rec = node as Record<string, unknown>;
			if (rec.type === "StringLiteral" && typeof rec.value === "string") {
				if (/\b(?:SELECT|INSERT|UPDATE)\b/i.test(rec.value)) sqlLiterals.push(rec.value);
				return;
			}
			if (rec.type === "TemplateLiteral" && Array.isArray(rec.quasis)) {
				const joined = (rec.quasis as Array<{ value?: { raw?: string; cooked?: string } }>)
					.map((q) => q.value?.cooked ?? q.value?.raw ?? "")
					.join(" ? ");
				if (/\b(?:SELECT|INSERT|UPDATE)\b/i.test(joined)) sqlLiterals.push(joined);
			}
			for (const [k, v] of Object.entries(rec)) {
				if (k === "loc" || k === "start" || k === "end" || k === "extra") continue;
				visit(v);
			}
		};
		visit(ast.program);
	}
	if (sqlLiterals.length === 0) return [];

	const errors: string[] = [];
	const seenErrors = new Set<string>();
	const allowedTables = new Set<string>([
		...tableColumns.keys(),
		...RESERVED_TABLE_NAMES,
		"sqlite_master",
		"sqlite_schema",
		"sqlite_temp_master",
		"sqlite_sequence",
		"pg_tables",
		"pg_catalog",
		"information_schema",
	]);
	const reportMissingTable = (tableName: string) => {
		const key = `missing_table:${tableName}`;
		if (seenErrors.has(key)) return;
		seenErrors.add(key);
		errors.push(
			`${file.path}: SQL query references nonexistent table "${tableName}" (existing schema tables: ${[...tableColumns.keys()].join(", ")}). Query ONLY tables defined in migrations/*.sql.`,
		);
	};
	const report = (tableName: string, badCol: string, validCols: Set<string>) => {
		const key = `${tableName}:${badCol}`;
		if (seenErrors.has(key)) return;
		seenErrors.add(key);
		errors.push(
			`${file.path}: SQL query references unknown column "${badCol}" on table "${tableName}" (actual columns: ${[...validCols].join(", ")}).`,
		);
	};

	for (const rawSql of sqlLiterals) {
		for (const stmt of splitSqlStatements(rawSql)) {
			const normalized = stmt.replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim();
			const scrubbed = normalized.replace(/'(?:[^']|'')*'/g, "''");

			// 0. Ensure every table referenced in FROM / JOIN / INTO / UPDATE exists in migrations/*.sql (catches hallucinated `workspaces` etc.).
			for (const tblMatch of scrubbed.matchAll(
				/\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\b/gi,
			)) {
				const tbl = (tblMatch[1] ?? tblMatch[2] ?? tblMatch[3] ?? tblMatch[4] ?? "").toLowerCase();
				if (tbl && !tbl.startsWith("sqlite_") && !tbl.startsWith("pragma_") && !tbl.startsWith("pg_") && !allowedTables.has(tbl)) {
					reportMissingTable(tbl);
				}
			}

			// 1. INSERT INTO <table> (<col1>, <col2>, ...)
			const insertMatch =
				/^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s*\(([^)]+)\)/i.exec(
					normalized,
				);
			if (insertMatch) {
				const tableName = (insertMatch[1] ?? insertMatch[2] ?? insertMatch[3] ?? insertMatch[4] ?? "").toLowerCase();
				const cols = tableColumns.get(tableName);
				if (cols) {
					for (const item of splitTopLevelSqlClauses(insertMatch[5])) {
						const col = unquoteSqlIdent(item).toLowerCase();
						if (/^[a-z_][a-z0-9_]*$/.test(col) && !cols.has(col)) {
							report(tableName, col, cols);
						}
					}
				}
				continue;
			}

			// 2. UPDATE <table> SET col1 = ..., col2 = ...
			const updateMatch =
				/^\s*UPDATE\s+(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s+SET\s+([\s\S]+?)(?:\s+WHERE\b|\s+RETURNING\b|$)/i.exec(
					normalized,
				);
			if (updateMatch) {
				const tableName = (updateMatch[1] ?? updateMatch[2] ?? updateMatch[3] ?? updateMatch[4] ?? "").toLowerCase();
				const cols = tableColumns.get(tableName);
				if (cols) {
					for (const item of splitTopLevelSqlClauses(updateMatch[5])) {
						const lhs = item.split("=")[0]?.trim() ?? "";
						const col = unquoteSqlIdent(lhs).toLowerCase();
						if (/^[a-z_][a-z0-9_]*$/.test(col) && !cols.has(col)) {
							report(tableName, col, cols);
						}
					}
				}
				continue;
			}

			// 3. Single-table SELECT <col1>, <col2> FROM <table> [WHERE ...] (no JOIN or subqueries)
			if (!/\bJOIN\b/i.test(normalized)) {
				const selectMatch =
					/^\s*SELECT\s+(?:DISTINCT\s+)?([\s\S]+?)\s+FROM\s+(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))(?:\s+(WHERE\b[\s\S]*)|(?:\s+(?:ORDER|GROUP|LIMIT)\b[\s\S]*)?)$/i.exec(
						normalized,
					);
				if (selectMatch) {
					const selectColsRaw = selectMatch[1].trim();
					const tableName = (selectMatch[2] ?? selectMatch[3] ?? selectMatch[4] ?? selectMatch[5] ?? "").toLowerCase();
					const cols = tableColumns.get(tableName);
					if (cols && selectColsRaw !== "*" && !/\(\s*SELECT\b/i.test(selectColsRaw)) {
						for (const item of splitTopLevelSqlClauses(selectColsRaw)) {
							const withoutAlias = item.replace(/\s+AS\s+(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_]*)\s*$/i, "").trim();
							if (!withoutAlias || withoutAlias === "*" || /[()]/.test(withoutAlias) || withoutAlias.includes(".")) continue;
							const col = unquoteSqlIdent(withoutAlias).toLowerCase();
							if (/^[a-z_][a-z0-9_]*$/.test(col) && col !== "rowid" && !cols.has(col)) {
								report(tableName, col, cols);
							}
						}
					}
					const whereClause = selectMatch[6];
					if (cols && whereClause && !/\(\s*SELECT\b/i.test(whereClause)) {
						const scrubbedWhere = whereClause.replace(/'(?:[^']|'')*'/g, "''");
						const condRe = /\b(?:WHERE|AND|OR)\s+(?:NOT\s+)?(?:`([^`]+)`|"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s*(?:=|!=|<>|<=?|>=?|\bIS\b|\bIN\b|\bLIKE\b)/gi;
						for (const m of scrubbedWhere.matchAll(condRe)) {
							const col = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").toLowerCase();
							if (col && col !== "rowid" && !/^(?:null|true|false|not|exists|case)$/.test(col) && !cols.has(col)) {
								report(tableName, col, cols);
							}
						}
					}
				}
			}
		}
	}
	return errors;
}

// Extracts compact exported TypeScript types, interfaces, hooks, and component signatures from already-written
// files so downstream waves match exact field names, hook return shapes, and JSX prop contracts.
export function formatTypeScriptContractSummary(
	files: { path: string; content: string }[],
	maxTotalChars = 6500,
): string {
	const sections: string[] = [];
	let totalChars = 0;

	for (const file of files) {
		const plugins = syntaxPluginsFor(file.path);
		if (!plugins || totalChars >= maxTotalChars) continue;
		let ast: ReturnType<typeof parse>;
		try {
			ast = parse(file.content, { sourceType: "module", plugins, errorRecovery: true });
		} catch {
			continue;
		}
		const lines: string[] = [];
		const sliceNode = (start: number | null | undefined, end: number | null | undefined, cap = 420) => {
			if (typeof start !== "number" || typeof end !== "number" || end <= start) return "";
			const collapsed = file.content.slice(start, end).replace(/\s+/g, " ").trim();
			return collapsed.length > cap ? `${collapsed.slice(0, cap - 1)}…` : collapsed;
		};

		for (const node of ast.program.body) {
			if (node.type === "ExportNamedDeclaration") {
				const decl = node.declaration as
					| {
							type?: string;
							id?: { name?: string } | null;
							body?: { start?: number | null };
							declarations?: Array<{ id?: { name?: string; start?: number | null; end?: number | null; typeAnnotation?: { start?: number | null; end?: number | null } } }>;
							start?: number | null;
							end?: number | null;
					  }
					| null
					| undefined;
				if (!decl) {
					const text = sliceNode(node.start, node.end, 200);
					if (text) lines.push(text);
					continue;
				}
				if (decl.type === "TSInterfaceDeclaration" || decl.type === "TSTypeAliasDeclaration" || decl.type === "TSEnumDeclaration") {
					const text = sliceNode(node.start, node.end, 520);
					if (text) lines.push(text);
					continue;
				}
				if (decl.type === "FunctionDeclaration") {
					const headEnd = decl.body?.start ?? node.end;
					const sig = sliceNode(node.start, headEnd, 280);
					if (sig) lines.push(sig);
					continue;
				}
				if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
					const parts: string[] = [];
					for (const d of decl.declarations) {
						const name = d.id?.name;
						if (!name) continue;
						const ta = d.id?.typeAnnotation ? sliceNode(d.id.typeAnnotation.start, d.id.typeAnnotation.end, 160) : "";
						parts.push(`${name}${ta}`);
					}
					if (parts.length) lines.push(`export const ${parts.join(", ")}`);
				}
			} else if (node.type === "ExportDefaultDeclaration") {
				const decl = node.declaration as { type?: string; id?: { name?: string }; body?: { start?: number | null } };
				if (decl.type === "FunctionDeclaration") {
					const headEnd = decl.body?.start ?? node.end;
					const sig = sliceNode(node.start, headEnd, 260);
					if (sig) lines.push(sig);
				} else {
					lines.push(`export default ${decl.id?.name ?? decl.type ?? "expression"}`);
				}
			} else if (node.type === "ExportAllDeclaration") {
				const text = sliceNode(node.start, node.end, 140);
				if (text) lines.push(text);
			}
		}

		if (lines.length === 0) continue;
		const body = lines.join("\n").slice(0, 1100);
		const block = `### ${file.path}\n${body}`;
		if (totalChars + block.length > maxTotalChars && sections.length > 0) break;
		sections.push(block);
		totalChars += block.length + 2;
	}

	return sections.join("\n\n");
}

const SHELL_CHROME_PATH_RE = /(?:^|\/)(?:AppSidebar|Sidebar|NavigationRail|NavSidebar|SideNav|HeaderBar|AppHeader|TopHeader|TopBar|FooterBar|Footer|WorkspaceSwitcher)\.(?:tsx|jsx)$/i;
const HEADER_BAR_PATH_RE = /(?:^|\/)(?:AppSidebar|Sidebar|NavigationRail|NavSidebar|SideNav|Header|HeaderBar|AppHeader|TopHeader|TopBar|Footer|FooterBar|FilterDisplayBar|FilterSubBar|WorkspaceSwitcher)\.(?:tsx|jsx)$/i;
const SHELL_ROOT_PATH_RE = /^(?:src\/(?:App|Home)\.tsx|src\/components\/.*AppShell\.tsx)$/;
const PAGE_VIEW_PATH_RE = /^src\/(?:pages|views)\/.*\.(?:tsx|jsx)$/;

const DUPLICATE_CHROME_ROLE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
	{ label: "Sidebar", pattern: /(?:^|\/)(?:App)?Sidebar\.tsx$/i },
	{ label: "Header", pattern: /(?:^|\/)(?:App|Top)?Header(?:Bar)?\.tsx$/i },
	{ label: "CommandPalette", pattern: /(?:^|\/)Command(?:Palette|Menu)\.tsx$/i },
	{ label: "ShortcutsModal", pattern: /(?:^|\/)(?:Keyboard)?Shortcuts(?:Modal|Help)\.tsx$/i },
];

// Flags pages rendered inside an existing AppShell/App that also import their own Sidebar/Header/Footer,
// nested sidebars/duplicate shell role modules, light AuthGate inside dark themes, and competing ModeSwitchers.
export function findNestedShellProblems(
	files: { path: string; content: string }[],
	knownPaths: ReadonlySet<string>,
): string[] {
	const filesByPath = new Map(files.map((f) => [f.path, f.content]));
	const resolvedImportsOf = (path: string): string[] => {
		const content = filesByPath.get(path);
		if (!content) return [];
		const out: string[] = [];
		for (const { specifier, typeOnly } of importSpecifiersOf(content)) {
			if (typeOnly) continue;
			const target = resolveLocalModulePath(path, specifier, knownPaths);
			if (target) out.push(target);
		}
		return out;
	};

	const problems: string[] = [];

	// Check dark-mode AuthGate parity: flag untouched light starter AuthGate when the app canvas itself is dark-themed.
	const authGate = filesByPath.get("src/auth/AuthGate.tsx");
	if (authGate && /\bbg-white\b/.test(authGate) && /\b(?:from-slate-50|border-slate-200|text-slate-900)\b/.test(authGate)) {
		const uiFiles = [...filesByPath.entries()].filter(
			([p]) => p !== "src/auth/AuthGate.tsx" && /^src\/.*\.(?:tsx|jsx|css)$/i.test(p),
		);
		const darkUiCount = uiFiles.filter(([, c]) =>
			/(?:bg-\[#0[0-9a-f]{5}\]|bg-\[#1[0-4][0-9a-f]{4}\]|bg-(?:slate|zinc|neutral|gray)-9[05]0)/i.test(c),
		).length;
		const homeOrShell = (filesByPath.get("src/Home.tsx") ?? "") + "\n" + (filesByPath.get("src/App.tsx") ?? "");
		// Match solid light canvas tokens (`bg-white`, `#FFF...`, `#F...`) without matching dark-mode alpha hover tokens like `bg-white/[0.03]` or `bg-white/5`.
		const usesLightPrimaryCanvas = /(?:^|[\s"'`])(?:bg-white(?=[\s"'`])|bg-\[#FFF(?:FFF)?\]|bg-\[#F[A-F0-9]{5}\])/.test(homeOrShell);
		if (darkUiCount >= 2 && !usesLightPrimaryCanvas) {
			problems.push(
				`src/auth/AuthGate.tsx: uses light starter card classes (bg-white / border-slate-200) inside a dark-theme application. Restyle src/auth/AuthGate.tsx to match the app's dark background, elevated panel, border, and high-contrast text tokens while preserving /api/auth/me, /api/auth/login, /api/auth/signup, /api/auth/logout, and defensive data?.user ?? data parsing.`,
			);
		}
	}

	// Flag any duplicate AuthGate file created outside canonical src/auth/AuthGate.tsx (src/App.tsx always imports src/auth/AuthGate.tsx).
	const dupAuthGates = [...filesByPath.keys()].filter(
		(p) => p !== "src/auth/AuthGate.tsx" && /(?:^|\/)AuthGate\.(?:tsx|jsx)$/i.test(p),
	);
	for (const dupAuth of dupAuthGates) {
		problems.push(
			`${dupAuth}: duplicates src/auth/AuthGate.tsx, while src/App.tsx imports src/auth/AuthGate.tsx. Move sign-in UI styling into src/auth/AuthGate.tsx and stop importing or duplicating ${dupAuth}.`,
		);
	}

	// Detect combined Marketing/Showcase + Dashboard apps where starter src/App.tsx still blocks unauthenticated visitors behind <AuthGate>.
	const appTsx = filesByPath.get("src/App.tsx") ?? "";
	const hasPublicShowcaseFile = [...filesByPath.keys()].some((p) =>
		/(?:ShowcasePage|MarketingPage|LandingPage|HeroBanner|HeroSection|CheckoutSimulator)\.(?:tsx|jsx)$/i.test(p),
	);
	const homeTsx = filesByPath.get("src/Home.tsx") ?? "";
	const hasPublicToggle = /Open Dashboard|Try live checkout/i.test(`${homeTsx}\n${[...filesByPath.values()].join("\n").slice(0, 6000)}`);
	if (
		appTsx &&
		(hasPublicShowcaseFile || hasPublicToggle) &&
		/<AuthGate\b[^>]*>[\s\S]*?<Home\b/.test(appTsx) &&
		!/(?:mode|showDashboard|dashboardOpen|view)\b/.test(appTsx)
	) {
		problems.push(
			`src/App.tsx: wraps the entire app inside <AuthGate> even though public Marketing/Showcase views exist ("Open Dashboard" should unlock Dashboard behind AuthGate). Edit src/App.tsx to render the unauthenticated full-bleed Marketing showcase first and wrap ONLY Dashboard mode inside <AuthGate>.`,
		);
	}

	// Check duplicate active shell role modules (e.g. AppSidebar + Sidebar, AppHeader + Header, CommandMenu + CommandPalette).
	const allImportedTargets = new Set<string>();
	for (const path of filesByPath.keys()) {
		if (!isSourceFilePath(path)) continue;
		for (const dep of resolvedImportsOf(path)) allImportedTargets.add(dep);
	}
	// Multi-page preview safety: flag bare <a href="/page"> internal anchors lacking click prevention (break MemoryRouter / state views in srcdoc preview).
	for (const [path, content] of filesByPath.entries()) {
		if (!/^src\/.*\.(?:tsx|jsx)$/i.test(path)) continue;
		const anchorRe = /<a\b([^>]*\bhref=["'](\/[^"'#?][^"']*)["'][^>]*)>/gi;
		for (const am of content.matchAll(anchorRe)) {
			const attrs = am[1];
			const href = am[2];
			if (href.startsWith("/api/") || /\bdownload\b|\btarget=["']_blank["']|\bonClick\s*=/i.test(attrs)) continue;
			problems.push(
				`${path}: renders bare <a href="${href}"> without <Link> or an onClick preventDefault handler, which fails to update MemoryRouter/React state inside preview iframes. Replace with react-router-dom <Link to="${href}"> or a <button> handler.`,
			);
			break;
		}
	}
	for (const { label, pattern } of DUPLICATE_CHROME_ROLE_PATTERNS) {
		const activeMatches = [...filesByPath.keys()].filter((p) => pattern.test(p) && allImportedTargets.has(p));
		if (activeMatches.length > 1) {
			const keeper =
				activeMatches.find((p) => /(?:^|\/)(?:Sidebar|Header|CommandPalette|ShortcutsModal)\.tsx$/i.test(p)) ??
				activeMatches[0];
			for (const dup of activeMatches) {
				if (dup === keeper) continue;
				problems.push(
					`${dup}: duplicates ${keeper} (${label} role) in the rendered component tree, causing duplicate nested chrome or overlays. Consolidate everything into ${keeper} and remove ${dup} imports from parent components.`,
				);
			}
		}
	}

	const rootHasShellChrome = Array.from(filesByPath.keys()).some(
		(path) =>
			SHELL_ROOT_PATH_RE.test(path) &&
			resolvedImportsOf(path).some((dep) => SHELL_CHROME_PATH_RE.test(dep) || /AppShell\.tsx$/i.test(dep)),
	);
	if (!rootHasShellChrome) return problems;

	const shellAppFile = [...filesByPath.entries()].find(
		([p, content]) => /AppShell\.tsx$/i.test(p) && (/<header\b/i.test(content) || resolvedImportsOf(p).some((d) => HEADER_BAR_PATH_RE.test(d))),
	);

	for (const path of filesByPath.keys()) {
		if (PAGE_VIEW_PATH_RE.test(path)) {
			const chromeDeps = resolvedImportsOf(path).filter((dep) => SHELL_CHROME_PATH_RE.test(dep));
			if (chromeDeps.length > 0) {
				problems.push(
					`${path}: renders duplicate navigation chrome (${chromeDeps.join(", ")}) even though the parent shell already renders the sidebar/header/footer chrome. Remove Sidebar, Header, HeaderBar, Footer, and any empty IssueDetailPanel wrapper from ${path} so it renders ONLY the inner main content.`,
				);
			} else if (shellAppFile && !/(?:SignIn|Login|Auth)/i.test(path)) {
				const pageContent = filesByPath.get(path) ?? "";
				if (/<header\b/i.test(pageContent)) {
					problems.push(
						`${path}: renders an inline <header> bar inside ${shellAppFile[0]}, which ALSO renders a <header> (causing stacked duplicate headers and duplicate CTA buttons). Remove the redundant <header> from ${shellAppFile[0]} (moving Sign out / mobile trigger into Sidebar or header slot) OR remove the <header> from ${path}.`,
					);
				}
			}
		} else if (path === "src/App.tsx" || path === "src/Home.tsx") {
			const deps = resolvedImportsOf(path);
			const appShellPath = deps.find((dep) => /AppShell\.tsx$/i.test(dep));
			if (appShellPath) {
				const appShellDeps = resolvedImportsOf(appShellPath);
				const appShellContent = filesByPath.get(appShellPath) ?? "";
				const appShellOwnsChrome =
					appShellDeps.some((dep) => SHELL_CHROME_PATH_RE.test(dep) || HEADER_BAR_PATH_RE.test(dep)) ||
					/<(?:aside|Sidebar|TopHeader|Header)\b/i.test(appShellContent);
				const extraChromeDeps = deps.filter((dep) => HEADER_BAR_PATH_RE.test(dep));
				if (appShellOwnsChrome && extraChromeDeps.length > 0) {
					problems.push(
						`${path}: renders ${appShellPath} (which already renders Sidebar/Header chrome) AND also imports duplicate chrome (${extraChromeDeps.join(", ")}). Remove extra Sidebar, TopHeader, Header, Footer, WorkspaceSwitcher, and FilterDisplayBar wrappers from ${path} so only AppShell renders chrome and children take 100% of main height.`,
					);
				}
				const sharedOverlays = deps.filter(
					(dep) =>
						/(?:CommandPalette|CommandMenu|SearchModal|ShortcutHelp|ShortcutsModal|CreateIssueDialog|CreateIssueModal)\.(?:tsx|jsx)$/i.test(
							dep,
						) && appShellDeps.includes(dep),
				);
				if (sharedOverlays.length > 0) {
					problems.push(
						`${path}: mounts modal/palette overlay (${sharedOverlays.join(", ")}) that is already imported by ${appShellPath}, causing two stacked dialogs to open simultaneously. Mount shared overlays in ONLY one owner (${path} OR ${appShellPath}).`,
					);
				}
				const modeTabPattern = /role=["']tablist["']|<ModeSwitcher\b/i;
				if (
					(appShellDeps.some((d) => /ModeSwitcher\.(?:tsx|jsx)$/i.test(d)) || modeTabPattern.test(appShellContent)) &&
					(deps.some((d) => /ModeSwitcher\.(?:tsx|jsx)$/i.test(d)) || modeTabPattern.test(filesByPath.get(path) ?? ""))
				) {
					problems.push(
						`${path}: renders a second ModeSwitcher/tablist even though ${appShellPath} already renders the top mode switcher. Render only one shared mode switcher in the header.`,
					);
				}
			}
		}
	}
	return problems;
}

// Checks imported local React components with explicit required (non-optional, non-defaulted) TypeScript props
// so callers like App.tsx cannot silently omit required callbacks (e.g. `<IssuesPage />` dropping `onSelectIssue`).
export function findMissingJsxPropProblems(
	files: { path: string; content: string }[],
	knownPaths: ReadonlySet<string>,
): string[] {
	const filesByPath = new Map(files.map((f) => [f.path, f.content]));
	const parsedCache = new Map<string, ReturnType<typeof parse> | null>();
	const getAst = (path: string) => {
		if (!parsedCache.has(path)) {
			const content = filesByPath.get(path);
			const plugins = syntaxPluginsFor(path);
			if (!content || !plugins) {
				parsedCache.set(path, null);
			} else {
				try {
					parsedCache.set(path, parse(content, { sourceType: "module", plugins, errorRecovery: true }));
				} catch {
					parsedCache.set(path, null);
				}
			}
		}
		return parsedCache.get(path) ?? null;
	};

	const exportedTypesOfAst = (
		ast: ReturnType<typeof parse>,
	): Map<string, Array<{ name: string; optional: boolean }>> => {
		const map = new Map<string, Array<{ name: string; optional: boolean }>>();
		const collect = (members: Array<unknown>): Array<{ name: string; optional: boolean }> => {
			const out: Array<{ name: string; optional: boolean }> = [];
			for (const rawM of members) {
				const m = rawM as { type?: string; key?: { type?: string; name?: string; value?: string }; optional?: boolean };
				if (m.type !== "TSPropertySignature") continue;
				const name = m.key?.type === "Identifier" ? m.key.name : m.key?.type === "StringLiteral" ? m.key.value : undefined;
				if (name && name !== "children") out.push({ name, optional: Boolean(m.optional) });
			}
			return out;
		};
		for (const node of ast.program.body) {
			const inner = node.type === "ExportNamedDeclaration" && node.declaration ? node.declaration : node;
			if (inner.type === "TSInterfaceDeclaration" && inner.id?.name && inner.body?.body) {
				map.set(inner.id.name, collect(inner.body.body));
			} else if (inner.type === "TSTypeAliasDeclaration" && inner.id?.name && inner.typeAnnotation?.type === "TSTypeLiteral") {
				map.set(inner.id.name, collect(inner.typeAnnotation.members ?? []));
			}
		}
		return map;
	};

	const requiredPropsOf = (componentPath: string, exportName: string): string[] => {
		const ast = getAst(componentPath);
		if (!ast) return [];
		const typeMap = exportedTypesOfAst(ast);
		for (const node of ast.program.body) {
			if (node.type !== "ImportDeclaration") continue;
			const spec = typeof node.source.value === "string" ? node.source.value : "";
			const resolved = resolveLocalModulePath(componentPath, spec, knownPaths);
			if (!resolved || !/\.(?:ts|tsx|js|jsx)$/.test(resolved)) continue;
			const importedAst = getAst(resolved);
			if (!importedAst) continue;
			const importedMap = exportedTypesOfAst(importedAst);
			for (const s of node.specifiers) {
				if (s.type === "ImportSpecifier") {
					const remote = s.imported.type === "Identifier" ? s.imported.name : "";
					const found = remote ? importedMap.get(remote) : undefined;
					if (found && !typeMap.has(s.local.name)) typeMap.set(s.local.name, found);
				}
			}
		}
		const collectMembers = (members: Array<unknown>): Array<{ name: string; optional: boolean }> => {
			const out: Array<{ name: string; optional: boolean }> = [];
			for (const rawM of members) {
				const m = rawM as { type?: string; key?: { type?: string; name?: string; value?: string }; optional?: boolean };
				if (m.type !== "TSPropertySignature") continue;
				const name = m.key?.type === "Identifier" ? m.key.name : m.key?.type === "StringLiteral" ? m.key.value : undefined;
				if (name && name !== "children") out.push({ name, optional: Boolean(m.optional) });
			}
			return out;
		};

		const inspectFnParams = (params: Array<unknown>): string[] => {
			if (params.length !== 1) return [];
			const p = params[0] as {
				type?: string;
				optional?: boolean;
				properties?: Array<{ type?: string; key?: { name?: string }; value?: { type?: string } }>;
				typeAnnotation?: { type?: string; typeAnnotation?: { type?: string; typeName?: { name?: string }; members?: Array<unknown> } };
			};
			if (p.optional || p.type === "AssignmentPattern") return [];
			const defaultedProps = new Set<string>();
			if (p.type === "ObjectPattern" && Array.isArray(p.properties)) {
				for (const prop of p.properties) {
					if (prop.type === "ObjectProperty" && prop.value?.type === "AssignmentPattern" && prop.key?.name) {
						defaultedProps.add(prop.key.name);
					}
				}
			}
			const ta = p.typeAnnotation?.typeAnnotation;
			let propsSpec: Array<{ name: string; optional: boolean }> = [];
			if (ta?.type === "TSTypeLiteral") {
				propsSpec = collectMembers(ta.members ?? []);
			} else if (ta?.type === "TSTypeReference" && ta.typeName?.name) {
				propsSpec = typeMap.get(ta.typeName.name) ?? [];
			}
			return propsSpec.filter((spec) => !spec.optional && !defaultedProps.has(spec.name)).map((s) => s.name);
		};

		for (const node of ast.program.body) {
			if (exportName === "default" && node.type === "ExportDefaultDeclaration") {
				if (node.declaration.type === "FunctionDeclaration") {
					return inspectFnParams(node.declaration.params);
				}
				if (node.declaration.type === "ArrowFunctionExpression" || node.declaration.type === "FunctionExpression") {
					return inspectFnParams(node.declaration.params);
				}
			}
			if (node.type === "ExportNamedDeclaration") {
				if (node.declaration?.type === "FunctionDeclaration" && node.declaration.id?.name === exportName) {
					return inspectFnParams(node.declaration.params);
				}
				if (node.declaration?.type === "VariableDeclaration") {
					for (const d of node.declaration.declarations) {
						if (
							d.id.type === "Identifier" &&
							d.id.name === exportName &&
							(d.init?.type === "ArrowFunctionExpression" || d.init?.type === "FunctionExpression")
						) {
							return inspectFnParams(d.init.params);
						}
					}
				}
			}
		}
		return [];
	};

	const problems: string[] = [];
	const visitAst = (node: unknown, cb: (el: { name: string; attrs: Set<string>; hasSpread: boolean }) => void) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const item of node) visitAst(item, cb);
			return;
		}
		const n = node as Record<string, unknown>;
		if (n.type === "JSXOpeningElement") {
			const nameNode = n.name as { type?: string; name?: string } | undefined;
			if (nameNode?.type === "JSXIdentifier" && typeof nameNode.name === "string" && /^[A-Z]/.test(nameNode.name)) {
				const attrs = new Set<string>();
				let hasSpread = false;
				for (const rawA of (n.attributes as Array<{ type?: string; name?: { name?: string } }> | undefined) ?? []) {
					if (rawA.type === "JSXSpreadAttribute") hasSpread = true;
					else if (rawA.type === "JSXAttribute" && rawA.name?.name) attrs.add(rawA.name.name);
				}
				cb({ name: nameNode.name, attrs, hasSpread });
			}
		}
		for (const [k, v] of Object.entries(n)) {
			if (k === "loc" || k === "start" || k === "end" || k === "extra") continue;
			if (v && typeof v === "object") visitAst(v, cb);
		}
	};

	for (const path of filesByPath.keys()) {
		if (!/\.(?:tsx|jsx)$/.test(path)) continue;
		const ast = getAst(path);
		if (!ast) continue;
		const importedComponents = new Map<string, string[]>();
		for (const node of ast.program.body) {
			if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
			const spec = typeof node.source.value === "string" ? node.source.value : "";
			const resolved = resolveLocalModulePath(path, spec, knownPaths);
			if (!resolved || !/\.(?:tsx|jsx)$/.test(resolved)) continue;
			for (const s of node.specifiers) {
				if (s.type === "ImportDefaultSpecifier" && /^[A-Z]/.test(s.local.name)) {
					const req = requiredPropsOf(resolved, "default");
					if (req.length > 0) importedComponents.set(s.local.name, req);
				} else if (s.type === "ImportSpecifier" && s.importKind !== "type" && /^[A-Z]/.test(s.local.name)) {
					const imported = s.imported.type === "Identifier" ? s.imported.name : "";
					if (imported) {
						const req = requiredPropsOf(resolved, imported);
						if (req.length > 0) importedComponents.set(s.local.name, req);
					}
				}
			}
		}
		if (importedComponents.size === 0) continue;
		const reported = new Set<string>();
		visitAst(ast.program, ({ name, attrs, hasSpread }) => {
			if (hasSpread || reported.has(name)) return;
			const req = importedComponents.get(name);
			if (!req) return;
			const missing = req.filter((propName) => !attrs.has(propName));
			if (missing.length > 0) {
				reported.add(name);
				problems.push(
					`${path}: <${name} /> is missing required prop(s): ${missing.join(", ")}. Wire all required callbacks and state props cleanly.`,
				);
			}
		});
	}
	return problems;
}

// Detects runtime `React.*` / `<React.*>` references in TSX/JSX files that only have `import type` or no React value import.
export function findMissingReactNamespaceProblems(files: { path: string; content: string }[]): string[] {
	const problems: string[] = [];
	for (const file of files) {
		const plugins = syntaxPluginsFor(file.path);
		if (!plugins || (!file.path.endsWith(".tsx") && !file.path.endsWith(".jsx"))) continue;
		if (!/\bReact\b/.test(file.content)) continue;

		let ast: ReturnType<typeof parse>;
		try {
			ast = parse(file.content, { sourceType: "module", plugins, errorRecovery: true });
		} catch {
			continue;
		}

		let hasValueReactImport = false;
		for (const node of ast.program.body) {
			if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
			for (const spec of node.specifiers) {
				if (
					(spec.type === "ImportDefaultSpecifier" || spec.type === "ImportNamespaceSpecifier") &&
					spec.local.name === "React"
				) {
					hasValueReactImport = true;
				} else if (spec.type === "ImportSpecifier" && spec.importKind !== "type" && spec.local.name === "React") {
					hasValueReactImport = true;
				}
			}
		}
		if (hasValueReactImport) continue;

		let usesReactRuntime = false;
		const visit = (node: unknown) => {
			if (usesReactRuntime || !node || typeof node !== "object") return;
			if (Array.isArray(node)) {
				for (const item of node) visit(item);
				return;
			}
			const n = node as Record<string, unknown>;
			const t = n.type;
			if (typeof t === "string" && (t.startsWith("TS") || t === "ImportDeclaration")) return;
			if (
				t === "MemberExpression" &&
				(n.object as { type?: string; name?: string } | undefined)?.type === "Identifier" &&
				(n.object as { name?: string }).name === "React"
			) {
				usesReactRuntime = true;
				return;
			}
			if (
				t === "JSXMemberExpression" &&
				(n.object as { type?: string; name?: string } | undefined)?.type === "JSXIdentifier" &&
				(n.object as { name?: string }).name === "React"
			) {
				usesReactRuntime = true;
				return;
			}
			for (const [k, v] of Object.entries(n)) {
				if (k === "loc" || k === "start" || k === "end" || k === "extra") continue;
				if (v && typeof v === "object") visit(v);
			}
		};
		visit(ast.program.body);

		if (usesReactRuntime) {
			problems.push(
				`${file.path}: references "React.*" at runtime without a value React import (or uses "import type * as React"). Change to value 'import * as React from "react";' or import named helpers directly so preview never throws "ReferenceError: React is not defined".`,
			);
		}
	}
	return problems;
}

const BUILTIN_CSS_KEYFRAMES = new Set([
	"spin",
	"ping",
	"pulse",
	"bounce",
	"none",
	"initial",
	"inherit",
	"unset",
	"revert",
]);

// Validates custom @keyframes definitions, CSS imports, and common static-gradient animation mistakes across CSS/TSX.
export function findCssAnimationProblems(files: { path: string; content: string }[]): string[] {
	const cssFiles = files.filter((f) => f.path.endsWith(".css"));
	if (cssFiles.length === 0 && !files.some((f) => /\banimate-\[[A-Za-z0-9_-]+_/.test(f.content))) {
		return [];
	}

	const definedKeyframes = new Set<string>();
	const bgPositionKeyframes = new Set<string>();
	const problems: string[] = [];

	for (const cssFile of cssFiles) {
		const kfRe = /@keyframes\s+([A-Za-z_][A-Za-z0-9_-]*)\s*\{/g;
		for (const match of cssFile.content.matchAll(kfRe)) {
			const name = match[1];
			definedKeyframes.add(name);
			const openIdx = (match.index ?? 0) + match[0].length - 1;
			let depth = 0;
			let endIdx = openIdx;
			for (let i = openIdx; i < cssFile.content.length; i++) {
				if (cssFile.content[i] === "{") depth++;
				else if (cssFile.content[i] === "}") {
					depth--;
					if (depth === 0) {
						endIdx = i;
						break;
					}
				}
			}
			const body = cssFile.content.slice(openIdx, endIdx + 1);
			if (/\bbackground-position\s*:/i.test(body)) {
				bgPositionKeyframes.add(name);
			}
		}
	}

	// Ensure CSS stylesheets do not include external @import url(...) alongside Tailwind CSS
	// (the Cloudflare deploy stylesheet compiler in src/build/tailwind.ts only resolves "tailwindcss").
	for (const cssFile of cssFiles) {
		const extImport = /@import\s+(?:url\(\s*["']?https?:|["']https?:)/i.exec(cssFile.content);
		if (extImport) {
			problems.push(
				`${cssFile.path}: mixes external CSS @import with Tailwind CSS, which fails the deployed Tailwind compiler. Move Google Fonts links into index.html <link> tags instead.`,
			);
		}
	}

	// Ensure src/index.css is actually imported if it defines custom keyframes or custom class rules.
	const indexCss = cssFiles.find((f) => f.path === "src/index.css");
	if (indexCss && (/@keyframes\s+/i.test(indexCss.content) || /(?:^|\n)\.[A-Za-z_-][A-Za-z0-9_-]*\s*\{/.test(indexCss.content))) {
		const entryImport = files.some(
			(f) =>
				(f.path === "src/main.tsx" || f.path === "src/main.ts" || f.path === "src/App.tsx") &&
				/import\s+["'][^"']*index\.css["']/.test(f.content),
		);
		const hasEntryFile = files.some((f) => f.path === "src/main.tsx" || f.path === "src/App.tsx");
		if (hasEntryFile && !entryImport) {
			problems.push(
				`src/main.tsx: src/index.css defines custom styles/@keyframes but neither src/main.tsx nor src/App.tsx imports "./index.css".`,
			);
		}
	}

	// Check CSS animation references & missing background-size >= 150% for background-position animations.
	for (const cssFile of cssFiles) {
		const scrubbed = cssFile.content.replace(/@keyframes\s+[A-Za-z_][A-Za-z0-9_-]*\s*\{[\s\S]*?\n\}/g, "");
		const blockRe = /([^{}]+)\{([^{}]+)\}/g;
		for (const m of scrubbed.matchAll(blockRe)) {
			const selector = m[1].trim();
			const decls = m[2];
			if (!selector || selector.startsWith("@")) continue;
			const animNames: string[] = [];
			for (const am of decls.matchAll(/\banimation-name\s*:\s*([A-Za-z_][A-Za-z0-9_-]*)/gi)) {
				animNames.push(am[1]);
			}
			for (const am of decls.matchAll(/\banimation\s*:\s*([A-Za-z_][A-Za-z0-9_-]*)\s+[\d.]+(?:s|ms)/gi)) {
				animNames.push(am[1]);
			}
			for (const animName of animNames) {
				if (!BUILTIN_CSS_KEYFRAMES.has(animName) && !definedKeyframes.has(animName)) {
					problems.push(
						`${cssFile.path}: CSS rule "${selector}" uses animation "${animName}" without a matching @keyframes ${animName} rule.`,
					);
				}
				if (bgPositionKeyframes.has(animName)) {
					const bgSizeMatch = /\bbackground-size\s*:\s*([^;]+)/i.exec(decls);
					const bgSizeVal = bgSizeMatch?.[1]?.trim().toLowerCase() ?? "";
					const hasScaledSize = /(?:1[5-9]\d|[2-9]\d\d|\d{4,})%/.test(bgSizeVal);
					if (!hasScaledSize) {
						problems.push(
							`${cssFile.path}: CSS rule "${selector}" animates background-position via "${animName}" without background-size >= 200% (gradient will appear static). Add "background-size: 250% 250%;" or animate overlapping translate3d layers.`,
						);
					}
				}
			}
		}
	}

	// Check TSX/JSX Tailwind arbitrary animation utilities `animate-[keyframeName_...]`.
	const reportedTsx = new Set<string>();
	for (const file of files) {
		if (!/\.(?:tsx|jsx)$/.test(file.path)) continue;
		for (const m of file.content.matchAll(/\banimate-\[([A-Za-z_][^\s\]]+)\]/g)) {
			const spec = m[1];
			const name = spec.split(/_(?=\d|linear|ease|infinite|alternate|forwards|both|none|steps?\()/i)[0] ?? "";
			if (!name || BUILTIN_CSS_KEYFRAMES.has(name) || definedKeyframes.has(name)) continue;
			const key = `${file.path}:${name}`;
			if (reportedTsx.has(key)) continue;
			reportedTsx.add(key);
			problems.push(
				`${file.path}: uses Tailwind class "animate-[${name}_...]" without defining @keyframes ${name} in src/index.css.`,
			);
		}
	}
	return problems;
}

export type IntegrationCheckSummary = {
	syntaxErrors: string[];
	placeholderErrs: string[];
	importErrs: string[];
	unrendered: string[];
	backendErrors: string[];
	nestedShellErrors: string[];
};

export type PrioritizedRepairTarget = {
	path: string;
	tier: 0 | 1;
	reasons: string[];
};

/** Extracts the leading project file path from a validator diagnostic formatted as `<path>: ...` or `<path> ...`. */
export function extractDiagnosticPath(message: string): string | null {
	const match = /^([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?=[:\s]|$)/.exec(message.trim());
	return match ? match[1] : null;
}

/**
 * Coalesces all validation errors by file path and ranks targets by severity tier
 * (Tier 0 = fatal runtime/ESM/auth/SQL blockers; Tier 1 = shell, AuthGate, JSX props, CSS, placeholders).
 */
export function prioritizeRepairTargets(
	check: Omit<IntegrationCheckSummary, "unrendered">,
	protectedPaths: readonly string[] = [],
): PrioritizedRepairTarget[] {
	const protectedSet = new Set(protectedPaths);
	const byPath = new Map<string, { tier: 0 | 1; reasons: string[] }>();

	const addDiagnostic = (msg: string, tier: 0 | 1) => {
		const path = extractDiagnosticPath(msg);
		if (!path || protectedSet.has(path)) return;
		const existing = byPath.get(path);
		if (existing) {
			if (tier < existing.tier) existing.tier = tier;
			if (!existing.reasons.includes(msg)) existing.reasons.push(msg);
		} else {
			byPath.set(path, { tier, reasons: [msg] });
		}
	};

	for (const msg of check.syntaxErrors) addDiagnostic(msg, 0);
	for (const msg of check.importErrs) addDiagnostic(msg, 0);
	for (const msg of check.backendErrors) addDiagnostic(msg, 0);
	for (const msg of check.nestedShellErrors) {
		const tier: 0 | 1 = /references "React\.\*" at runtime/i.test(msg) ? 0 : 1;
		addDiagnostic(msg, tier);
	}
	for (const msg of check.placeholderErrs) addDiagnostic(msg, 1);

	const pathOrder = (p: string): number => {
		if (p === "src/App.tsx") return 0;
		if (p === "src/auth/AuthGate.tsx") return 1;
		if (p === "src/Home.tsx") return 2;
		if (p.startsWith("src/server/") || p === "src/worker.ts") return 3;
		if (p.startsWith("migrations/")) return 4;
		return 5;
	};

	return Array.from(byPath, ([path, info]) => ({ path, tier: info.tier, reasons: info.reasons })).sort(
		(a, b) => a.tier - b.tier || pathOrder(a.path) - pathOrder(b.path) || a.path.localeCompare(b.path),
	);
}

/**
 * Deduplicates and bounds diagnostic error lists before sending them to AI repair calls,
 * keeping token usage lean while preserving affected file paths and root causes.
 */
export function trimDiagnosticMessages(
	messages: readonly string[],
	maxItems = 8,
	maxTotalChars = 1600,
): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	let totalChars = 0;

	for (const raw of messages) {
		const normalized = raw.replace(/\s+/g, " ").trim();
		if (!normalized) continue;
		const capped = normalized.length > 900 ? `${normalized.slice(0, 860)}…${normalized.slice(-36)}` : normalized;
		if (seen.has(capped)) continue;
		if (out.length > 0 && (out.length >= maxItems || totalChars + capped.length + 1 > maxTotalChars)) {
			break;
		}
		seen.add(capped);
		out.push(capped);
		totalChars += capped.length + 1;
	}
	return out;
}

/**
 * Identifies guaranteed-crash runtime/backend blockers that must block publishing a broken revision
 * if still unresolved after repair attempts complete.
 */
export function findFatalBuildBlockers(check: IntegrationCheckSummary): string[] {
	const fatal: string[] = [...check.syntaxErrors];
	for (const msg of check.importErrs) {
		if (
			/\bcannot find module\b|\bdoes not export\b|\bhas no default export\b|\bnon-ASCII\b/i.test(msg)
		) {
			fatal.push(msg);
		}
	}
	for (const msg of check.backendErrors) {
		if (
			/\bBEFORE requireUser runs\b|\bnonexistent table\b|\bnot imported or mounted in registerAppRoutes\b/i.test(msg)
		) {
			fatal.push(msg);
		}
	}
	for (const msg of check.nestedShellErrors) {
		if (/references "React\.\*" at runtime/i.test(msg)) {
			fatal.push(msg);
		}
	}
	return fatal;
}
