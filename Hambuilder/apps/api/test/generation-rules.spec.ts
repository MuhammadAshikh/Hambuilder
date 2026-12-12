import { describe, expect, it } from "vitest";
import { generationRules, userContent } from "../src/ai/anthropic";

describe("generation rules by project mode", () => {
	it("drops backend, sign-in and storage rules for frontend projects", () => {
		const rules = generationRules("frontend").join("\n");
		expect(rules).not.toContain("POST /api/auth/signup");
		expect(rules).not.toContain("POST /api/files");
		expect(rules).toContain("src/App.tsx is the entry point");
	});

	it("keeps the full rule set for fullstack projects", () => {
		expect(generationRules("fullstack").join("\n")).toContain("POST /api/auth/signup");
	});
});

describe("userContent", () => {
	it("returns plain text without images", () => {
		expect(userContent("build a pricing page")).toBe("build a pricing page");
	});

	it("puts images before the text", () => {
		const content = userContent("match this", [{ mediaType: "image/png", data: "AAAA" }]) as Array<Record<string, unknown>>;
		expect(content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
		expect(content[1]).toEqual({ type: "text", text: "match this" });
	});
});
