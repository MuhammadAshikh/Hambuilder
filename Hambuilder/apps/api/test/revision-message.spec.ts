import { describe, expect, it } from "vitest";
import { revisionMessage } from "../src/ai/build-record";

describe("revision message", () => {
	it("keeps a short summary as one line", () => {
		expect(revisionMessage("Built  Pulse,\na messaging app.")).toBe("Built Pulse, a messaging app.");
	});

	it("never exceeds the 240-character revision limit", () => {
		const long = "Built Scribe PDF, a text-to-PDF workspace. ".repeat(40);
		const message = revisionMessage(long);
		expect(message.length).toBeLessThanOrEqual(240);
		expect(message.endsWith("…")).toBe(true);
	});
});
