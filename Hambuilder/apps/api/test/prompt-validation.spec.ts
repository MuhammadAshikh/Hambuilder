import { describe, expect, it } from "vitest";
import {
	buildRecordSchema,
	countCharacters,
	deriveProjectTitle,
	MAX_PROMPT_CHARACTERS,
	PROJECT_TITLE_MAX_CHARACTERS,
	PROMPT_TOO_LONG_MESSAGE,
	projectAiBatchRequestSchema,
	promptSchema,
	structuredGenerateRequestSchema,
} from "@hambuilder/shared-types";
import { createBuildRecorder } from "../src/ai/build-record";

const MIXED_UNICODE = "Café wallet — 日本語 مرحبا ✓ 🧾";

describe("prompt limits", () => {
	it("accepts short prompts and trims surrounding whitespace without changing the text", () => {
		expect(promptSchema.parse("  Build a timer app  ")).toBe("Build a timer app");
	});

	it("rejects empty and whitespace-only prompts with a specific message", () => {
		const result = promptSchema.safeParse("   \n\t ");
		expect(result.success).toBe(false);
		if (!result.success) expect(result.error.issues[0]?.message).toBe("Describe the app you want to build.");
	});

	it("accepts a prompt of exactly the limit and rejects one character more", () => {
		const atLimit = "A".repeat(MAX_PROMPT_CHARACTERS);
		expect(promptSchema.parse(atLimit)).toBe(atLimit);

		const overLimit = promptSchema.safeParse(`${atLimit}A`);
		expect(overLimit.success).toBe(false);
		if (!overLimit.success) expect(overLimit.error.issues[0]?.message).toBe(PROMPT_TOO_LONG_MESSAGE);
	});

	it("counts emoji and other astral characters once, not as two UTF-16 units", () => {
		const emojiAtLimit = "🙂".repeat(MAX_PROMPT_CHARACTERS);
		expect(emojiAtLimit.length).toBe(MAX_PROMPT_CHARACTERS * 2);
		expect(countCharacters(emojiAtLimit)).toBe(MAX_PROMPT_CHARACTERS);
		expect(promptSchema.parse(emojiAtLimit)).toBe(emojiAtLimit);
		expect(promptSchema.safeParse(`${emojiAtLimit}🙂`).success).toBe(false);
	});

	it("keeps Markdown, code fences, and Unicode exactly as written", () => {
		const markdown = [
			"# Wallet dashboard",
			"",
			"- **Balance** in AED with `Intl.NumberFormat`",
			"- Send money to [a friend](https://example.com)",
			"",
			"```ts",
			"const fee = 0.25; // 25 fils",
			"```",
			"",
			MIXED_UNICODE,
		].join("\n");
		expect(promptSchema.parse(markdown)).toBe(markdown);
	});

	it("applies the same limit to generation, batch, and build-record requests", () => {
		const tooLong = "B".repeat(MAX_PROMPT_CHARACTERS + 1);
		expect(structuredGenerateRequestSchema.safeParse({ prompt: tooLong }).success).toBe(false);
		expect(projectAiBatchRequestSchema.safeParse({ prompts: ["ok", tooLong] }).success).toBe(false);

		const atLimit = "C".repeat(MAX_PROMPT_CHARACTERS);
		const recorder = createBuildRecorder(atLimit);
		const record = recorder.finish("Built it.", []);
		expect(record.prompt).toBe(atLimit);
		expect(buildRecordSchema.parse(record).prompt).toBe(atLimit);
	});

	it("stores the full prompt in the build record without truncation", () => {
		const longPrompt = `${"Describe the wallet screen in detail. ".repeat(400)}${MIXED_UNICODE}`;
		expect(countCharacters(longPrompt)).toBeGreaterThan(4000);
		expect(createBuildRecorder(longPrompt).finish("done", []).prompt).toBe(longPrompt);
	});

	it("rejects a batch with an empty prompt, naming the position", () => {
		const result = projectAiBatchRequestSchema.safeParse({ prompts: ["one", "two", "   "] });
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(result.error.issues[0]?.path).toEqual(["prompts", 2]);
		}
	});
});

describe("deriveProjectTitle", () => {
	it("uses the first line with content, without Markdown markers", () => {
		expect(deriveProjectTitle("# AED Wallet\n\nBuild a wallet with transfers")).toBe("AED Wallet");
		expect(deriveProjectTitle("- **Bold** item list")).toBe("Bold item list");
		expect(deriveProjectTitle("1. Start with [Docs](https://example.com) app")).toBe("Start with Docs app");
	});

	it("keeps a short prompt as the title", () => {
		expect(deriveProjectTitle("Build a Pomodoro timer")).toBe("Build a Pomodoro timer");
	});

	it("shortens long prompts at a word boundary and never exceeds the title limit", () => {
		const prompt = `${"Wallet ".repeat(60)}details follow in the rest of the prompt`;
		const title = deriveProjectTitle(prompt);
		expect(countCharacters(title)).toBeLessThanOrEqual(PROJECT_TITLE_MAX_CHARACTERS);
		expect(title.endsWith("…")).toBe(true);
		const kept = title.slice(0, -1);
		expect(prompt.startsWith(kept)).toBe(true);
		expect(prompt[kept.length]).toBe(" ");
	});

	it("counts Unicode characters when shortening", () => {
		const title = deriveProjectTitle("é".repeat(200));
		expect(countCharacters(title)).toBeLessThanOrEqual(PROJECT_TITLE_MAX_CHARACTERS);
	});

	it("falls back to a fixed name when the prompt has no words", () => {
		expect(deriveProjectTitle("")).toBe("New app");
		expect(deriveProjectTitle("🙂🙂 !!!")).toBe("New app");
	});

	it("does not depend on the length of the full prompt", () => {
		const short = deriveProjectTitle("Expense tracker with charts");
		const long = deriveProjectTitle(`Expense tracker with charts\n${"detail ".repeat(3000)}`);
		expect(long).toBe(short);
	});
});
