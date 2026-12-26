import { countCharacters, MAX_PROMPT_CHARACTERS, PROMPT_TOO_LONG_MESSAGE } from "@hambuilder/shared-types";

// Shows how much of the prompt limit is used once the prompt is close to it. Nothing is cut off:
// a prompt over the limit stays in the box, and submitting is blocked until it is shortened.
export function promptLengthOver(value: string): boolean {
	return countCharacters(value) > MAX_PROMPT_CHARACTERS;
}

export function PromptLengthHint({ value }: { value: string }) {
	const count = countCharacters(value);
	if (count < MAX_PROMPT_CHARACTERS * 0.8) return null;
	const over = count > MAX_PROMPT_CHARACTERS;
	return (
		<p
			role={over ? "alert" : undefined}
			aria-live="polite"
			className={`text-[11px] ${over ? "text-red-400" : "text-zinc-500"}`}
		>
			{over
				? PROMPT_TOO_LONG_MESSAGE
				: `${count.toLocaleString("en-US")} / ${MAX_PROMPT_CHARACTERS.toLocaleString("en-US")} characters`}
		</p>
	);
}
