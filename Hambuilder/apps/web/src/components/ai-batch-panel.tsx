import { useMutation } from "@tanstack/react-query";
import { useState, type KeyboardEvent } from "react";
import {
	MAX_AI_BATCH_PROMPTS,
	type ProjectAiBatchItem,
	type ProjectResponse,
} from "@hambuilder/shared-types";
import { runAiBatch } from "../lib/api";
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

export function AiBatchPanel({ projects }: { projects: ProjectResponse[] }) {
	const [projectId, setProjectId] = useState("");
	const [input, setInput] = useState("");
	const [state, setState] = useState<BatchState | null>(null);
	const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

	const prompts = parsePrompts(input);
	const tooMany = prompts.length > MAX_AI_BATCH_PROMPTS;
	const selectedProjectId = projectId || projects[0]?.id || "";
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
		<section aria-labelledby="ai-batch-title" className="mt-10 rounded-2xl border border-slate-200 bg-white p-6">
			<h2 id="ai-batch-title" className="text-lg font-semibold">
				Batch app generation
			</h2>
			<p className="mt-1 text-sm text-slate-500">
				Enter one prompt per line (up to {MAX_AI_BATCH_PROMPTS}). Each prompt is generated separately
				and results are shown in order.
			</p>

			{projects.length === 0 ? (
				<p className="mt-4 text-sm text-slate-500">Create a project first to run a batch.</p>
			) : (
				<div className="mt-5 space-y-4">
					<label className="block text-sm font-medium text-slate-700">
						Project
						<select
							value={selectedProjectId}
							onChange={(event) => setProjectId(event.target.value)}
							className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
						>
							{projects.map((item) => (
								<option key={item.id} value={item.id}>
									{item.name}
								</option>
							))}
						</select>
					</label>

					<label className="block text-sm font-medium text-slate-700">
						Prompts
						<textarea
							value={input}
							onChange={(event) => setInput(event.target.value)}
							onKeyDown={handleKeyDown}
							rows={5}
							placeholder={"Build a todo app with auth\nBuild a expense tracker"}
							aria-describedby="batch-hint"
							className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
						/>
					</label>

					<div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
						<span id="batch-hint" className={`text-xs ${tooMany ? "text-rose-600" : "text-slate-500"}`}>
							{prompts.length} / {MAX_AI_BATCH_PROMPTS} prompts
							{tooMany ? " — too many" : ""} · Ctrl+Enter to run
						</span>
						<Button type="button" disabled={!canRun || batch.isPending} onClick={run}>
							{batch.isPending
								? `Generating ${prompts.length} prompt${prompts.length === 1 ? "" : "s"}…`
								: "Run batch"}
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
