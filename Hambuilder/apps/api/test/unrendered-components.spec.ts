import { describe, expect, it } from "vitest";
import { findUnrenderedComponents } from "../src/ai/file-generation";

const plan = {
	summary: "Pricing page",
	files: [
		{ path: "src/App.tsx", action: "edit", purpose: "", interface: "" },
		{ path: "src/components/PricingCard.tsx", action: "create", purpose: "", interface: "" },
		{ path: "src/components/Toggle.tsx", action: "create", purpose: "", interface: "" },
	],
} as never;

function inputWith(readExisting: (path: string) => Promise<string | null> = async () => null) {
	return { mode: "frontend", protectedPaths: [], readExisting } as never;
}

describe("findUnrenderedComponents", () => {
	it("reports new components that App.tsx never imports", async () => {
		const files = [
			{ path: "src/App.tsx", content: "export default function App() { return <main />; }" },
			{ path: "src/components/PricingCard.tsx", content: "export function PricingCard() {}" },
			{ path: "src/components/Toggle.tsx", content: "export function Toggle() {}" },
		];
		const known = new Set(files.map((file) => file.path));
		expect(await findUnrenderedComponents(inputWith(), plan, files, known)).toEqual([
			"src/components/PricingCard.tsx",
			"src/components/Toggle.tsx",
		]);
	});

	it("accepts components reached through imports", async () => {
		const files = [
			{ path: "src/App.tsx", content: 'import { PricingCard } from "./components/PricingCard";\nimport { Toggle } from "@/components/Toggle";' },
			{ path: "src/components/PricingCard.tsx", content: "export function PricingCard() {}" },
			{ path: "src/components/Toggle.tsx", content: "export function Toggle() {}" },
		];
		const known = new Set(files.map((file) => file.path));
		expect(await findUnrenderedComponents(inputWith(), plan, files, known)).toEqual([]);
	});
});
