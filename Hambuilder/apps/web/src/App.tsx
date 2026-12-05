import { useQuery } from "@tanstack/react-query";
import {
	Activity,
	ArrowUpRight,
	Blocks,
	CircleHelp,
	Code2,
	Cpu,
	FolderKanban,
	Plus,
	Settings2,
} from "lucide-react";
import { healthResponseSchema } from "@hambuilder/shared-types";
import { Button } from "./components/ui/button";
import { GitHubAccount } from "./components/github-account";

async function getApiHealth() {
	const response = await fetch("/api/health");
	if (!response.ok) {
		throw new Error(`API returned HTTP ${response.status}.`);
	}

	return healthResponseSchema.parse(await response.json());
}

function App() {
	const health = useQuery({
		queryKey: ["api-health"],
		queryFn: getApiHealth,
		refetchInterval: 30_000,
	});

	return (
		<div className="min-h-screen bg-[#f7f8fa] text-slate-950">
			<aside className="fixed inset-y-0 left-0 hidden w-64 border-r border-slate-200 bg-white px-4 py-5 lg:flex lg:flex-col">
				<a className="flex items-center gap-3 px-2" href="/" aria-label="Hambuilder home">
					<span className="flex size-9 items-center justify-center rounded-xl bg-indigo-600 text-white">
						<Blocks size={19} aria-hidden="true" />
					</span>
					<span className="text-sm font-semibold tracking-tight">Hambuilder</span>
					<span className="ml-auto rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-indigo-700">
						Preview
					</span>
				</a>

				<div className="mt-10 px-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-400">
					Workspace
				</div>
				<nav aria-label="Workspace navigation" className="mt-3 space-y-1">
					<a
						href="/"
						aria-current="page"
						className="flex items-center gap-3 rounded-lg bg-indigo-50 px-3 py-2.5 text-sm font-medium text-indigo-700"
					>
						<FolderKanban size={17} aria-hidden="true" />
						Projects
					</a>
					<button
						type="button"
						disabled
						title="Usage becomes available when billing is implemented."
						className="flex w-full cursor-not-allowed items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm text-slate-400"
					>
						<Activity size={17} aria-hidden="true" />
						Usage
					</button>
				</nav>

				<div className="mt-auto border-t border-slate-100 pt-4">
					<button
						type="button"
						disabled
						title="Settings are not implemented yet."
						className="flex w-full cursor-not-allowed items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm text-slate-400"
					>
						<Settings2 size={17} aria-hidden="true" />
						Settings
					</button>
					<a
						href="https://developers.cloudflare.com/workers/"
						target="_blank"
						rel="noreferrer"
						className="mt-1 flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-slate-500 hover:bg-slate-50 hover:text-slate-900"
					>
						<CircleHelp size={17} aria-hidden="true" />
						Cloudflare docs
						<ArrowUpRight className="ml-auto" size={14} aria-hidden="true" />
					</a>
				</div>
			</aside>

			<div className="lg:pl-64">
				<header className="flex h-16 items-center justify-between border-b border-slate-200 bg-white px-5 sm:px-8">
					<div className="flex items-center gap-2 text-sm text-slate-500">
						<span className="lg:hidden font-semibold text-slate-900">Hambuilder</span>
						<span aria-hidden="true" className="hidden text-slate-300 lg:inline">/</span>
						<span>Projects</span>
					</div>
					<div
						role="status"
						aria-live="polite"
						className="flex items-center gap-2 rounded-full border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600"
					>
						<span
							className={`size-2 rounded-full ${
								health.isSuccess
									? "bg-emerald-500"
									: health.isError
										? "bg-rose-500"
										: "animate-pulse bg-amber-400"
							}`}
						/>
						{health.isSuccess
							? "API connected"
							: health.isError
								? "API unavailable"
								: "Checking API"}
					</div>
				</header>

				<main className="mx-auto max-w-6xl px-5 py-10 sm:px-8 sm:py-14">
					<div className="flex flex-col justify-between gap-6 sm:flex-row sm:items-end">
						<div>
							<div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.16em] text-indigo-600">
								<Code2 size={14} aria-hidden="true" />
								Application studio
							</div>
							<h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
								Your projects
							</h1>
							<p className="mt-2 max-w-xl text-sm leading-6 text-slate-500 sm:text-base">
								Create, inspect, and ship applications from one secure workspace.
							</p>
						</div>
						<Button disabled title="Project creation is not available in the dashboard yet.">
							<Plus size={16} aria-hidden="true" />
							New project
						</Button>
					</div>

					{health.isError && (
						<div
							role="alert"
							className="mt-8 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
						>
							Could not reach the API: {health.error.message} Start the API development
							server to check connectivity.
						</div>
					)}

					<GitHubAccount />

					<section
						aria-labelledby="empty-projects-title"
						className="mt-10 flex min-h-[360px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center"
					>
						<div className="flex size-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
							<FolderKanban size={22} aria-hidden="true" />
						</div>
						<h2 id="empty-projects-title" className="mt-5 text-lg font-semibold">
							Project dashboard is not connected
						</h2>
						<p className="mt-2 max-w-md text-sm leading-6 text-slate-500">
							Sign in and connect GitHub above. Project management is not yet available
							in this interface; no project list or generated results are shown here.
						</p>
						<div className="mt-7 flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
							<Cpu size={14} aria-hidden="true" />
							AI generation is not connected yet.
						</div>
					</section>

					<footer className="mt-8 flex flex-col gap-2 border-t border-slate-200 pt-5 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between">
						<span>Core workspace foundation</span>
						<span>
							{health.data
								? `Last API check ${new Date(health.data.timestamp).toLocaleTimeString()}`
								: "API status is checked automatically"}
						</span>
					</footer>
				</main>
			</div>
		</div>
	);
}

export default App;
