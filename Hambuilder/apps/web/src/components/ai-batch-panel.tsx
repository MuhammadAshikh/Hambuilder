import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Sparkles } from "lucide-react";
import { useState, type FormEvent, type KeyboardEvent } from "react";
import {
	MAX_AI_BATCH_PROMPTS,
	type ProjectAiBatchItem,
	type ProjectResponse,
} from "@hambuilder/shared-types";
import { createProject, runAiBatch } from "../lib/api";
import { Button } from "./ui/button";

type BatchResult = { prompt: string; item: ProjectAiBatchItem };
type BatchState = { projectId: string; results: BatchResult[] };

function parsePrompts(input: string) {
	return input
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

function ResultItem({
	result,
	onCopy,
	onRetry,
	retrying,
	copied,
}: {
	result: BatchResult;
	onCopy: () => void;
	onRetry: () => void;
	retrying: boolean;
	copied: boolean;
}) {
	const { item, prompt } = result;
	const label = `Prompt ${item.index + 1}`;

	if (item.status === "failed") {
		return (
			<li className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
				<div className="flex items-start justify-between gap-3">
					<p>
						<span className="font-medium">{label} failed:</span> {item.error}
					</p>
					<Button type="button" variant="outline" size="sm" disabled={retrying} onClick={onRetry}>
						{retrying ? "Retrying…" : "Retry"}
					</Button>
				</div>
			</li>
		);
	}

	return (
		<li className="rounded-lg border border-slate-200 bg-white px-3 py-2">
			<div className="flex items-center justify-between gap-3">
				<div className="min-w-0">
					<div className="text-xs font-semibold uppercase tracking-wide text-slate-400">
						{label} · {item.finishReason}
					</div>
					<div className="truncate text-xs text-slate-500" title={prompt}>
						{prompt}
					</div>
				</div>
				<Button type="button" variant="outline" size="sm" onClick={onCopy}>
					{copied ? "Copied" : "Copy"}
				</Button>
			</div>
			<pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs leading-5 text-slate-800">
				{item.text}
			</pre>
		</li>
	);
}

const EXAMPLE_PROMPTS = [
	"Build a todo app with categories, due dates, and drag-to-reorder",
	"Build an expense tracker with monthly charts and CSV export",
	"Build a booking page for a barber shop with service list and time slots",
];

export function AiBatchPanel({
	organizationId,
	projects,
	activeProjectId,
	onSelectProject,
}: {
	organizationId: string;
	projects: ProjectResponse[];
	activeProjectId: string;
	onSelectProject: (projectId: string) => void;
}) {
	const queryClient = useQueryClient();
	const [quickProjectName, setQuickProjectName] = useState("");
	const [input, setInput] = useState("");
	const [state, setState] = useState<BatchState | null>(null);
	const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

	const quickCreate = useMutation({
		mutationFn: () =>
			createProject({
				organizationId,
				name: quickProjectName.trim(),
			}),
		onSuccess: async (created) => {
			setQuickProjectName("");
			onSelectProject(created.id);
			await queryClient.invalidateQueries({ queryKey: ["projects"] });
		},
	});

	function handleQuickCreate(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (quickProjectName.trim()) {
			quickCreate.mutate();
		}
	}

	const prompts = parsePrompts(input);
	const tooMany = prompts.length > MAX_AI_BATCH_PROMPTS;
	const selectedProjectId = projects.some((project) => project.id === activeProjectId)
		? activeProjectId
		: (projects[0]?.id ?? "");
	const selectedProject = projects.find((project) => project.id === selectedProjectId);

	function addExample(example: string) {
		setInput((current) => (current.trim() ? `${current.trimEnd()}\n${example}` : example));
	}
	const canRun = Boolean(selectedProjectId) && prompts.length > 0 && !tooMany;

	const batch = useMutation({
		mutationFn: async (items: string[]) => ({
			results: await runAiBatch(selectedProjectId, items),
			items,
		}),
		onSuccess: ({ results, items }) => {
			setState({
				projectId: selectedProjectId,
				results: results.map((item) => ({ item, prompt: items[item.index] ?? "" })),
			});
		},
	});

	const retry = useMutation({
		mutationFn: async ({ position, prompt }: { position: number; prompt: string }) => {
			const [item] = await runAiBatch(state?.projectId ?? selectedProjectId, [prompt]);
			return { position, item };
		},
		onSuccess: ({ position, item }) => {
			setState((current) => {
				if (!current) return current;
				const results = current.results.map((result, index) =>
					index === position ? { ...result, item: { ...item, index: position } } : result,
				);
				return { ...current, results };
			});
		},
	});

	function run() {
		if (canRun && !batch.isPending) {
			batch.mutate(prompts);
		}
	}

	function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
			event.preventDefault();
			run();
		}
	}

	async function copyResult(index: number, text: string) {
		await navigator.clipboard.writeText(text);
		setCopiedIndex(index);
		window.setTimeout(() => setCopiedIndex((current) => (current === index ? null : current)), 2000);
	}

	const successfulTexts =
		state?.results.flatMap((result) => (result.item.status === "succeeded" ? [result.item.text] : [])) ?? [];

	return (
		<section
			id="build-apps"
			aria-labelledby="ai-batch-title"
			className="scroll-mt-6 rounded-2xl border border-slate-200/90 bg-white p-6 shadow-sm sm:p-7"
		>
			<div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
				<div>
					<div className="flex items-center gap-2">
						<span className="flex size-7 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
							<Sparkles size={15} aria-hidden="true" />
						</span>
						<h2 id="ai-batch-title" className="text-lg font-semibold text-slate-950">
							App prompt studio
						</h2>
					</div>
					<p className="mt-1 text-sm text-slate-500">
						Describe each app on its own line (up to {MAX_AI_BATCH_PROMPTS}). Every line generates a
						separate, complete app.
					</p>
				</div>
				{selectedProject && (
					<div className="inline-flex w-fit items-center gap-1.5 rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-700">
						<span>Project:</span>
						<span className="font-semibold">{selectedProject.name}</span>
					</div>
				)}
			</div>

			{projects.length === 0 ? (
				<div className="mt-6 rounded-xl border border-indigo-100 bg-gradient-to-br from-indigo-50/60 to-slate-50 p-5 sm:p-6">
					<h3 className="text-sm font-semibold text-slate-900">Create your first project to start building</h3>
					<p className="mt-1 text-xs leading-5 text-slate-600">
						Name a project for your apps (for example, &ldquo;Client Tools&rdquo; or &ldquo;SaaS Ideas&rdquo;),
						then enter prompts to generate code.
					</p>
					<form className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center" onSubmit={handleQuickCreate}>
						<input
							required
							maxLength={80}
							aria-label="Project name"
							value={quickProjectName}
							onChange={(event) => setQuickProjectName(event.target.value)}
							placeholder="My first AI app project"
							className="block w-full flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
						/>
						<Button type="submit" disabled={quickCreate.isPending || quickProjectName.trim() === ""}>
							<Plus size={15} aria-hidden="true" />
							{quickCreate.isPending ? "Creating…" : "Create project"}
						</Button>
					</form>
					{quickCreate.isError && (
						<div role="alert" className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-800">
							{quickCreate.error.message}
						</div>
					)}
				</div>
			) : (
				<div className="mt-5 space-y-4">
					<label className="block text-sm font-medium text-slate-700">
						Project
						<select
							value={selectedProjectId}
							onChange={(event) => onSelectProject(event.target.value)}
							className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
						>
							{projects.map((item) => (
								<option key={item.id} value={item.id}>
									{item.name}
								</option>
							))}
						</select>
					</label>

					<div>
						<div className="text-sm font-medium text-slate-700">Start from an example</div>
						<div className="mt-2 flex flex-wrap gap-2">
							{EXAMPLE_PROMPTS.map((example) => (
								<button
									key={example}
									type="button"
									onClick={() => addExample(example)}
									className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
								>
									{example}
								</button>
							))}
						</div>
					</div>

					<label className="block text-sm font-medium text-slate-700">
						Your app prompts
						<textarea
							value={input}
							onChange={(event) => setInput(event.target.value)}
							onKeyDown={handleKeyDown}
							rows={5}
							placeholder={"Describe an app, one per line\nBuild a recipe manager with shopping lists"}
							aria-describedby="batch-hint"
							className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
						/>
					</label>

					<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
						<span id="batch-hint" className={`text-xs ${tooMany ? "text-rose-600" : "text-slate-500"}`}>
							{prompts.length} / {MAX_AI_BATCH_PROMPTS} apps
							{tooMany ? " — too many" : ""} · Ctrl+Enter to generate
						</span>
						<Button type="button" disabled={!canRun || batch.isPending} onClick={run}>
							{batch.isPending
								? `Generating ${prompts.length} app${prompts.length === 1 ? "" : "s"}…`
								: `Generate ${prompts.length} app${prompts.length === 1 ? "" : "s"}`}
						</Button>
					</div>

					{batch.isError && (
						<div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
							{batch.error.message}
						</div>
					)}

					{state && (
						<div className="space-y-3">
							<div className="flex items-center justify-between">
								<h3 className="text-sm font-semibold text-slate-700">Results</h3>
								{successfulTexts.length > 1 && (
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => copyResult(-1, successfulTexts.join("\n\n"))}
									>
										{copiedIndex === -1 ? "Copied all" : "Copy all"}
									</Button>
								)}
							</div>
							<ul aria-label="Batch results" className="space-y-3">
								{state.results.map((result, position) => (
									<ResultItem
										key={`${result.item.index}-${position}`}
										result={result}
										copied={copiedIndex === position}
										retrying={retry.isPending && retry.variables?.position === position}
										onCopy={() =>
											copyResult(position, result.item.status === "succeeded" ? result.item.text : "")
										}
										onRetry={() => retry.mutate({ position, prompt: result.prompt })}
									/>
								))}
							</ul>
							{retry.isError && (
								<div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
									{retry.error.message}
								</div>
							)}
						</div>
					)}
				</div>
			)}
		</section>
	);
}
