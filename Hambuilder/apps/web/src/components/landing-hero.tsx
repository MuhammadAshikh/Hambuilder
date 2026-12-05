import { Blocks, Layers, Sparkles, Terminal, Zap, type LucideIcon } from "lucide-react";

const FEATURES: { icon: LucideIcon; title: string; body: string }[] = [
	{
		icon: Sparkles,
		title: "Prompt to app code",
		body: "Describe features in plain language and get structured, working code powered by Claude Haiku 5.5.",
	},
	{
		icon: Layers,
		title: "Batch generation",
		body: "Queue up to 10 app prompts at once. Compare variations or ship multiple tools in parallel.",
	},
	{
		icon: Zap,
		title: "Workspace ready",
		body: "Organize projects by client or product, copy outputs in one click, and retry any prompt.",
	},
];

const SAMPLE_PROMPTS = [
	"SaaS analytics dashboard with revenue charts and filters",
	"Habit tracker with streaks and weekly summary",
	"Client booking page with time slots and intake form",
];

export function LandingHero() {
	return (
		<section aria-labelledby="landing-title" className="flex flex-col justify-center">
			<div className="inline-flex w-fit items-center gap-2 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-300">
				<Sparkles size={13} aria-hidden="true" />
				<span>Powered by Claude Haiku 5.5</span>
			</div>

			<h1
				id="landing-title"
				className="mt-5 text-4xl font-semibold tracking-tight text-white sm:text-5xl sm:leading-[1.1]"
			>
				Idea to live app{" "}
				<span className="bg-gradient-to-r from-indigo-400 via-violet-400 to-fuchsia-400 bg-clip-text text-transparent">
					in seconds
				</span>
			</h1>
			<p className="mt-4 max-w-xl text-base leading-7 text-zinc-400">
				Describe what you want to build. Hambuilder generates working code, lets you edit it in a
				built-in IDE, and renders a live interactive preview.
			</p>

			<div className="mt-7 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 shadow-2xl">
				<div className="flex items-center justify-between border-b border-zinc-800 pb-2.5">
					<div className="flex items-center gap-2 text-xs font-medium text-zinc-400">
						<Terminal size={14} className="text-indigo-400" aria-hidden="true" />
						<span>Prompt to Code &amp; Preview</span>
					</div>
					<span className="rounded-md bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
						Live Preview
					</span>
				</div>
				<ul className="mt-3 space-y-2">
					{SAMPLE_PROMPTS.map((prompt, index) => (
						<li
							key={prompt}
							className="flex items-center gap-2.5 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-300"
						>
							<span className="flex size-5 shrink-0 items-center justify-center rounded bg-indigo-500/20 font-mono text-[11px] font-semibold text-indigo-300">
								{index + 1}
							</span>
							<span className="truncate">{prompt}</span>
						</li>
					))}
				</ul>
			</div>

			<dl className="mt-8 grid gap-4 sm:grid-cols-3">
				{FEATURES.map(({ icon: Icon, title, body }) => (
					<div key={title} className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
						<dt className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
							<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400">
								<Icon size={15} aria-hidden="true" />
							</span>
							{title}
						</dt>
						<dd className="mt-2 text-xs leading-5 text-zinc-400">{body}</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

export function LandingHeader() {
	return (
		<header className="border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur">
			<div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5 sm:px-8">
				<a className="flex items-center gap-2.5" href="/" aria-label="Hambuilder home">
					<span className="flex size-8 items-center justify-center rounded-lg bg-indigo-600 text-white">
						<Blocks size={17} aria-hidden="true" />
					</span>
					<span className="text-sm font-semibold tracking-tight text-white">Hambuilder</span>
				</a>
				<div className="flex items-center gap-3 text-xs font-medium text-zinc-400">
					<span className="hidden sm:inline">AI App Builder</span>
					<a
						href="#auth-title"
						className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
					>
						Start building
					</a>
				</div>
			</div>
		</header>
	);
}
