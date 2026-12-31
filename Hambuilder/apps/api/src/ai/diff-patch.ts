const MAX_PATCH_BLOCKS = 24;
const MAX_PATCH_CHARS = 128_000;

export class PatchApplyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PatchApplyError";
	}
}

export type SearchReplaceBlock = {
	search: string;
	replace: string;
};

export function hasSearchReplaceMarkers(text: string): boolean {
	return /^<<<<<<< SEARCH\s*$/m.test(text) || /^>>>>>>> REPLACE\s*$/m.test(text);
}

function stripOuterFence(text: string): string {
	const trimmed = text.trim();
	const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
	return fenced ? fenced[1] : trimmed;
}

export function parseSearchReplaceBlocks(raw: string, maxBlocks = MAX_PATCH_BLOCKS): SearchReplaceBlock[] {
	const cleaned = stripOuterFence(raw).replace(/\r\n/g, "\n");
	if (cleaned.length > MAX_PATCH_CHARS) {
		throw new PatchApplyError("Patch payload exceeded maximum allowed size.");
	}
	const lines = cleaned.split("\n");
	const blocks: SearchReplaceBlock[] = [];

	let state: "outside" | "search" | "replace" = "outside";
	let searchLines: string[] = [];
	let replaceLines: string[] = [];

	for (const line of lines) {
		const trimmed = line.trim();
		if (state === "outside") {
			if (trimmed === "<<<<<<< SEARCH") {
				state = "search";
				searchLines = [];
				replaceLines = [];
			} else if (trimmed === "=======" || trimmed === ">>>>>>> REPLACE") {
				throw new PatchApplyError(`Unexpected patch marker "${trimmed}" outside SEARCH block.`);
			}
			continue;
		}
		if (state === "search") {
			if (trimmed === "<<<<<<< SEARCH" || trimmed === ">>>>>>> REPLACE") {
				throw new PatchApplyError(`Unexpected patch marker "${trimmed}" before ======= separator.`);
			}
			if (trimmed === "=======") {
				state = "replace";
			} else {
				searchLines.push(line);
			}
			continue;
		}
		// state === "replace"
		if (trimmed === "<<<<<<< SEARCH" || trimmed === "=======") {
			throw new PatchApplyError(`Unexpected patch marker "${trimmed}" before >>>>>>> REPLACE terminator.`);
		}
		if (trimmed === ">>>>>>> REPLACE") {
			const search = searchLines.join("\n");
			if (!search.trim()) {
				throw new PatchApplyError("SEARCH block must contain non-empty target lines.");
			}
			blocks.push({ search, replace: replaceLines.join("\n") });
			if (blocks.length > maxBlocks) {
				throw new PatchApplyError(`Patch exceeded maximum of ${maxBlocks} blocks.`);
			}
			state = "outside";
		} else {
			replaceLines.push(line);
		}
	}

	if (state !== "outside") {
		throw new PatchApplyError("Unclosed SEARCH/REPLACE patch block.");
	}
	if (blocks.length === 0) {
		throw new PatchApplyError("No SEARCH/REPLACE patch blocks found.");
	}
	return blocks;
}

function findUniqueLineTrimmedRange(haystack: string, search: string): { start: number; end: number } | null {
	const searchLines = search.split("\n");
	// Require >= 2 lines for trimmed fallback so single generic lines never match ambiguously.
	if (searchLines.length < 2) return null;
	const normSearch = searchLines.map((l) => l.trim());
	if (normSearch.every((l) => !l)) return null;

	const hayLines = haystack.split("\n");
	const lineStarts: number[] = [];
	let offset = 0;
	for (const line of hayLines) {
		lineStarts.push(offset);
		offset += line.length + 1;
	}

	const matches: Array<{ start: number; end: number }> = [];
	for (let i = 0; i <= hayLines.length - normSearch.length; i++) {
		let matched = true;
		for (let j = 0; j < normSearch.length; j++) {
			if (hayLines[i + j].trim() !== normSearch[j]) {
				matched = false;
				break;
			}
		}
		if (matched) {
			const lastIdx = i + normSearch.length - 1;
			const start = lineStarts[i];
			const end = lineStarts[lastIdx] + hayLines[lastIdx].length;
			matches.push({ start, end });
			if (matches.length > 1) return null;
		}
	}
	return matches.length === 1 ? matches[0] : null;
}

export function applySearchReplacePatches(
	currentContent: string,
	rawPatch: string,
	options?: { maxBlocks?: number; maxPatchChars?: number },
): { content: string; appliedCount: number } {
	if ((options?.maxPatchChars ?? MAX_PATCH_CHARS) < rawPatch.length) {
		throw new PatchApplyError("Patch payload exceeded maximum allowed size.");
	}
	const usesCrlf = currentContent.includes("\r\n") && !currentContent.replace(/\r\n/g, "").includes("\n");
	let working = currentContent.replace(/\r\n/g, "\n");
	const blocks = parseSearchReplaceBlocks(rawPatch, options?.maxBlocks ?? MAX_PATCH_BLOCKS);

	for (let idx = 0; idx < blocks.length; idx++) {
		const { search, replace } = blocks[idx];
		const firstIdx = working.indexOf(search);
		if (firstIdx !== -1) {
			const secondIdx = working.indexOf(search, firstIdx + 1);
			if (secondIdx !== -1) {
				throw new PatchApplyError(`Patch block #${idx + 1} SEARCH text matched multiple locations ambiguously.`);
			}
			working = working.slice(0, firstIdx) + replace + working.slice(firstIdx + search.length);
			continue;
		}

		const trimmedRange = findUniqueLineTrimmedRange(working, search);
		if (!trimmedRange) {
			throw new PatchApplyError(`Patch block #${idx + 1} SEARCH text did not uniquely match the target file.`);
		}
		working = working.slice(0, trimmedRange.start) + replace + working.slice(trimmedRange.end);
	}

	const normalizedOut = usesCrlf ? working.replace(/\n/g, "\r\n") : working;
	return { content: `${normalizedOut.replace(/\s+$/, "")}\n`, appliedCount: blocks.length };
}
