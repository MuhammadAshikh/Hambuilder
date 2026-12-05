import { Blocks, FolderKanban, ListChecks, Sparkles, type LucideIcon } from "lucide-react";

const STEPS: { icon: LucideIcon; title: string; body: string }[] = [
	{
		icon: FolderKanban,
		title: "Create a project",
		body: "Group the apps you are building for a client, a product, or an experiment.",
	},
	{
		icon: Sparkles,
		title: "Describe each app",
		body: "Write one prompt per line. Each line becomes its own complete app.",
	},
	{
		icon: ListChecks,
		title: "Review and reuse",
		body: "Copy, retry, or regenerate any result. Compare outputs side by side.",
	},
];

export function LandingHero() {
	return (
		<section aria-labelledby="landing-title" className="flex flex-col justify-center">
			<div className="flex items-center gap-3">
				<span className="flex size-10 items-center justify-center rounded-xl bg-indigo-600 text-white">
					<Blocks size={20} aria-hidden="true" />
				</span>
				<span className="text-sm font-semibold tracking-tight text-slate-950">Hambuilder</span>
			</div>

			<h1 id="landing-title" className="mt-8 text-4xl font-semibold tracking-tight text-slate-950 sm:text-5xl">
				Describe an app. Get working code in batches.
			</h1>
			<p className="mt-4 max-w-xl text-base leading-7 text-slate-600">
				Hambuilder turns plain-language prompts into full app code with Claude. Build many apps at once
				inside a shared workspace, then copy, retry, and reuse what you like.
			</p>

			<ol className="mt-8 space-y-4">
				{STEPS.map(({ icon: Icon, title, body }, index) => (
					<li key={title} className="flex gap-4">
						<span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-700">
							<Icon size={18} aria-hidden="true" />
						</span>
						<div>
							<div className="text-sm font-semibold text-slate-900">
								<span className="mr-1.5 text-indigo-600">{index + 1}.</span>
								{title}
							</div>
							<p className="mt-0.5 text-sm leading-6 text-slate-500">{body}</p>
						</div>
					</li>
				))}
			</ol>

			<figure className="mt-8 rounded-xl border border-slate-200 bg-white p-4">
				<figcaption className="text-xs font-semibold uppercase tracking-wide text-slate-400">
					Example prompt
				</figcaption>
				<p className="mt-2 font-mono text-sm leading-6 text-slate-800">
					Build a habit tracker with daily check-ins, streak counts, and a weekly summary chart.
				</p>
			</figure>
		</section>
	);
}
