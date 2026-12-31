import Editor from "@monaco-editor/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	Check,
	Cloud,
	Code2,
	Copy,
	Download,
	ExternalLink,
	Eye,
	FileCode2,
	ImagePlus,
	Loader2,
	Monitor,
	PanelLeftClose,
	PanelLeftOpen,
	Pencil,
	RefreshCw,
	Rocket,
	Save,
	Search,
	Send,
	Smartphone,
	Sparkles,
	Square,
	X,
} from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { PromptLengthHint, promptLengthOver } from "./prompt-length-hint";
import {
	customDomainSchema,
	importSpecifiersOf,
	isSourceFilePath,
	type GenerationProgressEvent,
	type GenerationStage,
	type ProjectDatabaseAskResult,
	type ProjectResponse,
} from "@hambuilder/shared-types";
import { BuildHistory, UserRequest } from "./build-history";
import {
	LIVE_BUILD_STAGES,
	LiveBuildPanel,
	type LiveActivityEntry,
	type LiveBuildStatus,
	type StageTiming,
} from "./live-build-panel";
import { computeActiveElapsedMs, selectRestoredGenerationRun } from "./live-build-state";
import {
	ApiError,
	attachToGenerationEvents,
	cancelProjectGeneration,
	commitProjectRevision,
	syncProjectDependencies,
	createProjectDatabaseRow,
	deleteProjectDatabaseRow,
	deployProject,
	ensurePreviewDatabaseReady,
	exportProjectBundle,
	generateProjectApp,
	GenerationRequestError,
	type GenerationActivity,
	getProjectBackend,
	getProjectDatabase,
	getProjectDatabaseRow,
	getProjectDatabaseTable,
	listProjectGenerations,
	listProjectVersions,
	listProjectSecrets,
	provisionProjectDatabase,
	resumeProjectGeneration,
	syncPreviewDatabase,
	restoreProjectVersion,
	askProjectDatabase,
	deleteProjectSecret,
	runPreviewAuth,
	runProjectSql,
	updateProject,
	saveProjectMigration,
	saveProjectSecret,
	setPreviewDatabaseEngine,
	updateProjectDatabaseRow,
} from "../lib/api";
import { buildMultiFilePreviewHtml, languageForPath, resolvePreviewTableName } from "../lib/preview";
import { DatabaseRowsPanel, TABLE_PAGE_SIZE } from "./database-rows-panel";
import { CloudDeployPanel } from "./cloud-deploy-panel";
import { VirtualStoragePanel } from "./virtual-storage-panel";
import { requiredSecretNames, usesAuthRoutes } from "../lib/cloud-requirements";
import {
	deletePreviewSecret,
	deletePreviewR2Object,
	getPreviewR2Object,
	insertPreviewRow,
	listPreviewFiles,
	listPreviewR2Objects,
	putPreviewR2Object,
	readPreviewSecretsForWorker,
	runPreviewD1Batch,
	runPreviewD1Exec,
	runPreviewD1Statement,
	runPreviewPgQuery,
	runPreviewQuestion,
	listPreviewSecrets,
	savePreviewSecret,
	type PreviewD1Mode,
} from "../lib/preview-database";
import { answerPreviewFilesRequest } from "../lib/preview-files";
import { getProjectEnvironments } from "../lib/api";

type ViewMode = "preview" | "code";
type DeviceMode = "desktop" | "mobile";
type LeftTab = "build" | "database";
type DatabaseSection = "overview" | "tables" | "sql" | "secret" | "auth" | "storage" | "deploy";
type CloudEnvironment = "preview" | "production";
type GenerationFileActivity = { path: string; action: "Editing" | "Adding" };

// Short, human-readable line for one live build event (read, write, repair, done, retry, checkpoint, validate).
function describeActivity(activity: GenerationActivity): string {
	switch (activity.kind) {
		case "plan":
			return activity.message ?? "Planned the app files.";
		case "read":
			return `Reading ${activity.path}`;
		case "write":
			return `Writing ${activity.path}`;
		case "repair":
			return `Fixing errors in ${activity.path}`;
		case "done":
			return `Finished ${activity.path}`;
		case "retry":
			return activity.message ?? "Retrying.";
		case "checkpoint":
			return activity.message ?? "Saved generation checkpoint.";
		case "validate":
			return activity.message ?? (activity.path ? `Validated ${activity.path}` : "Validated dependencies and integration.");
	}
}

type ChatImage = {
	id: string;
	mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
	data: string;
	previewUrl: string;
	previewMediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
	previewData: string;
};

const MAX_INLINE_PREVIEW_BASE64_CHARS = 90_000;
const MAX_PREVIEW_EDGE_PX = 640;

async function createCompactImagePreview(
	file: File,
	fallback: { mediaType: ChatImage["mediaType"]; data: string },
): Promise<{ mediaType: ChatImage["mediaType"]; data: string }> {
	if (fallback.data.length <= MAX_INLINE_PREVIEW_BASE64_CHARS || typeof document === "undefined") {
		return fallback;
	}
	const objectUrl = URL.createObjectURL(file);
	try {
		const image = await new Promise<HTMLImageElement>((resolve, reject) => {
			const el = new Image();
			el.onload = () => resolve(el);
			el.onerror = () => reject(new Error("Failed to decode image"));
			el.src = objectUrl;
		});
		const maxSide = Math.max(image.naturalWidth || 1, image.naturalHeight || 1);
		const scale = maxSide > MAX_PREVIEW_EDGE_PX ? MAX_PREVIEW_EDGE_PX / maxSide : 1;
		const width = Math.max(1, Math.round((image.naturalWidth || 1) * scale));
		const height = Math.max(1, Math.round((image.naturalHeight || 1) * scale));
		const canvas = document.createElement("canvas");
		canvas.width = width;
		canvas.height = height;
		const context = canvas.getContext("2d");
		if (!context) return fallback;
		context.drawImage(image, 0, 0, width, height);
		const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
		const data = dataUrl.split(",")[1];
		if (!data) return fallback;
		return { mediaType: "image/jpeg", data };
	} catch {
		return fallback;
	} finally {
		URL.revokeObjectURL(objectUrl);
	}
}

const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_CHAT_IMAGES = 4;
const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;

// Reads a file as base64 without the data: URL prefix, which is the format the API expects.
function readAsBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

// Stage metadata lives in LIVE_BUILD_STAGES (imported from ./live-build-panel).

const DATABASE_SECTIONS: { id: DatabaseSection; label: string }[] = [
	{ id: "overview", label: "Overview" },
	{ id: "tables", label: "Tables" },
	{ id: "sql", label: "SQL editor" },
	{ id: "secret", label: "Secret" },
	{ id: "auth", label: "Auth" },
	{ id: "storage", label: "Storage" },
	{ id: "deploy", label: "Deploy" },
];

// Production runs on Cloudflare only for these sections. The rest of the cloud is in the Preview environment.
const PRODUCTION_CLOUD_SECTIONS: DatabaseSection[] = ["overview", "secret", "deploy"];

type PreviewApiRequest = { type: string; id: number; method: string; pathname: string; search?: string; body: string | null };

// Sign-in tokens for each project's preview, held only in this tab. A reload signs the preview out.
const previewAuthTokens = new Map<string, string>();

// Mirrors RESERVED_TABLE_NAMES in the API: credential and session tables are never served by the generic preview API.
const RESERVED_PREVIEW_TABLES = ["users", "sessions", "files", "app_meta"];

function previewAuthAction(method: string, route: string | undefined): "signup" | "login" | "logout" | "me" | null {
	if (method === "POST" && (route === "signup" || route === "login" || route === "logout")) return route;
	if (method === "GET" && route === "me") return "me";
	return null;
}

async function answerPreviewAuthRequest(
	projectId: string,
	method: string,
	route: string | undefined,
	body: string | null,
): Promise<{ status: number; body: unknown }> {
	const action = previewAuthAction(method, route);
	if (!action) {
		return { status: 404, body: { error: `No preview route for ${method} /api/auth/${route ?? ""}.` } };
	}
	const values = (body ? JSON.parse(body) : null) ?? {};
	try {
		const result = await runPreviewAuth(projectId, {
			action,
			email: typeof values.email === "string" ? values.email : undefined,
			password: typeof values.password === "string" ? values.password : undefined,
			name: typeof values.name === "string" ? values.name : undefined,
			token: previewAuthTokens.get(projectId),
		});
		if (action === "logout") previewAuthTokens.delete(projectId);
		else if (result.token) previewAuthTokens.set(projectId, result.token);
		return { status: action === "signup" ? 201 : 200, body: { user: result.user } };
	} catch (error) {
		if (error instanceof ApiError) return { status: error.status, body: { error: error.message } };
		throw error;
	}
}

// Nested routes such as /api/rooms/:id/messages list or add the child rows whose <parent>_id column holds :id.
// The preview runs no server code, so this covers the parent-child shape generated routes use.
const SAFE_PREVIEW_COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;
async function answerPreviewNestedRequest(
	projectId: string,
	method: string,
	pathname: string,
	segments: string[],
	body: string | null,
): Promise<{ status: number; body: unknown }> {
	const [parent, parentId, child] = segments;
	const notFound = { status: 404, body: { error: `No preview route for ${pathname}.` } };
	const database = await getProjectDatabase(projectId);
	const childTable = database.provisioned
		? resolvePreviewTableName(child, database.tables.map((table) => table.name))
		: null;
	if (!childTable || RESERVED_PREVIEW_TABLES.includes(childTable)) return notFound;
	const foreignKey = `${parent.replace(/ies$/, "y").replace(/s$/, "")}_id`;
	if (!SAFE_PREVIEW_COLUMN.test(foreignKey)) return notFound;
	const table = await getProjectDatabaseTable(projectId, childTable);
	if (!table.columns.includes(foreignKey)) return notFound;

	if (method === "GET") {
		const result = await runPreviewQuestion(
			projectId,
			`SELECT * FROM "${childTable}" WHERE "${foreignKey}" = '${parentId.replace(/'/g, "''")}' LIMIT 100`,
		);
		return { status: 200, body: result.rows };
	}
	if (method === "POST") {
		const parsed: unknown = body ? JSON.parse(body) : {};
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { status: 400, body: { error: "Request body must be a JSON object." } };
		}
		const row = await insertPreviewRow(projectId, childTable, { ...(parsed as Record<string, unknown>), [foreignKey]: parentId });
		return { status: 201, body: row };
	}
	return { status: 405, body: { error: `${method} is not supported for ${pathname}.` } };
}

// Answers a request from the generated app's preview from the project's preview database.
// /api/health is always ok; /api/realtime/<table>[/<afterId>] polls new rows; /api/<table>[/<rowKey>] maps to rows.
async function answerPreviewApiRequest(
	projectId: string,
	method: string,
	pathname: string,
	search: string | undefined,
	body: string | null,
): Promise<{ status: number; body: unknown }> {
	await ensurePreviewDatabaseReady(projectId);
	const params = new URLSearchParams(search ?? "");
	const segments = pathname.replace(/^\/api\//, "").split("/").filter(Boolean).map(decodeURIComponent);
	if (segments.length === 1 && segments[0] === "health" && method === "GET") {
		return { status: 200, body: { status: "ok" } };
	}
	if (
		method === "GET" &&
		((segments[0] === "realtime" && (segments.length === 2 || segments.length === 3)) ||
			(segments.length === 2 && segments[1] === "realtime"))
	) {
		const database = await getProjectDatabase(projectId);
		const tableNames = database.tables.map((t) => t.name);
		const targetSegment = segments[0] === "realtime" ? segments[1] : segments[0];
		const targetTable = database.provisioned
			? resolvePreviewTableName(targetSegment, tableNames)
			: null;
		if (!targetTable || RESERVED_PREVIEW_TABLES.includes(targetTable)) {
			return { status: 404, body: { error: `No preview table matches ${pathname}.` } };
		}
		const tableInfo = await getProjectDatabaseTable(projectId, targetTable, { limit: 1, offset: 0 });
		const afterRaw =
			(segments[0] === "realtime" ? segments[2] : undefined) ??
			params.get("afterId") ??
			params.get("after") ??
			"";
		const afterNum = Number(afterRaw);
		const hasId = tableInfo.columns.includes("id");
		if (hasId && afterRaw !== "" && Number.isFinite(afterNum)) {
			const result = await runPreviewQuestion(
				projectId,
				`SELECT * FROM "${targetTable}" WHERE "id" > ${Math.floor(afterNum)} ORDER BY "id" ASC LIMIT 100`,
			);
			return { status: 200, body: result.rows };
		}
		const page = await getProjectDatabaseTable(projectId, targetTable, {
			limit: 100,
			offset: 0,
			sort: hasId ? "id" : undefined,
			direction: "asc",
		});
		return { status: 200, body: page.rows };
	}
	if (segments.length === 3) {
		return answerPreviewNestedRequest(projectId, method, pathname, segments, body);
	}
	if (segments.length === 0 || segments.length > 2) {
		return { status: 404, body: { error: `No preview route for ${pathname}.` } };
	}

	const [resource, rowKey] = segments;
	if (resource === "auth") {
		return answerPreviewAuthRequest(projectId, method, rowKey, body);
	}
	if (resource === "files") {
		return answerPreviewFilesRequest(projectId, method, rowKey, body);
	}
	const database = await getProjectDatabase(projectId);
	const tableName = database.provisioned
		? resolvePreviewTableName(resource, database.tables.map((table) => table.name))
		: null;
	if (!tableName) {
		return { status: 404, body: { error: `No preview table matches /api/${resource}.` } };
	}

	if (RESERVED_PREVIEW_TABLES.includes(tableName)) {
		return { status: 403, body: { error: `/api/${resource} is reserved for sign-in and is not served by the preview API.` } };
	}

	let values: Record<string, unknown> = {};
	if (body) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			return { status: 400, body: { error: "Request body must be valid JSON." } };
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { status: 400, body: { error: "Request body must be a JSON object." } };
		}
		values = parsed as Record<string, unknown>;
	}

	const methodNotAllowed = { status: 405, body: { error: `${method} is not supported for ${pathname}.` } };
	switch (method) {
		case "GET":
			if (rowKey === undefined) {
				const rawLimit = Number(params.get("limit"));
				const rawOffset = Number(params.get("offset"));
				const dirParam = (params.get("direction") ?? params.get("order") ?? "").toLowerCase();
				const afterRaw = params.get("afterId") ?? params.get("after");
				if (afterRaw !== null && Number.isFinite(Number(afterRaw))) {
					const tableInfo = await getProjectDatabaseTable(projectId, tableName, { limit: 1, offset: 0 });
					if (tableInfo.columns.includes("id")) {
						const res = await runPreviewQuestion(
							projectId,
							`SELECT * FROM "${tableName}" WHERE "id" > ${Math.floor(Number(afterRaw))} ORDER BY "id" ASC LIMIT 100`,
						);
						return { status: 200, body: res.rows };
					}
				}
				return {
					status: 200,
					body: (
						await getProjectDatabaseTable(projectId, tableName, {
							limit: Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, rawLimit) : 100,
							offset: Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0,
							search: params.get("search") ?? params.get("q") ?? undefined,
							sort: params.get("sort") ?? undefined,
							direction: dirParam === "asc" || dirParam === "desc" ? dirParam : undefined,
						})
					).rows,
				};
			}
			return { status: 200, body: await getProjectDatabaseRow(projectId, tableName, rowKey) };
		case "POST":
			if (rowKey !== undefined) return methodNotAllowed;
			return { status: 201, body: await createProjectDatabaseRow(projectId, tableName, values) };
		case "PATCH":
		case "PUT":
			if (rowKey === undefined) return methodNotAllowed;
			return { status: 200, body: await updateProjectDatabaseRow(projectId, tableName, rowKey, values) };
		case "DELETE":
			if (rowKey === undefined) return methodNotAllowed;
			return { status: 200, body: await deleteProjectDatabaseRow(projectId, tableName, rowKey) };
		default:
			return methodNotAllowed;
	}
}

