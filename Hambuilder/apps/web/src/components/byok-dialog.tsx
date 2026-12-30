import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, KeyRound, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { deleteByokKey, getByokStatus, saveByokKey, toggleByokKey } from "../lib/api";

export function ByokKeyButton() {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const [apiKeyInput, setApiKeyInput] = useState("");
	const [validationError, setValidationError] = useState<string | null>(null);

	const statusQuery = useQuery({
		queryKey: ["ai-byok"],
		queryFn: getByokStatus,
		retry: false,
	});

	const status = statusQuery.data;
	const activeByok = Boolean(status?.configured && status?.enabled);

	const saveMutation = useMutation({
		mutationFn: (key: string) => saveByokKey(key, true),
		onSuccess: (next) => {
			queryClient.setQueryData(["ai-byok"], next);
			setApiKeyInput("");
			setValidationError(null);
		},
	});

	const toggleMutation = useMutation({
		mutationFn: (enabled: boolean) => toggleByokKey(enabled),
		onSuccess: (next) => {
			queryClient.setQueryData(["ai-byok"], next);
		},
	});

	const deleteMutation = useMutation({
		mutationFn: deleteByokKey,
		onSuccess: (next) => {
			queryClient.setQueryData(["ai-byok"], next);
			setApiKeyInput("");
			setValidationError(null);
		},
	});

	const busy = saveMutation.isPending || toggleMutation.isPending || deleteMutation.isPending;

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !busy) {
				setOpen(false);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, busy]);

	const activeError =
		validationError ??
		saveMutation.error?.message ??
		toggleMutation.error?.message ??
		deleteMutation.error?.message ??
		null;

	const handleSubmit = (event: React.FormEvent) => {
		event.preventDefault();
		const trimmed = apiKeyInput.trim();
		if (!/^sk-ant-[A-Za-z0-9_-]{8,}$/.test(trimmed)) {
			setValidationError("Enter a valid Anthropic API key starting with sk-ant-.");
			return;
		}
		setValidationError(null);
		saveMutation.mutate(trimmed);
	};

	return (
		<>
			<button
				type="button"
				onClick={() => setOpen(true)}
				aria-label="Bring your own API key settings"
				className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
					activeByok
						? "border-emerald-700/60 bg-emerald-950/60 text-emerald-200 hover:bg-emerald-900/60"
						: "border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
				}`}
			>
				<KeyRound size={13} aria-hidden="true" />
				<span className="hidden sm:inline">{activeByok ? "BYOK Active" : "API Key"}</span>
			</button>

			{open && (
				<div
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
					role="presentation"
					onClick={() => !busy && setOpen(false)}
				>
					<div
						role="dialog"
						aria-modal="true"
						aria-labelledby="byok-dialog-title"
						className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-5 text-zinc-100 shadow-2xl"
						onClick={(event) => event.stopPropagation()}
					>
						<div className="flex items-start justify-between gap-3">
							<div>
								<h2 id="byok-dialog-title" className="text-sm font-semibold">
									Anthropic API Key (BYOK)
								</h2>
								<p className="mt-1 text-xs text-zinc-400">
									Use your own Anthropic key to run builds directly on your own rate limits without shared queue limits.
								</p>
							</div>
							<button
								type="button"
								aria-label="Close API key settings"
								disabled={busy}
								onClick={() => setOpen(false)}
								className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40"
							>
								<X size={14} aria-hidden="true" />
							</button>
						</div>

						{status?.configured && (
							<div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2.5">
								<div className="min-w-0">
									<div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
										<span className="font-mono">{status.maskedHint}</span>
										<span
											className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
												status.enabled
													? "bg-emerald-950 text-emerald-300"
													: "bg-zinc-800 text-zinc-400"
											}`}
										>
											{status.enabled ? "Active" : "Paused"}
										</span>
									</div>
									<p className="mt-0.5 text-[11px] text-zinc-500">
										Encrypted at rest. Never shown again after saving.
									</p>
								</div>
								<div className="flex shrink-0 items-center gap-1.5">
									<button
										type="button"
										disabled={busy}
										onClick={() => toggleMutation.mutate(!status.enabled)}
										className="rounded-md border border-zinc-700 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
									>
										{status.enabled ? "Disable" : "Enable"}
									</button>
									<button
										type="button"
										aria-label="Remove saved API key"
										disabled={busy}
										onClick={() => deleteMutation.mutate()}
										className="rounded-md border border-zinc-800 p-1.5 text-zinc-400 hover:border-rose-900 hover:text-rose-300 disabled:opacity-40"
									>
										<Trash2 size={13} aria-hidden="true" />
									</button>
								</div>
							</div>
						)}

						<form className="mt-4" onSubmit={handleSubmit}>
							<label className="block text-xs font-medium text-zinc-300">
								{status?.configured ? "Replace Anthropic API key" : "Anthropic API key"}
								<input
									type="password"
									autoComplete="off"
									spellCheck={false}
									placeholder="sk-ant-api03-..."
									value={apiKeyInput}
									onChange={(event) => {
										setApiKeyInput(event.target.value);
										if (validationError) setValidationError(null);
									}}
									disabled={busy}
									className="mt-1.5 w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-indigo-500 focus:outline-none"
								/>
							</label>

							{activeError && (
								<p role="alert" className="mt-2.5 rounded-md bg-rose-950/60 px-2.5 py-1.5 text-xs text-rose-200">
									{activeError}
								</p>
							)}

							<div className="mt-4 flex justify-end gap-2">
								<button
									type="button"
									disabled={busy}
									onClick={() => setOpen(false)}
									className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:text-zinc-100 disabled:opacity-40"
								>
									Close
								</button>
								<button
									type="submit"
									disabled={busy || !apiKeyInput.trim()}
									className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
								>
									<Check size={13} aria-hidden="true" />
									{saveMutation.isPending ? "Saving…" : "Save API key"}
								</button>
							</div>
						</form>
					</div>
				</div>
			)}
		</>
	);
}
