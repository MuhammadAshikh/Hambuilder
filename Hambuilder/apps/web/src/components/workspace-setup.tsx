import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { createOrganization } from "../lib/api";
import { Button } from "./ui/button";

export function WorkspaceSetup({ onCreated }: { onCreated: () => void }) {
	const [name, setName] = useState("");

	const create = useMutation({
		mutationFn: () => createOrganization(name.trim()),
		onSuccess: onCreated,
	});

	function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		create.mutate();
	}

	return (
		<section aria-labelledby="workspace-title" className="mt-10 rounded-2xl border border-zinc-800 bg-zinc-900/90 p-6 shadow-2xl">
			<h2 id="workspace-title" className="text-lg font-semibold text-green-950">
				Create your workspace
			</h2>
			<p className="mt-1 text-sm text-zinc-400">
				Projects belong to a workspace. You can add more later.
			</p>

			<form className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={handleSubmit}>
				<label className="block flex-1 text-sm font-medium text-zinc-300">
					Workspace name
					<input
						required
						maxLength={80}
						value={name}
						onChange={(event) => setName(event.target.value)}
						placeholder="Acme Apps"
						className="mt-1 block w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
					/>
				</label>
				<Button type="submit" disabled={create.isPending || name.trim() === ""}>
					{create.isPending ? "Creating…" : "Create workspace"}
				</Button>
			</form>

			{create.isError && (
				<div role="alert" className="mt-4 rounded-lg bg-rose-950/70 px-3 py-2 text-sm text-rose-200">
					{create.error.message}
				</div>
			)}
		</section>
	);
}
