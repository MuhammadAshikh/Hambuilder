import { customDomainSchema, type DatabaseBackup, type ProjectDeployment } from "@hambuilder/shared-types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
	createProductionEnvironment,
	createProjectBackup,
	getProjectEnvironments,
	deployProject,
	listProjectBackups,
	listProjectDeployments,
	restoreProjectBackup,
	rollbackProjectDeployment,
} from "../lib/api";

const STATUS_LABELS: Record<ProjectDeployment["status"], { label: string; className: string }> = {
	queued: { label: "Queued", className: "text-zinc-400" },
	building: { label: "Building", className: "text-indigo-300" },
	validating: { label: "Checking", className: "text-indigo-300" },
	live: { label: "Live", className: "text-emerald-300" },
	failed: { label: "Failed", className: "text-rose-300" },
	rolled_back: { label: "Rolled back", className: "text-amber-300" },
};

function formatTime(iso: string): string {
	return new Date(iso).toLocaleString();
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CloudDeployPanel({ projectId }: { projectId: string }) {
	const queryClient = useQueryClient();
	const [restoreDatabase, setRestoreDatabase] = useState(false);
	const [backupEnvironment, setBackupEnvironment] = useState<"preview" | "production">("production");
	const [customDomain, setCustomDomain] = useState("");

	const deploymentsQuery = useQuery({
		queryKey: ["project-deployments", projectId],
		queryFn: () => listProjectDeployments(projectId),
		enabled: Boolean(projectId),
	});
	const environmentsQuery = useQuery({
		queryKey: ["project-environments", projectId],
		queryFn: () => getProjectEnvironments(projectId),
		enabled: Boolean(projectId),
	});
	const createProductionMutation = useMutation({
		mutationFn: () => createProductionEnvironment(projectId),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["project-environments", projectId] });
		},
	});
	const backupsQuery = useQuery({
		queryKey: ["project-backups", projectId],
		queryFn: () => listProjectBackups(projectId),
		enabled: Boolean(projectId),
	});

	const refreshDeployments = () => {
		void queryClient.invalidateQueries({ queryKey: ["project-deployments", projectId] });
	};
	const refreshDatabase = () => {
		void queryClient.invalidateQueries({ queryKey: ["project-database"] });
		void queryClient.invalidateQueries({ queryKey: ["project-database-table"] });
	};

	const deployMutation = useMutation({
		mutationFn: (domain: string | undefined) => deployProject(projectId, "production", undefined, domain),
		onSuccess: refreshDeployments,
	});
	const rollbackMutation = useMutation({
		mutationFn: (targetDeploymentId: string) => rollbackProjectDeployment(projectId, targetDeploymentId, restoreDatabase),
		onSuccess: () => {
			refreshDeployments();
			refreshDatabase();
		},
	});
	const backupMutation = useMutation({
		mutationFn: () => createProjectBackup(projectId, backupEnvironment),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["project-backups", projectId] });
		},
	});
	const restoreMutation = useMutation({
		mutationFn: (backupKey: string) => restoreProjectBackup(projectId, backupKey),
		onSuccess: refreshDatabase,
	});

	const deployments = deploymentsQuery.data ?? [];
	const currentLive = deployments.find((deployment) => deployment.status === "live");
	const backups: DatabaseBackup[] = backupsQuery.data ?? [];
	const busy = deployMutation.isPending || rollbackMutation.isPending || restoreMutation.isPending;
	const domainCheck = customDomainSchema.safeParse(customDomain);
	const domainError = customDomain.trim() !== "" && !domainCheck.success ? domainCheck.error.issues[0]?.message : undefined;
	const error =
		deployMutation.error ??
		rollbackMutation.error ??
		backupMutation.error ??
		restoreMutation.error ??
		createProductionMutation.error;
	const environments = environmentsQuery.data;

	function confirmRollback(deployment: ProjectDeployment) {
		const databaseNote = restoreDatabase
			? " The database will also be restored, which discards data written after that deployment."
			: "";
		if (window.confirm(`Roll production back to the deployment from ${formatTime(deployment.createdAt)}?${databaseNote}`)) {
			rollbackMutation.mutate(deployment.id);
		}
	}

	function confirmRestore(backup: DatabaseBackup) {
		if (
			window.confirm(
				`Restore the ${backup.environment} database to the backup from ${formatTime(backup.createdAt)}? Data written after that backup is discarded.`,
			)
		) {
			restoreMutation.mutate(backup.key);
		}
	}

	return (
		<div className="space-y-4">
			{error && (
				<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
					{error.message}
				</div>
			)}

			<section className="space-y-2">
				<div className="text-xs font-semibold text-zinc-300">Environments</div>
				<ul className="space-y-1.5">
					<li className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 text-[11px]">
						<span>
							<span className="font-medium text-zinc-200">Preview</span>{" "}
							<span className="text-zinc-500">
								· {environments?.preview.databaseEngine === "pglite" ? "PGlite PostgreSQL" : "SQLite"}{" "}
								· {environments?.preview.storage === "memory" ? "this tab only (no browser storage)" : "stored in this browser"}
							</span>
						</span>
						<span className="text-emerald-300">Ready</span>
					</li>
					<li className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 text-[11px]">
						<span>
							<span className="font-medium text-zinc-200">Production</span>{" "}
							<span className="text-zinc-500">
								· {environments?.cloudTier === "pro" ? "PostgreSQL · Cloudflare Hyperdrive" : "Cloud database (D1)"}
								{environments?.production.databaseName ? ` · ${environments.production.databaseName}` : ""}
							</span>
						</span>
						{environments?.production.provisioned ? (
							<span className="text-emerald-300">Ready</span>
						) : (
							<button
								type="button"
								disabled={!environments || createProductionMutation.isPending}
								onClick={() => createProductionMutation.mutate()}
								className="rounded-md bg-indigo-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
							>
								{createProductionMutation.isPending ? "Creating…" : "Create"}
							</button>
						)}
					</li>
				</ul>
			</section>

			<section className="space-y-2">
				<div className="flex items-center justify-between gap-2">
					<div className="text-xs font-semibold text-zinc-300">Deployments</div>
					<button
						type="button"
						disabled={busy}
						onClick={() => deployMutation.mutate(undefined)}
						className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
					>
						{deployMutation.isPending ? "Deploying…" : "Deploy to production"}
					</button>
				</div>
				<div className="space-y-1">
					<div className="flex items-center gap-2">
						<input
							type="text"
							aria-label="Custom domain"
							value={customDomain}
							onChange={(event) => setCustomDomain(event.target.value)}
							className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-indigo-500 focus:outline-none"
						/>
						<button
							type="button"
							disabled={busy || !domainCheck.success}
							onClick={() => deployMutation.mutate(domainCheck.success ? domainCheck.data : undefined)}
							className="shrink-0 rounded-md border border-indigo-500/50 px-2.5 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-950 disabled:opacity-40"
						>
							Deploy to custom domain
						</button>
					</div>
					{domainError && <p className="text-[11px] text-rose-300">{domainError}</p>}
					<p className="text-[10px] text-zinc-500">
						After deploying, add a CNAME record for this hostname pointing to fallback.askanz.app. The certificate is issued once DNS resolves.
					</p>
				</div>
				<label className="flex items-center gap-2 text-[11px] text-zinc-400">
					<input
						type="checkbox"
						checked={restoreDatabase}
						onChange={(event) => setRestoreDatabase(event.target.checked)}
					/>
					Also restore the database on rollback (discards newer data)
				</label>
				{deploymentsQuery.isPending && <p className="text-xs text-zinc-500">Loading deployments…</p>}
				{deployments.length === 0 && !deploymentsQuery.isPending && (
					<p className="text-xs text-zinc-500">No deployments yet. Deploy to publish this version.</p>
				)}
				<ul className="space-y-1">
					{deployments.map((deployment) => {
						const status = STATUS_LABELS[deployment.status];
						const canRollback =
							deployment.environment === "production" &&
							(deployment.status === "live" || deployment.status === "rolled_back") &&
							deployment.id !== currentLive?.id;
						return (
							<li
								key={deployment.id}
								className="space-y-1 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
							>
								<div className="flex items-center gap-2">
									<span className={`text-[11px] font-medium ${status.className}`}>{status.label}</span>
									<span className="min-w-0 flex-1 truncate text-[10px] text-zinc-500">
										{deployment.environment} · {formatTime(deployment.createdAt)}
									</span>
									{canRollback && (
										<button
											type="button"
											disabled={busy}
											onClick={() => confirmRollback(deployment)}
											className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-amber-500 hover:text-amber-200 disabled:opacity-40"
										>
											Roll back
										</button>
									)}
								</div>
								{deployment.url && (
									<a
										href={deployment.url}
										target="_blank"
										rel="noreferrer"
										className="block truncate font-mono text-[11px] text-indigo-300 hover:underline"
									>
										{deployment.url}
									</a>
								)}
								{deployment.errorMessage && <p className="text-[11px] text-rose-300">{deployment.errorMessage}</p>}
							</li>
						);
					})}
				</ul>
			</section>

			<section className="space-y-2">
				<div className="text-xs font-semibold text-zinc-300">Database backups</div>
				<div className="flex items-center gap-2">
					<select
						aria-label="Backup environment"
						value={backupEnvironment}
						onChange={(event) => setBackupEnvironment(event.target.value as "preview" | "production")}
						className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
					>
						<option value="production">Production</option>
						<option value="preview">Preview</option>
					</select>
					<button
						type="button"
						disabled={busy || backupMutation.isPending}
						onClick={() => backupMutation.mutate()}
						className="rounded-md border border-indigo-500/50 px-2.5 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-950 disabled:opacity-40"
					>
						{backupMutation.isPending ? "Backing up…" : "Create backup"}
					</button>
				</div>
				{backups.length === 0 && !backupsQuery.isPending && (
					<p className="text-xs text-zinc-500">No backups yet.</p>
				)}
				<ul className="space-y-1">
					{backups.map((backup) => (
						<li
							key={backup.key}
							className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
						>
							<span className="min-w-0 flex-1 truncate text-[11px] text-zinc-200">
								{backup.environment} · {formatTime(backup.createdAt)}
							</span>
							<span className="shrink-0 text-[10px] text-zinc-500">{formatBytes(backup.bytes)}</span>
							<button
								type="button"
								disabled={busy}
								onClick={() => confirmRestore(backup)}
								className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-amber-500 hover:text-amber-200 disabled:opacity-40"
							>
								Restore
							</button>
						</li>
					))}
				</ul>
			</section>
		</div>
	);
}
