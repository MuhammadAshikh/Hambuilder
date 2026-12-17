import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
	deletePreviewFile,
	downloadPreviewFile,
	listPreviewFiles,
	uploadPreviewFile,
} from "../lib/preview-database";

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const STORAGE_ROUTES = [
	{ method: "GET", path: "/api/files" },
	{ method: "POST", path: "/api/files" },
	{ method: "GET", path: "/api/files/:id" },
	{ method: "DELETE", path: "/api/files/:id" },
];

// The preview's file storage. Files are kept in this browser, so the generated app's /api/files routes work
// in the preview without deploying. Deployed apps store the same files in R2.
export function VirtualStoragePanel({ projectId }: { projectId: string }) {
	const queryClient = useQueryClient();
	const inputRef = useRef<HTMLInputElement>(null);
	const [error, setError] = useState<string | null>(null);

	const filesQuery = useQuery({
		queryKey: ["preview-files", projectId],
		queryFn: () => listPreviewFiles(projectId),
		enabled: Boolean(projectId),
	});
	const refresh = () => void queryClient.invalidateQueries({ queryKey: ["preview-files", projectId] });

	const uploadMutation = useMutation({
		mutationFn: (file: File) => uploadPreviewFile(projectId, file),
		onSuccess: () => {
			setError(null);
			refresh();
		},
		onError: (err) => setError(err instanceof Error ? err.message : "Upload failed."),
	});
	const deleteMutation = useMutation({
		mutationFn: (id: string) => deletePreviewFile(projectId, id),
		onSuccess: refresh,
		onError: (err) => setError(err instanceof Error ? err.message : "Delete failed."),
	});

	async function download(id: string) {
		try {
			const { name, blob } = await downloadPreviewFile(projectId, id);
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = name;
			link.click();
			URL.revokeObjectURL(url);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Download failed.");
		}
	}

	const files = filesQuery.data ?? [];
	const totalBytes = files.reduce((sum, file) => sum + file.size, 0);

	return (
		<div className="space-y-2">
			<div className="grid grid-cols-2 gap-2">
				<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
					<div className="text-[10px] uppercase text-zinc-500">Storage</div>
					<div className="mt-0.5 text-xs text-emerald-300">Connected</div>
				</div>
				<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
					<div className="text-[10px] uppercase text-zinc-500">Files</div>
					<div className="mt-0.5 text-xs text-zinc-200">
						{files.length} · {formatBytes(totalBytes)}
					</div>
				</div>
			</div>
			<p className="text-[11px] text-zinc-500">
				Files are kept in this browser. Uploads must be 5 MB or smaller: images, PDF, text, CSV or JSON.
			</p>

			<ul className="space-y-1">
				{STORAGE_ROUTES.map((route) => (
					<li
						key={`${route.method} ${route.path}`}
						className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 font-mono text-[11px]"
					>
						<span className="w-12 shrink-0 font-semibold text-emerald-300">{route.method}</span>
						<span className="break-all text-zinc-200">{route.path}</span>
					</li>
				))}
			</ul>

			<div className="flex items-center gap-2">
				<input
					ref={inputRef}
					type="file"
					aria-label="Upload file"
					accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/csv,application/json"
					className="min-w-0 flex-1 text-[11px] text-zinc-400 file:mr-2 file:rounded-md file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-zinc-200"
					onChange={(event) => {
						const file = event.target.files?.[0];
						if (file) uploadMutation.mutate(file);
						event.target.value = "";
					}}
				/>
				{uploadMutation.isPending && <span className="shrink-0 text-[11px] text-zinc-500">Uploading…</span>}
			</div>

			{error && (
				<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
					{error}
				</div>
			)}
			{files.length === 0 && !filesQuery.isPending && <p className="text-xs text-zinc-500">No files uploaded yet.</p>}
			<ul className="space-y-1">
				{files.map((file) => (
					<li
						key={file.id}
						className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
					>
						<span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-200" title={file.name}>
							{file.name}
						</span>
						<span className="shrink-0 text-[10px] text-zinc-500">{formatBytes(file.size)}</span>
						<button
							type="button"
							onClick={() => void download(file.id)}
							className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-indigo-500"
						>
							Download
						</button>
						<button
							type="button"
							disabled={deleteMutation.isPending}
							onClick={() => deleteMutation.mutate(file.id)}
							className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-red-500 hover:text-red-300 disabled:opacity-40"
						>
							Delete
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}
