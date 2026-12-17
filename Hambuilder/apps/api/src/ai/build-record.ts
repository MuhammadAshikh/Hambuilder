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
			return { prompt: prompt.slice(0, 4000), summary: summary.slice(0, 4000), steps };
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
			return { action: "note", message: activity.message?.slice(0, 4000) };
		default:
			return null;
	}
}
