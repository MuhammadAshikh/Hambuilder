import type { BuildRecord, BuildStep } from "@hambuilder/shared-types";
import type { GenerationActivity } from "./file-generation";

// Collects what one build did, so the Build tab can show each step and the final output later.
const MAX_STEPS = 500;

export function createBuildRecorder(prompt: string) {
	const steps: BuildStep[] = [];

	function push(step: BuildStep) {
		if (steps.length < MAX_STEPS) steps.push(step);
	}

	return {
		file(path: string, action: "create" | "edit") {
			push({ action: action === "edit" ? "edited" : "created", path });
		},
		activity(activity: GenerationActivity) {
			const step = stepFromActivity(activity);
			if (step) push(step);
		},
		finish(summary: string, deletedPaths: string[]): BuildRecord {
			for (const path of deletedPaths) push({ action: "deleted", path });
			// The prompt is stored whole: it was validated against the prompt limit before the build started.
			return { prompt, summary: summary.slice(0, 4000), steps };
		},
	};
}

export function stepFromActivity(activity: GenerationActivity): BuildStep | null {
	switch (activity.kind) {
		case "plan":
			return { action: "planned", path: activity.path, message: activity.message?.slice(0, 4000) };
		case "read":
			return { action: "read", path: activity.path };
		case "repair":
			return { action: "fixed", path: activity.path };
		case "retry":
			return { action: "note", path: activity.path, message: activity.message?.slice(0, 4000) };
		case "checkpoint":
		case "validate":
			return { action: "note", path: activity.path, message: activity.message?.slice(0, 4000) };
		default:
			return null;
	}
}

// Revision messages are limited to one short line. The full summary stays in the build record.
const REVISION_MESSAGE_MAX = 240;

export function revisionMessage(summary: string): string {
	const oneLine = summary.replace(/\s+/g, " ").trim();
	if (oneLine.length <= REVISION_MESSAGE_MAX) return oneLine;
	const cut = oneLine.slice(0, REVISION_MESSAGE_MAX - 1);
	const boundary = cut.lastIndexOf(" ");
	return `${(boundary > 120 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}
