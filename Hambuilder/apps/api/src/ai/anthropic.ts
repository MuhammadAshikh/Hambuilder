import { projectAiResponseSchema } from "@hambuilder/shared-types";
import { z } from "zod";

export const ANTHROPIC_MODEL = "claude-haiku-5-5";
const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const MAX_OUTPUT_TOKENS = 16000;

const anthropicMessageSchema = z.object({
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	stop_reason: z.string().nullable(),
});

export class AiGenerationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AiGenerationError";
	}
}

export async function generateAppCode(apiKey: string, prompt: string) {
	const response = await fetch(ANTHROPIC_MESSAGES_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify({
			model: ANTHROPIC_MODEL,
			max_tokens: MAX_OUTPUT_TOKENS,
			messages: [{ role: "user", content: prompt }],
		}),
		signal: AbortSignal.timeout(120_000),
	});

	if (!response.ok) {
		throw new AiGenerationError(`Model API returned HTTP ${response.status}.`);
	}

	const message = anthropicMessageSchema.parse(await response.json());
	const text = message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("");

	return projectAiResponseSchema.parse({
		text,
		finishReason: message.stop_reason ?? "unknown",
	});
}
