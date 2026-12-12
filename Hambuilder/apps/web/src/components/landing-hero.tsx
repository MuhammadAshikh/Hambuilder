import { Blocks, Code2, Eye, Rocket, Sparkles, type LucideIcon } from "lucide-react";

const TILES: { icon: LucideIcon; label: string; className: string }[] = [
	{ icon: Sparkles, label: "Prompt", className: "left-0 top-2 drift" },
	{ icon: Code2, label: "Code", className: "right-2 top-0 drift [animation-delay:-2s]" },
	{ icon: Eye, label: "Preview", className: "left-10 bottom-0 drift [animation-delay:-4s]" },
	{ icon: Rocket, label: "Deploy", className: "right-0 bottom-6 drift [animation-delay:-1s]" },
];

export function LandingHeader({
	onSignIn,
	showSignIn,
}: {
	onSignIn: () => void;
	showSignIn: boolean;
}) {
	return (
		<header className="sticky top-0 z-10 border-b border-green-100 bg-white/90 backdrop-blur">
			<div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5 sm:px-8">
				<a className="flex items-center gap-2.5" href="/" aria-label="Hambuilder home">
					<span className="brand-mark flex size-8 items-center justify-center rounded-lg text-white">
						<Blocks size={17} aria-hidden="true" />
					</span>
					<span className="text-sm font-semibold tracking-tight text-green-950">Hambuilder</span>
				</a>
				{showSignIn && (
					<button
					type="button"
					onClick={onSignIn}
					className="rounded-lg bg-green-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-green-700"
					>
					Sign in
					</button>
				)}
			</div>
		</header>
	);
}

// Decorative visual shown beside the prompt on the landing page.
export function LandingVisual() {
	return (
		<div className="relative mx-auto hidden h-56 w-full max-w-sm lg:block" aria-hidden="true">
			<div className="glow absolute inset-0 -z-10 rounded-full" />
			{TILES.map(({ icon: Icon, label, className }) => (
				<div
					key={label}
					className={`absolute flex w-36 items-center gap-2.5 rounded-2xl border border-green-200 bg-white px-3.5 py-3 shadow-[0_12px_32px_-16px_rgba(0,122,61,0.45)] ${className}`}
				>
					<span className="flex size-8 items-center justify-center rounded-lg bg-green-600 text-white">
						<Icon size={15} />
					</span>
					<span className="text-sm font-semibold text-green-950">{label}</span>
				</div>
			))}
		</div>
	);
}

export const SAMPLE_PROMPTS = [
	"Habit tracker",
	"Booking page",
	"Expense tracker",
	"SaaS pricing",
];
