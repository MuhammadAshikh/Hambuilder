import { type BuildRecord, type BuildStep, type ProjectVersion, sanitizeUserFacingText } from "@hambuilder/shared-types";
import { ChevronDown, RotateCcw, X } from "lucide-react";
import { useState } from "react";
import type { GenerationActivity } from "../lib/api";

const STEP_GROUPS: { action: BuildStep["action"]; label: string }[] = [
	{ action: "read", label: "Read" },
	{ action: "created", label: "Created" },
	{ action: "edited", label: "Edited" },
	{ action: "fixed", label: "Fixed" },
	{ action: "deleted", label: "Deleted" },
	{ action: "note", label: "Notes" },
];

// Mirrors stepFromActivity in the API so a running build shows the same steps as the saved one.
export function stepFromActivity(activity: GenerationActivity): BuildStep | null {
	switch (activity.kind) {
		case "plan":
			return { action: "planned", path: activity.path, message: activity.message };
		case "read":
			return { action: "read", path: activity.path };
		case "repair":
			return { action: "fixed", path: activity.path };
		case "retry":
			return { action: "note", message: activity.message };
		default:
			return null;
	}
}

// A step shows its path or sanitized note text.
function planLine(step: BuildStep): string {
	const raw = step.path ?? step.message ?? "";
	return step.path ? raw : sanitizeUserFacingText(raw);
}

function formatWhen(iso: string) {
	return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function UserRequest(props: {
	prompt: string;
	images?: BuildRecord["images"];
	className?: string;
}) {
	const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
	const images = props.images ?? [];
	const expandedImage = expandedIndex !== null ? images[expandedIndex] : undefined;

	return (
		<div className={`rounded-xl border border-zinc-800/80 bg-zinc-900/70 px-3 py-2.5 ${props.className ?? "mt-2"}`}>
			<div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">You</div>
			{images.length > 0 && (
				<div className="mb-2 flex flex-wrap gap-2">
					{images.map((image, index) => (
						<button
							key={index}
							type="button"
							aria-label={`View attached image ${index + 1}`}
							onClick={() => setExpandedIndex(index)}
							className="overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950/60 transition hover:border-indigo-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
						>
							<img
								src={`data:${image.mediaType};base64,${image.data}`}
								alt={`Attached screenshot ${index + 1}`}
								className="max-h-36 w-auto max-w-full object-contain"
							/>
						</button>
					))}
				</div>
			)}
			{props.prompt && (
				<p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-xs leading-5 text-zinc-100">{props.prompt}</p>
			)}
			{expandedImage && (
				<div
					role="dialog"
					aria-modal="true"
					aria-label="Attached image preview"
					onClick={() => setExpandedIndex(null)}
					className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-4 backdrop-blur-sm"
				>
					<div
						onClick={(event) => event.stopPropagation()}
						className="relative max-h-[90vh] max-w-4xl rounded-xl border border-zinc-700 bg-zinc-900 p-3 shadow-2xl"
					>
						<button
							type="button"
							aria-label="Close image preview"
							onClick={() => setExpandedIndex(null)}
							className="absolute right-2 top-2 inline-flex size-7 items-center justify-center rounded-full border border-zinc-700 bg-zinc-950 text-zinc-200 hover:bg-zinc-800"
						>
							<X size={14} aria-hidden="true" />
						</button>
						<img
							src={`data:${expandedImage.mediaType};base64,${expandedImage.data}`}
							alt="Attached screenshot preview"
							className="max-h-[82vh] w-auto max-w-full rounded-lg object-contain"
						/>
					</div>
				</div>
			)}
		</div>
	);
}

// One dropdown per kind of step (Read, Created, Edited, ...), each listing its files or notes.
export function BuildSteps(props: { steps: BuildStep[] }) {
	return (
		<div className="space-y-1.5">
			{STEP_GROUPS.map(({ action, label }) => {
				const items = props.steps.filter((step) => step.action === action);
				if (items.length === 0) return null;
				return (
					<details key={action} className="group rounded-lg border border-zinc-800 bg-zinc-950/60">
						<summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300">
							<span>
								{label} <span className="text-zinc-500">({items.length})</span>
							</span>
							<ChevronDown size={12} className="text-zinc-500 transition group-open:rotate-180" aria-hidden="true" />
						</summary>
						<ul className="max-h-72 space-y-1 overflow-y-auto border-t border-zinc-800 px-2.5 py-1.5 text-[10px] text-zinc-400">
							{items.map((item, index) => (
								<li key={index} className="truncate font-mono">
									{planLine(item)}
								</li>
							))}
						</ul>
					</details>
				);
			})}
		</div>
	);
}

export function LiveBuild(props: { prompt: string; images?: BuildRecord["images"]; steps: BuildStep[] }) {
	return (
		<section className="rounded-xl border border-indigo-500/40 bg-indigo-950/20 p-3">
			<div className="text-[10px] font-semibold uppercase tracking-wider text-green-700">Building now</div>
			<UserRequest prompt={props.prompt} images={props.images} />
			<div className="mt-2">
				<BuildSteps steps={props.steps} />
			</div>
		</section>
	);
}

export function BuildHistory(props: {
	versions: ProjectVersion[];
	currentVersionId: string | null;
	restorePending: boolean;
	onRestore: (versionId: string) => void;
}) {
	if (props.versions.length === 0) {
		return ;
	}
	const orderedVersions = [...props.versions].sort((a, b) => a.revisionNumber - b.revisionNumber);
	return (
		<ol className="space-y-3">
			{/* The API returns newest first; show the oldest revision at the top and the latest at the bottom. */}
			{orderedVersions.map((version) => {
				const isCurrent = version.id === props.currentVersionId;
				const build = version.build ?? null;
				return (
					<li
						key={version.id}
						className={`studio-fade rounded-xl border p-3 transition ${
							isCurrent
								? "border-green-600/60 bg-indigo-950/30 shadow-xs"
								: "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
						}`}
					>
						<div className="flex items-center justify-between gap-2">
							<span className="text-[11px] font-semibold text-zinc-300">
								Rev #{version.revisionNumber} · {formatWhen(version.createdAt)}
							</span>
							{isCurrent ? (
								<span className="rounded-md bg-indigo-600/30 px-1.5 py-0.5 text-[10px] font-medium text-green-900">
									Current
								</span>
							) : (
								<button
									type="button"
									disabled={props.restorePending}
									onClick={() => props.onRestore(version.id)}
									className="inline-flex items-center gap-1 rounded-md bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
								>
									<RotateCcw size={11} aria-hidden="true" />
									Restore
								</button>
							)}
						</div>

						{build ? (
							<>
								<UserRequest prompt={build.prompt} images={build.images} />
								<div className="mt-2">
									<BuildSteps steps={build.steps} />
								</div>
								<p className="mt-2 text-[11px] text-zinc-500">
									{version.fileCount} files · {Math.round(version.totalBytes / 1024)} KB
								</p>
							</>
						) : (
							<p className="mt-1.5 text-xs text-zinc-400">{sanitizeUserFacingText(version.message)}</p>
						)}
					</li>
				);
			})}
		</ol>
	);
}
