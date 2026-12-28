import type { z } from "zod";
import { AiGenerationError } from "./anthropic";
import { MAX_INVALID_OUTPUT_RECOVERIES_PER_BUILD } from "./limits";

export type StructuredFailureCategory = "no_json" | "malformed_json" | "unexpected_shape" | "schema_mismatch";

export type StructuredIssueDetail = {
	path: string;
	code: string;
	message: string;
};

export type PersistentRecoveryState = {
	invalidRecoveriesUsed: number;
	retriedPhaseKeys: string[];
};

export type RecoveryBudgetCoordinator = {
	canRecover: (phaseKey: string, maxForPhase?: number) => boolean;
	recordAttempt: (phaseKey: string) => Promise<void>;
	getState: () => PersistentRecoveryState;
};

export class StructuredOutputValidationError extends AiGenerationError {
	constructor(
		message: string,
		readonly category: StructuredFailureCategory,
		readonly issues: StructuredIssueDetail[],
		readonly oversized = false,
		readonly stageKey?: string,
	) {
		super(message, "invalid_output");
		this.name = "StructuredOutputValidationError";
	}
}

export function createRecoveryCoordinator(
	initial?: Partial<PersistentRecoveryState> | null,
	onPersist?: (state: PersistentRecoveryState) => Promise<void>,
): RecoveryBudgetCoordinator {
	const state: PersistentRecoveryState = {
		invalidRecoveriesUsed: Math.max(0, initial?.invalidRecoveriesUsed ?? 0),
		retriedPhaseKeys: [...new Set(initial?.retriedPhaseKeys ?? [])],
	};

	return {
		canRecover(phaseKey: string, maxForPhase = MAX_INVALID_OUTPUT_RECOVERIES_PER_BUILD): boolean {
			if (state.retriedPhaseKeys.includes(phaseKey)) return false;
			const cap = Math.min(MAX_INVALID_OUTPUT_RECOVERIES_PER_BUILD, maxForPhase);
			return state.invalidRecoveriesUsed < cap;
		},
		async recordAttempt(phaseKey: string): Promise<void> {
			if (!state.retriedPhaseKeys.includes(phaseKey)) {
				state.retriedPhaseKeys.push(phaseKey);
			}
			state.invalidRecoveriesUsed += 1;
			await onPersist?.({
				invalidRecoveriesUsed: state.invalidRecoveriesUsed,
				retriedPhaseKeys: [...state.retriedPhaseKeys],
			});
		},
		getState(): PersistentRecoveryState {
			return {
				invalidRecoveriesUsed: state.invalidRecoveriesUsed,
				retriedPhaseKeys: [...state.retriedPhaseKeys],
			};
		},
	};
}

// Extracts JSON from markdown code fences when present, falling back to the outer JSON object span.
export function extractJsonObjectCandidate(text: string): string | null {
	const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(text);
	if (fenced?.[1]) {
		const s = fenced[1].indexOf("{");
		const e = fenced[1].lastIndexOf("}");
		if (s !== -1 && e > s) return fenced[1].slice(s, e + 1);
	}
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	return text.slice(start, end + 1);
}

// Emits structural diagnostics (paths and Zod codes only) without exposing prompts, raw model output, or secrets.
export function logStructuredInvalidOutput(
	stageKey: string,
	category: StructuredFailureCategory,
	issues: StructuredIssueDetail[],
	extra?: { responseChars?: number; oversized?: boolean },
): void {
	console.error(
		JSON.stringify({
			event: "ai_phase_invalid_output",
			label: stageKey,
			category,
			issueCount: issues.length,
			issues: issues.slice(0, 6),
			...(extra ?? {}),
		}),
	);
}

export function formatZodIssues(issues: readonly z.core.$ZodIssue[], limit = 6): StructuredIssueDetail[] {
	return issues.slice(0, limit).map((issue) => ({
		path: issue.path.length > 0 ? issue.path.join(".") : "(root)",
		code: issue.code,
		message: issue.message.slice(0, 140),
	}));
}

