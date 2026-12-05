import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { createProject } from "../lib/api";
import { Button } from "./ui/button";

export function NewProjectForm({
	organizationId,
	onDone,
}: {
	organizationId: string;
	onDone: () => void;
}) {
	const queryClient = useQueryClient();
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");

	const create = useMutation({
		mutationFn: () =>
			createProject({
				organizationId,
				name: name.trim(),
				description: description.trim() || undefined,
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: ["projects"] });
			onDone();
		},
	});

	function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		create.mutate();
	}

	return (
		<section aria-labelledby="new-project-title" className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
			<h2 id="new-project-title" className="text-lg font-semibold">
				New project
			</h2>

			<form className="mt-5 space-y-4" onSubmit={handleSubmit}>
				<label className="block text-sm font-medium text-slate-700">
					Name
					<input
						required
						maxLength={80}
						value={name}
						onChange={(event) => setName(event.target.value)}
						className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
					/>
				</label>
				<label className="block text-sm font-medium text-slate-700">
					Description <span className="font-normal text-slate-400">(optional)</span>
					<textarea
						maxLength={500}
						rows={3}
						value={description}
						onChange={(event) => setDescription(event.target.value)}
						className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
					/>
				</label>

				{create.isError && (
					<div role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">
						{create.error.message}
					</div>
				)}

				<div className="flex justify-end gap-2">
					<Button type="button" variant="outline" onClick={onDone}>
						Cancel
					</Button>
					<Button type="submit" disabled={create.isPending || name.trim() === ""}>
						{create.isPending ? "Creating…" : "Create project"}
					</Button>
				</div>
			</form>
		</section>
	);
}
