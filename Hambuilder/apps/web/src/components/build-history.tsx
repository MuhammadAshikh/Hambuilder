import type { BuildStep, ProjectVersion } from "@hambuilder/shared-types";
import { ChevronDown, RotateCcw } from "lucide-react";
import type { GenerationActivity } from "../lib/api";

const STEP_GROUPS: { action: BuildStep["action"]; label: string }[] = [
	{ action: "read", label: "Read" },
	{ action: "created", label: "Created" },
	{ action: "edited", label: "Edited" },
	{ action: "fixed", label: "Fixed" },
	{ action: "deleted", label: "Deleted" },
	{ action: "planned", label: "Plan" },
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

// A planned file shows its path and purpose; the plan summary and other notes show their text.
function planLine(step: BuildStep): string {
	if (step.action === "planned" && step.path) return step.message ? `${step.path} — ${step.message}` : step.path;
	return step.path ?? step.message ?? "";
}

function formatWhen(iso: string) {
	return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function UserRequest(props: { prompt: string }) {
	return (
		<div className="mt-2 rounded-lg bg-zinc-800/70 px-3 py-2">
			<div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">You</div>
			<p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-xs leading-5 text-zinc-100">{props.prompt}</p>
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
					<details key={action} open={action === "planned"} className="group rounded-lg border border-zinc-800 bg-zinc-950/60">
						<summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300">
							<span>
								{label} <span className="text-zinc-500">({items.length})</span>
							</span>
							<ChevronDown size={12} className="text-zinc-500 transition group-open:rotate-180" aria-hidden="true" />
						</summary>
						<ul className="max-h-72 space-y-1 overflow-y-auto border-t border-zinc-800 px-2.5 py-1.5 text-[10px] text-zinc-400">
							{items.map((item, index) => (
								<li key={index} className={action === "planned" ? "whitespace-pre-wrap break-words text-[11px] leading-4 text-zinc-300" : "truncate font-mono"}>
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

export function LiveBuild(props: { prompt: string; steps: BuildStep[] }) {
	return (
		<section className="rounded-xl border border-indigo-500/40 bg-indigo-950/20 p-3">
			<div className="text-[10px] font-semibold uppercase tracking-wider text-green-700">Building now</div>
			<UserRequest prompt={props.prompt} />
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
	return (
		<ol className="space-y-3">
			{/* The API returns newest first; show the oldest revision at the top and the latest at the bottom. */}
				{props.versions.map((version) => {
				const isCurrent = version.id === props.currentVersionId;
				const build = version.build ?? null;
				return (
					<li
						key={version.id}
						className={`rounded-xl border p-3 ${
							isCurrent ? "border-indigo-500 bg-indigo-950/30" : "border-zinc-800 bg-zinc-900/60"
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
								<UserRequest prompt={build.prompt} />
								<div className="mt-2">
									<BuildSteps steps={build.steps} />
								</div>
								<div className="mt-2 rounded-lg border border-emerald-500/30 bg-emerald-950/30 p-2.5">
									<div className="text-[10px] font-semibold uppercase tracking-wider text-green-700">Askanz</div>
									<p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-green-950">{build.summary}</p>
									<p className="mt-1 text-[11px] text-zinc-500">
										{version.fileCount} files · {Math.round(version.totalBytes / 1024)} KB
									</p>
								</div>
							</>
						) : (
							<p className="mt-1.5 text-xs text-zinc-400">{version.message}</p>
						)}
					</li>
				);
			})}
		</ol>
	);
}
