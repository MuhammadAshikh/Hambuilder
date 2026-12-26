import { describe, expect, it } from "vitest";
import { createBuildRecorder } from "../src/ai/build-record";

describe("build recorder", () => {
	it("keeps the prompt, grouped steps and final summary for a build", () => {
		const build = createBuildRecorder("Add a notes page");
		build.activity({ kind: "plan", message: "Planned 3 files." });
		build.file("src/Notes.tsx", "create");
		build.file("src/Home.tsx", "edit");
		build.activity({ kind: "read", path: "src/Home.tsx" });
		build.activity({ kind: "repair", path: "src/Notes.tsx" });
		build.activity({ kind: "write", path: "src/Notes.tsx" });

		const record = build.finish("Added notes", ["src/old.ts"]);

		expect(record.prompt).toBe("Add a notes page");
		expect(record.summary).toBe("Added notes");
		expect(record.steps).toEqual([
			{ action: "planned", message: "Planned 3 files." },
			{ action: "created", path: "src/Notes.tsx" },
			{ action: "edited", path: "src/Home.tsx" },
			{ action: "read", path: "src/Home.tsx" },
			{ action: "fixed", path: "src/Notes.tsx" },
			{ action: "deleted", path: "src/old.ts" },
		]);
	});

	it("caps the stored steps and the model summary, but keeps the whole prompt", () => {
		const prompt = "x".repeat(20_000);
		const build = createBuildRecorder(prompt);
		for (let i = 0; i < 600; i++) build.file(`src/f${i}.ts`, "create");
		const record = build.finish("y".repeat(5000), []);

		expect(record.steps).toHaveLength(500);
		expect(record.prompt).toBe(prompt);
		expect(record.summary).toHaveLength(4000);
	});
});
