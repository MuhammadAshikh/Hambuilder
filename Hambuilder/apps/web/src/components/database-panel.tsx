import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Pencil, Play, Plus, ShieldCheck, Trash2, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { ProjectDatabase, ProjectDatabaseColumn, ProjectDatabaseRow } from "@hambuilder/shared-types";
import {
	createProjectDatabaseRow,
	deleteProjectDatabaseRow,
	getProjectDatabase,
	getProjectDatabaseTable,
	runProjectDatabaseQuery,
	updateProjectDatabaseRow,
} from "../lib/api";

type DatabaseView = "tables" | "sql" | "connect";

function formatCell(value: unknown): string {
	if (value === null || value === undefined) return "NULL";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

const NUMERIC_TYPE = /INT|REAL|NUM|FLOA|DOUB|DEC/i;

// Turns the text in a form field into the value stored for that column.
function parseFieldValue(column: ProjectDatabaseColumn, text: string): { value: unknown } | { error: string } {
	if (text === "") return { value: column.notNull && !NUMERIC_TYPE.test(column.type) ? "" : null };
	if (NUMERIC_TYPE.test(column.type)) {
		const parsed = Number(text);
		if (!Number.isFinite(parsed)) return { error: `${column.name} must be a number.` };
		return { value: parsed };
	}
	return { value: text };
}

function ResultGrid({
	columns,
	rows,
	renderHead,
	renderActions,
}: {
	columns: string[];
	rows: Record<string, unknown>[];
	renderHead?: (column: string) => ReactNode;
	renderActions?: (row: Record<string, unknown>) => ReactNode;
}) {
	return (
		<div className="max-h-96 overflow-auto rounded-md border border-zinc-800">
			<table className="min-w-full text-left text-[11px]">
				<thead className="sticky top-0 bg-zinc-900 text-zinc-400">
					<tr>
						{renderActions && <th className="w-14 px-2 py-1" />}
						{columns.map((column) => (
							<th key={column} className="whitespace-nowrap px-2 py-1 font-mono font-medium">
								{renderHead ? renderHead(column) : column}
							</th>
						))}
					</tr>
				</thead>
				<tbody className="text-zinc-200">
					{rows.map((row, rowIndex) => (
						<tr key={rowIndex} className="border-t border-zinc-800">
							{renderActions && <td className="whitespace-nowrap px-2 py-1">{renderActions(row)}</td>}
							{columns.map((column) => (
								<td
									key={column}
									className={`max-w-48 truncate whitespace-nowrap px-2 py-1 font-mono ${
										row[column] === null || row[column] === undefined ? "text-zinc-600" : ""
									}`}
								>
									{formatCell(row[column])}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function CodeBlock({ code }: { code: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<div className="relative">
			<pre className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-2.5 pr-9 font-mono text-[11px] leading-relaxed text-zinc-300">
				{code}
			</pre>
			<button
				type="button"
				aria-label="Copy code"
				onClick={() => {
					void navigator.clipboard.writeText(code).then(() => {
						setCopied(true);
						setTimeout(() => setCopied(false), 1500);
					});
				}}
				className="absolute right-1.5 top-1.5 rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
			>
				{copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
			</button>
		</div>
	);
}

type RowEditor = { mode: "insert" } | { mode: "edit"; row: ProjectDatabaseRow };

function TableEditor({
	projectId,
	versionKey,
	tableName,
}: {
	projectId: string;
	versionKey: string | null;
	tableName: string;
}) {
	const queryClient = useQueryClient();
	const tableKey = ["project-database-table", projectId, versionKey, tableName];
	const tableQuery = useQuery({
		queryKey: tableKey,
		queryFn: () => getProjectDatabaseTable(projectId, tableName),
	});
	const [editor, setEditor] = useState<RowEditor | null>(null);
	const [draft, setDraft] = useState<Record<string, string>>({});
	const [formError, setFormError] = useState<string | null>(null);
	const [showDefinition, setShowDefinition] = useState(false);

	const refresh = async () => {
		// builder-studio prefers the provisioning result, so both cached copies get the fresh row counts.
		const fresh = await getProjectDatabase(projectId);
		queryClient.setQueryData(["project-database-sync", projectId, versionKey], fresh);
		queryClient.setQueryData(["project-database", projectId, versionKey], fresh);
		await queryClient.invalidateQueries({ queryKey: tableKey });
	};

	const table = tableQuery.data;
	const primaryKey = table?.primaryKey ?? null;

	const saveRow = useMutation({
		mutationFn: async () => {
			if (!table || !editor) return;
			const values: ProjectDatabaseRow = {};
			for (const column of table.columnDetails) {
				const text = draft[column.name] ?? "";
				if (editor.mode === "insert") {
					if (text === "") continue;
				} else if (column.primaryKey || text === formatInitial(editor.row[column.name])) {
					continue;
				}
				const parsed = parseFieldValue(column, text);
				if ("error" in parsed) throw new Error(parsed.error);
				values[column.name] = parsed.value;
			}
			if (editor.mode === "insert") {
				await createProjectDatabaseRow(projectId, tableName, values);
			} else if (primaryKey) {
				if (Object.keys(values).length === 0) return;
				await updateProjectDatabaseRow(projectId, tableName, String(editor.row[primaryKey]), values);
			}
		},
		onSuccess: async () => {
			setEditor(null);
			setFormError(null);
			await refresh();
		},
		onError: (error) => setFormError(error.message),
	});

	const removeRow = useMutation({
		mutationFn: (row: ProjectDatabaseRow) =>
			deleteProjectDatabaseRow(projectId, tableName, String(row[primaryKey ?? ""])),
		onSuccess: refresh,
		onError: (error) => setFormError(error.message),
	});

	const openEditor = (next: RowEditor) => {
		setFormError(null);
		setEditor(next);
		const initial: Record<string, string> = {};
		if (next.mode === "edit" && table) {
			for (const column of table.columnDetails) initial[column.name] = formatInitial(next.row[column.name]);
		}
		setDraft(initial);
	};

	if (tableQuery.isPending) return <p className="text-xs text-zinc-500">Loading rows…</p>;
	if (tableQuery.error || !table) {
		return (
			<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
				{tableQuery.error?.message ?? "Could not load the table."}
			</div>
		);
	}

	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<div className="font-mono text-xs font-semibold text-zinc-200">{table.name}</div>
				<div className="flex items-center gap-1.5">
					{table.schemaSql && (
						<button
							type="button"
							onClick={() => setShowDefinition((open) => !open)}
							className="rounded-md border border-zinc-800 px-2 py-1 text-[11px] text-zinc-300 hover:border-zinc-600"
						>
							{showDefinition ? "Hide definition" : "Definition"}
						</button>
					)}
					<button
						type="button"
						onClick={() => openEditor({ mode: "insert" })}
						className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-indigo-500"
					>
						<Plus size={12} aria-hidden="true" />
						Insert row
					</button>
				</div>
			</div>

			{showDefinition && table.schemaSql && <CodeBlock code={table.schemaSql} />}

			{editor && (
				<form
					className="space-y-2 rounded-md border border-indigo-500/40 bg-zinc-900/70 p-2.5"
					onSubmit={(event) => {
						event.preventDefault();
						saveRow.mutate();
					}}
				>
					<div className="flex items-center justify-between">
						<div className="text-xs font-semibold text-zinc-200">
							{editor.mode === "insert" ? "Insert row" : "Edit row"}
						</div>
						<button
							type="button"
							aria-label="Close form"
							onClick={() => setEditor(null)}
							className="rounded p-0.5 text-zinc-400 hover:text-zinc-100"
						>
							<X size={13} aria-hidden="true" />
						</button>
					</div>
					{table.columnDetails.map((column) => {
						const locked = editor.mode === "edit" && column.primaryKey;
						const autoValue = editor.mode === "insert" && column.primaryKey && NUMERIC_TYPE.test(column.type);
						return (
							<label key={column.name} className="block text-[11px] text-zinc-400">
								<span className="font-mono text-zinc-300">{column.name}</span>{" "}
								<span className="text-zinc-600">
									{column.type}
									{column.notNull && !column.primaryKey ? " · required" : ""}
								</span>
								<input
									value={draft[column.name] ?? ""}
									disabled={locked}
									onChange={(event) => setDraft((current) => ({ ...current, [column.name]: event.target.value }))}
									placeholder={
										autoValue ? "auto" : column.defaultValue !== null ? `default: ${column.defaultValue}` : ""
									}
									className="mt-0.5 w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 disabled:opacity-50"
								/>
							</label>
						);
					})}
					{formError && (
						<div role="alert" className="rounded bg-rose-950/60 px-2 py-1.5 text-[11px] text-rose-200">
							{formError}
						</div>
					)}
					<div className="flex justify-end gap-1.5">
						<button
							type="button"
							onClick={() => setEditor(null)}
							className="rounded-md border border-zinc-700 px-2.5 py-1 text-[11px] text-zinc-300"
						>
							Cancel
						</button>
						<button
							type="submit"
							disabled={saveRow.isPending}
							className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
						>
							{saveRow.isPending ? "Saving…" : "Save"}
						</button>
					</div>
				</form>
			)}

			{!editor && formError && (
				<div role="alert" className="rounded bg-rose-950/60 px-2 py-1.5 text-[11px] text-rose-200">
					{formError}
				</div>
			)}

			{table.rows.length === 0 ? (
				<p className="text-xs text-zinc-500">No rows yet. Use Insert row to add one.</p>
			) : (
				<ResultGrid
					columns={table.columns}
					rows={table.rows}
					renderHead={(name) => {
						const column = table.columnDetails.find((item) => item.name === name);
						return (
							<span className="inline-flex items-center gap-1">
								{column?.primaryKey && <KeyRound size={10} className="text-amber-400" aria-label="Primary key" />}
								{name}
								<span className="font-sans text-[10px] font-normal text-zinc-600">{column?.type}</span>
							</span>
						);
					}}
					renderActions={
						primaryKey
							? (row) => (
									<span className="inline-flex gap-1">
										<button
											type="button"
											aria-label="Edit row"
											onClick={() => openEditor({ mode: "edit", row })}
											className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
										>
											<Pencil size={11} aria-hidden="true" />
										</button>
										<button
											type="button"
											aria-label="Delete row"
											disabled={removeRow.isPending}
											onClick={() => {
												if (window.confirm(`Delete this row from ${tableName}? This cannot be undone.`)) {
													setFormError(null);
													removeRow.mutate(row);
												}
											}}
											className="rounded p-1 text-zinc-400 hover:bg-rose-950 hover:text-rose-300"
										>
											<Trash2 size={11} aria-hidden="true" />
										</button>
									</span>
								)
							: undefined
					}
				/>
			)}
			<p className="text-[11px] text-zinc-500">
				Showing up to 100 rows.
				{!primaryKey && " This table has no single primary key, so rows are read-only here."}
			</p>
		</div>
	);
}

function formatInitial(value: unknown): string {
	return value === null || value === undefined ? "" : formatCell(value);
}

function SqlEditor({ projectId, tableNames }: { projectId: string; tableNames: string[] }) {
	const [sql, setSql] = useState(tableNames[0] ? `SELECT * FROM "${tableNames[0]}" LIMIT 50;` : "SELECT 1;");
	const query = useMutation({ mutationFn: () => runProjectDatabaseQuery(projectId, sql) });

	return (
		<div className="space-y-2">
			<textarea
				value={sql}
				onChange={(event) => setSql(event.target.value)}
				onKeyDown={(event) => {
					if ((event.ctrlKey || event.metaKey) && event.key === "Enter") query.mutate();
				}}
				spellCheck={false}
				rows={6}
				aria-label="SQL query"
				className="w-full resize-y rounded-md border border-zinc-700 bg-zinc-950 p-2 font-mono text-xs text-zinc-100"
			/>
			<div className="flex items-center justify-between gap-2">
				<p className="text-[11px] text-zinc-500">Read-only: one SELECT at a time. Ctrl+Enter runs it.</p>
				<button
					type="button"
					disabled={query.isPending || sql.trim() === ""}
					onClick={() => query.mutate()}
					className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
				>
					<Play size={11} aria-hidden="true" />
					{query.isPending ? "Running…" : "Run"}
				</button>
			</div>
			{query.error && (
				<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
					{query.error.message}
				</div>
			)}
			{query.data &&
				(query.data.rows.length === 0 ? (
					<p className="text-xs text-zinc-500">Query ran and returned no rows.</p>
				) : (
					<>
						<ResultGrid columns={query.data.columns} rows={query.data.rows} />
						<p className="text-[11px] text-zinc-500">
							{query.data.rows.length} row{query.data.rows.length === 1 ? "" : "s"}
							{query.data.truncated ? " (more rows exist; add a LIMIT or WHERE)" : ""}
						</p>
					</>
				))}
		</div>
	);
}

// Identifiers in generated snippets come from the project's own table names, kept to safe characters.
function safeIdentifier(name: string): string {
	return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function ConnectGuide({
	databaseName,
	tableName,
	primaryKey,
	columns,
	onAskAi,
}: {
	databaseName: string | null;
	tableName: string;
	primaryKey: string | null;
	columns: string[];
	onAskAi: (prompt: string) => void;
}) {
	const table = safeIdentifier(tableName);
	const key = primaryKey ? safeIdentifier(primaryKey) : "id";
	const writable = columns.filter((column) => column !== primaryKey).map(safeIdentifier);
	const insertColumns = writable.length > 0 ? writable.slice(0, 3) : ["name"];

	const workerSnippet = `// src/worker.ts - the database is only ever reached from the Worker.
app.get("/api/${table}", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM ${table} LIMIT 100").all();
  return c.json(results);
});

app.post("/api/${table}", requireUser, async (c) => {
  const body = ${table}Schema.parse(await c.req.json()); // validate with zod first
  const row = await c.env.DB
    .prepare("INSERT INTO ${table} (${insertColumns.join(", ")}) VALUES (${insertColumns.map(() => "?").join(", ")}) RETURNING *")
    .bind(${insertColumns.map((column) => `body.${column}`).join(", ")}) // always bind, never concatenate
    .first();
  return c.json(row, 201);
});`;

	const frontendSnippet = `// In the React app: call your own API, never the database.
const res = await fetch("/api/${table}");
if (!res.ok) throw new Error("Could not load ${table}");
const rows = await res.json();

await fetch("/api/${table}/" + id, { method: "DELETE" }); // :id is ${key}`;

	const migrationSnippet = `-- migrations/0002_change_${table}.sql (new file, never edit an applied one)
ALTER TABLE ${table} ADD COLUMN notes TEXT NOT NULL DEFAULT '';`;

	return (
		<div className="space-y-3 text-[11px] text-zinc-400">
			<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2.5">
				<div className="text-xs font-semibold text-zinc-200">How it is wired</div>
				<ul className="mt-1.5 list-disc space-y-1 pl-4">
					<li>
						Engine: Cloudflare D1 (SQLite)
						{databaseName ? (
							<>
								, preview database <code className="break-all text-zinc-200">{databaseName}</code>
							</>
						) : null}
						.
					</li>
					<li>
						The Worker reaches it through the binding <code className="text-zinc-200">c.env.DB</code>. Hambuilder adds the
						binding on every deploy, so there is no connection string to copy.
					</li>
					<li>Preview and each deployed environment use separate databases. Migrations run on deploy; data is not copied across.</li>
					<li>The preview calls your /api routes through a bridge, so the app code is the same as in production.</li>
				</ul>
			</div>

			<div>
				<div className="mb-1 text-xs font-semibold text-zinc-300">1. Read and write from the Worker</div>
				<CodeBlock code={workerSnippet} />
			</div>
			<div>
				<div className="mb-1 text-xs font-semibold text-zinc-300">2. Call it from the frontend</div>
				<CodeBlock code={frontendSnippet} />
			</div>
			<div>
				<div className="mb-1 text-xs font-semibold text-zinc-300">3. Change the schema</div>
				<CodeBlock code={migrationSnippet} />
			</div>

			<div className="rounded-md border border-emerald-500/30 bg-emerald-950/20 p-2.5">
				<div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
					<ShieldCheck size={13} aria-hidden="true" />
					Connect securely
				</div>
				<ul className="mt-1.5 list-disc space-y-1 pl-4 text-zinc-300">
					<li>Keep database access in the Worker. Never put Cloudflare tokens, database IDs, or secrets in React code.</li>
					<li>Bind every value with <code>.bind()</code>. Never build SQL by joining user text.</li>
					<li>Validate request bodies with zod and accept only the columns you expect.</li>
					<li>Require a signed-in user on writes, and filter rows by owner (for example WHERE user_id = ?) so users only reach their own data.</li>
					<li>Store API keys with <code>wrangler secret put</code>, not in source or migrations.</li>
					<li>Return only the fields the page needs, and never return password hashes or tokens.</li>
				</ul>
			</div>

			<button
				type="button"
				onClick={() =>
					onAskAi(
						`Connect the ${tableName} table to the frontend securely: add validated, authenticated /api/${table} routes in src/worker.ts using c.env.DB with bound parameters, and load it from the UI with loading and error states.`,
					)
				}
				className="w-full rounded-md border border-indigo-500/50 px-2.5 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-950/40"
			>
				Ask AI to connect {tableName}
			</button>
		</div>
	);
}

export function DatabasePanel({
	projectId,
	versionKey,
	database,
	error,
	syncing,
	hasVersion,
	onAskAi,
}: {
	projectId: string;
	versionKey: string | null;
	database: ProjectDatabase | undefined;
	error: Error | null;
	syncing: boolean;
	hasVersion: boolean;
	onAskAi: (prompt: string) => void;
}) {
	const [view, setView] = useState<DatabaseView>("tables");
	const [selectedTable, setSelectedTable] = useState<string | null>(null);
	const tables = database?.tables ?? [];
	const activeTable = tables.find((table) => table.name === selectedTable) ?? tables[0] ?? null;

	// The Connect guide needs column names, which the table query already caches for the editor.
	const connectTableQuery = useQuery({
		queryKey: ["project-database-table", projectId, versionKey, activeTable?.name],
		queryFn: () => getProjectDatabaseTable(projectId, activeTable?.name ?? ""),
		enabled: Boolean(activeTable && view === "connect"),
	});

	const tabs: { id: DatabaseView; label: string }[] = [
		{ id: "tables", label: "Table editor" },
		{ id: "sql", label: "SQL" },
		{ id: "connect", label: "Connect" },
	];

	return (
		<div className="space-y-3">
			<div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
				<div className="flex items-center justify-between">
					<div className="text-xs font-semibold text-zinc-200">Database (Cloudflare D1)</div>
					<span
						className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
							database?.provisioned ? "bg-emerald-950 text-emerald-300" : "bg-zinc-800 text-zinc-400"
						}`}
					>
						{database?.provisioned ? "Ready" : syncing ? "Setting up…" : "Not created"}
					</span>
				</div>
				<p className="mt-1 break-all text-xs text-zinc-400">
					{database?.provisioned
						? database.databaseName
						: "Every full-stack app gets its own built-in database, created automatically from migrations/*.sql."}
				</p>
			</div>

			{error && (
				<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
					{error.message}
				</div>
			)}

			{!hasVersion && (
				<p className="text-[11px] text-zinc-500">Generate the app first. Its migrations/*.sql files create the database.</p>
			)}
			{hasVersion && syncing && <p className="text-[11px] text-zinc-500">Applying migrations…</p>}

			{database?.provisioned && (
				<>
					<div className="flex gap-1 rounded-lg bg-zinc-900 p-1">
						{tabs.map((tab) => (
							<button
								key={tab.id}
								type="button"
								aria-pressed={view === tab.id}
								onClick={() => setView(tab.id)}
								className={`flex-1 rounded-md px-2 py-1 text-[11px] font-medium ${
									view === tab.id ? "bg-zinc-700 text-zinc-50" : "text-zinc-400 hover:text-zinc-200"
								}`}
							>
								{tab.label}
							</button>
						))}
					</div>

					{view === "sql" ? (
						<SqlEditor key={database.databaseName} projectId={projectId} tableNames={tables.map((table) => table.name)} />
					) : tables.length === 0 ? (
						<p className="text-xs text-zinc-500">
							No tables yet. Tables are created from migrations/*.sql files in the project. Ask the AI for a data model and it
							will add one.
						</p>
					) : (
						<>
							<div className="flex flex-wrap gap-1.5">
								{tables.map((table) => (
									<button
										key={table.name}
										type="button"
										aria-pressed={activeTable?.name === table.name}
										onClick={() => setSelectedTable(table.name)}
										className={`rounded-md border px-2 py-1 text-left text-[11px] hover:border-indigo-500/60 ${
											activeTable?.name === table.name
												? "border-indigo-500/60 bg-indigo-950/40"
												: "border-zinc-800 bg-zinc-900/60"
										}`}
									>
										<span className="font-mono text-zinc-200">{table.name}</span>{" "}
										<span className="text-zinc-500">{table.rowCount}</span>
									</button>
								))}
							</div>

							{view === "tables" && activeTable && (
								<TableEditor
									key={activeTable.name}
									projectId={projectId}
									versionKey={versionKey}
									tableName={activeTable.name}
								/>
							)}
							{view === "connect" && activeTable && (
								<ConnectGuide
									databaseName={database.databaseName}
									tableName={activeTable.name}
									primaryKey={connectTableQuery.data?.primaryKey ?? null}
									columns={connectTableQuery.data?.columns ?? []}
									onAskAi={onAskAi}
								/>
							)}
						</>
					)}
				</>
			)}
		</div>
	);
}
