import { buildRecordSchema, MAX_BUILD_RECORD_IMAGES_BASE64_CHARS, sanitizeUserFacingText } from "@hambuilder/shared-types";
import { describe, expect, it } from "vitest";
import {
	buildCompletedSummary,
	createBuildRecorder,
	revisionMessage,
	selectStoredBuildImages,
} from "../src/ai/build-record";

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

	it("strips infrastructure names from user-facing summaries and revision messages", () => {
		const raw =
			"Fullstack Cloudflare messaging web app (React + Hono + D1) with a blue and brown theme. Messages are stored in D1.";
		const cleaned = sanitizeUserFacingText(raw);

		expect(cleaned).not.toMatch(/cloudflare|hono|\bd1\b/i);
		expect(cleaned).toContain("Messages are stored in the database");

		const build = createBuildRecorder("Build messaging app");
		const record = build.finish(raw, []);
		expect(record.summary).not.toMatch(/cloudflare|hono|\bd1\b/i);
		expect(revisionMessage(raw)).not.toMatch(/cloudflare|hono|\bd1\b/i);
	});

	it("builds a past-tense summary of what was done without infrastructure terms", () => {
		const summary = buildCompletedSummary({
			writtenPaths: ["migrations/0003_messages.sql", "src/server/routes.ts", "src/Home.tsx"],
			existingPaths: ["src/Home.tsx"],
			deletedPaths: ["src/old.tsx"],
			plannedFiles: [
				{ path: "migrations/0003_messages.sql", purpose: "Create D1 messages table with seed rows" },
				{ path: "src/server/routes.ts", purpose: "Add Hono messaging endpoints" },
				{ path: "src/Home.tsx", purpose: "Add blue and brown messaging UI" },
			],
		});

		expect(summary).toContain("Completed build across 4 files (2 created, 1 updated, 1 deleted):");
		expect(summary).toContain("- Created migrations/0003_messages.sql");
		expect(summary).toContain("- Updated src/Home.tsx: Add blue and brown messaging UI");
		expect(summary).toContain("- Deleted src/old.tsx");
		expect(summary).not.toMatch(/cloudflare|hono|\bd1\b/i);
	});

	it("preserves bounded pasted images on the build record and falls back to previews for oversized uploads", () => {
		const smallImage = { mediaType: "image/png" as const, data: "aGVsbG8=" };
		const buildWithImage = createBuildRecorder(
			"Build the app shown in the attached image.",
			selectStoredBuildImages([smallImage]),
		);
		const record = buildWithImage.finish("Built dashboard", []);
		expect(record.images).toEqual([smallImage]);
		expect(buildRecordSchema.parse(record).images).toEqual([smallImage]);

		const legacyRecord = createBuildRecorder("Text-only build").finish("Done", []);
		expect(legacyRecord.images).toBeUndefined();
		expect(buildRecordSchema.parse(legacyRecord).images).toBeUndefined();

		const largeImage = {
			mediaType: "image/png" as const,
			data: "A".repeat(MAX_BUILD_RECORD_IMAGES_BASE64_CHARS + 100),
		};
		const compactPreview = { mediaType: "image/jpeg" as const, data: "dGh1bWI=" };
		expect(selectStoredBuildImages([largeImage], [compactPreview])).toEqual([compactPreview]);
		expect(selectStoredBuildImages([largeImage])).toBeUndefined();
	});
});
