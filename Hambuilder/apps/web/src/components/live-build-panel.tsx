import type { GenerationStage } from "@hambuilder/shared-types";
import { AlertCircle, Check, ChevronDown, Clock, FileCode2, Loader2, Pause, Play, Square, Wifi, WifiOff } from "lucide-react";
import { useEffect, useState } from "react";
import { computeActiveElapsedMs, formatStageLabel } from "./live-build-state";

export type LiveBuildStatus = "running" | "stopping" | "paused" | "cancelled" | "failed" | "completed";

export type LiveStageSpec = {
	id: GenerationStage;
	label: string;
	description: string;
};

export const LIVE_BUILD_STAGES: LiveStageSpec[] = [
	{
		id: "analyzing_requirements",
		label: "Analyzing requirements",
		description: "Extracting constraints, roles, and visual direction",
	},
	{
		id: "planning_architecture",
		label: "Planning architecture",
		description: "Establishing shared types, routes, and contracts",
	},
	{
		id: "planning_backend",
		label: "Designing backend and database",
		description: "Planning migrations, tables, and server endpoints",
	},
	{
		id: "planning_files",
		label: "Planning application files",
		description: "Organizing module groups and dependency order",
	},
	{
		id: "generating_files",
		label: "Generating files",
		description: "Writing files in dependency-ordered waves",
	},
	{
		id: "validating_dependencies",
		label: "Validating dependencies",
		description: "Checking imports and package declarations",
	},
	{
		id: "checking_integration",
		label: "Checking integration",
		description: "Verifying syntax, contracts, and rendered screens",
	},
	{
		id: "repairing_errors",
		label: "Repairing errors",
		description: "Applying targeted fixes to affected files",
	},
	{
		id: "saving_app",
		label: "Saving project version",
		description: "Committing verified snapshot atomically",
	},
	{
		id: "completed",
		label: "Build completed",
		description: "Version saved and ready to preview",
	},
];

export type LiveActivityEntry = {
	id: number;
	kind: string;
	path?: string;
	text: string;
	timestamp: number;
	elapsedMs?: number;
};

export type StageTiming = {
	accumulatedMs: number;
	startedAt?: number;
	endedAt?: number;
};

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatCooldownRemaining(remainingMs: number): string {
	const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return `${hours}h ${String(minutes).padStart(2, "0")}m`;
	}
	if (minutes > 0) {
		return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
	}
	return `${seconds}s`;
}

