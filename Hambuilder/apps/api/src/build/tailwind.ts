// Compiles Tailwind CSS for a deployed app. The compiler and its base stylesheet are vendored
// (apps/api/vendor/tailwindcss) so the build runs inside the Worker without a CDN or Node.
// Deployed apps get only the classes they use, instead of the Tailwind Play CDN script.
import { compile } from "../../vendor/tailwindcss/dist/lib.mjs";
import { TAILWIND_BASE_CSS } from "./tailwind-base";
import { BuildFailedError } from "./errors";

const DEFAULT_ENTRY = '@import "tailwindcss";';
const TAILWIND_IMPORT = /@import\s+["']tailwindcss(?:\/[^"']*)?["']|@tailwind\s|@theme\s/;
// Class names are read from the source text. Splitting on whitespace and quotes keeps
// "bg-red-500" and className="p-4 m-2" intact. Tokens that are not classes are ignored by the compiler.
const CANDIDATE_SEPARATORS = /[\s"'`{}<>;,]+/;

// Tailwind uses the project's own stylesheet when it imports Tailwind, and the default entry otherwise.
export function usesTailwind(files: Map<string, string>): boolean {
	return [...files.entries()].some(([path, content]) => {
		if (/\.(tsx|jsx|css)$/.test(path) && /className=|class=/.test(content)) return true;
		return /\.css$/.test(path) && TAILWIND_IMPORT.test(content);
	});
}

function stylesheetEntry(files: Map<string, string>): string {
	for (const [path, content] of files) {
		if (path.endsWith(".css") && TAILWIND_IMPORT.test(content)) return content;
	}
	const customCss: string[] = [];
	for (const [path, content] of files) {
		if (path.endsWith(".css") && content.trim()) {
			const cleaned = content.replace(/@import\s+(?:url\([^)]*\)|["'][^"']+["'])\s*;?/gi, "").trim();
			if (cleaned) customCss.push(cleaned);
		}
	}
	return customCss.length > 0 ? `${DEFAULT_ENTRY}\n\n${customCss.join("\n\n")}` : DEFAULT_ENTRY;
}

function candidatesFrom(files: Map<string, string>): string[] {
	const candidates = new Set<string>();
	for (const [path, content] of files) {
		if (!/\.(tsx|ts|jsx|js|html|css)$/.test(path)) continue;
		for (const token of content.split(CANDIDATE_SEPARATORS)) {
			if (token.length > 0 && token.length < 200) candidates.add(token);
		}
	}
	return [...candidates];
}

// Stylesheets that Tailwind imports. The vendored base includes theme, preflight and utilities.
function loadTailwindStylesheet(id: string): { path: string; base: string; content: string } {
	if (id === "tailwindcss" || id === "tailwindcss/index.css") {
		return { path: id, base: "", content: TAILWIND_BASE_CSS };
	}
	throw new BuildFailedError(`The stylesheet imports "${id}", which the builder cannot load. Import only "tailwindcss".`);
}

// Returns the compiled stylesheet, unminified. The caller minifies it.
export async function compileStylesheet(files: Map<string, string>): Promise<string> {
	const entry = stylesheetEntry(files);
	const compiler = await compile(entry, {
		base: "/",
		loadStylesheet: async (id) => loadTailwindStylesheet(id),
	}).catch((error: unknown) => {
		throw new BuildFailedError(`The stylesheet did not compile: ${error instanceof Error ? error.message : String(error)}`);
	});
	return compiler.build(candidatesFrom(files));
}
