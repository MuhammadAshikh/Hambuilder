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
