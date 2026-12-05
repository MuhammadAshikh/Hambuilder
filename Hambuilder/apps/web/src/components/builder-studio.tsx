import Editor from "@monaco-editor/react";
import { useMutation } from "@tanstack/react-query";
import {
	ArrowLeft,
	Check,
	Code2,
	Columns2,
	Copy,
	Eye,
	Monitor,
	RefreshCw,
	RotateCcw,
	Send,
	Smartphone,
	Sparkles,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
	MAX_AI_BATCH_PROMPTS,
	type ProjectAiBatchItem,
	type ProjectResponse,
} from "@hambuilder/shared-types";
import { runAiBatch } from "../lib/api";
import { extractCodeAndPreview, toPreviewHtml, type ExtractedCode } from "../lib/preview";

type StudioItem = {
	prompt: string;
	item: ProjectAiBatchItem;
	editedCode?: string;
};

type ViewMode = "split" | "preview" | "code";
type DeviceMode = "desktop" | "mobile";

const STARTER_PROMPTS = [
	"Build a modern SaaS pricing page in a single HTML file with Tailwind CDN and monthly/yearly toggle",
	"Build a Pomodoro focus timer app in a single HTML file with start, pause, reset, and session counter",
	"Build a personal expense tracker in a single HTML file with category breakdown and add-expense form",
];

