import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Blocks, Check, Code2, LogOut, Pencil, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AuthPanel } from "./components/auth-panel";
import { BuilderStudio } from "./components/builder-studio";
import { LandingHeader } from "./components/landing-hero";
import { PromptLengthHint, promptLengthOver } from "./components/prompt-length-hint";
import { Button } from "./components/ui/button";
import { WorkspaceSetup } from "./components/workspace-setup";
import { createProject, getSession, listOrganizations, listProjects, signOut, updateProject } from "./lib/api";
import { deriveProjectTitle, PROMPT_TOO_LONG_MESSAGE, type ProjectResponse } from "@hambuilder/shared-types";

const QUICK_TEMPLATES = [
	{
		label: "SaaS Pricing Page",
		prompt:
			"Build a modern SaaS pricing page with React, Tailwind CSS, and a monthly/yearly toggle",
	},
	{
		label: "Pomodoro Timer",
		prompt:
			"Build a Pomodoro focus timer app with React, Tailwind CSS, start, pause, reset, and session counter",
	},
	{
		label: "Expense Tracker",
		prompt:
			"Build a personal expense tracker with React, Tailwind CSS, category breakdown, and add-expense form",
	},
	{
		label: "Habit Tracker",
		prompt:
			"Build a daily habit tracker with React, Tailwind CSS, streak counts, and interactive check-ins",
	},
];

function FullPageStatus({ message, isError = false }: { message: string; isError?: boolean }) {
	return (
		<div className="flex min-h-screen items-center justify-center bg-zinc-950 px-5 text-sm text-zinc-400">
			<p role={isError ? "alert" : "status"} className={isError ? "text-rose-400" : undefined}>
				{message}
			</p>
		</div>
	);
}

function FullPageShell({ children }: { children: ReactNode }) {
	return (
		<div className="flex min-h-screen items-center justify-center bg-zinc-950 px-5 py-10 text-zinc-100">
			<div className="w-full max-w-md">
				<div className="mb-8 flex items-center justify-center gap-3">
					<span className="flex size-9 items-center justify-center rounded-xl bg-indigo-600 text-white">
						<Blocks size={19} aria-hidden="true" />
					</span>
					<span className="text-sm font-semibold tracking-tight text-green-950">Askanz</span>
				</div>
				{children}
			</div>
		</div>
	);
}

function LandingShell({
	children,
	onSignIn,
	showSignIn,
}: {
	children: ReactNode;
	onSignIn: () => void;
	showSignIn: boolean;
}) {
	return (
		<div className="dot-grid min-h-screen bg-zinc-950 text-zinc-100">
			<div className="relative">
				<LandingHeader onSignIn={onSignIn} showSignIn={showSignIn} />
				<main className="relative mx-auto max-w-4xl px-5 py-20 sm:px-8 lg:py-28">{children}</main>
			</div>
		</div>
	);
}