function formatCell(value: unknown): string {
	if (value === null || value === undefined) return "NULL";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

function DataGrid({ columns, rows }: { columns: string[]; rows: Record<string, unknown>[] }) {
	return (
		<div className="max-h-96 overflow-auto rounded-md border border-zinc-800">
			<table className="min-w-full text-left text-[11px]">
				<thead className="sticky top-0 bg-zinc-900 text-zinc-400">
					<tr>
						{columns.map((column) => (
							<th key={column} className="whitespace-nowrap px-2 py-1 font-mono font-medium">
								{column}
							</th>
						))}
					</tr>
				</thead>
				<tbody className="text-zinc-200">
					{rows.map((row, rowIndex) => (
						<tr key={rowIndex} className="border-t border-zinc-800">
							{columns.map((column) => (
								<td key={column} className="max-w-48 truncate whitespace-nowrap px-2 py-1 font-mono">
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

function FeatureStatusPanel({
	title,
	enabled,
	description,
	rowLabel,
	rowCount,
	routes,
	snippet,
	missingHint,
	previewNote,
	footer,
}: {
	title: string;
	enabled: boolean;
	description: string;
	rowLabel: string;
	rowCount: number | undefined;
	routes: { method: string; path: string }[];
	snippet: string;
	missingHint: string;
	previewNote: string;
	footer?: ReactNode;
}) {
	if (!enabled) {
		return <p className="text-xs text-zinc-500">{missingHint}</p>;
	}
	return (
		<div className="space-y-2">
			<div className="grid grid-cols-2 gap-2">
				<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
					<div className="text-[10px] uppercase text-zinc-500">{title}</div>
					<div className="mt-0.5 text-xs text-emerald-300">Connected</div>
				</div>
				<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
					<div className="text-[10px] uppercase text-zinc-500">{rowLabel}</div>
					<div className="mt-0.5 text-xs text-zinc-200">{rowCount ?? "Not created yet"}</div>
				</div>
			</div>
			<p className="text-[11px] text-zinc-500">{description}</p>
			<ul className="space-y-1">
				{routes.map((route) => (
					<li
						key={`${route.method} ${route.path}`}
						className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5 font-mono text-[11px]"
					>
						<span className="w-12 shrink-0 font-semibold text-emerald-300">{route.method}</span>
						<span className="break-all text-zinc-200">{route.path}</span>
					</li>
				))}
			</ul>
			<div className="text-xs font-semibold text-zinc-300">Connect from the frontend</div>
			<pre className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">{snippet}</pre>
			{footer}
			<p className="text-[11px] text-zinc-500">{previewNote}</p>
		</div>
	);
}

const QUICK_STUDIO_STARTERS = [
	{
		label: "Expense Ledger",
		prompt: "Build a multi-category expense ledger with monthly budgets, CSV export, and category chart.",
	},
	{
		label: "Team CRM",
		prompt: "Build a B2B pipeline CRM with Kanban stages, account detail drawer, and activity notes.",
	},
	{
		label: "SaaS Analytics",
		prompt: "Build a SaaS metrics dashboard with MRR chart, cohort table, and plan filter controls.",
	},
	{
		label: "Dark Workspace",
		prompt: "Build a dark monospace developer workspace with searchable issue list, board view, and Cmd+K palette.",
	},
];

const SIDEBAR_MIN_WIDTH = 320;
const SIDEBAR_MAX_WIDTH = 560;
const SIDEBAR_DEFAULT_WIDTH = 392;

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
	const queryClient = useQueryClient();
	const [input, setInput] = useState(autoRun ? "" : (initialPrompt ?? ""));
	const [chatImages, setChatImages] = useState<ChatImage[]>([]);
	const [imageNotice, setImageNotice] = useState("");
	const imageFileInputRef = useRef<HTMLInputElement | null>(null);
	const [leftTab, setLeftTab] = useState<LeftTab>("build");
	const [viewMode, setViewMode] = useState<ViewMode>("preview");
	const [deviceMode, setDeviceMode] = useState<DeviceMode>("desktop");
	const [mobilePane, setMobilePane] = useState<"studio" | "workspace">("studio");
	const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
	const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
		if (typeof window === "undefined") return SIDEBAR_DEFAULT_WIDTH;
		const saved = Number(window.localStorage.getItem("hb.studio.sidebarWidth"));
		return Number.isFinite(saved) && saved >= SIDEBAR_MIN_WIDTH && saved <= SIDEBAR_MAX_WIDTH
			? saved
			: SIDEBAR_DEFAULT_WIDTH;
	});
	const [isResizingSidebar, setIsResizingSidebar] = useState(false);
	const [fileSearch, setFileSearch] = useState("");
	const [copiedPath, setCopiedPath] = useState<string | null>(null);
	const [peekPreviousPreview, setPeekPreviousPreview] = useState(false);
	const [previewKey, setPreviewKey] = useState(0);
	const [selectedPath, setSelectedPath] = useState<string>("");
	const [draftFiles, setDraftFiles] = useState<Record<string, string>>({});
	const [dirtyPaths, setDirtyPaths] = useState<Set<string>>(new Set());
	const [deployedUrl, setDeployedUrl] = useState<string | null>(null);
	const [streamedFiles, setStreamedFiles] = useState<GenerationFileActivity[]>([]);
	const [activityLog, setActivityLog] = useState<LiveActivityEntry[]>([]);
	const activityCounterRef = useRef(0);
	const streamEpochRef = useRef(0);
	const terminalReachedRef = useRef(false);
	const cancelRequestedRef = useRef(false);
	const activeRunIdRef = useRef<string | null>(null);
	const generationStageRef = useRef<GenerationStage>("analyzing_requirements");
	const activeBaseMsRef = useRef(0);
	const segmentClientStartedAtRef = useRef<number | null>(null);
	const resumeLockRef = useRef(false);

	const [liveStatus, setLiveStatus] = useState<"idle" | LiveBuildStatus>("idle");
	const [stageTimings, setStageTimings] = useState<Record<string, StageTiming>>({});
	const [activeBaseMs, setActiveBaseMs] = useState(0);
	const [segmentClientStartedAt, setSegmentClientStartedAt] = useState<number | null>(null);
	const [frozenActiveMs, setFrozenActiveMs] = useState<number | null>(null);
	const [pausedBaseMs, setPausedBaseMs] = useState(0);
	const [pausedClientAt, setPausedClientAt] = useState<number | null>(null);
	const [lastCompletedStage, setLastCompletedStage] = useState<GenerationStage | null>(null);
	const [resumingRunId, setResumingRunId] = useState<string | null>(null);
	const [activeFiles, setActiveFiles] = useState<string[]>([]);
	const [stepProgress, setStepProgress] = useState<{ completed: number; total: number; unit: string } | null>(null);
	const [waitingOnModel, setWaitingOnModel] = useState(false);
	const [requestLabel, setRequestLabel] = useState<string | null>(null);
	const [currentItem, setCurrentItem] = useState<string | null>(null);
	const [lastHeartbeatAt, setLastHeartbeatAt] = useState<number | null>(null);
	const [connectionState, setConnectionState] = useState<"connected" | "disconnected">("connected");
	const [generationErrorDetail, setGenerationErrorDetail] = useState<{
		message: string | null;
		reason: string | null;
		failedPhase: string | null;
		resumable: boolean;
		resumeAfterAt?: string | null;
	} | null>(null);
	const [activeBuildPrompt, setActiveBuildPrompt] = useState("");
	const [activeBuildImages, setActiveBuildImages] = useState<
		{ mediaType: ChatImage["mediaType"]; data: string }[]
	>([]);

	function appendActivity(epoch: number, activity: GenerationActivity) {
		if (epoch !== streamEpochRef.current || terminalReachedRef.current) return;
		const text = describeActivity(activity);
		const id = ++activityCounterRef.current;
		const now = Date.now();
		const timestamp = activity.timestamp ?? now;
		const elapsedMs = computeActiveElapsedMs({
			isActive: true,
			baseActiveMs: activeBaseMsRef.current,
			segmentClientStartedAt: segmentClientStartedAtRef.current,
			frozenActiveMs: null,
			nowMs: now,
		});
		setActivityLog((items) => [
			...items.slice(-199),
			{
				id,
				kind: activity.kind,
				path: activity.path,
				text,
				timestamp,
				elapsedMs,
			},
		]);
	}
	const [generationStage, setGenerationStage] = useState<GenerationStage>("analyzing_requirements");
	const [generationCounts, setGenerationCounts] = useState<{ completedFiles?: number; totalPlannedFiles?: number }>({});
	const [activeRunId, setActiveRunId] = useState<string | null>(null);
	const [visitedStages, setVisitedStages] = useState<Set<GenerationStage>>(() => new Set(["analyzing_requirements"]));
	const buildAbortControllerRef = useRef<AbortController | null>(null);
	const autoAttachedRunIdRef = useRef<string | null>(null);
	const buildFeedScrollRef = useRef<HTMLDivElement | null>(null);
	const activeBuildPromptRef = useRef("");
	const activeBuildImagesRef = useRef<{ mediaType: ChatImage["mediaType"]; data: string }[]>([]);

	const versionsQuery = useQuery({
		queryKey: ["project-versions", projectId],
		queryFn: () => listProjectVersions(projectId),
		enabled: Boolean(projectId),
	});

	const currentVersionId = versionsQuery.data?.currentVersionId ?? null;

	const generationsQuery = useQuery({
		queryKey: ["project-generations", projectId],
		queryFn: () => listProjectGenerations(projectId),
		enabled: Boolean(projectId),
		refetchInterval: (query) => {
			if (liveStatus !== "idle") return false;
			const restored = selectRestoredGenerationRun(query.state.data ?? [], currentVersionId);
			return restored?.status === "running" || restored?.status === "queued" ? 1500 : false;
		},
	});

	// Derive displayed progress state: live stream state takes precedence; on refresh/reload before a live
	// session starts, restore the relevant in-progress, queued, paused, failed, or cancelled run from server records.
	const restoredRun =
		liveStatus === "idle"
			? selectRestoredGenerationRun(generationsQuery.data ?? [], currentVersionId)
			: null;

	const restoredLockRunning = Boolean(
		restoredRun && (restoredRun.status === "queued" || (restoredRun.status === "running" && restoredRun.lockHeld)),
	);

	const panelStatus: LiveBuildStatus | null =
		liveStatus !== "idle"
			? liveStatus
			: restoredRun
				? restoredRun.status === "queued"
					? "running"
					: restoredRun.status === "running"
						? restoredRun.lockHeld
							? "running"
							: "paused"
						: restoredRun.status === "paused"
							? "paused"
							: restoredRun.status === "cancelled"
								? "cancelled"
								: "failed"
				: null;

	const inferRestoredStage = (run: (typeof restoredRun) | undefined): GenerationStage => {
		if (!run) return "analyzing_requirements";
		const candidate = run.currentStage;
		if (candidate && LIVE_BUILD_STAGES.some((stage) => stage.id === candidate)) {
			return candidate;
		}
		if (run.failedPhase && LIVE_BUILD_STAGES.some((stage) => stage.id === run.failedPhase)) {
			return run.failedPhase as GenerationStage;
		}
		if (run.stageDurationsMs) {
			let latest: GenerationStage | null = null;
			for (const stage of LIVE_BUILD_STAGES) {
				if (stage.id !== "completed" && Object.prototype.hasOwnProperty.call(run.stageDurationsMs, stage.id)) {
					latest = stage.id;
				}
			}
			if (latest) return latest;
		}
		return (run.completedFiles ?? 0) > 0 ? "generating_files" : "analyzing_requirements";
	};
	const panelStage: GenerationStage =
		liveStatus !== "idle" ? generationStage : inferRestoredStage(restoredRun);

	const panelLastCompletedStage =
		liveStatus !== "idle" ? lastCompletedStage : (restoredRun?.lastCompletedStage ?? null);

	const restoredStageTimings: Record<string, StageTiming> = {};
	if (liveStatus === "idle" && restoredRun) {
		for (const [stageKey, ms] of Object.entries(restoredRun.stageDurationsMs ?? {})) {
			restoredStageTimings[stageKey] =
				restoredLockRunning && stageKey === panelStage
					? { accumulatedMs: ms, startedAt: generationsQuery.dataUpdatedAt || undefined }
					: { accumulatedMs: ms, endedAt: 1 };
		}
		if (restoredLockRunning && !restoredStageTimings[panelStage]) {
			restoredStageTimings[panelStage] = { accumulatedMs: 0, startedAt: generationsQuery.dataUpdatedAt || undefined };
		}
	}

	const visibleGenerationStages = LIVE_BUILD_STAGES.filter(
		(stage) =>
			(stage.id !== "planning_backend" && stage.id !== "repairing_errors") ||
			(liveStatus !== "idle"
				? visitedStages.has(stage.id)
				: Boolean(restoredRun?.stageDurationsMs?.[stage.id])) ||
			panelStage === stage.id ||
			panelLastCompletedStage === stage.id,
	);
	const panelCompletedFiles =
		liveStatus !== "idle" ? (generationCounts.completedFiles ?? streamedFiles.length) : (restoredRun?.completedFiles ?? 0);
	const panelTotalPlannedFiles =
		liveStatus !== "idle" ? (generationCounts.totalPlannedFiles ?? 0) : (restoredRun?.totalPlannedFiles ?? 0);
	const panelActiveBaseMs =
		liveStatus !== "idle" ? activeBaseMs : (restoredRun?.activeElapsedMs ?? 0);
	const panelSegmentClientStartedAt =
		liveStatus !== "idle"
			? segmentClientStartedAt
			: restoredLockRunning
				? (generationsQuery.dataUpdatedAt || null)
				: null;
	const panelFrozenActiveMs =
		liveStatus !== "idle"
			? frozenActiveMs
			: restoredLockRunning
				? null
				: (restoredRun?.activeElapsedMs ?? 0);
	const panelPausedBaseMs =
		liveStatus !== "idle" ? pausedBaseMs : (restoredRun?.pausedDurationMs ?? 0);
	const panelPausedClientAt =
		liveStatus !== "idle"
			? pausedClientAt
			: restoredRun && restoredRun.status === "paused"
				? (generationsQuery.dataUpdatedAt || null)
				: null;
	const panelConnectionState: "connected" | "disconnected" =
		liveStatus !== "idle" ? connectionState : "disconnected";
	const panelRequestLabel =
		liveStatus !== "idle"
			? requestLabel
			: restoredRun
				? restoredRun.status === "queued"
					? "Queued — waiting for an available build worker…"
					: restoredRun.status === "running"
						? restoredRun.lockHeld
							? "Build active in another session…"
							: "Checking interrupted build checkpoint…"
						: restoredRun.status === "paused"
							? "Build paused at saved checkpoint."
							: restoredRun.status === "cancelled"
								? "Build stopped at saved checkpoint."
								: "Build did not complete."
				: null;
	const panelErrorMessage =
		liveStatus !== "idle"
			? (generationErrorDetail?.message ?? null)
			: (restoredRun?.errorMessage ??
				(restoredRun?.status === "paused"
					? "Previous build session was interrupted. Completed phases and files are preserved — resume to continue."
					: null));
	const panelFailureReason =
		liveStatus !== "idle" ? (generationErrorDetail?.reason ?? null) : (restoredRun?.failureReason ?? null);
	const panelFailedPhase =
		liveStatus !== "idle"
			? (generationErrorDetail?.failedPhase ?? null)
			: (restoredRun?.failedPhase ??
				(restoredRun && (restoredRun.status === "cancelled" || restoredRun.status === "failed")
					? panelStage
					: null));
	const panelResumable =
		liveStatus !== "idle"
			? (generationErrorDetail?.resumable ?? false)
			: Boolean(
					restoredRun &&
						(restoredRun.status !== "running" || !restoredRun.lockHeld) &&
						restoredRun.resumable,
				);
	const resumeTargetRunId = activeRunId ?? restoredRun?.id ?? null;

	useEffect(() => {
		if (leftTab !== "build" || !panelStatus) return;
		const el = buildFeedScrollRef.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
	}, [leftTab, panelStatus, generationStage, liveStatus, versionsQuery.data?.versions?.length]);

	const databaseQuery = useQuery({
		queryKey: ["project-database", projectId, currentVersionId],
		queryFn: () => getProjectDatabase(projectId),
		enabled: Boolean(projectId) && leftTab === "database",
	});

	// The browser database gets each version's migrations as soon as the version is current, so the preview works
	// even when the Database tab is closed.
	const databaseSyncQuery = useQuery({
		queryKey: ["project-database-sync", projectId, currentVersionId],
		queryFn: () => provisionProjectDatabase(projectId),
		enabled: Boolean(projectId && currentVersionId),
		retry: false,
	});
	const database = (leftTab === "database" ? databaseQuery.data : undefined) ?? databaseSyncQuery.data ?? databaseQuery.data;
	const databaseError = databaseSyncQuery.error ?? databaseQuery.error ?? null;

	// Static projects have no worker, so they get no Database tab.
	const backendQuery = useQuery({
		queryKey: ["project-backend", projectId, currentVersionId],
		queryFn: () => getProjectBackend(projectId),
		enabled: Boolean(projectId && currentVersionId),
	});
	// The sample uses the project's real table and GET route, falling back to generic text when none exist.
	const connectTable = database?.tables[0]?.name ?? "your_table";
	const apiRoute = backendQuery.data?.routes.find(
		(route) =>
			route.method === "GET" &&
			route.path.startsWith("/api/") &&
			!route.path.startsWith("/api/auth") &&
			!route.path.includes(":"),
	)?.path;
	const [databaseSection, setDatabaseSection] = useState<DatabaseSection>("overview");
	const [sqlDraft, setSqlDraft] = useState<string | null>(null);
	const sqlMutation = useMutation({
		mutationFn: (sql: string) => runProjectSql(projectId, sql),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["project-database"] });
			void queryClient.invalidateQueries({ queryKey: ["project-database-table"] });
		},
	});

	const [migrationName, setMigrationName] = useState("");
	const saveMigrationMutation = useMutation({
		mutationFn: (request: { name: string; sql: string }) => saveProjectMigration(projectId, request),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["project-database"] });
			void queryClient.invalidateQueries({ queryKey: ["project-versions", projectId] });
		},
	});

	// Cloud environment: Preview is the virtual cloud in this browser; Production is the deployed Cloudflare environment.
	const [cloudEnvironment, setCloudEnvironment] = useState<CloudEnvironment>("preview");
	const isPreviewCloud = cloudEnvironment === "preview";
	const environmentsQuery = useQuery({
		queryKey: ["project-environments", projectId],
		queryFn: () => getProjectEnvironments(projectId),
		enabled: Boolean(projectId),
	});
	const activeProject = projects.find((p) => p.id === projectId);
	const activeCloudTier: "normal" | "pro" =
		(environmentsQuery.data?.cloudTier ?? activeProject?.cloudTier ?? "normal") === "pro" ? "pro" : "normal";
	const sqlText =
		sqlDraft ??
		(activeCloudTier === "pro"
			? "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public';"
			: "SELECT name FROM sqlite_master WHERE type = 'table';");
	const switchCloudTier = useMutation({
		mutationFn: (tier: "normal" | "pro") => updateProject(projectId, { cloudTier: tier }),
		onSuccess: async (updated) => {
			setPreviewDatabaseEngine(projectId, updated.cloudTier === "pro" ? "pglite" : "sqlite");
			setSqlDraft(null);
			await queryClient.invalidateQueries({ queryKey: ["projects"] });
			await queryClient.invalidateQueries({ queryKey: ["project-environments", projectId] });
			await queryClient.invalidateQueries({ queryKey: ["project-database", projectId] });
		},
	});
	useEffect(() => {
		setPreviewDatabaseEngine(projectId, activeCloudTier === "pro" ? "pglite" : "sqlite");
	}, [projectId, activeCloudTier]);
	const previewFilesQuery = useQuery({
		queryKey: ["preview-files", projectId],
		queryFn: () => listPreviewFiles(projectId),
		enabled: Boolean(projectId) && isPreviewCloud,
	});

	const [secretName, setSecretName] = useState("");
	const [secretValue, setSecretValue] = useState("");
	const secretsQuery = useQuery({
		queryKey: ["project-secrets", projectId, cloudEnvironment],
		queryFn: () => (isPreviewCloud ? listPreviewSecrets(projectId) : listProjectSecrets(projectId)),
		enabled: Boolean(projectId),
	});
	const saveSecretMutation = useMutation({
		mutationFn: () =>
			isPreviewCloud
				? savePreviewSecret(projectId, secretName.trim(), secretValue)
				: saveProjectSecret(projectId, secretName.trim(), secretValue),
		onSuccess: () => {
			setSecretName("");
			setSecretValue("");
			void queryClient.invalidateQueries({ queryKey: ["project-secrets", projectId] });
		},
	});
	const deleteSecretMutation = useMutation({
		mutationFn: (name: string) =>
			isPreviewCloud ? deletePreviewSecret(projectId, name) : deleteProjectSecret(projectId, name),
		onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["project-secrets", projectId] }),
	});

	const [chatMode, setChatMode] = useState<"build" | "ask">("build");
	const [askAnswer, setAskAnswer] = useState<{ question: string; result: ProjectDatabaseAskResult } | null>(null);
	const askMutation = useMutation({
		mutationFn: (question: string) => askProjectDatabase(projectId, question),
		onSuccess: (result, question) => {
			setAskAnswer({ question, result });
			setInput("");
		},
	});

	const [selectedTable, setSelectedTable] = useState<string | null>(null);
	const [tableOffset, setTableOffset] = useState(0);
	const [tableSearch, setTableSearch] = useState("");
	const [tableSort, setTableSort] = useState<string | null>(null);
	const [tableDirection, setTableDirection] = useState<"asc" | "desc">("asc");
	const tableQuery = useQuery({
		queryKey: ["project-database-table", projectId, currentVersionId, selectedTable, tableOffset, tableSearch, tableSort, tableDirection],
		queryFn: () =>
			getProjectDatabaseTable(projectId, selectedTable ?? "", {
				limit: TABLE_PAGE_SIZE,
				offset: tableOffset,
				search: tableSearch || undefined,
				sort: tableSort ?? undefined,
				direction: tableDirection,
			}),
		enabled: Boolean(selectedTable && database?.provisioned),
	});

	const bundleQuery = useQuery({
		queryKey: ["project-bundle", projectId, currentVersionId],
		queryFn: () => exportProjectBundle(projectId, currentVersionId ?? undefined),
		enabled: Boolean(projectId && currentVersionId),
	});

	useEffect(() => {
		if (!bundleQuery.data) return;
		const map: Record<string, string> = {};
		for (const file of bundleQuery.data.files) {
			map[file.path] = file.content;
		}
		setDraftFiles(map);
		setDirtyPaths(new Set());
		setSelectedPath((prev) =>
			prev && prev in map
				? prev
				: (map["src/App.tsx"] ? "src/App.tsx" : Object.keys(map)[0] ?? ""),
		);
		// Packages the code imports but package.json does not list are declared before the preview loads.
		void repairDependencies(map, `load:${currentVersionId ?? ""}`);
	}, [bundleQuery.data]);

	const handleStageUpdate = (epoch: number, event: GenerationProgressEvent) => {
		if (epoch !== streamEpochRef.current || terminalReachedRef.current) return;
		const now = event.timestamp ?? Date.now();
		const isTerminalPhase =
			event.phaseStatus === "completed" ||
			event.phaseStatus === "paused" ||
			event.phaseStatus === "cancelled" ||
			event.phaseStatus === "failed";
		setLastHeartbeatAt(now);
		setConnectionState("connected");

		if (!isTerminalPhase && event.priorActiveMs !== undefined) {
			activeBaseMsRef.current = event.priorActiveMs;
			setActiveBaseMs(event.priorActiveMs);
		}
		if (event.pausedDurationMs !== undefined) {
			setPausedBaseMs(event.pausedDurationMs);
		}
		if (event.lastCompletedStage !== undefined) {
			setLastCompletedStage(event.lastCompletedStage);
		}

		if (event.heartbeat || event.phaseStatus === "heartbeat") {
			return;
		}

		const prevStage = generationStageRef.current;
		const nextStage: GenerationStage =
			event.stage === "cancelled" || event.stage === "failed" ? prevStage : event.stage;
		generationStageRef.current = nextStage;
		setGenerationStage(nextStage);
		setVisitedStages((prev) => {
			if (prev.has(nextStage)) return prev;
			const next = new Set(prev);
			next.add(nextStage);
			return next;
		});

		setStageTimings((prev) => {
			const next: Record<string, StageTiming> = { ...prev };
			if (event.stageDurationsMs) {
				for (const [stageKey, ms] of Object.entries(event.stageDurationsMs)) {
					const existing = next[stageKey];
					if (stageKey === nextStage && prevStage === nextStage && existing?.startedAt) {
						next[stageKey] = { ...existing, accumulatedMs: ms };
					} else if (stageKey !== nextStage) {
						next[stageKey] = { accumulatedMs: ms, endedAt: existing?.endedAt ?? now };
					} else {
						next[stageKey] = { accumulatedMs: ms, startedAt: now };
					}
				}
			}
			if (prevStage !== nextStage && next[prevStage] && !next[prevStage].endedAt) {
				const prevEntry = next[prevStage];
				const prevAcc =
					event.stageDurationsMs?.[prevStage] ??
					(prevEntry.accumulatedMs ?? 0) + (prevEntry.startedAt ? Math.max(0, now - prevEntry.startedAt) : 0);
				next[prevStage] = { accumulatedMs: prevAcc, endedAt: now };
			}
			if (!next[nextStage]) {
				next[nextStage] = {
					accumulatedMs: event.stageDurationsMs?.[nextStage] ?? 0,
					startedAt: now,
				};
			} else if (
				event.phaseStatus === "completed" ||
				event.phaseStatus === "paused" ||
				event.phaseStatus === "cancelled" ||
				event.phaseStatus === "failed"
			) {
				const cur = next[nextStage];
				const totalAcc =
					event.stageDurationsMs?.[nextStage] ??
					(cur.accumulatedMs ?? 0) + (cur.startedAt ? Math.max(0, now - cur.startedAt) : 0);
				next[nextStage] = { accumulatedMs: totalAcc, endedAt: now };
			} else if (!next[nextStage].startedAt) {
				next[nextStage] = { ...next[nextStage], startedAt: now, endedAt: undefined };
			}
			return next;
		});

		if (event.completedFiles !== undefined || event.totalPlannedFiles !== undefined) {
			setGenerationCounts((prev) => ({
				completedFiles: event.completedFiles ?? prev.completedFiles,
				totalPlannedFiles: event.totalPlannedFiles ?? prev.totalPlannedFiles,
			}));
		}
		if (event.totalSteps !== undefined && event.totalSteps > 1) {
			setStepProgress({
				completed: event.completedSteps ?? 0,
				total: event.totalSteps,
				unit: event.stepUnit ?? "groups",
			});
		} else if (prevStage !== nextStage || event.totalSteps === 1) {
			setStepProgress(null);
		}
		if (event.activeFiles !== undefined) {
			setActiveFiles(event.activeFiles);
		} else if (prevStage !== nextStage) {
			setActiveFiles([]);
		}
		if (event.waitingOnModel !== undefined) {
			setWaitingOnModel(event.waitingOnModel);
		}
		if (event.requestLabel !== undefined) {
			setRequestLabel(event.requestLabel);
		} else if (prevStage !== nextStage) {
			setRequestLabel(null);
		}
		if (event.currentItem !== undefined) {
			setCurrentItem(event.currentItem || null);
		} else if (prevStage !== nextStage) {
			setCurrentItem(null);
		}

		if (event.phaseStatus === "completed") {
			terminalReachedRef.current = true;
			const currentSegmentDelta =
				segmentClientStartedAtRef.current !== null ? Math.max(0, now - segmentClientStartedAtRef.current) : 0;
			const finalActive =
				event.priorActiveMs !== undefined ? event.priorActiveMs : activeBaseMsRef.current + currentSegmentDelta;
			activeBaseMsRef.current = finalActive;
			segmentClientStartedAtRef.current = null;
			setActiveBaseMs(finalActive);
			setSegmentClientStartedAt(null);
			setFrozenActiveMs(finalActive);
			setPausedClientAt(null);
			setLastCompletedStage("completed");
			setWaitingOnModel(false);
			setActiveFiles([]);
			setStepProgress(null);
			setLiveStatus("completed");
		} else if (event.phaseStatus === "paused" || event.phaseStatus === "cancelled" || event.phaseStatus === "failed") {
			terminalReachedRef.current = true;
			const currentSegmentDelta =
				segmentClientStartedAtRef.current !== null ? Math.max(0, now - segmentClientStartedAtRef.current) : 0;
			const finalActive =
				event.priorActiveMs !== undefined ? event.priorActiveMs : activeBaseMsRef.current + currentSegmentDelta;
			activeBaseMsRef.current = finalActive;
			segmentClientStartedAtRef.current = null;
			setActiveBaseMs(finalActive);
			setSegmentClientStartedAt(null);
			setFrozenActiveMs(finalActive);
			setPausedClientAt(now);
			setWaitingOnModel(false);
			setActiveFiles([]);
			setStepProgress(null);
			setGenerationErrorDetail({
				message: event.errorMessage ?? null,
				reason: event.reason ?? null,
				failedPhase: nextStage,
				resumable: event.resumable ?? true,
				resumeAfterAt: event.resumeAfterAt ?? null,
			});
			if (!cancelRequestedRef.current || event.phaseStatus !== "cancelled") {
				setLiveStatus(event.phaseStatus);
			}
		}
	};

	const generate = useMutation({
		mutationFn: ({
			prompt,
			plan,
			controller,
			images,
			imagePreviews,
			resumeRunId,
			attachRunId,
		}: {
			prompt: string;
			plan?: string;
			controller: AbortController;
			images?: { mediaType: ChatImage["mediaType"]; data: string }[];
			imagePreviews?: { mediaType: ChatImage["mediaType"]; data: string }[];
			resumeRunId?: string;
			attachRunId?: string;
		}) => {
			const epoch = ++streamEpochRef.current;
			const now = Date.now();
			const existingRunId = resumeRunId ?? attachRunId;
			const seedRun = existingRunId
				? ((generationsQuery.data ?? []).find((run) => run.id === existingRunId) ?? restoredRun ?? undefined)
				: undefined;
			const initialStage: GenerationStage = inferRestoredStage(seedRun ?? null);
			const seedActiveMs = existingRunId
				? (seedRun?.activeElapsedMs ?? frozenActiveMs ?? activeBaseMsRef.current ?? 0)
				: 0;
			const seedPausedMs = existingRunId ? (seedRun?.pausedDurationMs ?? pausedBaseMs ?? 0) : 0;

			cancelRequestedRef.current = false;
			terminalReachedRef.current = false;
			generationStageRef.current = initialStage;
			activeRunIdRef.current = existingRunId ?? null;
			activeBaseMsRef.current = seedActiveMs;
			segmentClientStartedAtRef.current = seedRun?.status === "queued" ? null : now;

			setStreamedFiles([]);
			setActivityLog([]);
			setActiveFiles([]);
			setStepProgress(null);
			setWaitingOnModel(false);
			setCurrentItem(null);
			setRequestLabel(
				attachRunId
					? seedRun?.status === "queued"
						? "Queued — waiting for an available build worker…"
						: "Reconnecting to active build…"
					: resumeRunId
						? "Resuming saved build checkpoint…"
						: "Analyzing user requirements…",
			);
			setGenerationErrorDetail(null);
			setLiveStatus("running");
			setActiveBaseMs(seedActiveMs);
			setSegmentClientStartedAt(seedRun?.status === "queued" ? null : now);
			setFrozenActiveMs(null);
			setPausedBaseMs(seedPausedMs);
			setPausedClientAt(null);
			setLastCompletedStage(seedRun?.lastCompletedStage ?? null);
			setLastHeartbeatAt(now);
			setConnectionState("connected");
			setGenerationCounts(
				seedRun
					? { completedFiles: seedRun.completedFiles, totalPlannedFiles: seedRun.totalPlannedFiles }
					: {},
			);
			const seededTimings: Record<string, StageTiming> = {};
			if (existingRunId && seedRun?.stageDurationsMs) {
				for (const [k, ms] of Object.entries(seedRun.stageDurationsMs)) {
					seededTimings[k] = k === initialStage ? { accumulatedMs: ms, startedAt: now } : { accumulatedMs: ms, endedAt: now };
				}
			}
			if (!seededTimings[initialStage]) {
				seededTimings[initialStage] = {
					accumulatedMs: seedRun?.stageDurationsMs?.[initialStage] ?? 0,
					startedAt: now,
				};
			}
			const restoredVisited = new Set<GenerationStage>([initialStage]);
			if (seedRun?.lastCompletedStage) restoredVisited.add(seedRun.lastCompletedStage);
			if (seedRun?.stageDurationsMs) {
				for (const k of Object.keys(seedRun.stageDurationsMs)) {
					restoredVisited.add(k as GenerationStage);
				}
			}
			setGenerationStage(initialStage);
			setVisitedStages(restoredVisited);
			setStageTimings(seededTimings);

			const trackFile = (path: string, action: "edit" | "create") => {
				if (epoch !== streamEpochRef.current || terminalReachedRef.current) return;
				setStreamedFiles((files) =>
					files.some((file) => file.path === path)
						? files
						: [...files, { path, action: action === "edit" ? "Editing" : "Adding" }],
				);
			};

			const trackRun = (runId: string) => {
				if (epoch !== streamEpochRef.current || terminalReachedRef.current) return;
				activeRunIdRef.current = runId;
				setActiveRunId(runId);
				if (cancelRequestedRef.current) {
					void cancelProjectGeneration(projectId, runId).catch(() => undefined);
				}
			};

			if (attachRunId) {
				setActiveRunId(attachRunId);
				return attachToGenerationEvents(projectId, attachRunId, {
					signal: controller.signal,
					onRun: trackRun,
					onStage: (event) => handleStageUpdate(epoch, event),
					onFile: trackFile,
					onActivity: (activity) => appendActivity(epoch, activity),
				});
			}

			if (resumeRunId) {
				setActiveRunId(resumeRunId);
				return resumeProjectGeneration(projectId, resumeRunId, {
					signal: controller.signal,
					onRun: trackRun,
					onStage: (event) => handleStageUpdate(epoch, event),
					onFile: trackFile,
					onActivity: (activity) => appendActivity(epoch, activity),
				});
			}
			setActiveRunId(null);
			return generateProjectApp(
				projectId,
				prompt,
				"auto",
				trackFile,
				plan,
				undefined,
				controller.signal,
				(activity) => appendActivity(epoch, activity),
				images,
				{
					onRun: trackRun,
					onStage: (event) => handleStageUpdate(epoch, event),
					imagePreviews,
					cloudTier: activeCloudTier,
				},
			);
		},
		onSuccess: async () => {
			if (!terminalReachedRef.current) {
				const now = Date.now();
				terminalReachedRef.current = true;
				const currentSegmentDelta =
					segmentClientStartedAtRef.current !== null ? Math.max(0, now - segmentClientStartedAtRef.current) : 0;
				const finalActive = activeBaseMsRef.current + currentSegmentDelta;
				activeBaseMsRef.current = finalActive;
				segmentClientStartedAtRef.current = null;
				setActiveBaseMs(finalActive);
				setSegmentClientStartedAt(null);
				setFrozenActiveMs(finalActive);
				setPausedClientAt(null);
				setWaitingOnModel(false);
				setActiveFiles([]);
				setStageTimings((prev) => {
					const current = prev[generationStageRef.current];
					if (!current || current.endedAt) return prev;
					const totalAcc =
						(current.accumulatedMs ?? 0) + (current.startedAt ? Math.max(0, now - current.startedAt) : 0);
					return { ...prev, [generationStageRef.current]: { accumulatedMs: totalAcc, endedAt: now } };
				});
				generationStageRef.current = "completed";
				setLastCompletedStage("completed");
				setGenerationStage("completed");
				setLiveStatus("completed");
				setRequestLabel("Project version saved");
			}
			setActiveRunId(null);
			activeRunIdRef.current = null;
			await queryClient.invalidateQueries({ queryKey: ["project-versions", projectId] });
			await queryClient.invalidateQueries({ queryKey: ["project-generations", projectId] });
			// The preview reloads only after the browser database has the build's tables and seed rows.
			await syncPreviewDatabase(projectId).catch(() => undefined);
			setPreviewKey((k) => k + 1);
		},
		onError: async (error, variables) => {
			if (variables.attachRunId && error instanceof GenerationRequestError && error.status === 404) {
				terminalReachedRef.current = true;
				setLiveStatus("idle");
				setActiveRunId(null);
				activeRunIdRef.current = null;
				await queryClient.invalidateQueries({ queryKey: ["project-generations", projectId] });
				return;
			}
			if (error instanceof GenerationRequestError && error.runId) {
				activeRunIdRef.current = error.runId;
				setActiveRunId(error.runId);
			}
			if (!cancelRequestedRef.current && !terminalReachedRef.current) {
				const now = Date.now();
				terminalReachedRef.current = true;
				const currentSegmentDelta =
					segmentClientStartedAtRef.current !== null ? Math.max(0, now - segmentClientStartedAtRef.current) : 0;
				const finalActive = activeBaseMsRef.current + currentSegmentDelta;
				activeBaseMsRef.current = finalActive;
				segmentClientStartedAtRef.current = null;
				setActiveBaseMs(finalActive);
				setSegmentClientStartedAt(null);
				setFrozenActiveMs(finalActive);
				setPausedClientAt(now);
				setWaitingOnModel(false);
				setActiveFiles([]);
				setStageTimings((prev) => {
					const current = prev[generationStageRef.current];
					if (!current || current.endedAt) return prev;
					const totalAcc =
						(current.accumulatedMs ?? 0) + (current.startedAt ? Math.max(0, now - current.startedAt) : 0);
					return { ...prev, [generationStageRef.current]: { accumulatedMs: totalAcc, endedAt: now } };
				});
				const isNetworkDrop =
					error instanceof GenerationRequestError && error.reason === "network";
				const isAbort = error instanceof Error && error.name === "AbortError";
				const isCancelled =
					isAbort || (error instanceof GenerationRequestError && error.reason === "cancelled");
				if (isNetworkDrop) {
					setConnectionState("disconnected");
					setLiveStatus("paused");
					setRequestLabel("Connection interrupted");
				} else if (isCancelled) {
					setLiveStatus("cancelled");
					setRequestLabel("Build stopped");
				} else {
					setLiveStatus("failed");
					setRequestLabel("Build stopped with an error");
				}
				setGenerationErrorDetail((prev) => ({
					message: prev?.message ?? (error instanceof Error ? error.message : String(error)),
					reason:
						prev?.reason ??
						(error instanceof GenerationRequestError ? error.reason : null),
					failedPhase: prev?.failedPhase ?? generationStageRef.current,
					resumable:
						error instanceof GenerationRequestError
							? (error.resumable ?? Boolean(activeRunIdRef.current))
							: Boolean(prev?.resumable ?? activeRunIdRef.current),
					resumeAfterAt:
						error instanceof GenerationRequestError
							? (error.resumeAfterAt ?? prev?.resumeAfterAt ?? null)
							: (prev?.resumeAfterAt ?? null),
				}));
			}
			await queryClient.invalidateQueries({ queryKey: ["project-generations", projectId] });
		},
		onSettled: (_data, _error, variables) => {
			resumeLockRef.current = false;
			setResumingRunId(null);
			if (buildAbortControllerRef.current === variables.controller) {
				buildAbortControllerRef.current = null;
			}
		},
	});

	useEffect(() => {
		if (liveStatus !== "idle" || generate.isPending || cancelRequestedRef.current) return;
		if (!restoredRun) return;
		const isRestorableActive =
			restoredRun.status === "queued" || (restoredRun.status === "running" && restoredRun.lockHeld);
		if (!isRestorableActive) return;
		if (autoAttachedRunIdRef.current === restoredRun.id) return;
		autoAttachedRunIdRef.current = restoredRun.id;
		const controller = new AbortController();
		buildAbortControllerRef.current = controller;
		generate.mutate({
			prompt: "",
			controller,
			attachRunId: restoredRun.id,
		});
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [liveStatus, restoredRun?.id, restoredRun?.status, restoredRun?.lockHeld]);


	const saveEdits = useMutation({
		mutationFn: () => {
			const upsertFiles = Array.from(dirtyPaths).map((path) => ({
				path,
				content: draftFiles[path] ?? "",
			}));
			return commitProjectRevision(projectId, {
				message: `Edit ${upsertFiles.map((f) => f.path).join(", ")}`,
				upsertFiles,
				expectedVersionId: currentVersionId,
			}).then((result) => ({ result, saved: upsertFiles }));
		},
		onSuccess: async ({ result, saved }) => {
			// Only the saved contents leave the unsaved list; an edit made while the save was running stays unsaved.
			const savedContent = new Map(saved.map((file) => [file.path, file.content]));
			const serverManifest = result.packageJson;
			if (serverManifest !== null) {
				// The server added the packages the saved code imports. The draft takes that package.json, and it is saved.
				savedContent.set("package.json", serverManifest);
				setDraftFiles((current) => ({ ...current, "package.json": serverManifest }));
			}
			setDirtyPaths((current) => {
				const next = new Set(current);
				for (const [path, content] of savedContent) {
					if (path === "package.json" && serverManifest !== null) next.delete(path);
					else if ((draftFilesRef.current[path] ?? "") === content) next.delete(path);
				}
				return next;
			});
			await queryClient.invalidateQueries({ queryKey: ["project-versions", projectId] });
		},
	});

	const restore = useMutation({
		mutationFn: (targetVersionId: string) => restoreProjectVersion(projectId, targetVersionId),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: ["project-versions", projectId] });
			setPreviewKey((k) => k + 1);
		},
	});

	const [deployDialogOpen, setDeployDialogOpen] = useState(false);
	const [deployDomain, setDeployDomain] = useState("");
	const deployDomainCheck = customDomainSchema.safeParse(deployDomain);
	const deployDomainError = deployDomain.trim() !== "" && !deployDomainCheck.success ? deployDomainCheck.error.issues[0]?.message : undefined;
	const deploy = useMutation({
		mutationFn: (customDomain: string | undefined) =>
			deployProject(projectId, "production", currentVersionId ?? undefined, customDomain),
		onSuccess: (res) => {
			if (res.url) setDeployedUrl(res.url);
			setDeployDialogOpen(false);
			setDeployDomain("");
		},
	});

	function run() {
		const trimmed = input.trim();
		if (!trimmed && (chatMode === "ask" || chatImages.length === 0)) return;
		// An over-limit prompt is not sent and is not cut down; the user shortens it.
		if (chatMode === "build" && promptLengthOver(trimmed)) return;
		if (chatMode === "ask") {
			if (!askMutation.isPending) askMutation.mutate(trimmed);
			return;
		}
		if (!generate.isPending) {
			const controller = new AbortController();
			buildAbortControllerRef.current = controller;
			const promptText = trimmed || "Build the app shown in the attached image.";
			const requestImages = chatImages.map(({ mediaType, data }) => ({ mediaType, data }));
			const previewImages = chatImages.map(({ previewMediaType, previewData }) => ({
				mediaType: previewMediaType,
				data: previewData,
			}));
			const displayPrompt = trimmed || (requestImages.length > 0 ? promptText : "");
			activeBuildPromptRef.current = displayPrompt;
			setActiveBuildPrompt(displayPrompt);
			activeBuildImagesRef.current = previewImages;
			setActiveBuildImages(previewImages);
			setPeekPreviousPreview(false);
			setInput("");
			chatImages.forEach((image) => URL.revokeObjectURL(image.previewUrl));
			setChatImages([]);
			generate.mutate({
				prompt: promptText,
				images: requestImages,
				imagePreviews: previewImages,
				controller,
			});
		}
	}


	async function stopBuild() {
		if (liveStatus === "stopping") return;
		cancelRequestedRef.current = true;
		const stageAtStop =
			liveStatus === "idle"
				? panelStage
				: generationStageRef.current !== "cancelled" &&
					  generationStageRef.current !== "failed" &&
					  generationStageRef.current !== "completed"
					? generationStageRef.current
					: panelStage;
		if (liveStatus === "idle") {
			generationStageRef.current = stageAtStop;
			setGenerationStage(stageAtStop);
			setVisitedStages(new Set(visibleGenerationStages.map((s) => s.id)));
			setLastCompletedStage(panelLastCompletedStage);
			setStageTimings(restoredStageTimings);
			activeBaseMsRef.current = panelActiveBaseMs;
			setActiveBaseMs(panelActiveBaseMs);
			segmentClientStartedAtRef.current = panelSegmentClientStartedAt;
			setSegmentClientStartedAt(panelSegmentClientStartedAt);
		}
		setLiveStatus("stopping");
		setWaitingOnModel(false);
		setRequestLabel("Stopping build and preserving checkpoints…");
		const runId =
			activeRunIdRef.current ??
			(restoredRun?.status === "running" || restoredRun?.status === "queued" ? restoredRun.id : null);
		let cancelledSummary: Awaited<ReturnType<typeof cancelProjectGeneration>> | null = null;
		try {
			if (runId) {
				cancelledSummary = await cancelProjectGeneration(projectId, runId);
			}
		} catch {
			// Proceed to abort the local stream and refresh saved checkpoint status.
		} finally {
			buildAbortControllerRef.current?.abort();
			terminalReachedRef.current = true;
			const now = Date.now();
			const currentSegmentDelta =
				segmentClientStartedAtRef.current !== null ? Math.max(0, now - segmentClientStartedAtRef.current) : 0;
			const finalActive =
				cancelledSummary?.activeElapsedMs ?? activeBaseMsRef.current + currentSegmentDelta;
			activeBaseMsRef.current = finalActive;
			segmentClientStartedAtRef.current = null;
			setActiveBaseMs(finalActive);
			setSegmentClientStartedAt(null);
			setFrozenActiveMs(finalActive);
			setPausedBaseMs(cancelledSummary?.pausedDurationMs ?? pausedBaseMs);
			setPausedClientAt(now);
			setActiveFiles([]);
			const resolvedStoppedStage: GenerationStage =
				cancelledSummary?.failedPhase &&
				LIVE_BUILD_STAGES.some((s) => s.id === cancelledSummary?.failedPhase)
					? (cancelledSummary.failedPhase as GenerationStage)
					: stageAtStop;
			generationStageRef.current = resolvedStoppedStage;
			setGenerationStage(resolvedStoppedStage);
			if (cancelledSummary?.lastCompletedStage !== undefined) {
				setLastCompletedStage(cancelledSummary.lastCompletedStage);
			}
			setStageTimings((prev) => {
				const next: Record<string, StageTiming> = { ...prev };
				if (cancelledSummary?.stageDurationsMs) {
					for (const [k, ms] of Object.entries(cancelledSummary.stageDurationsMs)) {
						next[k] = { accumulatedMs: ms, endedAt: now };
					}
				}
				const current = next[resolvedStoppedStage];
				if (current && !current.endedAt) {
					const totalAcc =
						cancelledSummary?.stageDurationsMs?.[resolvedStoppedStage] ??
						(current.accumulatedMs ?? 0) + (current.startedAt ? Math.max(0, now - current.startedAt) : 0);
					next[resolvedStoppedStage] = { accumulatedMs: totalAcc, endedAt: now };
				} else if (!current) {
					next[resolvedStoppedStage] = {
						accumulatedMs: cancelledSummary?.stageDurationsMs?.[resolvedStoppedStage] ?? 0,
						endedAt: now,
					};
				}
				return next;
			});
			setGenerationErrorDetail({
				message:
					cancelledSummary?.errorMessage ??
					"Build cancelled by user. Completed phases and files are preserved.",
				reason: cancelledSummary?.failureReason ?? "cancelled",
				failedPhase: cancelledSummary?.failedPhase ?? resolvedStoppedStage,
				resumable: cancelledSummary?.resumable ?? Boolean(runId),
			});
			setLiveStatus("cancelled");
			setRequestLabel("Build stopped");
			setInput(activeBuildPromptRef.current);
			await queryClient.invalidateQueries({ queryKey: ["project-generations", projectId] });
		}
	}

	function resumeBuild(runId: string) {
		if (resumeLockRef.current || generate.isPending || resumingRunId !== null || !runId) return;
		resumeLockRef.current = true;
		setResumingRunId(runId);
		const controller = new AbortController();
		buildAbortControllerRef.current = controller;
		const promptForResume = activeBuildPromptRef.current || "Resuming build";
		activeBuildPromptRef.current = promptForResume;
		setActiveBuildPrompt(promptForResume);
		setActiveBuildImages(activeBuildImagesRef.current);
		setPeekPreviousPreview(false);
		generate.mutate({ prompt: promptForResume, controller, resumeRunId: runId });
	}

	const autoRanRef = useRef(false);
	useEffect(() => {
		if (autoRun && !autoRanRef.current && projectId && initialPrompt?.trim()) {
			autoRanRef.current = true;
			const prompt = initialPrompt.trim();
			const controller = new AbortController();
			buildAbortControllerRef.current = controller;
			activeBuildPromptRef.current = prompt;
			setActiveBuildPrompt(prompt);
			activeBuildImagesRef.current = [];
			setActiveBuildImages([]);
			setInput("");
			generate.mutate({ prompt, controller });
		}
	}, [autoRun, initialPrompt, projectId, generate]);

	// Dependency repairs already tried in this session, keyed by project and reason, so a repair never loops.
	const dependencyRepairKeys = useRef(new Set<string>());
	const draftFilesRef = useRef(draftFiles);
	draftFilesRef.current = draftFiles;
	// Declares the packages the files import but package.json omits. The fix goes into the draft as an unsaved
	// package.json change; the preview reloads from the draft, and the next save keeps it.
	async function repairDependencies(files: Record<string, string>, reason: string) {
		const key = `${projectId}:${reason}`;
		if (dependencyRepairKeys.current.has(key)) return;
		dependencyRepairKeys.current.add(key);
		try {
			const relevant = Object.entries(files).filter(
				([path]) => path === "package.json" || isSourceFilePath(path),
			);
			const totalChars = relevant.reduce((sum, [, content]) => sum + content.length, 0);
			const syncFiles =
				totalChars <= 300_000
					? relevant.map(([path, content]) => ({ path, content }))
					: relevant.map(([path, content]) => ({
							path,
							content:
								path === "package.json"
									? content
									: importSpecifiersOf(content)
											.map(({ specifier, typeOnly }) =>
												typeOnly
													? `import type {} from ${JSON.stringify(specifier)};`
													: `import ${JSON.stringify(specifier)};`,
											)
											.join("\n"),
						}));
			const result = await syncProjectDependencies(projectId, syncFiles);
			const manifest = result.upsertFiles.find((file) => file.path === "package.json");
			if (!result.changed || !manifest) return;
			setDraftFiles((current) => ({ ...current, [manifest.path]: manifest.content }));
			setDirtyPaths((current) => new Set(current).add(manifest.path));
		} catch {
			// The preview keeps showing its error; the user can still edit package.json by hand.
		}
	}

	const previewFrameRef = useRef<HTMLIFrameElement>(null);
	useEffect(() => {
		function handlePreviewError(event: MessageEvent) {
			const frame = previewFrameRef.current;
			const data = event.data as { type?: unknown; message?: unknown } | null;
			if (!frame || event.source !== frame.contentWindow || data?.type !== "hambuilder-preview-error") return;
			if (typeof data.message !== "string" || !/is not listed in package\.json with an exact version/.test(data.message)) return;
			void repairDependencies(draftFilesRef.current, `error:${data.message}`);
		}
		window.addEventListener("message", handlePreviewError);
		return () => window.removeEventListener("message", handlePreviewError);
		// repairDependencies only reads refs and stable setters, so it is safe to keep from the first render.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [projectId]);
	useEffect(() => {
		async function handlePreviewApiRequest(event: MessageEvent) {
			const frame = previewFrameRef.current;
			const data = event.data as
				| PreviewApiRequest
				| {
						type?: string;
						id?: number;
						payload?: Record<string, unknown>;
				  }
				| null;
			if (!frame || event.source !== frame.contentWindow || !data) return;

			if (data.type === "hambuilder-preview-pg" && typeof data.id === "number") {
				const payload = ("payload" in data ? data.payload : undefined) ?? {};
				const replyPg = (result: unknown, error?: string) =>
					frame.contentWindow?.postMessage(
						{ type: "hambuilder-preview-pg-result", id: data.id, result, error },
						"*",
					);
				try {
					await ensurePreviewDatabaseReady(projectId);
					const { rows, count, isWrite } = await runPreviewPgQuery(
						projectId,
						String(payload.sql ?? ""),
						Array.isArray(payload.params) ? payload.params : [],
					);
					if (isWrite) {
						void queryClient.invalidateQueries({ queryKey: ["project-database", projectId] });
						void queryClient.invalidateQueries({ queryKey: ["project-database-sync", projectId] });
						void queryClient.invalidateQueries({ queryKey: ["project-database-table", projectId] });
					}
					replyPg({ rows, count });
				} catch (error) {
					replyPg(null, error instanceof Error ? error.message : "Preview PostgreSQL query failed.");
				}
				return;
			}

			if (data.type === "hambuilder-preview-d1" && typeof data.id === "number") {
				const payload = ("payload" in data ? data.payload : undefined) ?? {};
				const replyD1 = (result: unknown, error?: string) =>
					frame.contentWindow?.postMessage(
						{ type: "hambuilder-preview-d1-result", id: data.id, result, error },
						"*",
					);
				try {
					await ensurePreviewDatabaseReady(projectId);
					const op = String(payload.op ?? "");
					if (op === "batch") {
						const rawItems = Array.isArray(payload.items) ? payload.items : [];
						const items = rawItems.map((it) => {
							const item = it as { sql?: unknown; params?: unknown; mode?: unknown };
							return {
								sql: String(item.sql ?? ""),
								params: Array.isArray(item.params) ? item.params : [],
								mode: (item.mode as PreviewD1Mode) || "all",
							};
						});
						const { results, isWrite } = await runPreviewD1Batch(projectId, items);
						if (isWrite) {
							void queryClient.invalidateQueries({ queryKey: ["project-database", projectId] });
							void queryClient.invalidateQueries({ queryKey: ["project-database-sync", projectId] });
							void queryClient.invalidateQueries({ queryKey: ["project-database-table", projectId] });
						}
						replyD1(results);
					} else if (op === "exec") {
						const res = await runPreviewD1Exec(projectId, String(payload.sql ?? ""));
						void queryClient.invalidateQueries({ queryKey: ["project-database", projectId] });
						void queryClient.invalidateQueries({ queryKey: ["project-database-sync", projectId] });
						void queryClient.invalidateQueries({ queryKey: ["project-database-table", projectId] });
						replyD1(res);
					} else {
						const mode = (op as PreviewD1Mode) || "all";
						const { result, isWrite } = await runPreviewD1Statement(
							projectId,
							String(payload.sql ?? ""),
							Array.isArray(payload.params) ? payload.params : [],
							mode,
						);
						if (isWrite) {
							void queryClient.invalidateQueries({ queryKey: ["project-database", projectId] });
							void queryClient.invalidateQueries({ queryKey: ["project-database-sync", projectId] });
							void queryClient.invalidateQueries({ queryKey: ["project-database-table", projectId] });
						}
						replyD1(result);
					}
				} catch (error) {
					replyD1(null, error instanceof Error ? error.message : "Preview D1 query failed.");
				}
				return;
			}

			if (data.type === "hambuilder-preview-storage" && typeof data.id === "number") {
				const payload = ("payload" in data ? data.payload : undefined) ?? {};
				const replyStorage = (result: unknown, error?: string) =>
					frame.contentWindow?.postMessage(
						{ type: "hambuilder-preview-storage-result", id: data.id, result, error },
						"*",
					);
				try {
					const op = String(payload.op ?? "");
					const key = String(payload.key ?? "");
					if (op === "get") {
						const obj = await getPreviewR2Object(projectId, key);
						if (!obj) {
							replyStorage(null);
						} else {
							let bin = "";
							for (let i = 0; i < obj.bytes.length; i += 0x8000) {
								bin += String.fromCharCode(...obj.bytes.subarray(i, i + 0x8000));
							}
							replyStorage({ key: obj.key, contentType: obj.contentType, base64: btoa(bin) });
						}
					} else if (op === "put") {
						const raw = atob(String(payload.base64 ?? ""));
						const u8 = Uint8Array.from(raw, (c) => c.charCodeAt(0));
						const res = await putPreviewR2Object(
							projectId,
							key,
							u8,
							typeof payload.contentType === "string" ? payload.contentType : undefined,
						);
						replyStorage(res);
					} else if (op === "delete") {
						await deletePreviewR2Object(projectId, key);
						replyStorage({ ok: true });
					} else if (op === "list") {
						const objects = await listPreviewR2Objects(projectId, String(payload.prefix ?? ""));
						replyStorage({ objects, truncated: false });
					} else {
						replyStorage(null);
					}
				} catch (error) {
					replyStorage(null, error instanceof Error ? error.message : "Preview storage operation failed.");
				}
				return;
			}

			if (data.type === "hambuilder-preview-env" && typeof data.id === "number") {
				try {
					const secrets = await readPreviewSecretsForWorker(projectId);
					frame.contentWindow?.postMessage(
						{
							type: "hambuilder-preview-env-result",
							id: data.id,
							result: { secrets, sessionToken: previewAuthTokens.get(projectId) ?? null },
						},
						"*",
					);
				} catch {
					frame.contentWindow?.postMessage(
						{
							type: "hambuilder-preview-env-result",
							id: data.id,
							result: { secrets: {}, sessionToken: previewAuthTokens.get(projectId) ?? null },
						},
						"*",
					);
				}
				return;
			}

			if (data.type !== "hambuilder-preview-api") return;
			const reqData = data as PreviewApiRequest;

			const reply = (status: number, body: unknown) =>
				frame.contentWindow?.postMessage({ type: "hambuilder-preview-api-result", id: reqData.id, status, body }, "*");
			try {
				const result = await answerPreviewApiRequest(projectId, reqData.method, reqData.pathname, reqData.search, reqData.body);
				if (reqData.method !== "GET") {
					void queryClient.invalidateQueries({ queryKey: ["project-database", projectId] });
					void queryClient.invalidateQueries({ queryKey: ["project-database-table", projectId] });
				}
				reply(result.status, result.body);
			} catch (error) {
				reply(400, { error: error instanceof Error ? error.message : "Preview database request failed." });
			}
		}
		window.addEventListener("message", handlePreviewApiRequest);
		return () => window.removeEventListener("message", handlePreviewApiRequest);
	}, [projectId, queryClient]);

	async function attachImages(files: File[]) {
		setImageNotice("");
		let count = chatImages.length;
		for (const file of files) {
			if (!CHAT_IMAGE_TYPES.includes(file.type)) {
				setImageNotice("Attach PNG, JPEG, WebP or GIF images.");
				continue;
			}
			if (file.size > MAX_CHAT_IMAGE_BYTES) {
				setImageNotice("Each image must be 5 MB or smaller.");
				continue;
			}
			if (count >= MAX_CHAT_IMAGES) {
				setImageNotice(`You can attach up to ${MAX_CHAT_IMAGES} images.`);
				break;
			}
			const mediaType = file.type as ChatImage["mediaType"];
			const data = await readAsBase64(file);
			const preview = await createCompactImagePreview(file, { mediaType, data });
			count += 1;
			const image: ChatImage = {
				id: crypto.randomUUID(),
				mediaType,
				data,
				previewUrl: URL.createObjectURL(file),
				previewMediaType: preview.mediaType,
				previewData: preview.data,
			};
			setChatImages((previous) => [...previous, image]);
		}
	}

	// Screenshots pasted into the prompt become attachments. Plain text pastes keep the default behaviour.
	function handlePromptPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
		const files = Array.from(event.clipboardData.items)
			.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
			.map((item) => item.getAsFile())
			.filter((file): file is File => file !== null);
		if (files.length === 0) return;
		event.preventDefault();
		void attachImages(files);
	}

	function removeChatImage(id: string) {
		const image = chatImages.find((item) => item.id === id);
		if (image) URL.revokeObjectURL(image.previewUrl);
		setChatImages((previous) => previous.filter((item) => item.id !== id));
	}

	function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
		if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
			event.preventDefault();
			run();
		}
	}

	const activeProjectName = projects.find((p) => p.id === projectId)?.name ?? "";
	const activeProjectSlug = projects.find((p) => p.id === projectId)?.slug ?? "app";
	const [isRenamingProject, setIsRenamingProject] = useState(false);
	const [projectNameDraft, setProjectNameDraft] = useState("");
	const renameProject = useMutation({
		mutationFn: (name: string) => updateProject(projectId, { name }),
		onSuccess: async (updated) => {
			queryClient.setQueryData<ProjectResponse[]>(["projects"], (current) =>
				current ? current.map((item) => (item.id === updated.id ? updated : item)) : [updated],
			);
			await queryClient.invalidateQueries({ queryKey: ["projects"] });
			setIsRenamingProject(false);
		},
	});

	const filePaths = Object.keys(draftFiles).sort((a, b) => a.localeCompare(b));
	const filteredFilePaths = fileSearch.trim()
		? filePaths.filter((p) => p.toLowerCase().includes(fileSearch.trim().toLowerCase()))
		: filePaths;
	const activeContent = selectedPath ? (draftFiles[selectedPath] ?? "") : "";
	const currentLanguage = selectedPath ? languageForPath(selectedPath) : "typescript";
	const requiredSecrets = requiredSecretNames(draftFiles);
	const hasAuthRoutes = usesAuthRoutes(draftFiles);
	const previewHtml = buildMultiFilePreviewHtml(draftFiles);

	useEffect(() => {
		const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.key === "Escape" && deployDialogOpen && !deploy.isPending) {
				setDeployDialogOpen(false);
				return;
			}
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && dirtyPaths.size > 0 && !saveEdits.isPending) {
				event.preventDefault();
				saveEdits.mutate();
			}
		};
		window.addEventListener("keydown", onWindowKeyDown);
		return () => window.removeEventListener("keydown", onWindowKeyDown);
	}, [deployDialogOpen, deploy.isPending, dirtyPaths.size, saveEdits]);

	function startSidebarResize(startClientX: number) {
		const initialWidth = sidebarWidth;
		setIsResizingSidebar(true);
		const handleMove = (moveEvent: PointerEvent) => {
			const nextWidth = Math.min(
				SIDEBAR_MAX_WIDTH,
				Math.max(SIDEBAR_MIN_WIDTH, initialWidth + (moveEvent.clientX - startClientX)),
			);
			setSidebarWidth(nextWidth);
		};
		const handleUp = (upEvent: PointerEvent) => {
			const finalWidth = Math.min(
				SIDEBAR_MAX_WIDTH,
				Math.max(SIDEBAR_MIN_WIDTH, initialWidth + (upEvent.clientX - startClientX)),
			);
			setSidebarWidth(finalWidth);
			setIsResizingSidebar(false);
			try {
				window.localStorage.setItem("hb.studio.sidebarWidth", String(Math.round(finalWidth)));
			} catch {
				// Ignore storage errors in private contexts.
			}
			window.removeEventListener("pointermove", handleMove);
			window.removeEventListener("pointerup", handleUp);
		};
		window.addEventListener("pointermove", handleMove);
		window.addEventListener("pointerup", handleUp);
	}

	function handleExportProject() {
		if (filePaths.length === 0) return;
		const payload = {
			project: activeProjectName || activeProjectSlug,
			cloudTier: activeCloudTier,
			versionId: currentVersionId,
			exportedAt: new Date().toISOString(),
			files: filePaths.map((path) => ({ path, content: draftFiles[path] ?? "" })),
		};
		const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `${activeProjectSlug || "askanz-app"}-bundle.json`;
		document.body.appendChild(a);
		a.click();
		a.remove();
		URL.revokeObjectURL(url);
	}

	async function handleCopyActiveFile() {
		if (!selectedPath || !activeContent) return;
		try {
			await navigator.clipboard.writeText(activeContent);
		} catch {
			const ta = document.createElement("textarea");
			ta.value = activeContent;
			ta.style.position = "fixed";
			ta.style.opacity = "0";
			document.body.appendChild(ta);
			ta.select();
			document.execCommand("copy");
			ta.remove();
		}
		setCopiedPath(selectedPath);
		window.setTimeout(() => setCopiedPath((prev) => (prev === selectedPath ? null : prev)), 1800);
	}

	return (
		<div className="flex h-screen flex-col bg-zinc-950 text-zinc-100">
			<header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-950 px-3 sm:px-4">
				<div className="flex min-w-0 items-center gap-2">
					<button
						type="button"
						onClick={onBack}
						className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-800 hover:text-green-950"
					>
						<ArrowLeft size={14} aria-hidden="true" />
						<span className="hidden sm:inline">Projects</span>
					</button>

					{isRenamingProject ? (
						<form
							className="flex min-w-0 items-center gap-1"
							onSubmit={(event) => {
								event.preventDefault();
								const trimmed = projectNameDraft.trim();
								if (!trimmed || trimmed === activeProjectName || renameProject.isPending) return;
								renameProject.mutate(trimmed);
							}}
						>
							<input
								type="text"
								aria-label="Project name"
								value={projectNameDraft}
								maxLength={80}
								autoFocus
								disabled={renameProject.isPending}
								onChange={(e) => setProjectNameDraft(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Escape") {
										renameProject.reset();
										setIsRenamingProject(false);
									}
								}}
								className="w-40 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 sm:w-56"
							/>
							<button
								type="submit"
								aria-label="Save project name"
								title="Save project name"
								disabled={
									renameProject.isPending ||
									projectNameDraft.trim() === "" ||
									projectNameDraft.trim() === activeProjectName
								}
								className="inline-flex size-7 items-center justify-center rounded-lg bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-40"
							>
								{renameProject.isPending ? (
									<Loader2 size={13} className="animate-spin" aria-hidden="true" />
								) : (
									<Check size={13} aria-hidden="true" />
								)}
							</button>
							<button
								type="button"
								aria-label="Cancel rename"
								title="Cancel"
								disabled={renameProject.isPending}
								onClick={() => {
									renameProject.reset();
									setIsRenamingProject(false);
								}}
								className="inline-flex size-7 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
							>
								<X size={13} aria-hidden="true" />
							</button>
							{renameProject.isError && (
								<span role="alert" className="text-[11px] text-rose-400">
									{renameProject.error.message}
								</span>
							)}
						</form>
					) : (
						<div className="flex min-w-0 items-center gap-1">
							<select
								aria-label="Active project"
								value={projectId}
								onChange={(e) => onSelectProject(e.target.value)}
								className="max-w-[140px] truncate rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 sm:max-w-xs"
							>
								{projects.map((p) => (
									<option key={p.id} value={p.id}>
										{p.name}
									</option>
								))}
							</select>
							<button
								type="button"
								aria-label="Rename project"
								title="Rename project"
								onClick={() => {
									renameProject.reset();
									setProjectNameDraft(activeProjectName);
									setIsRenamingProject(true);
								}}
								className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 transition hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
							>
								<Pencil size={13} aria-hidden="true" />
							</button>
						</div>
					)}
				</div>

				<div className="flex items-center gap-1.5 sm:gap-2">
					<button
						type="button"
						onClick={() => setSidebarCollapsed((c) => !c)}
						aria-label={sidebarCollapsed ? "Show studio sidebar" : "Hide studio sidebar"}
						title={sidebarCollapsed ? "Show sidebar" : "Focus preview/code"}
						className="hidden size-8 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-100 lg:inline-flex"
					>
						{sidebarCollapsed ? <PanelLeftOpen size={14} aria-hidden="true" /> : <PanelLeftClose size={14} aria-hidden="true" />}
					</button>

					<div
						role="group"
						aria-label="Workspace view mode"
						className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs"
					>
						{(
							[
								{ id: "preview", label: "Preview", icon: Eye },
								{ id: "code", label: "Code", icon: Code2 },
							] as const
						).map(({ id, label, icon: Icon }) => (
							<button
								key={id}
								type="button"
								onClick={() => {
									setViewMode(id);
									setMobilePane("workspace");
								}}
								className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
									viewMode === id
										? "bg-indigo-600 text-white shadow-xs"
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
								title="Desktop viewport"
								onClick={() => setDeviceMode("desktop")}
								className={`rounded-md p-1.5 transition ${
									deviceMode === "desktop" ? "bg-green-600 text-white shadow-xs" : "text-zinc-400 hover:text-zinc-200"
								}`}
							>
								<Monitor size={13} aria-hidden="true" />
							</button>
							<button
								type="button"
								aria-label="Mobile preview"
								title="Mobile viewport (375px)"
								onClick={() => setDeviceMode("mobile")}
								className={`rounded-md p-1.5 transition ${
									deviceMode === "mobile" ? "bg-green-600 text-white shadow-xs" : "text-zinc-400 hover:text-zinc-200"
								}`}
							>
								<Smartphone size={13} aria-hidden="true" />
							</button>
						</div>
					)}

					{dirtyPaths.size > 0 && (
						<button
							type="button"
							disabled={saveEdits.isPending}
							onClick={() => saveEdits.mutate()}
							title="Save manual edits (Ctrl+S)"
							className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-emerald-500 disabled:opacity-50"
						>
							<Save size={13} aria-hidden="true" />
							<span>{saveEdits.isPending ? "Saving…" : `Save (${dirtyPaths.size})`}</span>
						</button>
					)}
					{saveEdits.isError && (
						<span role="alert" className="max-w-[260px] truncate text-[11px] text-red-400" title={saveEdits.error.message}>
							{saveEdits.error.message}
						</span>
					)}

					<button
						type="button"
						aria-label="Export"
						title={filePaths.length > 0 ? "Download project source bundle (.json)" : "Generate files to export"}
						disabled={filePaths.length === 0}
						onClick={handleExportProject}
						className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
					>
						<Download size={13} aria-hidden="true" />
						<span className="hidden md:inline">Export</span>
					</button>

					<button
						type="button"
						disabled={filePaths.length === 0 || deploy.isPending}
						onClick={() => setDeployDialogOpen(true)}
						className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-500 disabled:opacity-40"
					>
						<Rocket size={13} aria-hidden="true" />
						<span className="hidden sm:inline">{deploy.isPending ? "Deploying…" : "Deploy"}</span>
					</button>
				</div>
			</header>

			<div className="flex shrink-0 items-center gap-1 border-b border-zinc-800 bg-zinc-900/60 px-3 py-1.5 lg:hidden">
				{(
					[
						{ id: "studio", label: leftTab === "database" ? "Cloud" : "Build & Chat" },
						{ id: "workspace", label: viewMode === "code" ? `Code (${filePaths.length})` : "Preview" },
					] as const
				).map((tab) => (
					<button
						key={tab.id}
						type="button"
						onClick={() => setMobilePane(tab.id)}
						className={`flex-1 rounded-md py-1.5 text-xs font-medium transition ${
							mobilePane === tab.id ? "bg-indigo-600 text-white shadow-xs" : "text-zinc-400 hover:text-zinc-200"
						}`}
					>
						{tab.label}
					</button>
				))}
			</div>

			{deployDialogOpen && (
				<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="presentation" onClick={() => !deploy.isPending && setDeployDialogOpen(false)}>
					<div role="dialog" aria-modal="true" aria-labelledby="deploy-dialog-title" className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-5 text-zinc-100 shadow-2xl" onClick={(event) => event.stopPropagation()}>
						<h2 id="deploy-dialog-title" className="text-sm font-semibold">Deploy to production</h2>
						<p className="mt-1 text-xs text-zinc-400">Deploy this version to the default address, or enter your own domain to publish it there.</p>
						<label className="mt-4 block text-xs font-medium text-zinc-300">
							Custom domain <span className="font-normal text-zinc-500">(optional)</span>
							<input
								type="text"
								value={deployDomain}
								onChange={(event) => setDeployDomain(event.target.value)}
								disabled={deploy.isPending}
								className="mt-1.5 w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-indigo-500 focus:outline-none"
							/>
						</label>
						{deployDomainError && <p className="mt-1.5 text-[11px] text-rose-300">{deployDomainError}</p>}
						{deploy.error && <p role="alert" className="mt-3 rounded-md bg-rose-950/60 px-2.5 py-1.5 text-xs text-rose-200">{deploy.error.message}</p>}
						<div className="mt-5 flex flex-wrap justify-end gap-2">
							<button type="button" disabled={deploy.isPending} onClick={() => setDeployDialogOpen(false)} className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:text-zinc-100 disabled:opacity-40">Cancel</button>
							<button type="button" disabled={deploy.isPending} onClick={() => deploy.mutate(undefined)} className="rounded-md border border-indigo-500/50 px-3 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-950 disabled:opacity-40">
								{deploy.isPending && !deployDomain.trim() ? "Deploying…" : "Deploy to default address"}
							</button>
							<button type="button" disabled={deploy.isPending || !deployDomainCheck.success} onClick={() => deployDomainCheck.success && deploy.mutate(deployDomainCheck.data)} className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40">
								{deploy.isPending && deployDomain.trim() ? "Deploying…" : "Deploy to custom domain"}
							</button>
						</div>
					</div>
				</div>
			)}

			<div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
				<aside
					style={{ "--studio-sidebar-w": `${sidebarWidth}px` } as CSSProperties}
					className={`${mobilePane === "studio" ? "flex flex-1" : "hidden"} min-h-0 w-full shrink-0 flex-col border-b border-zinc-800 bg-zinc-950 lg:h-full lg:w-[var(--studio-sidebar-w)] lg:flex-none lg:border-b-0 lg:border-r ${
						sidebarCollapsed ? "lg:hidden" : "lg:flex"
					}`}
				>
					<div className="flex border-b border-zinc-800 px-3 pt-2">
						<button
							type="button"
							onClick={() => setLeftTab("build")}
							className={`border-b-2 px-3 py-2 text-xs font-medium ${
								leftTab === "build"
									? "border-indigo-500 text-green-950"
									: "border-transparent text-zinc-400 hover:text-zinc-200"
							}`}
						>
							Build
						</button>
						<button
							type="button"
							onClick={() => setLeftTab("database")}
							className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium ${
								leftTab === "database"
									? "border-indigo-500 text-green-950"
									: "border-transparent text-zinc-400 hover:text-zinc-200"
							}`}
						>
							<Cloud size={12} aria-hidden="true" />
							Cloud
						</button>
					</div>

					<div ref={buildFeedScrollRef} className="min-h-0 flex-1 overflow-y-auto p-4">
						{leftTab === "database" ? (
							<div className="space-y-3">
								{databaseError && (
									<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
										{databaseError.message}
									</div>
								)}

								{!currentVersionId && (
									<p className="text-[11px] text-zinc-500">Generate the app first. Its migrations/*.sql files create the database.</p>
								)}
								{currentVersionId && databaseSyncQuery.isFetching && (
									<p className="text-[11px] text-zinc-500">Applying migrations…</p>
								)}

								{(() => {
									const cloudTierLocked =
										(generationsQuery.data?.length ?? 0) > 0 ||
										(versionsQuery.data?.versions.length ?? 0) > 0 ||
										generate.isPending;
									return (
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div role="group" aria-label="Cloud tier" className="inline-flex w-fit items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]">
												{(
													[
														{ id: "normal", label: "Cloud" },
														{ id: "pro", label: "Cloud Pro" },
													] as const
												).map((tier) => (
													<button
														key={tier.id}
														type="button"
														disabled={switchCloudTier.isPending || cloudTierLocked}
														aria-pressed={activeCloudTier === tier.id}
														title={cloudTierLocked ? "Cloud tier cannot be changed after a build has started." : undefined}
														onClick={() => {
															if (!cloudTierLocked && activeCloudTier !== tier.id) switchCloudTier.mutate(tier.id);
														}}
														className={`rounded-md px-2.5 py-1 font-medium transition disabled:cursor-not-allowed disabled:opacity-60 ${
															activeCloudTier === tier.id
																? tier.id === "pro"
																	? "bg-emerald-600 text-white"
																	: "bg-indigo-600 text-white"
																: "text-zinc-400 hover:text-zinc-200"
														}`}
													>
														{tier.label}
													</button>
												))}
											</div>
											{cloudTierLocked && (
												<span className="text-[10px] text-zinc-500">Locked after build start</span>
											)}
										</div>
									);
								})()}
								{switchCloudTier.isError && (
									<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
										{switchCloudTier.error.message}
									</div>
								)}

								<div role="group" aria-label="Cloud environment" className="inline-flex w-fit items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]">
									{(["preview", "production"] as const).map((environment) => (
										<button
											key={environment}
											type="button"
											aria-pressed={cloudEnvironment === environment}
											onClick={() => {
												setCloudEnvironment(environment);
												if (environment === "production" && !PRODUCTION_CLOUD_SECTIONS.includes(databaseSection)) {
													setDatabaseSection("overview");
												}
											}}
											className={`rounded-md px-2.5 py-1 font-medium ${
												cloudEnvironment === environment ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-200"
											}`}
										>
											{environment === "preview" ? "Preview" : "Production"}
										</button>
									))}
								</div>
								<p className="text-[11px] text-zinc-500">
									{isPreviewCloud
										? activeCloudTier === "pro"
											? "Cloud Pro Preview runs PostgreSQL (PGlite WASM) in this browser: database, auth, storage and secrets."
											: "Preview runs SQLite in this browser: database, auth, storage and secrets. Nothing is sent to the server."
										: activeCloudTier === "pro"
											? "Cloud Pro Production connects your app to VPS PostgreSQL through Cloudflare Hyperdrive."
											: "Production runs on Cloudflare D1 after you deploy. Tables, SQL, auth and storage are available in Preview."}
								</p>

								<div role="tablist" aria-label="Database sections" className="flex flex-wrap gap-1 border-b border-zinc-800">
									{DATABASE_SECTIONS.map((section) => {
										const unavailable = !isPreviewCloud && !PRODUCTION_CLOUD_SECTIONS.includes(section.id);
										return (
											<button
												key={section.id}
												type="button"
												role="tab"
												aria-selected={databaseSection === section.id}
												disabled={unavailable}
												title={unavailable ? "Available in the Preview environment" : undefined}
												onClick={() => setDatabaseSection(section.id)}
												className={`border-b-2 px-2.5 py-1.5 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
													databaseSection === section.id
														? "border-indigo-500 text-green-950"
														: "border-transparent text-zinc-400 hover:text-zinc-200"
												}`}
											>
												{section.label}
											</button>
										);
									})}
								</div>

								{databaseSection === "overview" && (
									<div className="space-y-2">
										<div className="grid grid-cols-3 gap-2">
											<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
												<div className="text-[10px] uppercase text-zinc-500">Database</div>
												<div className="mt-0.5 text-xs text-zinc-200">{isPreviewCloud
													? database?.provisioned ? "Ready" : "Not created"
													: environmentsQuery.data?.production.provisioned ? "Ready" : "Not created"}</div>
											</div>
											<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
												<div className="text-[10px] uppercase text-zinc-500">Tables</div>
												<div className="mt-0.5 text-xs text-zinc-200">{isPreviewCloud ? (database?.tables.length ?? 0) : "—"}</div>
											</div>
											<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
												<div className="text-[10px] uppercase text-zinc-500">API routes</div>
												<div className="mt-0.5 text-xs text-zinc-200">{backendQuery.data?.routes.length ?? 0}</div>
											</div>
										</div>
										{isPreviewCloud && (
											<div className="grid grid-cols-3 gap-2">
												<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
													<div className="text-[10px] uppercase text-zinc-500">Files</div>
													<div className="mt-0.5 text-xs text-zinc-200">{previewFilesQuery.data?.length ?? 0}</div>
												</div>
												<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
													<div className="text-[10px] uppercase text-zinc-500">Secrets</div>
													<div className="mt-0.5 text-xs text-zinc-200">{secretsQuery.data?.length ?? 0}</div>
												</div>
												<div className="rounded-md border border-zinc-800 bg-zinc-900/60 p-2">
													<div className="text-[10px] uppercase text-zinc-500">Users</div>
													<div className="mt-0.5 text-xs text-zinc-200">
														{database?.tables.find((table) => table.name === "users")?.rowCount ?? 0}
													</div>
												</div>
											</div>
										)}
										{backendQuery.data && backendQuery.data.migrations.length === 0 ? (
											<p className="text-xs text-zinc-500">
												No database yet. Ask the builder for stored data (for example, &quot;save messages&quot;). It adds migrations/*.sql, and the database is created automatically.
											</p>
										) : (
											<div className="space-y-1">
												<div className="text-xs font-semibold text-zinc-300">Connect from the backend</div>
												<pre className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
													{activeCloudTier === "pro"
														? `import { pgQuery } from "./pg";\nconst rows = await pgQuery(c.env, "SELECT * FROM ${connectTable} WHERE id = $1", [id]);`
														: `const { results } = await c.env.DB\n  .prepare("SELECT * FROM ${connectTable} WHERE id = ?")\n  .bind(id)\n  .all();`}
												</pre>
												<p className="text-[11px] text-zinc-500">
													{activeCloudTier === "pro"
														? "Use PostgreSQL $1, $2 parameters via pgQuery/pgOne/pgExec/pgTx from ./pg (Hyperdrive in production, PGlite in preview)."
														: "Bind parameters with .bind()."}{" "}
													{apiRoute
														? <>The frontend calls <code className="font-mono">{apiRoute}</code> instead of touching the database.</>
														: "The frontend calls the backend's /api routes instead of touching the database."}
												</p>
											</div>
										)}
									</div>
								)}

								{databaseSection === "sql" && (
									<div className="space-y-2">
										<textarea
											value={sqlText}
											onChange={(event) => setSqlDraft(event.target.value)}
											spellCheck={false}
											rows={6}
											aria-label="SQL query"
											className="w-full rounded-md border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-200 focus:border-indigo-500 focus:outline-none"
										/>
										<div className="flex items-center justify-between gap-2">
											<p className="text-[11px] text-zinc-500">
												Runs on the preview database only. Use Save as migration to keep a schema change in your app and its next deploy.
											</p>
											<button
												type="button"
												disabled={!sqlText.trim() || sqlMutation.isPending || !database?.provisioned}
												onClick={() => sqlMutation.mutate(sqlText)}
												className="shrink-0 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
											>
												{sqlMutation.isPending ? "Running…" : "Run"}
											</button>
										</div>
										{/* Save the SQL as the next numbered migration: it is applied to the preview database and committed. */}
										<div className="flex items-center gap-2">
											<input
												value={migrationName}
												onChange={(event) => setMigrationName(event.target.value)}
												placeholder="migration_name"
												aria-label="Migration name"
												className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 font-mono text-[11px] text-zinc-200 focus:border-indigo-500 focus:outline-none"
											/>
											<button
												type="button"
												disabled={
													!sqlText.trim() || !migrationName.trim() || saveMigrationMutation.isPending || !database?.provisioned
												}
												onClick={() => saveMigrationMutation.mutate({ name: migrationName.trim(), sql: sqlText })}
												className="shrink-0 rounded-md border border-indigo-500/50 px-3 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-950 disabled:opacity-50"
											>
												{saveMigrationMutation.isPending ? "Saving…" : "Save as migration"}
											</button>
										</div>
										{saveMigrationMutation.isSuccess && (
											<p className="text-[11px] text-emerald-300">Saved as {saveMigrationMutation.data.path}.</p>
										)}
										{saveMigrationMutation.error && (
											<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
												{saveMigrationMutation.error.message}
											</div>
										)}
										{sqlMutation.error && (
											<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
												{sqlMutation.error.message}
											</div>
										)}
										{sqlMutation.data && (
											<div className="space-y-1.5">
												<p className="text-[11px] text-zinc-500">
													{sqlMutation.data.statements} statement(s) ran. Showing {sqlMutation.data.rows.length} row(s).
												</p>
												{sqlMutation.data.rows.length > 0 && (
													<DataGrid columns={sqlMutation.data.columns} rows={sqlMutation.data.rows} />
												)}
											</div>
										)}
									</div>
								)}

								{databaseSection === "secret" && (
									<div className="space-y-2">
										<p className="text-[11px] text-zinc-500">
											{isPreviewCloud
													? "Preview secrets stay in this browser and are never sent to the server. Deploy uses your production secrets."
													: "Values are encrypted and attached to the app on each deploy. Read one in the backend code as c.env.NAME."}
										</p>
								{requiredSecrets.length > 0 && (
									<div className="space-y-1">
										<div className="text-xs font-semibold text-zinc-300">Required by your code</div>
										<ul className="space-y-1">
											{requiredSecrets.map((name) => {
												const saved = secretsQuery.data?.some((secret) => secret.name === name) ?? false;
												return (
													<li
														key={name}
														className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
													>
														<span className="min-w-0 flex-1 break-all font-mono text-[11px] text-zinc-200">{name}</span>
														<span className={saved ? "text-[10px] text-emerald-300" : "text-[10px] text-amber-300"}>
															{saved ? "Set" : "Missing"}
														</span>
														{!saved && (
															<button
																type="button"
																onClick={() => setSecretName(name)}
																className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-indigo-500"
															>
																Add
															</button>
														)}
													</li>
												);
											})}
										</ul>
									</div>
								)}
										{backendQuery.data && !backendQuery.data.hasBackend && (
											<p className="text-xs text-zinc-500">This is a static site with no backend, so secrets are not used.</p>
										)}
										<form
											className="space-y-1.5"
											onSubmit={(event) => {
												event.preventDefault();
												if (secretName.trim() && secretValue && !saveSecretMutation.isPending) {
													saveSecretMutation.mutate();
												}
											}}
										>
											<div className="flex gap-1.5">
												<input
													aria-label="Secret name"
													value={secretName}
													onChange={(e) => setSecretName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))}
													placeholder="NAME, e.g. STRIPE_SECRET_KEY"
													className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
												/>
												<input
													aria-label="Secret value"
													type="password"
													autoComplete="new-password"
													value={secretValue}
													onChange={(e) => setSecretValue(e.target.value)}
													placeholder="value"
													className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
												/>
											</div>
											<button
												type="submit"
												disabled={!secretName.trim() || !secretValue || saveSecretMutation.isPending}
												className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
											>
												{saveSecretMutation.isPending ? "Saving…" : "Save secret"}
											</button>
										</form>
										{saveSecretMutation.error && (
											<p className="text-xs text-red-300">{saveSecretMutation.error.message}</p>
										)}
										{deleteSecretMutation.error && (
											<p className="text-xs text-red-300">{deleteSecretMutation.error.message}</p>
										)}
										{secretsQuery.data && secretsQuery.data.length === 0 && (
											<p className="text-xs text-zinc-500">No secrets yet. Saved values apply on the next deploy.</p>
										)}
										<ul className="space-y-1">
											{secretsQuery.data?.map((secret) => (
												<li
													key={secret.name}
													className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
												>
													<span className="min-w-0 flex-1 break-all font-mono text-[11px] text-zinc-200">{secret.name}</span>
													<span className="shrink-0 text-[10px] text-zinc-500">
														Updated {new Date(secret.updatedAt).toLocaleString()}
													</span>
													<button
														type="button"
														onClick={() => deleteSecretMutation.mutate(secret.name)}
														disabled={deleteSecretMutation.isPending}
														className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-red-500 hover:text-red-300 disabled:opacity-40"
													>
														Delete
													</button>
												</li>
											))}
										</ul>
										<div className="text-xs font-semibold text-zinc-300">Read it on the server</div>
										<pre className="overflow-x-auto rounded-md border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">{`const key = c.env.STRIPE_SECRET_KEY;`}</pre>
									</div>
								)}

								{databaseSection === "auth" && <p className="text-[11px] text-zinc-500">{hasAuthRoutes ? "Your code calls the /api/auth routes, so sign-in works on the preview and after deploy." : "Your code does not call /api/auth yet. Ask the builder to add sign-in to enable these users."}</p>}
								{databaseSection === "auth" && (
									<FeatureStatusPanel
										title="Auth"
										enabled={Boolean(backendQuery.data?.features.auth)}
										description="Email and password sign-up, sign-in, and sessions stored in the users and sessions tables. The generated App.tsx shows the sign-in screen automatically and calls /api/auth/me on load."
										rowLabel="users"
										rowCount={database?.tables.find((table) => table.name === "users")?.rowCount}
										routes={(backendQuery.data?.routes ?? []).filter((route) => route.path.startsWith("/api/auth/"))}
										snippet={`const res = await fetch("/api/auth/me");\nconst { user } = await res.json();`}
										missingHint="Auth is not in this app yet. Ask the builder to add sign-up and sign-in, for example: add login."
										previewNote="The preview signs users up and in against its own preview database. Deployed sign-ups are stored separately."
									/>
								)}

								{databaseSection === "deploy" && <CloudDeployPanel projectId={projectId} />}
								{databaseSection === "storage" && isPreviewCloud && <VirtualStoragePanel projectId={projectId} />}

								{databaseSection === "tables" && database?.provisioned && (
									<div className="space-y-1.5">
										<div className="text-xs font-semibold text-zinc-300">
											Tables ({database.tables.length})
										</div>
										{database.tables.length === 0 ? (
											<p className="text-xs text-zinc-500">
												No tables yet. Tables are created from migrations/*.sql files in the project.
											</p>
										) : (
											database.tables.map((table) => (
												<button
													key={table.name}
													type="button"
													aria-pressed={selectedTable === table.name}
													onClick={() => {
														setTableOffset(0);
														setTableSearch("");
														setTableSort(null);
														setTableDirection("asc");
														setSelectedTable(selectedTable === table.name ? null : table.name);
													}}
													className={`flex w-full items-center justify-between rounded-md border px-2.5 py-1.5 text-left text-xs hover:border-indigo-500/60 ${
														selectedTable === table.name
															? "border-indigo-500/60 bg-indigo-950/40"
															: "border-zinc-800 bg-zinc-900/60"
													}`}
												>
													<span className="font-mono text-zinc-200">{table.name}</span>
													<span className="text-zinc-500">{table.rowCount} rows</span>
												</button>
											))
										)}
									</div>
								)}

								{selectedTable && database?.provisioned && (
									<div className="space-y-1.5">
										<div className="text-xs font-semibold text-zinc-300">{selectedTable}</div>
										<div className="space-y-1.5 rounded-md border border-zinc-800 bg-zinc-950/60 p-2.5 text-[11px] text-zinc-400">
											<div className="font-semibold text-zinc-300">Connect to {selectedTable}</div>
											<ul className="list-disc space-y-1 pl-4">
												<li>
													Backend:{" "}
													{activeCloudTier === "pro" ? (
														<code>pgQuery(c.env, &quot;SELECT * FROM {selectedTable}&quot;)</code>
													) : (
														<code>c.env.DB.prepare(&quot;SELECT * FROM {selectedTable}&quot;).all()</code>
													)}
													.
												</li>
												<li>
													Frontend: <code>GET /api/{selectedTable}</code> lists rows and <code>POST /api/{selectedTable}</code> creates one.
												</li>
												<li>
													One row: <code>GET</code>, <code>PATCH</code>, or <code>DELETE /api/{selectedTable}/:id</code>, where :id is the
													primary key{tableQuery.data?.primaryKey ? ` (${tableQuery.data.primaryKey})` : ""}.
												</li>
											</ul>
											<p>Routes for a new table must be added to the backend code. The starter items table already has them.</p>
										</div>
										{tableQuery.error && (
											<div role="alert" className="rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
												{tableQuery.error.message}
											</div>
										)}
										{tableQuery.isPending && <p className="text-xs text-zinc-500">Loading rows…</p>}
										{tableQuery.data && tableQuery.data.rows.length === 0 && (
											<p className="text-xs text-zinc-500">No rows yet.</p>
										)}
										{tableQuery.data && <DatabaseRowsPanel key={selectedTable ?? ""} projectId={projectId} table={tableQuery.data} offset={tableOffset} onPageChange={setTableOffset}
										search={tableSearch}
										sort={tableSort}
										direction={tableDirection}
										onSearchChange={(text) => {
											setTableSearch(text);
											setTableOffset(0);
										}}
										onSortChange={(column) => {
											if (tableSort === column) {
												setTableDirection(tableDirection === "asc" ? "desc" : "asc");
											} else {
												setTableSort(column);
												setTableDirection("asc");
											}
											setTableOffset(0);
										}}
									/>}
									</div>
								)}
							</div>
						) : (
							<div className="space-y-4">
								{(versionsQuery.data?.versions.length ?? 0) === 0 && !panelStatus && (
									<div className="studio-fade rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
										<div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
											<Sparkles size={14} className="text-green-600" aria-hidden="true" />
											<span>Start building {activeProjectName || "your app"}</span>
										</div>
										<p className="mt-1.5 text-xs leading-5 text-zinc-400">
											Describe what you want to create below, attach a UI screenshot, or pick a quick starter:
										</p>
										<div className="mt-3 flex flex-wrap gap-1.5">
											{QUICK_STUDIO_STARTERS.map((starter) => (
												<button
													key={starter.label}
													type="button"
													onClick={() => setInput(starter.prompt)}
													className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-green-600/60 hover:bg-indigo-950/40 hover:text-green-950"
												>
													{starter.label}
												</button>
											))}
										</div>
									</div>
								)}
								<BuildHistory
									versions={versionsQuery.data?.versions ?? []}
									currentVersionId={currentVersionId}
									restorePending={restore.isPending}
									onRestore={(versionId) => restore.mutate(versionId)}
								/>
								{panelStatus && (
									<div className="space-y-2">
										{(activeBuildPrompt || activeBuildImages.length > 0) &&
											liveStatus !== "idle" &&
											liveStatus !== "completed" && (
												<UserRequest
													prompt={activeBuildPrompt}
													images={activeBuildImages}
													className="mt-0"
												/>
											)}
										<LiveBuildPanel
											status={panelStatus}
											currentStage={panelStage}
											visibleStages={visibleGenerationStages}
											stageTimings={liveStatus !== "idle" ? stageTimings : restoredStageTimings}
											activeBaseMs={panelActiveBaseMs}
											segmentClientStartedAt={panelSegmentClientStartedAt}
											frozenActiveMs={panelFrozenActiveMs}
											pausedBaseMs={panelPausedBaseMs}
											pausedClientAt={panelPausedClientAt}
											lastCompletedStage={panelLastCompletedStage}
											completedFiles={panelCompletedFiles}
											totalPlannedFiles={panelTotalPlannedFiles}
											stepProgress={liveStatus !== "idle" ? stepProgress : null}
											activeFiles={liveStatus !== "idle" ? activeFiles : []}
											waitingOnModel={liveStatus !== "idle" ? waitingOnModel : false}
											requestLabel={panelRequestLabel}
											currentItem={liveStatus !== "idle" ? currentItem : null}
											lastHeartbeatAt={liveStatus !== "idle" ? lastHeartbeatAt : null}
											connectionState={panelConnectionState}
											errorMessage={panelErrorMessage}
											failureReason={panelFailureReason}
											failedPhase={panelFailedPhase}
											resumable={panelResumable}
											resumeAfterAt={
												liveStatus !== "idle"
													? (generationErrorDetail?.resumeAfterAt ?? null)
													: (restoredRun?.resumeAfterAt ?? null)
											}
											resuming={resumingRunId !== null || (generate.isPending && liveStatus === "running")}
											checkpointExpired={liveStatus === "idle" ? restoredRun?.checkpointExpired : false}
											baseVersionCompatible={liveStatus === "idle" ? restoredRun?.baseVersionCompatible : true}
											activities={liveStatus !== "idle" ? activityLog : []}
											onStop={() => void stopBuild()}
											onResume={() => {
												if (resumeTargetRunId) resumeBuild(resumeTargetRunId);
											}}
										/>
									</div>
								)}

								{deployedUrl && (
									<div className="rounded-xl border border-indigo-500/30 bg-indigo-950/30 p-3 text-xs text-indigo-200">
										Live:{" "}
										<a
											href={deployedUrl}
											target="_blank"
											rel="noreferrer"
											className="underline hover:text-green-950"
										>
											{deployedUrl}
										</a>
									</div>
								)}

								{deploy.isError && (
									<div role="alert" className="rounded-xl bg-rose-950/60 p-3 text-xs text-rose-200">
										{deploy.error.message}
									</div>
								)}
							</div>
						)}
					</div>

					<div className="shrink-0 border-t border-zinc-800 bg-zinc-950 p-3">
						{generate.isPending ? (
							<div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-900 p-3">
								<div className="min-w-0">
									<p className="text-xs font-medium text-zinc-200">
										{liveStatus === "stopping" ? "Stopping build…" : "Building your app…"}
									</p>
									<p className="mt-1 truncate text-[11px] text-zinc-500">
										{liveStatus === "stopping"
											? "Confirming cancellation and saving completed phases."
											: requestLabel ?? "Live progress is tracked above."}
									</p>
								</div>
								<button
									type="button"
									aria-label={liveStatus === "stopping" ? "Stopping build" : "Stop build"}
									title={liveStatus === "stopping" ? "Stopping build" : "Stop build"}
									disabled={liveStatus === "stopping"}
									onClick={() => void stopBuild()}
									className="inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-rose-500/40 bg-rose-500/15 text-rose-300 transition hover:bg-rose-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 disabled:opacity-50"
								>
									{liveStatus === "stopping" ? (
										<Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
									) : (
										<Square size={13} fill="currentColor" aria-hidden="true" />
									)}
								</button>
							</div>
						) : (
							<>
						<div role="group" aria-label="Chat mode" className="mb-2 inline-flex rounded-lg border border-zinc-800 p-0.5">
							{(["build", "ask"] as const).map((mode) => (
								<button
									key={mode}
									type="button"
									aria-pressed={chatMode === mode}
									disabled={mode === "ask" && !database?.provisioned}
									onClick={() => setChatMode(mode)}
									title={mode === "ask" && !database?.provisioned ? "Provision the database first" : undefined}
									className={`rounded-md px-2.5 py-1 text-[11px] font-medium disabled:opacity-40 ${
										chatMode === mode ? "bg-green-600 text-white" : "text-zinc-400 hover:text-zinc-200"
									}`}
								>
									{mode === "build" ? "Build" : "Ask data"}
								</button>
							))}
						</div>
						{chatMode === "ask" && askMutation.isPending && (
							<p className="mb-2 text-[11px] text-zinc-500">Querying the database…</p>
						)}
						{chatMode === "ask" && askMutation.error && (
							<div role="alert" className="mb-2 rounded-lg bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
								{askMutation.error.message}
							</div>
						)}
						{chatMode === "ask" && askAnswer && (
							<div className="mb-2 max-h-72 space-y-2 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900/60 p-2.5">
								<div className="text-[11px] text-zinc-500">Q: {askAnswer.question}</div>
								<p className="whitespace-pre-wrap text-xs leading-5 text-zinc-100">{askAnswer.result.answer}</p>
								{askAnswer.result.sql && (
									<pre className="overflow-x-auto rounded-md bg-zinc-950 p-2 font-mono text-[10px] text-zinc-400">
										{askAnswer.result.sql}
									</pre>
								)}
								{askAnswer.result.rows.length > 0 && (
									<DataGrid columns={askAnswer.result.columns} rows={askAnswer.result.rows} />
								)}
							</div>
						)}
						<div className="studio-prompt rounded-xl border border-zinc-800 bg-zinc-900 p-2.5 focus-within:border-indigo-500">
							{chatImages.length > 0 && (
								<div className="mb-2 flex flex-wrap gap-2">
									{chatImages.map((image) => (
										<div key={image.id} className="relative">
											<img src={image.previewUrl} alt="Attached image" className="h-14 w-14 rounded-lg border border-green-200 object-cover" />
											<button
												type="button"
												aria-label="Remove image"
												onClick={() => removeChatImage(image.id)}
												className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-green-900 text-white"
											>
												<X size={11} aria-hidden="true" />
											</button>
										</div>
									))}
								</div>
							)}
							{imageNotice && (
								<p role="alert" className="mb-2 text-[11px] text-rose-700">
									{imageNotice}
								</p>
							)}
							<input
								ref={imageFileInputRef}
								type="file"
								accept="image/png,image/jpeg,image/webp,image/gif"
								multiple
								className="hidden"
								onChange={(event) => {
									const files = Array.from(event.target.files ?? []);
									event.target.value = "";
									if (files.length > 0) void attachImages(files);
								}}
							/>
							<textarea
								aria-label="App prompt"
								value={input}
								onChange={(e) => setInput(e.target.value)}
								onKeyDown={handleKeyDown}
								onPaste={handlePromptPaste}
								rows={3}
								placeholder={
									chatMode === "ask"
										? "Ask about your data, e.g. how many tasks are done?"
										: activeCloudTier === "pro"
											? "Describe the app or feature change to generate (React, Tailwind, Hono, PostgreSQL)…"
											: "Describe the app or feature change to generate (React, Tailwind, Hono, D1)…"
								}
								className="block w-full resize-none bg-transparent text-xs leading-5 text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
							/>
							<div className="mt-2 flex items-center justify-between gap-2 border-t border-zinc-800/80 pt-2">
								<div className="flex min-w-0 items-center gap-2">
									{chatMode === "build" && (
										<button
											type="button"
											onClick={() => imageFileInputRef.current?.click()}
											title="Attach screenshot or reference mockup"
											aria-label="Attach screenshot"
											className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-100"
										>
											<ImagePlus size={13} aria-hidden="true" />
										</button>
									)}
									<PromptLengthHint value={chatMode === "build" ? input : ""} />
									<span className="hidden truncate text-[11px] text-zinc-500 sm:inline">
										Ctrl+Enter to {chatMode === "ask" ? "ask" : "generate"}
									</span>
								</div>
								<button
									type="button"
									disabled={
										(chatMode === "ask" ? !input.trim() : !input.trim() && chatImages.length === 0) ||
										(chatMode === "build" && promptLengthOver(input)) ||
										(chatMode === "ask" ? askMutation.isPending : generate.isPending)
									}
									onClick={run}
									className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-500 disabled:opacity-40"
								>
									<Send size={12} aria-hidden="true" />
									{chatMode === "ask"
										? askMutation.isPending
											? "Asking…"
											: "Ask"
											: generate.isPending
												? "Building…"
												: "Generate"}
								</button>
							</div>
						</div>
							</>
						)}
					</div>
				</aside>

				{!sidebarCollapsed && (
					<div
						role="separator"
						aria-orientation="vertical"
						aria-label="Resize studio sidebar"
						title="Drag to resize · Double-click to reset"
						onPointerDown={(event) => {
							event.preventDefault();
							startSidebarResize(event.clientX);
						}}
						onDoubleClick={() => {
							setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
							try {
								window.localStorage.setItem("hb.studio.sidebarWidth", String(SIDEBAR_DEFAULT_WIDTH));
							} catch {
								// Ignore storage errors.
							}
						}}
						className={`hidden w-1 shrink-0 cursor-col-resize bg-transparent transition hover:bg-green-500/40 lg:block ${
							isResizingSidebar ? "bg-green-600/60" : ""
						}`}
					/>
				)}

				<main className={`${mobilePane === "workspace" ? "flex flex-1" : "hidden"} min-h-0 min-w-0 flex-1 bg-zinc-900/40 lg:flex`}>
					{generate.isPending && !(peekPreviousPreview && previewHtml) ? (
						<div className="dot-grid flex flex-1 flex-col items-center justify-center p-6 sm:p-8">
							<div className="studio-fade w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 p-6 text-center shadow-sm">
								<div className="mx-auto flex size-12 items-center justify-center rounded-2xl border border-indigo-500/30 bg-indigo-500/10 text-indigo-400">
									<Sparkles size={22} className="animate-pulse motion-reduce:animate-none" aria-hidden="true" />
								</div>
								<h2 className="mt-4 text-base font-semibold text-zinc-100">
									{liveStatus === "stopping"
										? "Stopping build…"
										: LIVE_BUILD_STAGES.find((stage) => stage.id === generationStage)?.label ?? "Building your app"}
								</h2>
								<p className="mt-1.5 text-xs leading-5 text-zinc-400">
									{requestLabel ??
										"Generating application files and saving verified checkpoints."}
								</p>
								{(generationCounts.totalPlannedFiles ?? 0) > 0 && (
									<div className="mt-4 space-y-1.5">
										<div className="flex items-center justify-between text-[11px] font-medium tabular-nums text-zinc-400">
											<span>Progress</span>
											<span>
												{generationCounts.completedFiles ?? streamedFiles.length} / {generationCounts.totalPlannedFiles} files
											</span>
										</div>
										<div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
											<div
												className="h-full rounded-full bg-green-600 transition-all duration-300"
												style={{
													width: `${Math.min(
														100,
														Math.round(
															((generationCounts.completedFiles ?? streamedFiles.length) /
																Math.max(1, generationCounts.totalPlannedFiles ?? 1)) *
																100,
														),
													)}%`,
												}}
											/>
										</div>
									</div>
								)}
								{activeFiles.length > 0 && (
									<div className="mt-4 flex flex-wrap justify-center gap-1.5">
										{activeFiles.map((filePath) => (
											<span
												key={filePath}
												className="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 font-mono text-[11px] text-indigo-300"
											>
												<Loader2 size={10} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
												<span>{filePath}</span>
											</span>
										))}
									</div>
								)}
								{streamedFiles.length > 0 ? (
									<ul className="mt-4 max-h-48 space-y-1 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/50 p-2.5 text-left font-mono text-[11px] text-zinc-300">
										{streamedFiles.map(({ path }) => (
											<li key={path} className="flex items-center gap-2 truncate">
												<span className="text-emerald-600" aria-hidden="true">✓</span>
												<span className="truncate">{path}</span>
											</li>
										))}
									</ul>
								) : null}
								{previewHtml && (
									<button
										type="button"
										onClick={() => setPeekPreviousPreview(true)}
										className="mt-4 inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100"
									>
										<Eye size={13} aria-hidden="true" />
										Peek previous preview
									</button>
								)}
							</div>
						</div>
					) : filePaths.length === 0 ? (
						<div className="dot-grid flex flex-1 flex-col items-center justify-center p-8 text-center">
							<div className="studio-fade max-w-sm rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-xs">
								<div className="mx-auto flex size-12 items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900 text-indigo-400">
									<Code2 size={22} aria-hidden="true" />
								</div>
								<h2 className="mt-4 text-base font-semibold text-zinc-100">
									Code &amp; live preview
								</h2>
								<p className="mt-1.5 text-xs leading-5 text-zinc-400">
									Enter a prompt on the left or pick a starter card, then click Generate to build and preview your app live.
								</p>
							</div>
						</div>
					) : (
						<div className="flex min-h-0 flex-1 divide-x divide-zinc-800">
							{viewMode === "code" && (
								<nav aria-label="Project files" className="flex w-64 shrink-0 flex-col bg-zinc-950 p-2">
									<div className="flex items-center justify-between px-2 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
										<span>Files</span>
										<span className="tabular-nums">{filePaths.length}</span>
									</div>
									<div className="relative mb-2 px-1">
										<Search size={12} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500" aria-hidden="true" />
										<input
											type="search"
											aria-label="Filter files"
											value={fileSearch}
											onChange={(e) => setFileSearch(e.target.value)}
											placeholder="Filter files…"
											className="w-full rounded-md border border-zinc-800 bg-zinc-900 py-1 pl-7 pr-2 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
										/>
									</div>
									<div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
										{filteredFilePaths.map((path) => (
											<button
												key={path}
												type="button"
												onClick={() => setSelectedPath(path)}
												className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left font-mono text-[11px] transition ${
													selectedPath === path
														? "bg-indigo-600/20 font-medium text-green-950"
														: "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
												}`}
											>
												<FileCode2 size={12} className="shrink-0" aria-hidden="true" />
												<span className="truncate">{path}</span>
												{dirtyPaths.has(path) && <span className="ml-auto shrink-0 text-[10px] text-amber-500">●</span>}
											</button>
										))}
										{filteredFilePaths.length === 0 && (
											<p className="px-2 py-3 text-[11px] text-zinc-500">No files matching &ldquo;{fileSearch}&rdquo;.</p>
										)}
									</div>
								</nav>
							)}
							{viewMode === "code" && (
								<div className="flex min-h-0 min-w-0 flex-1 flex-col">
									<div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-3 text-[11px] font-medium text-zinc-400">
										<span className="truncate font-mono text-zinc-200">{selectedPath || "Code"}</span>
										<div className="flex items-center gap-2">
											{generate.isPending && (
												<button
													type="button"
													onClick={() => setPeekPreviousPreview(false)}
													className="rounded border border-indigo-500/40 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-300"
												>
													Back to live build
												</button>
											)}
											<button
												type="button"
												onClick={() => void handleCopyActiveFile()}
												disabled={!activeContent}
												className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40"
											>
												{copiedPath === selectedPath ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
												<span>{copiedPath === selectedPath ? "Copied" : "Copy"}</span>
											</button>
											<span className="hidden text-zinc-500 sm:inline">Editable · Ctrl+S</span>
										</div>
									</div>
									<div className="min-h-0 flex-1">
										<Editor
											height="100%"
											language={currentLanguage}
											theme="hambuilder-green-white"
											beforeMount={(monaco) =>
												monaco.editor.defineTheme("hambuilder-green-white", {
													base: "vs",
													inherit: false,
													rules: [
														{ token: "", foreground: "042E18" },
														{ token: "comment", foreground: "5C8A70", fontStyle: "italic" },
														{ token: "keyword", foreground: "006632", fontStyle: "bold" },
														{ token: "string", foreground: "0B7A53" },
														{ token: "number", foreground: "166534" },
														{ token: "regexp", foreground: "0F766E" },
														{ token: "type", foreground: "044E2A" },
														{ token: "type.identifier", foreground: "044E2A" },
														{ token: "tag", foreground: "007A3D" },
														{ token: "attribute.name", foreground: "2F6E4C" },
														{ token: "delimiter", foreground: "3B7A57" },
													],
													colors: {
														"editor.background": "#FFFFFF",
														"editor.foreground": "#042E18",
														"editorLineNumber.foreground": "#8DC1A2",
														"editorLineNumber.activeForeground": "#007A3D",
														"editorCursor.foreground": "#007A3D",
														"editor.selectionBackground": "#D1F0DC",
														"editor.selectionForeground": "#042E18",
														"editor.inactiveSelectionBackground": "#E4F5EA",
														"editor.lineHighlightBackground": "#F3FAF5",
														"editorGutter.background": "#FAFDFA",
														"editorWhitespace.foreground": "#DBEEE1",
														"editorIndentGuide.background1": "#E4F5EA",
														"editorIndentGuide.activeBackground1": "#97D4AD",
														"editorWidget.background": "#FFFFFF",
														"editorWidget.foreground": "#042E18",
														"editorWidget.border": "#BFDCC8",
														"editorSuggestWidget.background": "#FFFFFF",
														"editorSuggestWidget.foreground": "#042E18",
														"editorSuggestWidget.selectedBackground": "#E4F5EA",
														"editorSuggestWidget.selectedForeground": "#042E18",
														"editorHoverWidget.background": "#FFFFFF",
														"editorHoverWidget.foreground": "#042E18",
														"editorHoverWidget.border": "#BFDCC8",
														"scrollbar.shadow": "#FFFFFF",
														"scrollbarSlider.background": "#C6E8D2",
														"scrollbarSlider.hoverBackground": "#97D4AD",
														"scrollbarSlider.activeBackground": "#5FB983",
														"editorOverviewRuler.border": "#DBEEE1",
														"editorOverviewRuler.errorForeground": "#007A3D",
														"editorOverviewRuler.warningForeground": "#2F9E5F",
														"editorOverviewRuler.infoForeground": "#5FB983",
														"editorError.foreground": "#006632",
														"editorWarning.foreground": "#2F9E5F",
														"editorInfo.foreground": "#4B8462",
														"editorHint.foreground": "#5FB983",
														"editorBracketMatch.background": "#E4F5EA",
														"editorBracketMatch.border": "#007A3D",
														"editor.findMatchBackground": "#C6E8D2",
														"editor.findMatchHighlightBackground": "#E9F7EE",
														"editor.wordHighlightBackground": "#E4F5EA",
														"editor.wordHighlightStrongBackground": "#D1F0DC",
													},
												})
											}
											value={activeContent}
											onChange={(val) => {
												if (!selectedPath) return;
												const next = val ?? "";
												setDraftFiles((cur) => ({ ...cur, [selectedPath]: next }));
												setDirtyPaths((cur) => new Set(cur).add(selectedPath));
											}}
											options={{
												minimap: { enabled: false },
												fontSize: 13,
												lineHeight: 20,
												wordWrap: "on",
												scrollBeyondLastLine: false,
												padding: { top: 12 },
											}}
										/>
									</div>
								</div>
							)}

							{viewMode === "preview" && (
								<div className="flex min-h-0 flex-1 flex-col bg-zinc-950">
									<div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-3 text-[11px] font-medium text-zinc-400">
										<div className="flex min-w-0 items-center gap-2">
											<span className="font-semibold text-zinc-200">Live preview</span>
											<span className="rounded-md border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-[10px] text-zinc-400">
												{deviceMode === "mobile" ? "375px · Mobile" : "Responsive"}
											</span>
											{backendQuery.data?.hasBackend && (
												<span className="hidden rounded-md border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-[10px] text-zinc-400 sm:inline">
													{activeCloudTier === "pro" ? "PGlite · PostgreSQL" : "SQLite Preview"}
												</span>
											)}
										</div>
										<div className="flex items-center gap-2">
											{generate.isPending && (
												<button
													type="button"
													onClick={() => setPeekPreviousPreview(false)}
													className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-300"
												>
													<Sparkles size={11} aria-hidden="true" />
													Back to live build
												</button>
											)}
											{deployedUrl && (
												<a
													href={deployedUrl}
													target="_blank"
													rel="noreferrer"
													className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100"
												>
													<span>Open live</span>
													<ExternalLink size={10} aria-hidden="true" />
												</a>
											)}
											<button
												type="button"
												onClick={() => setPreviewKey((k) => k + 1)}
												className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100"
											>
												<RefreshCw size={11} aria-hidden="true" />
												<span>Reload</span>
											</button>
										</div>
									</div>
									<div className="dot-grid flex min-h-0 flex-1 items-center justify-center overflow-auto p-3 sm:p-4">
										{previewHtml ? (
											<iframe
												key={`${projectId}-${currentVersionId ?? "draft"}-${previewKey}`}
												ref={previewFrameRef}
												title="Generated app preview"
												sandbox="allow-scripts allow-forms allow-downloads"
												srcDoc={previewHtml}
												className={`h-full rounded-xl border border-zinc-800 bg-white shadow-xl transition-all duration-200 ${
													deviceMode === "mobile" ? "w-[375px]" : "w-full"
												}`}
											/>
										) : (
											<div className="max-w-sm rounded-2xl border border-zinc-800 bg-zinc-950 p-6 text-center shadow-xs">
												<p className="text-xs font-semibold text-zinc-200">
													{filePaths.length === 0
														? "Generate an app to see its live preview"
														: "No UI preview for this project"}
												</p>
												<p className="mt-1 text-xs leading-5 text-zinc-500">
													Inspect the generated files in the Code pane or deploy it live.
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
