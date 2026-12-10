import type { ProjectDatabaseTable } from "@hambuilder/shared-types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
	createProjectDatabaseRow,
	deleteProjectDatabaseRow,
	updateProjectDatabaseRow,
} from "../lib/api";

export const TABLE_PAGE_SIZE = 50;

type Props = {
	projectId: string;
	table: ProjectDatabaseTable;
	offset: number;
	onPageChange: (offset: number) => void;
	search: string;
	sort: string | null;
	direction: "asc" | "desc";
	onSearchChange: (text: string) => void;
	onSortChange: (column: string) => void;
};

type Draft = Record<string, string>;

function formatCell(value: unknown): string {
	if (value === null || value === undefined) return "NULL";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

// Empty fields on insert are left out so database defaults apply; on update they are cleared to NULL.
function toValues(draft: Draft, columns: string[], primaryKey: string | null, mode: "insert" | "update") {
	const values: Record<string, unknown> = {};
	for (const column of columns) {
		if (column === primaryKey && mode === "update") continue;
		const raw = draft[column] ?? "";
		if (raw === "") {
			if (mode === "update") values[column] = null;
			continue;
		}
		values[column] = raw;
	}
	return values;
}

export function DatabaseRowsPanel({
	projectId,
	table,
	offset,
	onPageChange,
	search,
	sort,
	direction,
	onSearchChange,
	onSortChange,
}: Props) {
	const queryClient = useQueryClient();
	const [adding, setAdding] = useState(false);
	const [editingKey, setEditingKey] = useState<string | null>(null);
	const [draft, setDraft] = useState<Draft>({});
	const [searchText, setSearchText] = useState(search);

	// Waits for a pause in typing before querying, so each keystroke does not hit the database.
	useEffect(() => {
		if (searchText === search) return;
		const timer = window.setTimeout(() => onSearchChange(searchText), 300);
		return () => window.clearTimeout(timer);
	}, [searchText, search, onSearchChange]);

	const canWrite = table.primaryKey !== null;
	const start = table.totalRows === 0 ? 0 : offset + 1;
	const end = Math.min(offset + TABLE_PAGE_SIZE, table.totalRows);
	const refresh = () => queryClient.invalidateQueries({ queryKey: ["project-database-table", projectId] });
	const refreshDatabase = () => queryClient.invalidateQueries({ queryKey: ["project-database"] });

	const insertMutation = useMutation({
		mutationFn: (values: Record<string, unknown>) =>
			createProjectDatabaseRow(projectId, table.name, values as Record<string, string>),
		onSuccess: () => {
			setAdding(false);
			setDraft({});
			void refresh();
			void refreshDatabase();
		},
	});

	const updateMutation = useMutation({
		mutationFn: ({ rowKey, values }: { rowKey: string; values: Record<string, unknown> }) =>
			updateProjectDatabaseRow(projectId, table.name, rowKey, values as Record<string, string>),
		onSuccess: () => {
			setEditingKey(null);
			setDraft({});
			void refresh();
		},
	});

	const deleteMutation = useMutation({
		mutationFn: (rowKey: string) => deleteProjectDatabaseRow(projectId, table.name, rowKey),
		onSuccess: () => {
			void refresh();
			void refreshDatabase();
		},
	});

	const mutationError = insertMutation.error ?? updateMutation.error ?? deleteMutation.error;
	const busy = insertMutation.isPending || updateMutation.isPending || deleteMutation.isPending;

	function startEdit(row: Record<string, unknown>) {
		if (!table.primaryKey) return;
		const next: Draft = {};
		for (const column of table.columns) next[column] = row[column] === null || row[column] === undefined ? "" : String(row[column]);
		setDraft(next);
		setEditingKey(String(row[table.primaryKey]));
		setAdding(false);
	}

	function startAdd() {
		setDraft({});
		setAdding(true);
		setEditingKey(null);
	}

	function removeRow(row: Record<string, unknown>) {
		if (!table.primaryKey) return;
		if (!window.confirm(`Delete this row from ${table.name}? This cannot be undone.`)) return;
		deleteMutation.mutate(String(row[table.primaryKey]));
	}

	const inputClass =
		"w-full min-w-16 rounded border border-zinc-800 bg-zinc-950 px-1.5 py-1 font-mono text-[11px] text-zinc-200 focus:border-indigo-500 focus:outline-none";

	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="text-[11px] text-zinc-500">
					{table.totalRows === 0 ? "No rows" : `Rows ${start}–${end} of ${table.totalRows}`}
				</p>
				<div className="flex items-center gap-1">
					<button
						type="button"
						aria-label="Previous page"
						disabled={offset === 0}
						onClick={() => onPageChange(Math.max(0, offset - TABLE_PAGE_SIZE))}
						className="rounded border border-zinc-800 p-1 text-zinc-300 hover:border-indigo-500/60 disabled:opacity-40"
					>
						<ChevronLeft size={12} aria-hidden="true" />
					</button>
					<button
						type="button"
						aria-label="Next page"
						disabled={end >= table.totalRows}
						onClick={() => onPageChange(offset + TABLE_PAGE_SIZE)}
						className="rounded border border-zinc-800 p-1 text-zinc-300 hover:border-indigo-500/60 disabled:opacity-40"
					>
						<ChevronRight size={12} aria-hidden="true" />
					</button>
					<button
						type="button"
						disabled={!canWrite || busy}
						onClick={startAdd}
						className="ml-1 inline-flex items-center gap-1 rounded-md border border-indigo-500/50 px-2 py-1 text-[11px] font-medium text-indigo-200 hover:bg-indigo-950 disabled:opacity-40"
					>
						<Plus size={11} aria-hidden="true" />
						Add row
					</button>
				</div>
			</div>

			<input
				type="search"
				aria-label="Search rows"
				placeholder="Search all columns"
				value={searchText}
				onChange={(event) => setSearchText(event.target.value)}
				className="w-full rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:border-indigo-500 focus:outline-none"
			/>

			{!canWrite && (
				<p className="rounded-md bg-zinc-900 px-2.5 py-1.5 text-[11px] text-zinc-400">
					This table has no single primary key, so rows cannot be edited or deleted here. Add an INTEGER PRIMARY KEY
					column in a migration to enable editing.
				</p>
			)}

			{mutationError && (
				<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
					{mutationError.message}
				</div>
			)}

			{table.rows.length > 0 || adding ? (
				<div className="max-h-96 overflow-auto rounded-md border border-zinc-800">
					<table className="min-w-full text-left text-[11px]">
						<thead className="sticky top-0 bg-zinc-900 text-zinc-400">
							<tr>
								{table.columns.map((column) => (
									<th key={column} className="whitespace-nowrap px-2 py-1 font-mono font-medium">
										<button type="button" onClick={() => onSortChange(column)} className="font-mono font-medium hover:text-zinc-100">{column}{sort === column ? (direction === "desc" ? " ↓" : " ↑") : ""}</button>
										{column === table.primaryKey && <span className="ml-1 text-zinc-600">PK</span>}
									</th>
								))}
								{canWrite && <th className="px-2 py-1 font-medium">Actions</th>}
							</tr>
						</thead>
						<tbody className="text-zinc-200">
							{adding && (
								<tr className="border-t border-zinc-800 bg-indigo-950/20">
									{table.columns.map((column) => (
										<td key={column} className="px-2 py-1">
											<input
												aria-label={`New ${column}`}
												value={draft[column] ?? ""}
												placeholder={column === table.primaryKey ? "auto" : ""}
												onChange={(event) => setDraft({ ...draft, [column]: event.target.value })}
												className={inputClass}
											/>
										</td>
									))}
									<td className="whitespace-nowrap px-2 py-1">
										<button
											type="button"
											disabled={busy}
											onClick={() => insertMutation.mutate(toValues(draft, table.columns, table.primaryKey, "insert"))}
											className="mr-2 text-indigo-300 hover:text-indigo-200 disabled:opacity-40"
										>
											Save
										</button>
										<button type="button" onClick={() => setAdding(false)} className="text-zinc-400 hover:text-zinc-200">
											Cancel
										</button>
									</td>
								</tr>
							)}
							{table.rows.map((row, index) => {
								const rowKey = table.primaryKey ? String(row[table.primaryKey]) : null;
								const editing = rowKey !== null && rowKey === editingKey;
								return (
									<tr key={rowKey ?? `row-${index}`} className="border-t border-zinc-800">
										{table.columns.map((column) => (
											<td key={column} className="max-w-48 px-2 py-1 font-mono">
												{editing && column !== table.primaryKey ? (
													<input
														aria-label={`${column} for row ${rowKey}`}
														value={draft[column] ?? ""}
														onChange={(event) => setDraft({ ...draft, [column]: event.target.value })}
														className={inputClass}
													/>
												) : (
													<span className="block truncate">{formatCell(row[column])}</span>
												)}
											</td>
										))}
										{canWrite && (
											<td className="whitespace-nowrap px-2 py-1">
												{editing ? (
													<>
														<button
															type="button"
															disabled={busy}
															onClick={() =>
																updateMutation.mutate({
																	rowKey: rowKey as string,
																	values: toValues(draft, table.columns, table.primaryKey, "update"),
																})
															}
															className="mr-2 text-indigo-300 hover:text-indigo-200 disabled:opacity-40"
														>
															Save
														</button>
														<button
															type="button"
															onClick={() => setEditingKey(null)}
															className="text-zinc-400 hover:text-zinc-200"
														>
															Cancel
														</button>
													</>
												) : (
													<>
														<button
															type="button"
															aria-label={`Edit row ${rowKey}`}
															disabled={busy}
															onClick={() => startEdit(row)}
															className="mr-2 text-zinc-400 hover:text-zinc-100 disabled:opacity-40"
														>
															<Pencil size={12} aria-hidden="true" />
														</button>
														<button
															type="button"
															aria-label={`Delete row ${rowKey}`}
															disabled={busy}
															onClick={() => removeRow(row)}
															className="text-zinc-400 hover:text-rose-300 disabled:opacity-40"
														>
															<Trash2 size={12} aria-hidden="true" />
														</button>
													</>
												)}
											</td>
										)}
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			) : null}
		</div>
	);
}
