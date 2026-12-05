import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Blocks, FolderKanban, LogOut, Plus, Settings2, Sparkles, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { AiBatchPanel } from "./components/ai-batch-panel";
import { AuthPanel } from "./components/auth-panel";
import { LandingHeader, LandingHero } from "./components/landing-hero";
import { NewProjectForm } from "./components/new-project-form";
import { WorkspaceSetup } from "./components/workspace-setup";
import { Button } from "./components/ui/button";
import { getSession, listOrganizations, listProjects, signOut } from "./lib/api";

function ComingSoonItem({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
	return (
		<div
			aria-disabled="true"
			className="flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-slate-400"
		>
			<Icon size={17} aria-hidden="true" />
			<span>{label}</span>
			<span className="ml-auto text-[10px] font-semibold uppercase tracking-wide">Coming soon</span>
		</div>
	);
}

function FullPageStatus({ message, isError = false }: { message: string; isError?: boolean }) {
	return (
		<div className="flex min-h-screen items-center justify-center bg-[#f7f8fa] px-5 text-sm text-slate-600">
			<p role={isError ? "alert" : "status"} className={isError ? "text-rose-700" : undefined}>
				{message}
			</p>
		</div>
	);
}

function FullPageShell({ children }: { children: ReactNode }) {
	return (
		<div className="flex min-h-screen items-center justify-center bg-[#f7f8fa] px-5 py-10">
			<div className="w-full max-w-md">
				<div className="mb-8 flex items-center justify-center gap-3">
					<span className="flex size-9 items-center justify-center rounded-xl bg-indigo-600 text-white">
						<Blocks size={19} aria-hidden="true" />
					</span>
					<span className="text-sm font-semibold tracking-tight text-slate-950">Hambuilder</span>
				</div>
				{children}
			</div>
		</div>
	);
}

function LandingShell({ children }: { children: ReactNode }) {
	return (
		<div className="min-h-screen bg-gradient-to-b from-indigo-50/60 via-[#f7f8fa] to-[#f7f8fa]">
			<LandingHeader />
			<div className="px-5 py-10 sm:px-8 lg:py-16">
				<div className="mx-auto grid max-w-6xl items-center gap-12 lg:grid-cols-12 lg:gap-12">
					<div className="lg:col-span-7">
						<LandingHero />
					</div>
					<div className="w-full max-w-md justify-self-center lg:col-span-5 lg:justify-self-end">
						{children}
					</div>
				</div>
			</div>
		</div>
	);
}

function App() {
	const queryClient = useQueryClient();
	const [creatingProject, setCreatingProject] = useState(false);
	const [activeProjectId, setActiveProjectId] = useState("");

	const session = useQuery({ queryKey: ["session"], queryFn: getSession, retry: false });
	const signedIn = Boolean(session.data);

	const organizations = useQuery({
		queryKey: ["organizations"],
		queryFn: listOrganizations,
		enabled: signedIn,
		retry: false,
	});
	const organizationId = organizations.data?.[0]?.id ?? "";

	const projects = useQuery({
		queryKey: ["projects"],
		queryFn: listProjects,
		enabled: signedIn && organizationId !== "",
		retry: false,
	});

	const logout = useMutation({
		mutationFn: signOut,
		onSettled: () => {
			queryClient.removeQueries({ queryKey: ["organizations"] });
			queryClient.removeQueries({ queryKey: ["projects"] });
			queryClient.setQueryData(["session"], null);
			setCreatingProject(false);
		},
	});

	if (session.isPending) {
		return <FullPageStatus message="Loading…" />;
	}

	if (session.isError) {
		return <FullPageStatus message={session.error.message} isError />;
	}

	if (!signedIn) {
		return (
			<LandingShell>
				<AuthPanel onSignedIn={() => void session.refetch()} />
			</LandingShell>
		);
	}

	if (organizations.isPending) {
		return <FullPageStatus message="Loading your workspace…" />;
	}

	if (organizations.isError) {
		return <FullPageStatus message={organizations.error.message} isError />;
	}

	if (organizations.data.length === 0) {
		return (
			<FullPageShell>
				<WorkspaceSetup onCreated={() => void organizations.refetch()} />
			</FullPageShell>
		);
	}

	return (
		<div className="min-h-screen bg-[#f7f8fa] text-slate-950">
			<aside className="fixed inset-y-0 left-0 hidden w-64 border-r border-slate-200 bg-white px-4 py-5 lg:flex lg:flex-col">
				<a className="flex items-center gap-3 px-2" href="/" aria-label="Hambuilder home">
					<span className="flex size-9 items-center justify-center rounded-xl bg-indigo-600 text-white">
						<Blocks size={19} aria-hidden="true" />
					</span>
					<span className="text-sm font-semibold tracking-tight">Hambuilder</span>
				</a>

				<div className="mt-10 px-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-400">
					Workspace
				</div>
				<nav aria-label="Workspace navigation" className="mt-3 space-y-1">
					<a
						href="/"
						aria-current="page"
						className="flex items-center gap-3 rounded-lg bg-indigo-50 px-3 py-2.5 text-sm font-medium text-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
					>
						<FolderKanban size={17} aria-hidden="true" />
						Projects
					</a>
					<ComingSoonItem icon={Activity} label="Usage" />
				</nav>

				<div className="mt-auto border-t border-slate-100 pt-4">
					<ComingSoonItem icon={Settings2} label="Settings" />
					<button
						type="button"
						onClick={() => logout.mutate()}
						disabled={logout.isPending}
						className="mt-1 flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm text-slate-600 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
					>
						<LogOut size={17} aria-hidden="true" />
						Sign out
					</button>
				</div>
			</aside>

			<div className="min-w-0 lg:pl-64">
				<header className="flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white px-5 sm:px-8">
					<div className="flex min-w-0 items-center gap-2 text-sm text-slate-500">
						<span className="font-semibold text-slate-900 lg:hidden">Hambuilder</span>
						<span aria-hidden="true" className="hidden text-slate-300 lg:inline">
							/
						</span>
						<span className="truncate font-medium text-slate-700">
							{organizations.data[0]?.name ?? "Workspace"}
						</span>
						<span className="hidden rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700 sm:inline-block">
							Claude Haiku 5.5
						</span>
					</div>
					<div className="max-w-[200px] truncate text-sm text-slate-500 sm:max-w-xs">
						{session.data?.user.email}
					</div>
				</header>

				<nav
					aria-label="Mobile navigation"
					className="flex items-center gap-2 overflow-x-auto border-b border-slate-200 bg-white px-5 py-2 lg:hidden"
				>
					<a
						href="/"
						aria-current="page"
						className="rounded-lg bg-indigo-50 px-3 py-1.5 text-sm font-medium text-indigo-700"
					>
						Projects
					</a>
					<span className="rounded-lg px-3 py-1.5 text-sm text-slate-400" aria-disabled="true">
						Usage (soon)
					</span>
					<span className="rounded-lg px-3 py-1.5 text-sm text-slate-400" aria-disabled="true">
						Settings (soon)
					</span>
					<button
						type="button"
						onClick={() => logout.mutate()}
						disabled={logout.isPending}
						className="ml-auto rounded-lg px-3 py-1.5 text-sm text-slate-600 disabled:opacity-50"
					>
						Sign out
					</button>
				</nav>

				<main className="mx-auto max-w-5xl px-5 py-8 sm:px-8 sm:py-12">
					<div className="mb-8 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
						<div>
							<div className="inline-flex items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
								<Sparkles size={12} aria-hidden="true" />
								AI App Builder
							</div>
							<h1 className="mt-3 text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">
								What do you want to build?
							</h1>
							<p className="mt-2 max-w-xl text-sm leading-6 text-slate-500 sm:text-base">
								Describe your apps in plain language and generate working code in batches.
							</p>
						</div>
						<Button
							type="button"
							aria-expanded={creatingProject}
							onClick={() => setCreatingProject((open) => !open)}
							className="shrink-0 self-start sm:self-auto"
						>
							<Plus size={16} aria-hidden="true" />
							New project
						</Button>
					</div>

					{creatingProject && (
						<div className="mb-8">
							<NewProjectForm
								organizationId={organizationId}
								onDone={() => setCreatingProject(false)}
							/>
						</div>
					)}

					<AiBatchPanel
						organizationId={organizationId}
						projects={projects.data ?? []}
						activeProjectId={activeProjectId}
						onSelectProject={setActiveProjectId}
					/>

					<section aria-labelledby="project-list-title" className="mt-10">
						<div className="flex items-center justify-between">
							<h2 id="project-list-title" className="text-sm font-semibold text-slate-700">
								Your projects
							</h2>
							{projects.isSuccess && projects.data.length > 0 && (
								<span className="text-xs text-slate-400">
									{projects.data.length} {projects.data.length === 1 ? "project" : "projects"}
								</span>
							)}
						</div>
						{projects.isPending && (
							<p role="status" className="mt-3 text-sm text-slate-500">
								Loading projects…
							</p>
						)}
						{projects.isError && (
							<div
								role="alert"
								className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
							>
								{projects.error.message}
							</div>
						)}
						{projects.isSuccess && projects.data.length === 0 && (
							<p className="mt-3 text-sm text-slate-500">
								No projects yet. Create one in the studio above or with New project.
							</p>
						)}
						{projects.isSuccess && projects.data.length > 0 && (
							<ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
								{projects.data.map((project) => {
									const isActive = project.id === activeProjectId;
									return (
										<li
											key={project.id}
											className={`flex flex-col rounded-xl border bg-white p-4 ${
												isActive ? "border-indigo-300 ring-2 ring-indigo-100" : "border-slate-200"
											}`}
										>
											<div className="font-medium text-slate-950">{project.name}</div>
											{project.description && (
												<p className="mt-1 line-clamp-2 text-sm text-slate-500">{project.description}</p>
											)}
											<Button
												type="button"
												variant={isActive ? "default" : "outline"}
												size="sm"
												className="mt-4 self-start"
												aria-pressed={isActive}
												onClick={() => {
													setActiveProjectId(project.id);
													document
														.getElementById("build-apps")
														?.scrollIntoView({ behavior: "smooth", block: "start" });
												}}
											>
												<Sparkles size={14} aria-hidden="true" />
												{isActive ? "Building here" : "Build apps"}
											</Button>
										</li>
									);
								})}
							</ul>
						)}
					</section>
				</main>

			</div>
		</div>
	);
}

export default App;
