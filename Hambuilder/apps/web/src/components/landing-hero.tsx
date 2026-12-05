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
			<div className="inline-flex w-fit items-center gap-2 rounded-full border border-indigo-200 bg-indigo-50/80 px-3 py-1 text-xs font-medium text-indigo-700">
				<Sparkles size={13} aria-hidden="true" />
				<span>Powered by Claude Haiku 5.5</span>
			</div>

			<h1
				id="landing-title"
				className="mt-5 text-4xl font-semibold tracking-tight text-slate-950 sm:text-5xl sm:leading-[1.12]"
			>
				Build full apps from{" "}
				<span className="bg-gradient-to-r from-indigo-600 to-violet-600 bg-clip-text text-transparent">
					plain-English prompts
				</span>
			</h1>
			<p className="mt-4 max-w-xl text-base leading-7 text-slate-600">
				Hambuilder is an AI app builder workspace. Describe what you want to create, generate
				multiple apps in a single batch, and iterate fast.
			</p>

			<div className="mt-7 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-sm">
				<div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
					<div className="flex items-center gap-2 text-xs font-medium text-slate-500">
						<Terminal size={14} className="text-indigo-600" aria-hidden="true" />
						<span>Prompt studio preview</span>
					</div>
					<span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
						Batch ready
					</span>
				</div>
				<ul className="mt-3 space-y-2">
					{SAMPLE_PROMPTS.map((prompt, index) => (
						<li
							key={prompt}
							className="flex items-center gap-2.5 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700"
						>
							<span className="flex size-5 shrink-0 items-center justify-center rounded bg-indigo-100 font-mono text-[11px] font-semibold text-indigo-700">
								{index + 1}
							</span>
							<span className="truncate">{prompt}</span>
						</li>
					))}
				</ul>
			</div>

			<dl className="mt-8 grid gap-4 sm:grid-cols-3">
				{FEATURES.map(({ icon: Icon, title, body }) => (
					<div key={title} className="rounded-xl border border-slate-200/80 bg-white/80 p-4">
						<dt className="flex items-center gap-2 text-sm font-semibold text-slate-900">
							<span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
								<Icon size={15} aria-hidden="true" />
							</span>
							{title}
						</dt>
						<dd className="mt-2 text-xs leading-5 text-slate-500">{body}</dd>
					</div>
				))}
			</dl>
		</section>
	);
}

export function LandingHeader() {
	return (
		<header className="border-b border-slate-200/80 bg-white/80 backdrop-blur">
			<div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5 sm:px-8">
				<a className="flex items-center gap-2.5" href="/" aria-label="Hambuilder home">
					<span className="flex size-8 items-center justify-center rounded-lg bg-indigo-600 text-white">
						<Blocks size={17} aria-hidden="true" />
					</span>
					<span className="text-sm font-semibold tracking-tight text-slate-950">Hambuilder</span>
				</a>
				<div className="flex items-center gap-3 text-xs font-medium text-slate-500">
					<span className="hidden sm:inline">AI App Builder</span>
					<a
						href="#auth-title"
						className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
					>
						Get started
					</a>
				</div>
			</div>
		</header>
	);
}