// Parses a JSON object response strictly against a Zod schema, producing safe redacted diagnostics on error.
export function parseStructuredJsonObject<T>(input: {
	text: string;
	stageKey: string;
	displayLabel: string;
	schema: z.ZodType<T>;
	oversizedCharsThreshold?: number;
	oversizedCheck?: (raw: Record<string, unknown>) => boolean;
}): T {
	const candidate = extractJsonObjectCandidate(input.text);
	if (!candidate) {
		logStructuredInvalidOutput(input.stageKey, "no_json", [], { responseChars: input.text.length });
		throw new StructuredOutputValidationError(
			`AI returned no ${input.displayLabel}. Try again.`,
			"no_json",
			[],
			false,
			input.stageKey,
		);
	}

	let raw: unknown;
	try {
		raw = JSON.parse(candidate);
	} catch {
		logStructuredInvalidOutput(input.stageKey, "malformed_json", [], { responseChars: candidate.length });
		throw new StructuredOutputValidationError(
			`AI returned invalid ${input.displayLabel} JSON. Try again.`,
			"malformed_json",
			[],
			false,
			input.stageKey,
		);
	}

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		const issues: StructuredIssueDetail[] = [
			{
				path: "(root)",
				code: "invalid_type",
				message: Array.isArray(raw) ? "Received array instead of object" : "Received non-object",
			},
		];
		logStructuredInvalidOutput(input.stageKey, "unexpected_shape", issues, { responseChars: candidate.length });
		throw new StructuredOutputValidationError(
			`AI returned an unexpected ${input.displayLabel}. Try again.`,
			"unexpected_shape",
			issues,
			false,
			input.stageKey,
		);
	}

	const rawObj = raw as Record<string, unknown>;
	const sizeExceeded =
		candidate.length > (input.oversizedCharsThreshold ?? 28_000) || Boolean(input.oversizedCheck?.(rawObj));

	const parsed = input.schema.safeParse(raw);
	if (parsed.success) {
		return parsed.data;
	}

	const issues = formatZodIssues(parsed.error.issues);
	// Treat only true array-level overflows or large raw payloads as splittable; a verbose string field
	// (e.g., descriptive purpose/summary) should trigger correction recovery instead of splitting the phase.
	const hasArrayOverflowIssue = parsed.error.issues.some(
		(issue) => issue.code === "too_big" && (issue as { origin?: string }).origin === "array",
	);
	const oversized = sizeExceeded || hasArrayOverflowIssue;
	logStructuredInvalidOutput(input.stageKey, "schema_mismatch", issues, {
		responseChars: candidate.length,
		oversized,
	});
	const summary = issues
		.slice(0, 3)
		.map((i) => `${i.path} (${i.code})`)
		.join(", ");
	throw new StructuredOutputValidationError(
		`AI returned an unexpected ${input.displayLabel}${summary ? ` (${summary})` : ""}. Try again.`,
		"schema_mismatch",
		issues,
		oversized,
		input.stageKey,
	);
}

// Executes a structured phase AI call with one bounded correction retry within cumulative budgets.
export async function executeWithStructuredRecovery<T>(input: {
	phaseKey: string;
	displayLabel: string;
	schemaDescription: string;
	signal?: AbortSignal;
	recoveryCoordinator?: RecoveryBudgetCoordinator;
	maxBuildRecoveries?: number;
	allowRetryOnOversized?: boolean;
	dispatch: (correctionNote?: string) => Promise<{ text: string; truncated: boolean }>;
	parse: (text: string) => T;
	onRetryActivity?: (detail: { category: StructuredFailureCategory; issues: StructuredIssueDetail[] }) => void;
}): Promise<T> {
	const first = await input.dispatch(undefined);
	if (first.truncated) {
		throw new AiGenerationError(`${input.displayLabel} ran out of output space.`, "truncated");
	}

	try {
		return input.parse(first.text);
	} catch (error) {
		if (!(error instanceof StructuredOutputValidationError) || input.signal?.aborted) {
			throw error;
		}
		// Let caller split oversized payloads before attempting a correction retry unless splitting is disallowed.
		if (error.oversized && !input.allowRetryOnOversized) {
			throw error;
		}

		const canRetry = input.recoveryCoordinator
			? input.recoveryCoordinator.canRecover(input.phaseKey, input.maxBuildRecoveries)
			: true;
		if (!canRetry) {
			throw error;
		}

		if (input.recoveryCoordinator) {
			await input.recoveryCoordinator.recordAttempt(input.phaseKey);
		}
		input.onRetryActivity?.({ category: error.category, issues: error.issues });

		const issueHint = error.issues.length
			? error.issues.map((i) => `${i.path}: ${i.message}`).join("; ")
			: error.category;
		const correctionNote = [
			`CORRECTION REQUIRED: Your previous output failed validation (${error.category}: ${issueHint}).`,
			`Return ONLY one valid JSON object matching this exact schema: ${input.schemaDescription}`,
			"Do not wrap field values in unexpected types, avoid markdown outside JSON, and keep all constraint/security details accurate.",
		].join("\n");

		const second = await input.dispatch(correctionNote);
		if (second.truncated) {
			throw new AiGenerationError(`${input.displayLabel} ran out of output space.`, "truncated");
		}
		return input.parse(second.text);
	}
}
