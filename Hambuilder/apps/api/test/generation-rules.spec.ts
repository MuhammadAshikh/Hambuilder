import { describe, expect, it } from "vitest";
import { generationRules, selectDesignDirection, shouldPrioritizeUiUx, userContent } from "../src/ai/anthropic";
import { placeholderProblems } from "../src/ai/file-generation";

describe("generation rules by project mode and UI/UX priority", () => {
	it("drops backend, sign-in and storage rules for frontend projects while keeping UI/UX priority", () => {
		const rules = generationRules("frontend", "Build a habit tracker").join("\n");
		expect(rules).not.toContain("POST /api/auth/signup");
		expect(rules).not.toContain("POST /api/files");
		expect(rules).toContain("src/App.tsx is the entry point");
		expect(rules).toContain("UI/UX PRIORITY");
		expect(rules).toContain("DESIGN DIRECTION");
	});

	it("keeps the full rule set and domain-matched design direction for fullstack projects by default", () => {
		const rules = generationRules("fullstack", "Build an AED wallet with strong security and fast API").join("\n");
		expect(shouldPrioritizeUiUx("Build an AED wallet with strong security and fast API")).toBe(true);
		expect(rules).toContain("POST /api/auth/signup");
		expect(rules).toContain("UI/UX PRIORITY");
		expect(selectDesignDirection("Build an AED wallet")).toContain("Financial precision");
		expect(selectDesignDirection("Build a team messaging app")).toContain("Tactile conversational");
		expect(selectDesignDirection("Build a habit tracker")).toContain("Calm studio");
		expect(selectDesignDirection("Build a sales CRM dashboard")).toContain("High-craft workspace");
		expect(selectDesignDirection("Build a boutique coffee landing site")).toContain("Modern editorial");
		expect(rules).not.toContain("UI/UX DE-EMPHASIZED BY USER");
	});

	it("flags blocked native browser dialogs and stubbed placeholder screens in TSX files for automatic repair", () => {
		const issues = placeholderProblems(
			"src/components/Row.tsx",
			'export function Row({ onDelete }: { onDelete: () => void }) { return <button onClick={() => { if (window.confirm("Delete?")) onDelete(); }}>Del</button>; }',
		);
		expect(issues.some((m) => m.includes("alert()/confirm()/prompt()"))).toBe(true);

		const stubIssues = placeholderProblems(
			"src/Home.tsx",
			'export function Home() { return <div><h2>Balances is not available in test mode yet</h2><p>Home, Payments and Customers hold the live test data for this workspace.</p></div>; }',
		);
		expect(stubIssues.some((m) => m.includes("stubbed"))).toBe(true);
	});

	it("respects explicit user requests to defocus UI/UX and focus elsewhere", () => {
		const defocusPrompts = [
			"Defocus UI and focus on database ledger invariants",
			"Defocus UI/UX. Focus only on backend API performance",
			"Skip UI polish and focus on the pricing engine instead of UI",
			"Focus solely on security and SQL migrations",
		];
		for (const prompt of defocusPrompts) {
			expect(shouldPrioritizeUiUx(prompt)).toBe(false);
			const rules = generationRules("fullstack", prompt).join("\n");
			expect(rules).toContain("UI/UX DE-EMPHASIZED BY USER");
			expect(rules).not.toContain("UI/UX PRIORITY");
		}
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
