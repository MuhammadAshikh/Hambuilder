import { describe, expect, it } from "vitest";
import { preserveExistingProjectStack } from "../src/ai/orchestrator";
import { selectStackForPrompt, STARTER_TEMPLATES, templateShellPaths } from "../src/templates/registry";

describe("template shell detection", () => {
	it("every shell path exists in its template", () => {
		for (const id of ["fullstack-cloudflare", "react-vite-tailwind", "hono-api"] as const) {
			const paths = new Set(STARTER_TEMPLATES[id].files.map((file) => file.path));
			for (const path of templateShellPaths(id)) {
				expect(paths.has(path), `${id} is missing ${path}`).toBe(true);
			}
		}
	});

	it("a React starter project is missing the fullstack shell", () => {
		const reactPaths = STARTER_TEMPLATES["react-vite-tailwind"].files.map((file) => file.path);
		expect(templateShellPaths("fullstack-cloudflare").some((path) => !reactPaths.includes(path))).toBe(true);
	});

	it("routes a messaging prompt to the fullstack template", () => {
		expect(selectStackForPrompt("create a messaging app with black and blue color theme").templateId).toBe(
			"fullstack-cloudflare",
		);
	});

	it("preserves fullstack template across narrow UI/API bug-fix follow-up prompts without auth/db keywords", () => {
		const existingPaths = ["src/worker.ts", "src/auth/AuthGate.tsx", "src/lib/api.ts", "src/Home.tsx", "src/pages/security/DevicesPage.tsx"];
		const narrowFixPrompt =
			"In src/pages/security/DevicesPage.tsx, fix payload response parsing so cards render cleanly.";
		expect(selectStackForPrompt(narrowFixPrompt, "auto").templateId).toBe("react-vite-tailwind");
		const preserved = preserveExistingProjectStack(narrowFixPrompt, "auto", existingPaths);
		expect(preserved.templateId).toBe("fullstack-cloudflare");
		expect(preserved.frontend).toBe(true);
		expect(preserved.backend).toBe(true);
		expect(preserved.auth).toBe(true);
		expect(preserved.database).toBe("d1");
	});
});