function formatActivityTime(ts: number): string {
	return new Date(ts).toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function LiveBuildPanel(props: {
	status: LiveBuildStatus;
	currentStage: GenerationStage;
	visibleStages: LiveStageSpec[];
	stageTimings: Record<string, StageTiming>;
	activeBaseMs: number;
	segmentClientStartedAt: number | null;
	frozenActiveMs: number | null;
	pausedBaseMs?: number;
	pausedClientAt?: number | null;
	lastCompletedStage?: GenerationStage | null;
	completedFiles: number;
	totalPlannedFiles: number;
	stepProgress?: { completed: number; total: number; unit: string } | null;
	activeFiles: string[];
	waitingOnModel: boolean;
	requestLabel: string | null;
	currentItem: string | null;
	lastHeartbeatAt: number | null;
	connectionState: "connected" | "disconnected";
	errorMessage: string | null;
	failureReason: string | null;
	failedPhase: string | null;
	resumable: boolean;
	resumeAfterAt?: string | null;
	resuming?: boolean;
	checkpointExpired?: boolean;
	baseVersionCompatible?: boolean;
	activities: LiveActivityEntry[];
	onStop: () => void;
	onResume: () => void;
}) {
	const isActive = props.status === "running" || props.status === "stopping";
	const resumeAfterMs = props.resumeAfterAt ? Date.parse(props.resumeAfterAt) : NaN;
	const hasCooldownTimestamp = props.status === "paused" && Number.isFinite(resumeAfterMs);
	const [now, setNow] = useState(() => Date.now());
	const isLimitCooldownActive = hasCooldownTimestamp && now < resumeAfterMs;

	useEffect(() => {
		if (!isActive && !isLimitCooldownActive) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [isActive, isLimitCooldownActive]);

	const totalElapsedMs = computeActiveElapsedMs({
		isActive,
		baseActiveMs: props.activeBaseMs,
		segmentClientStartedAt: props.segmentClientStartedAt,
		frozenActiveMs: props.frozenActiveMs,
		nowMs: now,
	});
	const currentTiming = props.stageTimings[props.currentStage];
	const stageElapsedMs =
		(currentTiming?.accumulatedMs ?? 0) +
		(isActive && currentTiming?.startedAt ? Math.max(0, now - currentTiming.startedAt) : 0);
	const lastCompletedLabel = formatStageLabel(props.lastCompletedStage);

	const currentIndex = Math.max(
		0,
		props.visibleStages.findIndex((stage) => stage.id === props.currentStage),
	);
	const hasFileProgress = props.currentStage === "generating_files" && props.totalPlannedFiles > 0;
	const hasStepProgress = !hasFileProgress && Boolean(props.stepProgress && props.stepProgress.total > 1);
	const hasDeterminateProgress = hasFileProgress || hasStepProgress;
	const progressPercent = hasFileProgress
		? Math.min(100, Math.round((props.completedFiles / props.totalPlannedFiles) * 100))
		: hasStepProgress
			? Math.min(100, Math.round((props.stepProgress!.completed / props.stepProgress!.total) * 100))
			: 0;

	const heartbeatAgeSec = props.lastHeartbeatAt ? Math.max(0, Math.floor((now - props.lastHeartbeatAt) / 1000)) : null;

	const statusTitle =
		props.status === "stopping"
			? "Stopping build…"
			: props.status === "running"
				? "Building application"
				: props.status === "paused"
					? hasCooldownTimestamp
						? isLimitCooldownActive
							? "Build stopped (limit reached)"
							: "Build paused (ready to resume)"
						: "Build paused"
					: props.status === "cancelled"
						? "Build stopped"
						: props.status === "failed"
							? "Build failed"
							: "Build completed";

	const recentActivities = props.activities.slice(-4);

	return (
		<section
			aria-label="Live build progress"
			aria-live="polite"
			style={{
				backgroundColor: "var(--hb-build-bg)",
				borderColor: "var(--hb-build-border)",
				color: "var(--hb-build-text)",
			}}
			className="rounded-xl border p-3 shadow-sm transition-colors duration-200 motion-reduce:transition-none"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					{isActive ? (
						<Loader2
							size={14}
							style={{ color: "var(--hb-build-accent)" }}
							className="shrink-0 animate-spin motion-reduce:animate-none"
							aria-hidden="true"
						/>
					) : props.status === "completed" ? (
						<Check size={14} style={{ color: "var(--hb-build-accent)" }} className="shrink-0" aria-hidden="true" />
					) : props.status === "paused" || props.status === "cancelled" ? (
						<Pause size={14} style={{ color: "var(--hb-build-muted)" }} className="shrink-0" aria-hidden="true" />
					) : (
						<AlertCircle size={14} style={{ color: "var(--hb-build-text)" }} className="shrink-0" aria-hidden="true" />
					)}
					<span className="truncate text-xs font-semibold">{statusTitle}</span>
					{props.status === "running" && props.waitingOnModel && (
						<span
							style={{
								backgroundColor: "var(--hb-build-active-bg)",
								borderColor: "var(--hb-build-border)",
								color: "var(--hb-build-accent)",
							}}
							className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
						>
							<span
								style={{ backgroundColor: "var(--hb-build-accent)" }}
								className="size-1.5 rounded-full animate-pulse motion-reduce:animate-none"
								aria-hidden="true"
							/>
							Waiting on AI
						</span>
					)}
				</div>

				<div className="flex items-center gap-2.5 text-[11px] tabular-nums" style={{ color: "var(--hb-build-muted)" }}>
					<span className="inline-flex items-center gap-1" title="Active generation elapsed time">
						<Clock size={11} aria-hidden="true" />
						<span>{formatDuration(totalElapsedMs)}</span>
					</span>
					{isActive && (
						<span
							className="inline-flex items-center gap-1"
							title={
								props.connectionState === "connected"
									? heartbeatAgeSec !== null
										? `SSE connected (heartbeat ${heartbeatAgeSec}s ago)`
										: "SSE stream connected"
									: "Connection interrupted"
							}
						>
							{props.connectionState === "connected" ? (
								<Wifi size={11} aria-hidden="true" />
							) : (
								<WifiOff size={11} aria-hidden="true" />
							)}
							<span className="hidden sm:inline">
								{props.connectionState === "connected"
									? heartbeatAgeSec !== null && heartbeatAgeSec > 0
										? `Live · ${heartbeatAgeSec}s`
										: "Live"
									: "Disconnected"}
							</span>
						</span>
					)}
				</div>
			</div>

			{isActive && (
				<div className="mt-2.5 space-y-1">
					<div
						role="progressbar"
						aria-label={
							hasFileProgress
								? "File generation progress"
								: hasStepProgress
									? `${props.stepProgress!.unit} progress`
									: "Build stage in progress"
						}
						aria-valuemin={0}
						aria-valuemax={
							hasFileProgress
								? props.totalPlannedFiles
								: hasStepProgress
									? props.stepProgress!.total
									: undefined
						}
						aria-valuenow={
							hasFileProgress
								? props.completedFiles
								: hasStepProgress
									? props.stepProgress!.completed
									: undefined
						}
						style={{ backgroundColor: "var(--hb-build-track)" }}
						className="h-1.5 w-full overflow-hidden rounded-full"
					>
						{hasDeterminateProgress ? (
							<div
								style={{
									width: `${progressPercent}%`,
									backgroundColor: "var(--hb-build-accent)",
								}}
								className="h-full rounded-full transition-all duration-300 motion-reduce:transition-none"
							/>
						) : (
							<div
								style={{ backgroundColor: "var(--hb-build-accent)" }}
								className="hb-indeterminate-bar h-full rounded-full"
							/>
						)}
					</div>
					<div className="flex items-center justify-between gap-2 text-[10px]" style={{ color: "var(--hb-build-muted)" }}>
						<span className="truncate">{props.requestLabel ?? "Running step…"}</span>
						<span className="shrink-0 tabular-nums">
							{hasFileProgress
								? `${props.completedFiles} / ${props.totalPlannedFiles} files`
								: hasStepProgress
									? `${props.stepProgress!.completed} / ${props.stepProgress!.total} ${props.stepProgress!.unit} · ${formatDuration(stageElapsedMs)}`
									: `Stage ${formatDuration(stageElapsedMs)}`}
						</span>
					</div>
				</div>
			)}

			<ol className="mt-3 space-y-1.5">
				{props.visibleStages.map((stage, index) => {
					const timing = props.stageTimings[stage.id];
					const isCompleted =
						props.status === "completed" ||
						index < currentIndex ||
						Boolean(timing?.endedAt && stage.id !== props.currentStage);
					const isCurrent = stage.id === props.currentStage && props.status !== "completed";
					const isRunningStage = isCurrent && isActive;
					const isStoppedStage =
						isCurrent && (props.status === "paused" || props.status === "cancelled" || props.status === "failed");

					const durationMs = isRunningStage
						? stageElapsedMs
						: timing
							? (timing.accumulatedMs ?? 0)
							: null;

					if (isCompleted) {
						return (
							<li key={stage.id} className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-[11px]">
								<span className="flex min-w-0 items-center gap-2">
									<Check size={12} style={{ color: "var(--hb-build-accent)" }} className="shrink-0" aria-hidden="true" />
									<span className="truncate" style={{ color: "var(--hb-build-text)" }}>
										{stage.label}
									</span>
								</span>
								<span className="shrink-0 text-[10px] tabular-nums" style={{ color: "var(--hb-build-muted)" }}>
									{durationMs !== null ? formatDuration(durationMs) : "Done"}
								</span>
							</li>
						);
					}

					if (isRunningStage || isStoppedStage) {
						const rawStoppedStatus =
							props.status === "paused"
								? hasCooldownTimestamp
									? "Stopped"
									: "Paused"
								: props.status === "cancelled"
									? "Stopped"
									: "Failed";
						const stateLabel =
							props.status === "stopping"
								? "Stopping"
								: isRunningStage
									? formatDuration(stageElapsedMs)
									: durationMs !== null && durationMs > 0
										? `${rawStoppedStatus} · ${formatDuration(durationMs)}`
										: rawStoppedStatus;

						return (
							<li
								key={stage.id}
								style={{
									backgroundColor: isRunningStage ? "var(--hb-build-active-bg)" : "var(--hb-build-warn-bg)",
									borderColor: isRunningStage ? "var(--hb-build-active-border)" : "var(--hb-build-warn-border)",
								}}
								className="rounded-lg border px-2.5 py-2 transition-all duration-200 motion-reduce:transition-none"
							>
								<div className="flex items-center justify-between gap-2 text-[11px] font-semibold">
									<span className="flex min-w-0 items-center gap-2">
										{isRunningStage ? (
											<span
												style={{ backgroundColor: "var(--hb-build-accent)" }}
												className="size-2 shrink-0 rounded-full animate-pulse motion-reduce:animate-none"
												aria-hidden="true"
											/>
										) : (
											<AlertCircle size={12} className="shrink-0" aria-hidden="true" />
										)}
										<span className="truncate">
											{stage.label}
											{stage.id === "generating_files" && props.totalPlannedFiles > 0
												? ` (${props.completedFiles}/${props.totalPlannedFiles})`
												: ""}
										</span>
									</span>
									<span className="shrink-0 text-[10px] font-medium tabular-nums" style={{ color: "var(--hb-build-muted)" }}>
										{stateLabel}
									</span>
								</div>
								<p className="mt-0.5 pl-4 text-[10px]" style={{ color: "var(--hb-build-muted)" }}>
									{hasCooldownTimestamp && isStoppedStage
										? isLimitCooldownActive
											? "Daily AI token limit reached — resume after 24 hrs"
											: "24-hour limit cooldown finished — ready to resume"
										: (props.requestLabel ?? stage.description)}
									{!hasCooldownTimestamp && props.currentItem && !props.requestLabel?.includes(props.currentItem)
										? ` · ${props.currentItem}`
										: ""}
								</p>
								{stage.id === "generating_files" && props.activeFiles.length > 0 && isRunningStage && (
									<ul className="mt-1.5 flex flex-wrap gap-1 pl-4" aria-label="Files currently generating">
										{props.activeFiles.slice(0, 6).map((path) => (
											<li
												key={path}
												style={{
													backgroundColor: "var(--hb-build-bg)",
													borderColor: "var(--hb-build-border)",
												}}
												className="inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px]"
											>
												<FileCode2 size={10} className="shrink-0" aria-hidden="true" />
												<span className="truncate">{path}</span>
											</li>
										))}
									</ul>
								)}
							</li>
						);
					}

					return (
						<li
							key={stage.id}
							style={{ color: "var(--hb-build-muted)" }}
							className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-[11px] opacity-65"
						>
							<span className="flex min-w-0 items-center gap-2">
								<span
									style={{ borderColor: "var(--hb-build-border)" }}
									className="size-2 shrink-0 rounded-full border"
									aria-hidden="true"
								/>
								<span className="truncate">{stage.label}</span>
							</span>
							<span className="shrink-0 text-[10px]">Waiting</span>
						</li>
					);
				})}
			</ol>

			{(props.errorMessage || props.failureReason || (props.status === "paused" && (lastCompletedLabel || props.totalPlannedFiles > 0))) &&
				!isActive &&
				props.status !== "completed" && (
					<div
						role="alert"
						style={{
							backgroundColor: "var(--hb-build-surface)",
							borderColor: "var(--hb-build-warn-border)",
						}}
						className="mt-3 rounded-lg border px-2.5 py-2 text-[11px]"
					>
						<p className="font-medium">
							{props.errorMessage ??
								(hasCooldownTimestamp
									? "Daily AI token limit reached. Build stopped safely — resume after 24 hrs (completed phases and files are preserved)."
									: "Build paused at saved checkpoint.")}
							{props.failedPhase ? ` (${props.failedPhase})` : ""}
						</p>
						{hasCooldownTimestamp && (
							<p className="mt-1 text-[10px] font-medium" style={{ color: "var(--hb-build-accent)" }}>
								{isLimitCooldownActive
									? `Resume available after 24 hrs (${formatCooldownRemaining(resumeAfterMs - now)} remaining · unlocks at ${new Date(resumeAfterMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`
									: "24-hour limit cooldown finished — you can resume this build now."}
							</p>
						)}
						<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px]" style={{ color: "var(--hb-build-muted)" }}>
							{props.failureReason && <span>Reason: {props.failureReason}</span>}
							{lastCompletedLabel && <span>Last completed: {lastCompletedLabel}</span>}
							{props.totalPlannedFiles > 0 && (
								<span>
									Files saved: {props.completedFiles}/{props.totalPlannedFiles}
								</span>
							)}
						</div>
						{!props.resumable && (
							<p className="mt-1 text-[10px] font-medium" style={{ color: "var(--hb-build-muted)" }}>
								{props.checkpointExpired
									? "This checkpoint has expired. Start a new build from the prompt input."
									: props.baseVersionCompatible === false
										? "The project changed after this checkpoint. Start a new build from the current version."
										: "This build cannot be resumed. Start a new build from the prompt input."}
							</p>
						)}
					</div>
				)}

			{recentActivities.length > 0 && (
				<div className="mt-3 border-t pt-2" style={{ borderColor: "var(--hb-build-border)" }}>
					<ul className="space-y-0.5 font-mono text-[10px]" style={{ color: "var(--hb-build-muted)" }}>
						{recentActivities.map((entry) => (
							<li key={entry.id} className="flex items-center gap-1.5 truncate">
								<span className="shrink-0 tabular-nums opacity-70">
									{entry.elapsedMs !== undefined ? formatDuration(entry.elapsedMs) : formatActivityTime(entry.timestamp)}
								</span>
								<span className="truncate">{entry.text}</span>
							</li>
						))}
					</ul>
					{props.activities.length > 4 && (
						<details className="group mt-1.5">
							<summary
								className="inline-flex cursor-pointer list-none items-center gap-1 text-[10px] font-medium"
								style={{ color: "var(--hb-build-accent)" }}
							>
								<span>Activity history ({props.activities.length})</span>
								<ChevronDown size={11} className="transition group-open:rotate-180 motion-reduce:transition-none" aria-hidden="true" />
							</summary>
							<ul
								className="mt-1.5 max-h-48 space-y-0.5 overflow-y-auto border-l pl-2 font-mono text-[10px]"
								style={{ borderColor: "var(--hb-build-border)", color: "var(--hb-build-muted)" }}
							>
								{props.activities.map((entry) => (
									<li key={entry.id} className="flex gap-1.5">
										<span className="shrink-0 tabular-nums opacity-70">
											{entry.elapsedMs !== undefined ? formatDuration(entry.elapsedMs) : formatActivityTime(entry.timestamp)}
										</span>
										<span className="break-all">{entry.text}</span>
									</li>
								))}
							</ul>
						</details>
					)}
				</div>
			)}

			{(isActive || (props.resumable && props.status !== "completed")) && (
				<div className="mt-3 flex items-center justify-end gap-2">
					{isActive && (
						<button
							type="button"
							disabled={props.status === "stopping"}
							onClick={props.onStop}
							style={{
								backgroundColor: "var(--hb-build-surface)",
								borderColor: "var(--hb-build-warn-border)",
								color: "var(--hb-build-text)",
							}}
							className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
						>
							<Square size={10} fill="currentColor" aria-hidden="true" />
							<span>{props.status === "stopping" ? "Stopping…" : "Stop build"}</span>
						</button>
					)}
					{!isActive && props.resumable && props.status !== "completed" && (
						<button
							type="button"
							disabled={Boolean(props.resuming) || isLimitCooldownActive}
							onClick={props.onResume}
							style={{ backgroundColor: "var(--hb-build-accent)" }}
							className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
						>
							{props.resuming ? (
								<Loader2 size={10} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
							) : (
								<Play size={10} fill="currentColor" aria-hidden="true" />
							)}
							<span>
								{props.resuming
									? "Resuming build…"
									: isLimitCooldownActive
										? `Resume after 24 hrs (${formatCooldownRemaining(resumeAfterMs - now)})`
										: "Resume build"}
							</span>
						</button>
					)}
				</div>
			)}
		</section>
	);
}
