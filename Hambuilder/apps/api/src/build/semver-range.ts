// Version comparison and npm-style range matching for the dependency resolver. It covers the range forms that
// package.json and peerDependencies use: exact, x-ranges, ^, ~, comparators, hyphen ranges, and "||" alternatives.
// The semver package is not used because its range parser fails inside the Workers runtime.

type Version = [number, number, number];

const STABLE_VERSION = /^v?(\d+)\.(\d+)\.(\d+)(\+[0-9A-Za-z.-]+)?$/;

function parseStableVersion(text: string): Version | null {
	const match = STABLE_VERSION.exec(text.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isStableVersion(text: string): boolean {
	return parseStableVersion(text) !== null;
}

function compare(a: Version, b: Version): number {
	for (let index = 0; index < 3; index++) {
		if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
	}
	return 0;
}

// Orders stable versions. Returns a negative number when a sorts before b.
export function compareVersions(a: string, b: string): number {
	const left = parseStableVersion(a);
	const right = parseStableVersion(b);
	if (!left || !right) throw new Error(`Cannot compare ${a} and ${b}: not stable x.y.z versions.`);
	return compare(left, right);
}

// A comparator's operand: numeric parts, with null for a wildcard ("1", "1.2", "1.x").
type Operand = [number | null, number | null, number | null];

function operandOf(text: string): Operand | null {
	const core = text.replace(/-.*$/, "").replace(/\+.*$/, "");
	const parts = core.replace(/^v/, "").split(".");
	if (parts.length > 3) return null;
	const values: (number | null)[] = [];
	for (const part of parts) {
		if (/^[xX*]$/.test(part)) values.push(null);
		else if (/^\d+$/.test(part)) values.push(Number(part));
		else return null;
	}
	while (values.length < 3) values.push(null);
	return values as Operand;
}

// The lowest version an operand stands for; wildcards count as zero.
function floorOf(operand: Operand): Version {
	return [operand[0] ?? 0, operand[1] ?? 0, operand[2] ?? 0];
}

// The first version above everything an operand covers, for partial operands ("1" -> 2.0.0, "1.2" -> 1.3.0).
function ceilingOfPartial(operand: Operand): Version | null {
	if (operand[0] === null) return null;
	if (operand[1] === null) return [operand[0] + 1, 0, 0];
	if (operand[2] === null) return [operand[0], operand[1] + 1, 0];
	return null;
}

function comparatorAllows(version: Version, token: string): boolean {
	if (token === "" || token === "*" || token === "x" || token === "X") return true;
	const match = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token);
	if (!match) return false;
	const operator = match[1] ?? "";
	const operand = operandOf(match[2]);
	if (!operand) return false;
	if (operand[0] === null) return true;
	const floor = floorOf(operand);
	const partialCeiling = ceilingOfPartial(operand);

	switch (operator) {
		case "":
		case "=":
			if (partialCeiling) return compare(version, floor) >= 0 && compare(version, partialCeiling) < 0;
			return compare(version, floor) === 0;
		case "^": {
			const [major, minor, patch] = operand;
			let ceiling: Version;
			if (major > 0) ceiling = [major + 1, 0, 0];
			else if (minor === null) ceiling = [1, 0, 0];
			else if (minor > 0 || patch === null) ceiling = [0, minor + 1, 0];
			else ceiling = [0, 0, (patch ?? 0) + 1];
			return compare(version, floor) >= 0 && compare(version, ceiling) < 0;
		}
		case "~": {
			const ceiling: Version = operand[1] === null ? [operand[0] + 1, 0, 0] : [operand[0], operand[1] + 1, 0];
			return compare(version, floor) >= 0 && compare(version, ceiling) < 0;
		}
		case ">=":
			return compare(version, floor) >= 0;
		case ">":
			return partialCeiling ? compare(version, partialCeiling) >= 0 : compare(version, floor) > 0;
		case "<=":
			return partialCeiling ? compare(version, partialCeiling) < 0 : compare(version, floor) <= 0;
		case "<":
			return compare(version, floor) < 0;
		default:
			return false;
	}
}

// Accepts an operator separated from its version by spaces ("> 1.2.3", ">= 1.2.3").
function normalizeAlternative(alternative: string): string {
	return alternative.trim().replace(/(\^|~|>=|<=|>|<|=)\s+/g, "$1");
}

// Forms the matcher evaluates: an optional operator, then a partial or full version with x-wildcards and no prerelease
// or build tag. "v" prefixes are allowed, as npm allows them.
const SUPPORTED_COMPARATOR = /^(\^|~|>=|<=|>|<|=)?v?(\d+|[xX*])(\.(\d+|[xX*])){0,2}$/;
const SUPPORTED_HYPHEN_BOUND = /^v?(\d+)(\.(\d+|[xX*])){0,2}$/;

// True when the matcher can evaluate the range exactly as npm does. Ranges with prerelease tags, build tags,
// "~>" and non-semver specs (tags, URLs, file paths) are not supported and must be rejected, not guessed at.
export function isSupportedRange(range: string): boolean {
	return range.split("||").every((rawAlternative) => {
		const alternative = normalizeAlternative(rawAlternative);
		const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alternative);
		if (hyphen) return SUPPORTED_HYPHEN_BOUND.test(hyphen[1]) && SUPPORTED_HYPHEN_BOUND.test(hyphen[2]);
		if (alternative === "") return true;
		return alternative.split(/\s+/).every((token) => token === "" || SUPPORTED_COMPARATOR.test(token));
	});
}

// True when a stable version satisfies an npm-style range. Prerelease versions and invalid ranges never match;
// callers that must not guess should check isSupportedRange first.
export function satisfiesRange(version: string, range: string): boolean {
	const parsed = parseStableVersion(version);
	if (!parsed || !isSupportedRange(range)) return false;
	return range.split("||").some((rawAlternative) => {
		const alternative = normalizeAlternative(rawAlternative);
		const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alternative);
		const tokens = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : alternative.split(/\s+/).filter(Boolean);
		return tokens.every((token) => comparatorAllows(parsed, token));
	});
}
