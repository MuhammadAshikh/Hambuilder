import { describe, expect, it } from "vitest";
import { FULLSTACK_AUTH_CONTRACTS, FULLSTACK_PROTECTED_PATHS, enforceAuthContracts } from "../src/templates/registry";

describe("editable sign-in files", () => {
	it("keeps only the server contract protected", () => {
		expect(FULLSTACK_PROTECTED_PATHS).toContain("src/server/auth.ts");
		expect(FULLSTACK_PROTECTED_PATHS).not.toContain("src/auth/AuthGate.tsx");
		expect(FULLSTACK_PROTECTED_PATHS).not.toContain("src/lib/api.ts");
	});

	it("restores the template version when a required marker is lost", () => {
		const template = [{ path: "src/auth/AuthGate.tsx", content: "/api/auth/me /api/auth/login /api/auth/signup /api/auth/logout" }];
		const edited = [{ path: "src/auth/AuthGate.tsx", content: "const x = 1;" }];
		expect(enforceAuthContracts(edited, template)).toEqual(template);
	});

	it("accepts an edited file that keeps every marker", () => {
		const template = [{ path: "src/auth/AuthGate.tsx", content: "" }];
		const markers = FULLSTACK_AUTH_CONTRACTS["src/auth/AuthGate.tsx"];
		const edited = [{ path: "src/auth/AuthGate.tsx", content: `${markers.join(" ")} new look` }];
		expect(enforceAuthContracts(edited, template)).toEqual(edited);
	});
});