function parsePrompts(input: string) {
	return input
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

export function BuilderStudio({
	projects,
	projectId,
	initialPrompt,
	autoRun = false,
	onSelectProject,
	onBack,
}: {
	projects: ProjectResponse[];
	projectId: string;
	initialPrompt?: string;
	autoRun?: boolean;
	onSelectProject: (id: string) => void;
	onBack: () => void;
}) {
	const [input, setInput] = useState(initialPrompt ?? "");
	const [items, setItems] = useState<StudioItem[]>([]);
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [viewMode, setViewMode] = useState<ViewMode>("split");
	const [deviceMode, setDeviceMode] = useState<DeviceMode>("desktop");
	const [previewKey, setPreviewKey] = useState(0);
	const [copied, setCopied] = useState(false);

	const prompts = parsePrompts(input);
	const tooMany = prompts.length > MAX_AI_BATCH_PROMPTS;
	const canRun = Boolean(projectId) && prompts.length > 0 && !tooMany;

	const generate = useMutation({
		mutationFn: async (batchPrompts: string[]) => ({
			results: await runAiBatch(projectId, batchPrompts),
			batchPrompts,
		}),
		onSuccess: ({ results, batchPrompts }) => {
			setItems(results.map((item) => ({ item, prompt: batchPrompts[item.index] ?? "" })));
			const firstSuccess = results.findIndex((r) => r.status === "succeeded");
			setSelectedIndex(firstSuccess >= 0 ? firstSuccess : 0);
			setPreviewKey((k) => k + 1);
		},
	});

	const retry = useMutation({
		mutationFn: async ({ position, prompt }: { position: number; prompt: string }) => {
			const [item] = await runAiBatch(projectId, [prompt]);
			return { position, item };
		},
		onSuccess: ({ position, item }) => {
			setItems((current) =>
				current.map((entry, idx) =>
					idx === position ? { ...entry, item: { ...item, index: position }, editedCode: undefined } : entry,
				),
			);
			setSelectedIndex(position);
			setPreviewKey((k) => k + 1);
		},
	});

	function run() {
		if (canRun && !generate.isPending) {
			generate.mutate(prompts);
		}
	}

	const autoRanRef = useRef(false);
	useEffect(() => {
		if (autoRun && !autoRanRef.current && projectId && initialPrompt) {
			const initialPrompts = parsePrompts(initialPrompt);
			if (initialPrompts.length > 0 && initialPrompts.length <= MAX_AI_BATCH_PROMPTS) {
				autoRanRef.current = true;
				generate.mutate(initialPrompts);
			}
		}
	}, [autoRun, initialPrompt, projectId, generate]);

	function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
			event.preventDefault();
			run();
		}
	}

	const activeEntry = items[selectedIndex];
	const extracted: ExtractedCode | null =
		activeEntry && activeEntry.item.status === "succeeded"
			? extractCodeAndPreview(activeEntry.item.text)
			: null;

	const currentCode =
		activeEntry?.editedCode !== undefined ? activeEntry.editedCode : (extracted?.code ?? "");
	const currentLanguage = extracted?.language ?? "html";
	const previewHtml =
		activeEntry?.editedCode !== undefined
			? toPreviewHtml(activeEntry.editedCode)
			: (extracted?.previewHtml ?? null);

	async function copyActiveCode() {
		if (!currentCode) return;
		await navigator.clipboard.writeText(currentCode);
		setCopied(true);
		window.setTimeout(() => setCopied(false), 1800);
	}

	return (
		<div className="flex h-screen flex-col bg-zinc-950 text-zinc-100">
			<header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-950 px-4">
				<div className="flex min-w-0 items-center gap-3">
					<button
						type="button"
						onClick={onBack}
						className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white"
					>
						<ArrowLeft size={14} aria-hidden="true" />
						<span className="hidden sm:inline">Projects</span>
					</button>

					<select
						aria-label="Active project"
						value={projectId}
						onChange={(e) => onSelectProject(e.target.value)}
						className="max-w-[180px] truncate rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 sm:max-w-xs"
					>
						{projects.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
							</option>
						))}
					</select>

					<span className="hidden items-center gap-1.5 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-0.5 text-[11px] font-medium text-indigo-300 md:inline-flex">
						<Sparkles size={11} aria-hidden="true" />
						Claude Haiku 5.5
					</span>
				</div>

				<div className="flex items-center gap-2">
					<div
						role="group"
						aria-label="Workspace view mode"
						className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs"
					>
						{(
							[
								{ id: "split", label: "Split", icon: Columns2 },
								{ id: "preview", label: "Preview", icon: Eye },
								{ id: "code", label: "Code", icon: Code2 },
							] as const
						).map(({ id, label, icon: Icon }) => (
							<button
								key={id}
								type="button"
								onClick={() => setViewMode(id)}
								className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
									viewMode === id
										? "bg-indigo-600 text-white"
										: "text-zinc-400 hover:text-zinc-200"
								}`}
							>
								<Icon size={13} aria-hidden="true" />
								<span className="hidden sm:inline">{label}</span>
							</button>
						))}
					</div>

					{viewMode !== "code" && (
						<div
							role="group"
							aria-label="Preview device size"
							className="hidden items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 sm:flex"
						>
							<button
								type="button"
								aria-label="Desktop preview"
								onClick={() => setDeviceMode("desktop")}
								className={`rounded-md p-1.5 ${
									deviceMode === "desktop" ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
								}`}
							>
								<Monitor size={13} aria-hidden="true" />
							</button>
							<button
								type="button"
								aria-label="Mobile preview"
								onClick={() => setDeviceMode("mobile")}
								className={`rounded-md p-1.5 ${
									deviceMode === "mobile" ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
								}`}
							>
								<Smartphone size={13} aria-hidden="true" />
							</button>
						</div>
					)}

					<button
						type="button"
						disabled={!currentCode}
						onClick={copyActiveCode}
						className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white disabled:opacity-40"
					>
						{copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
						<span className="hidden sm:inline">{copied ? "Copied" : "Copy"}</span>
					</button>
				</div>
			</header>

			<div className="flex min-h-0 flex-1 flex-col lg:flex-row">
				<aside className="flex w-full shrink-0 flex-col border-b border-zinc-800 bg-zinc-950 lg:w-[360px] lg:border-b-0 lg:border-r xl:w-[400px]">
					<div className="min-h-0 flex-1 overflow-y-auto p-4">
						{items.length === 0 ? (
							<div className="space-y-4">
								<div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
									<div className="text-sm font-medium text-zinc-100">Prompt studio</div>
									<p className="mt-1 text-xs leading-5 text-zinc-400">
										Describe one or more apps below (one per line). Ask for a single HTML file for
										instant live preview.
									</p>
								</div>

								<div>
									<div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
										Starter prompts
									</div>
									<div className="space-y-2">
										{STARTER_PROMPTS.map((starter) => (
											<button
												key={starter}
												type="button"
												onClick={() =>
													setInput((cur) => (cur.trim() ? `${cur.trimEnd()}\n${starter}` : starter))
												}
												className="block w-full rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 text-left text-xs leading-5 text-zinc-300 transition hover:border-indigo-500/50 hover:bg-zinc-900 hover:text-white"
											>
												{starter}
											</button>
										))}
									</div>
								</div>
							</div>
						) : (
							<div className="space-y-2.5">
								<div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
									Generated apps ({items.length})
								</div>
								{items.map((entry, idx) => {
									const isSelected = idx === selectedIndex;
									const failed = entry.item.status === "failed";
									return (
										<div
											key={`${idx}-${entry.prompt}`}
											className={`rounded-xl border p-3 transition ${
												isSelected
													? "border-indigo-500 bg-indigo-950/30"
													: "border-zinc-800 bg-zinc-900/60 hover:border-zinc-700"
											}`}
										>
											<button
												type="button"
												onClick={() => setSelectedIndex(idx)}
												className="w-full text-left"
											>
												<div className="flex items-center justify-between gap-2">
													<span className="text-xs font-semibold text-zinc-200">
														App #{idx + 1}
													</span>
													<span
														className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
															failed
																? "bg-rose-500/15 text-rose-300"
																: "bg-emerald-500/15 text-emerald-300"
														}`}
													>
														{failed ? "Failed" : "Ready"}
													</span>
												</div>
												<p className="mt-1 line-clamp-2 text-xs text-zinc-400">{entry.prompt}</p>
											</button>

											{failed && entry.item.status === "failed" && (
												<div className="mt-2.5 flex items-center justify-between gap-2 border-t border-zinc-800 pt-2">
													<span className="truncate text-[11px] text-rose-300">
														{entry.item.error}
													</span>
													<button
														type="button"
														disabled={retry.isPending}
														onClick={() => retry.mutate({ position: idx, prompt: entry.prompt })}
														className="inline-flex shrink-0 items-center gap-1 rounded-md bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700"
													>
														<RotateCcw size={11} aria-hidden="true" />
														Retry
													</button>
												</div>
											)}
										</div>
									);
								})}
							</div>
						)}

						{generate.isError && (
							<div role="alert" className="mt-3 rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
								{generate.error.message}
							</div>
						)}
					</div>

					<div className="border-t border-zinc-800 bg-zinc-950 p-3">
						<div className="rounded-xl border border-zinc-800 bg-zinc-900 p-2.5 focus-within:border-indigo-500">
							<textarea
								aria-label="App prompts"
								value={input}
								onChange={(e) => setInput(e.target.value)}
								onKeyDown={handleKeyDown}
								rows={3}
								placeholder="Describe an app to build (one per line for batch)…"
								className="block w-full resize-none bg-transparent text-xs leading-5 text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
							/>
							<div className="mt-2 flex items-center justify-between gap-2 border-t border-zinc-800/80 pt-2">
								<span className={`text-[11px] ${tooMany ? "text-rose-400" : "text-zinc-500"}`}>
									{prompts.length}/{MAX_AI_BATCH_PROMPTS} · Ctrl+Enter
								</span>
								<button
									type="button"
									disabled={!canRun || generate.isPending}
									onClick={run}
									className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
								>
									<Send size={12} aria-hidden="true" />
									{generate.isPending ? "Building…" : "Generate"}
								</button>
							</div>
						</div>
					</div>
				</aside>

				<main className="flex min-h-0 flex-1 bg-zinc-900/40">
					{generate.isPending ? (
						<div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
							<div className="flex size-12 items-center justify-center rounded-2xl border border-indigo-500/30 bg-indigo-500/10 text-indigo-400">
								<Sparkles size={22} className="animate-pulse" aria-hidden="true" />
							</div>
							<h2 className="mt-4 text-base font-semibold text-zinc-100">
								Building your app…
							</h2>
							<p className="mt-1.5 max-w-sm text-xs leading-5 text-zinc-400">
								Generating code with Claude Haiku 5.5. Your code and live preview will appear here
								shortly.
							</p>
						</div>
					) : !activeEntry ? (
						<div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
							<div className="flex size-12 items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900 text-indigo-400">
								<Code2 size={22} aria-hidden="true" />
							</div>
							<h2 className="mt-4 text-base font-semibold text-zinc-100">
								Code &amp; live preview
							</h2>
							<p className="mt-1.5 max-w-sm text-xs leading-5 text-zinc-400">
								Enter a prompt on the left and click Generate. Your generated code and interactive
								preview will appear here.
							</p>
						</div>
					) : activeEntry.item.status === "failed" ? (
						<div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
							<p className="text-sm font-medium text-rose-300">This prompt failed to generate</p>
							<p className="mt-1 max-w-md text-xs text-zinc-400">{activeEntry.item.error}</p>
						</div>
					) : (
						<div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-zinc-800 lg:grid-cols-2 lg:divide-x lg:divide-y-0">
							{(viewMode === "split" || viewMode === "code") && (
								<div className={`flex min-h-0 flex-col ${viewMode === "code" ? "lg:col-span-2" : ""}`}>
									<div className="flex h-9 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900 px-3 text-[11px] font-medium text-zinc-400">
										<span>Code ({currentLanguage})</span>
										<span className="text-zinc-500">Editable</span>
									</div>
									<div className="min-h-0 flex-1">
										<Editor
											height="100%"
											language={currentLanguage}
											theme="vs-dark"
											value={currentCode}
											onChange={(val) => {
												const next = val ?? "";
												setItems((cur) =>
													cur.map((entry, idx) =>
														idx === selectedIndex ? { ...entry, editedCode: next } : entry,
													),
												);
											}}
											options={{
												minimap: { enabled: false },
												fontSize: 13,
												wordWrap: "on",
												scrollBeyondLastLine: false,
												padding: { top: 12 },
											}}
										/>
									</div>
								</div>
							)}

							{(viewMode === "split" || viewMode === "preview") && (
								<div
									className={`flex min-h-0 flex-col bg-zinc-950 ${
										viewMode === "preview" ? "lg:col-span-2" : ""
									}`}
								>
									<div className="flex h-9 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900 px-3 text-[11px] font-medium text-zinc-400">
										<span>Live preview</span>
										<button
											type="button"
											onClick={() => setPreviewKey((k) => k + 1)}
											className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-200"
										>
											<RefreshCw size={11} aria-hidden="true" />
											Reload
										</button>
									</div>
									<div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
										{previewHtml ? (
											<iframe
												key={`${selectedIndex}-${previewKey}`}
												title="Generated app preview"
												sandbox="allow-scripts"
												srcDoc={previewHtml}
												className={`h-full rounded-lg border border-zinc-800 bg-white shadow-xl transition-all ${
													deviceMode === "mobile" ? "w-[375px]" : "w-full"
												}`}
											/>
										) : (
											<div className="max-w-sm text-center">
												<p className="text-xs font-medium text-zinc-300">
													No standalone HTML preview detected
												</p>
												<p className="mt-1 text-xs leading-5 text-zinc-500">
													Ask for a &ldquo;single HTML file&rdquo; to render an interactive preview,
													or inspect the full output in the Code pane.
												</p>
											</div>
										)}
									</div>
								</div>
							)}
						</div>
					)}
				</main>
			</div>
		</div>
	);
}
