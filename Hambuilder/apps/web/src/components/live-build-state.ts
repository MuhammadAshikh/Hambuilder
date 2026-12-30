import type { GenerationRunSummary, GenerationStage } from "@hambuilder/shared-types";

// Selects the most relevant non-completed build run to display when initializing or refreshing BuilderStudio.
export function selectRestoredGenerationRun(
	runs: GenerationRunSummary[],
	currentVersionId: string | null,
): GenerationRunSummary | null {
	if (runs.length === 0) return null;

	// Prefer an actively running or queued generation first.
	const runningRun =
		runs.find((run) => (run.status === "running" && run.lockHeld) || run.status === "queued") ??
		runs.find((run) => run.status === "running");
	if (runningRun) return runningRun;

	const latestCompletedIndex = runs.findIndex((run) => run.status === "completed");
	const candidates = latestCompletedIndex === -1 ? runs : runs.slice(0, latestCompletedIndex);
	if (candidates.length === 0) return null;

	const isCompatibleResumable = (run: GenerationRunSummary) =>
		run.resumable && !run.checkpointExpired && run.baseVersionCompatible && run.baseVersionId === currentVersionId;

	// Prefer the newest paused/recoverable run matching the current project version.
	const pausedResumable = candidates.find((run) => run.status === "paused" && isCompatibleResumable(run));
	if (pausedResumable) return pausedResumable;

	const anyResumable = candidates.find((run) => isCompatibleResumable(run));
	if (anyResumable) return anyResumable;

	// Otherwise surface the newest paused/failed/cancelled run so its error or expiration reason is visible.
	return candidates[0] ?? null;
}

export function computeActiveElapsedMs(input: {
	isActive: boolean;
	baseActiveMs: number;
	segmentClientStartedAt: number | null;
	frozenActiveMs: number | null;
	nowMs: number;
}): number {
	if (!input.isActive) {
		return Math.max(0, input.frozenActiveMs ?? input.baseActiveMs);
	}
	const delta = input.segmentClientStartedAt !== null ? Math.max(0, input.nowMs - input.segmentClientStartedAt) : 0;
	return Math.max(0, input.baseActiveMs + delta);
}

export function computePausedDurationMs(input: {
	status: "running" | "stopping" | "paused" | "cancelled" | "failed" | "completed";
	basePausedMs: number;
	pausedClientAt: number | null;
	nowMs: number;
}): number {
	if (input.status === "paused" || input.status === "cancelled" || input.status === "failed") {
		const extra = input.pausedClientAt !== null ? Math.max(0, input.nowMs - input.pausedClientAt) : 0;
		return Math.max(0, input.basePausedMs + extra);
	}
	return Math.max(0, input.basePausedMs);
}

export function formatStageLabel(stage: GenerationStage | null | undefined): string | null {
	switch (stage) {
		case "analyzing_requirements":
			return "Analyzing requirements";
		case "planning_architecture":
			return "Planning architecture";
		case "planning_backend":
			return "Designing backend and database";
		case "planning_files":
			return "Planning application files";
		case "generating_files":
			return "Generating files";
		case "validating_dependencies":
			return "Validating dependencies";
		case "checking_integration":
			return "Checking integration";
		case "repairing_errors":
			return "Repairing errors";
		case "saving_app":
			return "Saving project version";
		case "completed":
			return "Build completed";
		default:
			return null;
	}
}
