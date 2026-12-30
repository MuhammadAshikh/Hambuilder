import type { drizzle } from "drizzle-orm/d1";
import { AiGenerationError } from "./anthropic";
import {
	CheckpointIncompatibleError,
	GenerationCancelledError,
	GenerationConflictError,
	getGenerationRun,
	StaleGenerationExecutionError,
	toGenerationRunSummary,
} from "./checkpoint-store";
import { classifyFailure } from "./file-generation";

type Database = ReturnType<typeof drizzle>;

export type GenerationHttpErrorPayload = {
	status: number;
	body: Record<string, unknown>;
};

export async function resolveKnownGenerationHttpError(
	db: Database,
	projectId: string,
	runId: string | undefined,
	error: unknown,
): Promise<GenerationHttpErrorPayload | null> {
	if (error instanceof DOMException && error.name === "AbortError") {
		return {
			status: 409,
			body: {
				error: "Build interrupted. Completed progress was saved.",
				reason: "cancelled",
				...(runId ? { runId, resumable: true } : {}),
			},
		};
	}
	if (
		error instanceof GenerationConflictError ||
		error instanceof CheckpointIncompatibleError ||
		error instanceof StaleGenerationExecutionError ||
		error instanceof GenerationCancelledError
	) {
		return {
			status: 409,
			body: {
				error: error.message,
				reason: error instanceof GenerationCancelledError ? "cancelled" : "conflict",
				...(error instanceof GenerationCancelledError && runId ? { resumable: true } : {}),
				...(error instanceof GenerationConflictError && error.activeRunId ? { activeRunId: error.activeRunId } : {}),
				...(runId ? { runId } : {}),
			},
		};
	}
	if (error instanceof AiGenerationError) {
		const status =
			error.reason === "budget_exceeded" || error.reason === "rate_limited"
				? 429
				: error.reason === "validation_failed"
					? 422
					: error.reason === "conflict" || error.reason === "cancelled"
						? 409
						: 502;
		let resumable = error.reason !== "budget_exceeded";
		let resumeAfterAt: string | null = null;
		if (runId && error.reason === "budget_exceeded") {
			const runRow = projectId ? await getGenerationRun(db, projectId, runId).catch(() => null) : null;
			if (runRow) {
				const summary = toGenerationRunSummary(runRow);
				resumable = summary.resumable;
				resumeAfterAt = summary.resumeAfterAt ?? null;
			}
		}
		return {
			status,
			body: {
				error: error.message,
				reason: error.reason,
				...(runId ? { runId, resumable } : {}),
				...(resumeAfterAt ? { resumeAfterAt } : {}),
			},
		};
	}
	return null;
}

export function buildUnexpectedGenerationErrorPayload(
	projectId: string,
	runId: string | undefined,
	error: unknown,
): GenerationHttpErrorPayload {
	const reference = crypto.randomUUID().slice(0, 8);
	console.error(
		JSON.stringify({
			event: "project_generation_unexpected_failure",
			projectId,
			runId,
			reference,
			reason: classifyFailure(error),
			errorName: error instanceof Error ? error.name : "UnknownError",
			errorMessage: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
		}),
	);
	return {
		status: 500,
		body: {
			error: `Generation failed unexpectedly. Please retry or resume. Reference ${reference}.`,
			...(runId ? { runId, resumable: true } : {}),
		},
	};
}
