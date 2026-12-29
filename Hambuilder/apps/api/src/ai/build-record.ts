import {
	type BuildRecord,
	type BuildStep,
	MAX_BUILD_RECORD_IMAGES_BASE64_CHARS,
	sanitizeUserFacingText,
} from "@hambuilder/shared-types";
import type { GenerationActivity } from "./file-generation";

// Collects what one build did, so the Build tab can show each step and the final output later.
const MAX_STEPS = 500;

/**
 * Selects bounded build-record images for persistence without overflowing D1 row limits.
 * Prefers full attachments when small enough, falling back to compact client thumbnails.
 */
export function selectStoredBuildImages(
	images?: BuildRecord["images"],
	imagePreviews?: BuildRecord["images"],
): BuildRecord["images"] | undefined {
	const withinBudget = (candidates?: BuildRecord["images"]): BuildRecord["images"] | undefined => {
		if (!candidates || candidates.length === 0) return undefined;
		const kept: NonNullable<BuildRecord["images"]> = [];
		let totalChars = 0;
		for (const item of candidates.slice(0, 4)) {
			if (!item.data || totalChars + item.data.length > MAX_BUILD_RECORD_IMAGES_BASE64_CHARS) continue;
			kept.push({ mediaType: item.mediaType, data: item.data });
			totalChars += item.data.length;
		}
		return kept.length > 0 ? kept : undefined;
	};

	if (images?.length) {
		const totalFullChars = images.slice(0, 4).reduce((sum, img) => sum + img.data.length, 0);
		if (totalFullChars <= MAX_BUILD_RECORD_IMAGES_BASE64_CHARS) {
			return withinBudget(images);
		}
	}
	return withinBudget(imagePreviews) ?? withinBudget(images);
}

export function createBuildRecorder(prompt: string, images?: BuildRecord["images"]) {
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
			return {
				prompt,
				summary: sanitizeUserFacingText(summary).slice(0, 4000),
				steps,
				...(images?.length ? { images } : {}),
			};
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
	const oneLine = sanitizeUserFacingText(summary).replace(/\s+/g, " ").trim();
	if (oneLine.length <= REVISION_MESSAGE_MAX) return oneLine;
	const cut = oneLine.slice(0, REVISION_MESSAGE_MAX - 1);
	const boundary = cut.lastIndexOf(" ");
	return `${(boundary > 120 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

/** Builds a past-tense summary of what the build actually created, updated, and deleted. */
export function buildCompletedSummary(input: {
	writtenPaths: string[];
	existingPaths: string[];
	deletedPaths: string[];
	plannedFiles?: { path: string; purpose?: string }[];
	fallbackSummary?: string;
}): string {
	const existingSet = new Set(input.existingPaths);
	const purposeByPath = new Map(
		(input.plannedFiles ?? []).map((file) => [file.path, file.purpose ? sanitizeUserFacingText(file.purpose) : ""]),
	);
	const created = input.writtenPaths.filter((path) => !existingSet.has(path));
	const updated = input.writtenPaths.filter((path) => existingSet.has(path));
	const deleted = input.deletedPaths;
	const totalChanged = input.writtenPaths.length + deleted.length;

	if (totalChanged === 0) {
		const fallback = sanitizeUserFacingText(input.fallbackSummary ?? "");
		return fallback || "Completed build with no file changes.";
	}

	const counts: string[] = [];
	if (created.length > 0) counts.push(`${created.length} created`);
	if (updated.length > 0) counts.push(`${updated.length} updated`);
	if (deleted.length > 0) counts.push(`${deleted.length} deleted`);

	const header = `Completed build across ${totalChanged} file${totalChanged === 1 ? "" : "s"} (${counts.join(", ")}):`;
	const maxItems = 10;
	const lines: string[] = [header];

	const entries: { path: string; verb: string; purpose: string }[] = [
		...created.map((path) => ({ path, verb: "Created", purpose: purposeByPath.get(path) ?? "" })),
		...updated.map((path) => ({ path, verb: "Updated", purpose: purposeByPath.get(path) ?? "" })),
		...deleted.map((path) => ({ path, verb: "Deleted", purpose: "" })),
	];

	for (const entry of entries.slice(0, maxItems)) {
		const detail = entry.purpose ? `: ${entry.purpose}` : "";
		lines.push(`- ${entry.verb} ${entry.path}${detail}`);
	}

	if (entries.length > maxItems) {
		lines.push(`- ...and ${entries.length - maxItems} more file${entries.length - maxItems === 1 ? "" : "s"}.`);
	}

	return sanitizeUserFacingText(lines.join("\n")).slice(0, 4000);
}
