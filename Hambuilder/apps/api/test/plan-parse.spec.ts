import { describe, expect, it } from "vitest";
import { parsePlan } from "../src/ai/file-generation";

const longInterface = "export function Thing(props: { id: string }) ".repeat(20); // about 1,000 characters
const files = Array.from({ length: 64 }, (_, i) => ({
	path: `src/components/Part${i}.tsx`,
	action: "create",
	purpose: "One focused component.",
	interface: i === 0 ? longInterface : "export default Part",
}));

describe("planner output", () => {
	it("keeps a usable plan when a field is long or there are many files", () => {
		const plan = parsePlan(JSON.stringify({ summary: "A complete app.", files }));
		expect(plan.files.length).toBeGreaterThan(0);
		expect(plan.summary).toBe("A complete app.");
	});
});
