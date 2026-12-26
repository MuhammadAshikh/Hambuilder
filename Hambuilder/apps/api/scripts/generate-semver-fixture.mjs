// Writes test/fixtures/semver-conformance.json: for each (version, range) pair, whether npm's semver package says the
// version satisfies the range. The matcher in src/build/semver-range.ts is checked against this fixture in tests, so the
// Worker never has to load the semver package. Run: node scripts/generate-semver-fixture.mjs
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const semver = require("semver");
const here = dirname(fileURLToPath(import.meta.url));

const versions = [
	"0.0.0", "0.0.1", "0.1.0", "0.2.9", "0.3.0", "1.0.0", "1.0.1", "1.2.0", "1.2.3", "1.2.9", "1.3.0", "1.9.9",
	"2.0.0", "2.4.0", "2.5.0", "2.5.1", "2.9.0", "3.0.0", "4.0.0", "4.17.21", "5.0.0", "6.9.9", "7.4.0", "7.5.0",
	"7.9.0", "8.0.0", "9.1.0", "10.0.0", "19.3.1", "20.0.0", "100.0.0",
];

const ranges = [
	// exact and x-ranges
	"1.2.3", "=1.2.3", "v1.2.3", "1.2", "1", "1.x", "1.X", "1.*", "1.2.x", "1.2.*", "x", "*", "X", "", " ",
	// caret
	"^0.0.1", "^0.0.3", "^0.1.0", "^0.2", "^0.2.3", "^0.3", "^1.0.0", "^1.2", "^1.2.3", "^1", "^2.4.0", "^4.17.21",
	"^5.0.0", "^7.4.0", "^7", "^19.3.1", "^0.x", "^1.x", "^ 1.2.3",
	// tilde
	"~0.0.1", "~0.2.3", "~1.2", "~1.2.3", "~1", "~1.x", "~7.5.0", "~ 1.2.3",
	// comparators
	">=1.2.3", ">1.2.3", "<1.2.3", "<=1.2.3", ">=1.2", ">1.2", "<1.2", "<=1.2", ">=1", ">1", "<1", "<=1",
	">=1.0.0 <2.0.0", ">=2.5.0 <3", ">=7.4.0 <8.0.0", ">= 1.2.3", "> 1.2.3", ">=0.0.0", "<0.0.1",
	// hyphen
	"1.2.3 - 2.3.4", "1.2 - 2.3", "1 - 2", "7.4.0 - 7.5.0", "1.2.3 - 1.2.3",
	// alternatives
	"^1.2.3 || ^2.0.0", "1.x || 2.x", "^5.0.0 || ^6.0.0 || ^7.0.0", "1.2.3 || 4.0.0", "||",
	// not supported by this matcher; the fixture records what npm does, the matcher must reject them
	"~>1.2", "1.2.3-beta.1", "^1.2.3-0", ">=1.0.0-0", "latest", "file:../x", "git+https://example.com/x.git", "workspace:*",
	">=1.2.3 <2.0.0-alpha", "^1.2.3 - 2.0.0",
];

const cases = [];
for (const range of ranges) {
	const valid = semver.validRange(range) !== null;
	const outcomes = Object.fromEntries(versions.map((version) => [version, semver.satisfies(version, range)]));
	cases.push({ range, valid, outcomes });
}

const outDir = resolve(here, "../test/fixtures");
mkdirSync(outDir, { recursive: true });
writeFileSync(
	resolve(outDir, "semver-conformance.json"),
	`${JSON.stringify({ semverVersion: semver.SEMVER_SPEC_VERSION && require("semver/package.json").version, versions, cases }, null, 1)}\n`,
);
console.log(`wrote ${cases.length} ranges x ${versions.length} versions`);
