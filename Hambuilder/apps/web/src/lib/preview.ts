export type ExtractedCode = {
	code: string;
	language: "html" | "typescript" | "javascript" | "css" | "markdown";
	previewHtml: string | null;
};

type CodeBlock = { lang: string; content: string };

function extractCodeBlocks(text: string): CodeBlock[] {
	const blocks: CodeBlock[] = [];
	const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(text)) !== null) {
		blocks.push({
			lang: (match[1] ?? "").toLowerCase(),
			content: match[2].trim(),
		});
	}
	return blocks;
}

function looksLikeHtml(text: string): boolean {
	const trimmed = text.trim();
	return (
		/^<!doctype\s+html/i.test(trimmed) ||
		/^<html[\s>]/i.test(trimmed) ||
		(/<[a-z][\s\S]*>/i.test(trimmed) && /<\/[a-z]+>/i.test(trimmed))
	);
}

function wrapHtmlDocument(bodyHtml: string, css = "", js = ""): string {
	if (/^<!doctype\s+html/i.test(bodyHtml.trim()) || /^<html[\s>]/i.test(bodyHtml.trim())) {
		return bodyHtml;
	}
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, system-ui, -apple-system, sans-serif; }
  ${css}
</style>
</head>
<body>
${bodyHtml}
${js ? `<script>\n${js}\n</script>` : ""}
</body>
</html>`;
}

export function extractCodeAndPreview(rawText: string): ExtractedCode {
	const blocks = extractCodeBlocks(rawText);

	if (blocks.length === 0) {
		if (looksLikeHtml(rawText)) {
			return {
				code: rawText.trim(),
				language: "html",
				previewHtml: wrapHtmlDocument(rawText.trim()),
			};
		}
		return {
			code: rawText,
			language: "markdown",
			previewHtml: null,
		};
	}

	const htmlBlock = blocks.find((b) => b.lang === "html" || b.lang === "htm");
	const cssBlock = blocks.find((b) => b.lang === "css");
	const jsBlock = blocks.find((b) => b.lang === "js" || b.lang === "javascript");

	if (htmlBlock) {
		return {
			code: htmlBlock.content,
			language: "html",
			previewHtml: wrapHtmlDocument(htmlBlock.content, cssBlock?.content, jsBlock?.content),
		};
	}

	const primary = blocks[0];
	const langMap: Record<string, ExtractedCode["language"]> = {
		ts: "typescript",
		tsx: "typescript",
		typescript: "typescript",
		js: "javascript",
		jsx: "javascript",
		javascript: "javascript",
		css: "css",
		html: "html",
	};

	const language = langMap[primary.lang] ?? "markdown";
	const previewHtml = looksLikeHtml(primary.content) ? wrapHtmlDocument(primary.content) : null;

	return {
		code: blocks.length === 1 ? primary.content : rawText,
		language: blocks.length === 1 ? language : "markdown",
		previewHtml,
	};
}

export function toPreviewHtml(code: string): string | null {
	if (!code.trim()) return null;
	if (looksLikeHtml(code)) {
		return wrapHtmlDocument(code);
	}
	return extractCodeAndPreview(code).previewHtml;
}
