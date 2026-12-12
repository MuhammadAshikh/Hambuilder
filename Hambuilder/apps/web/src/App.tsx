import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Blocks, Code2, LogOut, Plus } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AuthPanel } from "./components/auth-panel";
import { BuilderStudio } from "./components/builder-studio";
import { LandingHeader } from "./components/landing-hero";
import { NewProjectForm } from "./components/new-project-form";
import { Button } from "./components/ui/button";
import { WorkspaceSetup } from "./components/workspace-setup";
import { createProject, getSession, listOrganizations, listProjects, signOut } from "./lib/api";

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
					<span className="text-sm font-semibold tracking-tight text-green-950">Hambuilder</span>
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
	const [creatingProject, setCreatingProject] = useState(false);
	const [heroPrompt, setHeroPrompt] = useState("");
	const [authRequired, setAuthRequired] = useState(false);
	const buildAfterAuth = useRef(false);
	const [studioProjectId, setStudioProjectId] = useState<string | null>(null);
	const [studioInitialPrompt, setStudioInitialPrompt] = useState<string | undefined>(undefined);
	const [studioAutoRun, setStudioAutoRun] = useState(false);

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
			const created = await createProject({
				organizationId,
				name: promptText.slice(0, 60).trim() || "New app",
				description: "Created from Hambuilder prompt studio",
			});
			await queryClient.invalidateQueries({ queryKey: ["projects"] });
			return { projectId: created.id, promptText };
		},
		onSuccess: ({ projectId, promptText }) => {
			setStudioInitialPrompt(promptText);
			setStudioAutoRun(true);
			setStudioProjectId(projectId);
		},
	});

	const logout = useMutation({
		mutationFn: signOut,
		onSettled: () => {
			queryClient.removeQueries({ queryKey: ["organizations"] });
			queryClient.removeQueries({ queryKey: ["projects"] });
			queryClient.setQueryData(["session"], null);
			setCreatingProject(false);
			setStudioProjectId(null);
			buildAfterAuth.current = false;
		},
	});

	useEffect(() => {
		const prompt = heroPrompt.trim();
		if (!buildAfterAuth.current || !organizationId || !prompt) return;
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
							<div className="mt-2 flex justify-end border-t border-zinc-800/80 pt-3">
								<Button type="submit" disabled={heroPrompt.trim() === ""}>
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
			: (projectList[0]?.id ?? studioProjectId);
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
					setStudioAutoRun(false);
					setStudioProjectId(null);
				}}
			/>
		);
	}

	return (
		<div className="min-h-screen bg-white text-green-950">
			<div className="dot-grid pointer-events-none fixed inset-0 -z-10 opacity-70" />

			<header className="relative border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur">
				<div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-5 sm:px-8">
					<div className="flex min-w-0 items-center gap-3">
						<span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white">
							<Blocks size={17} aria-hidden="true" />
						</span>
						<span className="text-sm font-semibold tracking-tight text-green-950">Hambuilder</span>
						<span className="hidden rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-0.5 text-xs text-zinc-400 sm:inline-block">
							{organizations.data[0]?.name}
						</span>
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

			<main className="relative mx-auto max-w-5xl px-5 py-12 sm:px-8 sm:py-16">
				<section aria-labelledby="builder-hero-title" className="mx-auto max-w-3xl text-center">
					<h1
						id="builder-hero-title"
						className="mt-4 text-4xl font-semibold tracking-tight text-green-950 sm:text-5xl"
					>
						What do you want to build?
					</h1>

					<div className="mt-8 rounded-2xl border border-zinc-800 bg-zinc-900/90 p-3 text-left shadow-2xl focus-within:border-indigo-500">
						<textarea
							aria-label="Describe the app you want to build"
							rows={3}
							value={heroPrompt}
							onChange={(e) => setHeroPrompt(e.target.value)}
							placeholder="Describe an app…"
							className="block w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-6 text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
						/>
						<div className="mt-2 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 pt-3">
							<Button
								type="button"
								disabled={quickStartProject.isPending || heroPrompt.trim() === ""}
								onClick={() => quickStartProject.mutate(heroPrompt.trim())}
							>
								{quickStartProject.isPending ? "Starting…" : "Generate"}
								<ArrowRight size={15} aria-hidden="true" />
							</Button>
						</div>
					</div>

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
					<div className="flex items-center justify-between gap-4">
						<div>
							<h2 id="project-list-title" className="text-base font-semibold text-green-950">
								Your projects
							</h2>
						</div>
						<Button
							type="button"
							size="sm"
							aria-expanded={creatingProject}
							onClick={() => setCreatingProject((open) => !open)}
						>
							<Plus size={15} aria-hidden="true" />
							New project
						</Button>
					</div>

					{creatingProject && (
						<div className="mt-5">
							<NewProjectForm
								organizationId={organizationId}
								onDone={() => setCreatingProject(false)}
							/>
						</div>
					)}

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
										<div className="font-medium text-green-950">{project.name}</div>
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
