import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
	MAX_AI_BATCH_PROMPTS,
	apiErrorResponseSchema,
	projectAiBatchResultsResponseSchema,
	projectResponseSchema,
	type ProjectAiBatchItem,
} from "@hambuilder/shared-types";
import { Button } from "./ui/button";

const projectListSchema = projectResponseSchema.array();

async function getProjects() {
	const response = await fetch("/api/projects");
	if (!response.ok) {
		throw new Error(
			response.status === 401
				? "Sign in to load your projects."
				: `Could not load projects (HTTP ${response.status}).`,
		);
	}

	return projectListSchema.parse(await response.json());
}

async function runBatch(projectId: string, prompts: string[]) {
	const response = await fetch(`/api/projects/${projectId}/ai/batch`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ prompts }),
	});
	if (!response.ok) {
		const body = await response.json().catch(() => null);
		const parsed = apiErrorResponseSchema.safeParse(body);
		throw new Error(parsed.success ? parsed.data.error : `Batch failed (HTTP ${response.status}).`);
	}

	return projectAiBatchResultsResponseSchema.parse(await response.json()).results;
}

function parsePrompts(input: string) {
	return input
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

function ResultItem({ item }: { item: ProjectAiBatchItem }) {
	if (item.status === "failed") {
		return (
			<li className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
				<span className="font-medium">Prompt {item.index + 1} failed:</span> {item.error}
			</li>
		);
	}

	return (
		<li className="rounded-lg border border-slate-200 bg-white px-3 py-2">
			<div className="text-xs font-semibold uppercase tracking-wide text-slate-400">
				Prompt {item.index + 1} · {item.finishReason}
			</div>
			<pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs leading-5 text-slate-800">
				{item.text}
			</pre>
		</li>
	);
}

export function AiBatchPanel() {
	const [projectId, setProjectId] = useState("");
	const [input, setInput] = useState("");

	const projects = useQuery({ queryKey: ["projects"], queryFn: getProjects, retry: false });

	const prompts = parsePrompts(input);
	const tooMany = prompts.length > MAX_AI_BATCH_PROMPTS;

	const batch = useMutation({
		mutationFn: ({ id, items }: { id: string; items: string[] }) => runBatch(id, items),
	});

	const selectedProjectId = projectId || projects.data?.[0]?.id || "";
	const canRun = Boolean(selectedProjectId) && prompts.length > 0 && !tooMany && !batch.isPending;

	return (
		<section
			aria-labelledby="ai-batch-title"
			className="mt-10 rounded-2xl border border-slate-200 bg-white p-6"
		>
			<h2 id="ai-batch-title" className="text-lg font-semibold">
				Batch app generation
			</h2>
			<p className="mt-1 text-sm text-slate-500">
				Enter one prompt per line (up to {MAX_AI_BATCH_PROMPTS}). Each prompt is generated
				separately and results are shown in order.
			</p>

			{projects.isError && (
				<div role="alert" className="mt-4 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
					{projects.error.message}
				</div>
			)}

			{projects.isSuccess && projects.data.length === 0 && (
				<p className="mt-4 text-sm text-slate-500">Create a project first to run a batch.</p>
			)}

			{projects.isSuccess && projects.data.length > 0 && (
				<div className="mt-5 space-y-4">
					<label className="block text-sm font-medium text-slate-700">
						Project
						<select
							value={selectedProjectId}
							onChange={(event) => setProjectId(event.target.value)}
							className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
						>
							{projects.data.map((item) => (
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
							rows={5}
							placeholder={"Build a todo app with auth\nBuild a expense tracker"}
							className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
						/>
					</label>

					<div className="flex items-center justify-between gap-3">
						<span
							className={`text-xs ${tooMany ? "text-rose-600" : "text-slate-500"}`}
						>
							{prompts.length} / {MAX_AI_BATCH_PROMPTS} prompts
							{tooMany ? " — too many" : ""}
						</span>
						<Button
							type="button"
							disabled={!canRun}
							onClick={() => batch.mutate({ id: selectedProjectId, items: prompts })}
						>
							{batch.isPending ? "Generating…" : "Run batch"}
						</Button>
					</div>

					{batch.isError && (
						<div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
							{batch.error.message}
						</div>
					)}

					{batch.isSuccess && (
						<ul aria-label="Batch results" className="space-y-3">
							{batch.data.map((item) => (
								<ResultItem key={item.index} item={item} />
							))}
						</ul>
					)}
				</div>
			)}
		</section>
	);
}
