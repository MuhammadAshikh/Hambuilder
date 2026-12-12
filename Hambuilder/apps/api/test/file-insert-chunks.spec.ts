import { describe, expect, it } from "vitest";
import { chunkRows } from "../src/vcs/service";

// Each project_file row binds 8 values; D1 allows 100 bound parameters per statement.
const BOUND_VALUES_PER_FILE_ROW = 8;
const D1_PARAMETER_LIMIT = 100;

describe("file row inserts", () => {
	it("splits any number of files into statements under the D1 parameter limit", () => {
		for (const count of [1, 13, 16, 60, 120]) {
			const rows = Array.from({ length: count }, (_, i) => i);
			const chunks = chunkRows(rows, 10);
			expect(chunks.flat()).toEqual(rows);
			for (const chunk of chunks) {
				expect(chunk.length * BOUND_VALUES_PER_FILE_ROW).toBeLessThanOrEqual(D1_PARAMETER_LIMIT);
			}
		}
	});
});