function App() {
	const queryClient = useQueryClient();
	const [heroPrompt, setHeroPrompt] = useState("");
	const [cloudTier, setCloudTier] = useState<"normal" | "pro">("normal");
	const [authRequired, setAuthRequired] = useState(false);
	const buildAfterAuth = useRef(false);
	const [studioProjectId, setStudioProjectId] = useState<string | null>(() => {
		if (typeof window === "undefined") return null;
		return new URLSearchParams(window.location.search).get("project");
	});
	const [studioInitialPrompt, setStudioInitialPrompt] = useState<string | undefined>(undefined);
	const [studioAutoRun, setStudioAutoRun] = useState(false);
	const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");

	useEffect(() => {
		if (typeof window === "undefined") return;
		const url = new URL(window.location.href);
		if (studioProjectId) {
			if (url.searchParams.get("project") !== studioProjectId) {
				url.searchParams.set("project", studioProjectId);
				window.history.replaceState(null, "", url.pathname + url.search + url.hash);
			}
		} else if (url.searchParams.has("project")) {
			url.searchParams.delete("project");
			window.history.replaceState(null, "", url.pathname + url.search + url.hash);
		}
	}, [studioProjectId]);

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

	const quickStartProject = useMutation({
		mutationFn: async (promptText: string) => {
			// Checked before the project is created, so a rejected prompt does not leave an empty project behind.
			if (promptLengthOver(promptText)) throw new Error(PROMPT_TOO_LONG_MESSAGE);
			const created = await createProject({
				organizationId,
				name: deriveProjectTitle(promptText),
				description: "Created from Askanz prompt studio",
				cloudTier,
			});
			await queryClient.invalidateQueries({ queryKey: ["projects"] });
			return { projectId: created.id, promptText };
		},
		onMutate: () => {
			setHeroPrompt("");
		},
		onSuccess: ({ projectId, promptText }) => {
			setHeroPrompt("");
			setStudioInitialPrompt(promptText);
			setStudioAutoRun(true);
			setStudioProjectId(projectId);
		},
		onError: (_error, promptText) => {
			setHeroPrompt((current) => (current === "" ? promptText : current));
		},
	});

	const renameProject = useMutation({
		mutationFn: ({ id, name }: { id: string; name: string }) => updateProject(id, { name }),
		onSuccess: async (updated) => {
			queryClient.setQueryData<ProjectResponse[]>(["projects"], (current) =>
				current ? current.map((item) => (item.id === updated.id ? updated : item)) : [updated],
			);
			await queryClient.invalidateQueries({ queryKey: ["projects"] });
			setRenamingProjectId(null);
		},
	});

	const logout = useMutation({
		mutationFn: signOut,
		onSettled: () => {
			queryClient.removeQueries({ queryKey: ["organizations"] });
			queryClient.removeQueries({ queryKey: ["projects"] });
			queryClient.setQueryData(["session"], null);
			setStudioProjectId(null);
			buildAfterAuth.current = false;
		},
	});

	useEffect(() => {
		const prompt = heroPrompt.trim();
		if (!buildAfterAuth.current || !organizationId || !prompt || promptLengthOver(prompt)) return;
		buildAfterAuth.current = false;
		quickStartProject.mutate(prompt);
	}, [heroPrompt, organizationId, quickStartProject]);

	if (session.isPending) {
		return <FullPageStatus message="Loading…" />;
	}

	if (session.isError) {
		return <FullPageStatus message={session.error.message} isError />;
	}

	if (!signedIn) {
		return (
			<LandingShell onSignIn={() => setAuthRequired(true)} showSignIn={!authRequired}>
				{authRequired ? (
					<div className="mx-auto w-full max-w-md">
						<button
							type="button"
							className="mb-4 text-sm font-medium text-green-700 hover:underline"
							onClick={() => {
								buildAfterAuth.current = false;
								setAuthRequired(false);
							}}
						>
							Back to builder
						</button>
						<AuthPanel onSignedIn={() => void session.refetch()} />
					</div>
				) : (
					<section aria-labelledby="guest-builder-title" className="mx-auto max-w-3xl">
						<h1
							id="guest-builder-title"
							className="text-center text-4xl font-semibold tracking-tight text-green-950 sm:text-5xl"
						>
							What do you want to build?
						</h1>
						<form
							className="prompt-chatbox mt-8 rounded-2xl p-3 shadow-2xl"
							onSubmit={(event) => {
								event.preventDefault();
								buildAfterAuth.current = true;
								setAuthRequired(true);
							}}
						>
							<textarea
								id="builder-prompt"
								aria-label="Describe the app you want to build"
								rows={4}
								value={heroPrompt}
								onChange={(event) => setHeroPrompt(event.target.value)}
								placeholder="Describe an app…"
								className="block w-full resize-none bg-transparent px-3 py-2 text-sm leading-6 text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
							/>
							<div className="flex items-center justify-between gap-3 border-t border-zinc-800/80 pt-3">
								<PromptLengthHint value={heroPrompt} />
								<Button type="submit" disabled={heroPrompt.trim() === "" || promptLengthOver(heroPrompt)}>
									Generate
									<ArrowRight size={15} aria-hidden="true" />
								</Button>
							</div>
						</form>
					</section>
				)}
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

	const projectList = projects.data ?? [];

	if (studioProjectId) {
		const validId = projectList.some((p) => p.id === studioProjectId)
			? studioProjectId
			: projects.isSuccess
				? (projectList[0]?.id ?? null)
				: studioProjectId;
		if (validId) {
			return (
				<BuilderStudio
					key={validId}
					projects={projectList}
					projectId={validId}
					initialPrompt={studioInitialPrompt}
					autoRun={studioAutoRun}
					onSelectProject={(id) => {
						setStudioInitialPrompt(undefined);
						setStudioAutoRun(false);
						setStudioProjectId(id);
					}}
					onBack={() => {
						setStudioInitialPrompt(undefined);
						setStudioAutoRun(false);
						setStudioProjectId(null);
					}}
				/>
			);
		}
	}

	return (
		<div className="dot-grid min-h-screen bg-white text-green-950">
			<header className="relative border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur">
				<div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-5 sm:px-8">
					<div className="flex min-w-0 items-center gap-3">
						<span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white">
							<Blocks size={17} aria-hidden="true" />
						</span>
						<span className="text-sm font-semibold tracking-tight text-green-950">Askanz</span>
					</div>

					<div className="flex items-center gap-3">
						<span className="hidden max-w-[200px] truncate text-xs text-zinc-400 sm:inline">
							{session.data?.user.email}
						</span>
						<button
							type="button"
							onClick={() => logout.mutate()}
							aria-label="Sign out"
							title="Sign out"
							disabled={logout.isPending}
							className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-green-950 disabled:opacity-50"
						>
							<LogOut size={13} aria-hidden="true" />
						</button>
					</div>
				</div>
			</header>

			<main className="relative mx-auto max-w-5xl px-5 py-20 sm:px-8 lg:py-28">
				<section aria-labelledby="builder-hero-title" className="mx-auto max-w-3xl text-center">
					<h1
						id="builder-hero-title"
						className="text-4xl font-semibold tracking-tight text-green-950 sm:text-5xl"
					>
						What do you want to build?
					</h1>

					<form
						className="prompt-chatbox mt-8 rounded-2xl p-3 text-left shadow-2xl"
						onSubmit={(event) => {
							event.preventDefault();
							if (!quickStartProject.isPending && heroPrompt.trim() && !promptLengthOver(heroPrompt)) {
								quickStartProject.mutate(heroPrompt.trim());
							}
						}}
					>
						<textarea
							aria-label="Describe the app you want to build"
							rows={4}
							value={heroPrompt}
							onChange={(e) => setHeroPrompt(e.target.value)}
							placeholder="Describe an app…"
							className="block w-full resize-none bg-transparent px-3 py-2 text-sm leading-6 text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
						/>
						<div className="mt-2 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 pt-3">
							<div className="flex flex-wrap items-center gap-2">
								<div
									role="group"
									aria-label="Cloud tier"
									className="inline-flex items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-900/90 p-0.5 text-[11px]"
								>
									{(
										[
											{ id: "normal", label: "Normal Cloud (D1)" },
											{ id: "pro", label: "Cloud Pro (PostgreSQL)" },
										] as const
									).map((tier) => (
										<button
											key={tier.id}
											type="button"
											aria-pressed={cloudTier === tier.id}
											onClick={() => setCloudTier(tier.id)}
											className={`rounded-md px-2 py-1 font-medium transition ${
												cloudTier === tier.id
													? tier.id === "pro"
														? "bg-emerald-600 text-white"
														: "bg-indigo-600 text-white"
													: "text-zinc-400 hover:text-zinc-200"
											}`}
										>
											{tier.label}
										</button>
									))}
								</div>
								<PromptLengthHint value={heroPrompt} />
							</div>
							<Button
								type="submit"
								disabled={quickStartProject.isPending || heroPrompt.trim() === "" || promptLengthOver(heroPrompt)}
							>
								{quickStartProject.isPending ? "Starting…" : "Generate"}
								<ArrowRight size={15} aria-hidden="true" />
							</Button>
						</div>
					</form>

					{quickStartProject.isError && (
						<div role="alert" className="mt-3 rounded-lg bg-rose-950/70 px-3 py-2 text-xs text-rose-200">
							{quickStartProject.error.message}
						</div>
					)}

					<div className="mt-5 flex flex-wrap items-center justify-center gap-2">
						{QUICK_TEMPLATES.map((tpl) => (
							<button
								key={tpl.label}
								type="button"
								onClick={() => setHeroPrompt(tpl.prompt)}
								className="rounded-full border border-zinc-800 bg-zinc-900/70 px-3 py-1.5 text-xs text-zinc-300 transition hover:border-indigo-500/50 hover:bg-zinc-900 hover:text-green-950"
							>
								{tpl.label}
							</button>
						))}
					</div>
				</section>

				<section aria-labelledby="project-list-title" className="mt-16">
					<div>
						<h2 id="project-list-title" className="text-base font-semibold text-green-950">
							Your projects
						</h2>
					</div>

					{projects.isPending && (
						<p role="status" className="mt-5 text-sm text-zinc-400">
							Loading projects…
						</p>
					)}
					{projects.isError && (
						<div
							role="alert"
							className="mt-5 rounded-xl border border-rose-800 bg-rose-950/60 px-4 py-3 text-sm text-rose-200"
						>
							{projects.error.message}
						</div>
					)}
					{projects.isSuccess && projectList.length === 0 && (
						<div className="mt-5 rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/40 p-8 text-center">
							<p className="text-sm text-zinc-400">
								No projects yet.
							</p>
						</div>
					)}
					{projects.isSuccess && projectList.length > 0 && (
						<ul className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
							{projectList.map((project) => (
								<li
									key={project.id}
									className="flex flex-col justify-between rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5 transition hover:border-zinc-700"
								>
									<div>
										{renamingProjectId === project.id ? (
											<form
												className="flex items-center gap-1.5"
												onSubmit={(event) => {
													event.preventDefault();
													const trimmed = renameDraft.trim();
													if (!trimmed || trimmed === project.name || renameProject.isPending) return;
													renameProject.mutate({ id: project.id, name: trimmed });
												}}
											>
												<input
													type="text"
													aria-label="Project name"
													value={renameDraft}
													maxLength={80}
													autoFocus
													disabled={renameProject.isPending}
													onChange={(e) => setRenameDraft(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Escape") {
															renameProject.reset();
															setRenamingProjectId(null);
														}
													}}
													className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-sm font-medium text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
												/>
												<button
													type="submit"
													aria-label="Save project name"
													title="Save"
													disabled={
														renameProject.isPending ||
														renameDraft.trim() === "" ||
														renameDraft.trim() === project.name
													}
													className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-40"
												>
													<Check size={13} aria-hidden="true" />
												</button>
												<button
													type="button"
													aria-label="Cancel rename"
													title="Cancel"
													disabled={renameProject.isPending}
													onClick={() => {
														renameProject.reset();
														setRenamingProjectId(null);
													}}
													className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-800 text-zinc-300 hover:text-white disabled:opacity-40"
												>
													<X size={13} aria-hidden="true" />
												</button>
											</form>
										) : (
											<div className="flex items-start justify-between gap-2">
												<div className="font-medium text-green-950">{project.name}</div>
												<button
													type="button"
													aria-label={`Rename ${project.name}`}
													title="Rename project"
													onClick={() => {
														renameProject.reset();
														setRenameDraft(project.name);
														setRenamingProjectId(project.id);
													}}
													className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
												>
													<Pencil size={12} aria-hidden="true" />
												</button>
											</div>
										)}
										{renamingProjectId === project.id && renameProject.isError && (
											<p role="alert" className="mt-1 text-xs text-rose-400">
												{renameProject.error.message}
											</p>
										)}
										{project.description && (
											<p className="mt-1.5 line-clamp-2 text-xs leading-5 text-zinc-400">
												{project.description}
											</p>
										)}
									</div>
									<button
										type="button"
										onClick={() => {
											setStudioInitialPrompt(undefined);
											setStudioAutoRun(false);
											setStudioProjectId(project.id);
										}}
										className="mt-5 inline-flex w-fit items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700"
									>
										<Code2 size={13} aria-hidden="true" />
										Open
									</button>
								</li>
							))}
						</ul>
					)}
				</section>
			</main>
		</div>
	);
}

export default App;
