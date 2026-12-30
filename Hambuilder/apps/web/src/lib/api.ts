import { nextMigrationPath } from "@hambuilder/sql-tools";
import { D1ReadOnlyError } from "@hambuilder/sql-tools";
import { storageMode } from "./local-db/store";
import {
	createPreviewBackup,
	insertPreviewRow,
	isPreviewBackupKey,
	listPreviewBackups,
	previewSchemaForQuestions,
	readPreviewRow,
	readPreviewTable,
	restorePreviewBackup,
	runPreviewQuestion,
	runPreviewSql,
	deletePreviewRow,
	syncPreviewMigrations,
	summarizePreviewDatabase,
	updatePreviewRow,
} from "./preview-database";
import { runLocalAuth } from "./local-db/auth";
import {
	apiErrorResponseSchema,
	type ByokStatus,
	byokStatusSchema,
	databaseAskPlanResponseSchema,
	databaseAskAnswerResponseSchema,
	type GenerationActivity,
	type GenerationProgressEvent,
	generationRunListSchema,
	generationRunSummarySchema,
	type GenerationRunSummary,
	projectDatabaseRowSchema,
	projectEnvironmentsSchema,
	type ProjectEnvironments,
	authSessionResponseSchema,
	organizationResponseSchema,
	projectAiBatchResultsResponseSchema,
	projectDeploymentSchema,
	projectDeploymentListSchema,
	databaseBackupSchema,
	databaseBackupListSchema,
	type DatabaseBackup,
	projectDatabaseAskResultSchema,
	projectDatabaseSchema,
	projectDatabaseTableSchema,
	projectBackendSchema,
	projectSecretListSchema,
	projectSecretSchema,
	projectStorageBucketSchema,
	previewAuthResponseSchema,
	type PreviewAuthRequest,
	type PreviewAuthResponse,
	projectFileMetaSchema,
	projectPlanResponseSchema,
	projectResponseSchema,
	projectSqlResultSchema,
	projectMigrationResultSchema,
	type ProjectMigrationResult,
	projectVersionSchema,
	stackSelectionSchema,
	type AuthSessionResponse,
	type OrganizationResponse,
	type ProjectBackend,
	type ProjectDatabase,
	type ProjectDatabaseAskResult,
	type ProjectDatabaseTable,
	type ProjectDatabaseRow,
	type ProjectDeployment,
	type ProjectFileMeta,
	type ProjectResponse,
	type ProjectSecret,
	type ProjectSqlResult,
	type ProjectVersion,
	type StackSelection,
} from "@hambuilder/shared-types";
export class ApiError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

const projectListSchema = projectResponseSchema.array();
const organizationListSchema = organizationResponseSchema.array();

async function readError(response: Response, fallback: string) {
	const body: unknown = await response.json().catch(() => null);
	const hambuilder = apiErrorResponseSchema.safeParse(body);
	if (hambuilder.success) {
		return new ApiError(hambuilder.data.error, response.status);
	}

	// Better Auth endpoints return { code, message }.
	const message =
		typeof body === "object" && body !== null && "message" in body && typeof body.message === "string"
			? body.message
			: undefined;

	return new ApiError(message ?? fallback, response.status);
}

async function requestJson(url: string, init: RequestInit, fallback: string): Promise<unknown> {
	const response = await fetch(url, {
		...init,
		headers: { "Content-Type": "application/json", ...init.headers },
	});
	if (!response.ok) {
		throw await readError(response, fallback);
	}

	return response.json().catch(() => null);
}

export async function getSession(): Promise<AuthSessionResponse> {
	const body = await requestJson("/api/auth/get-session", { method: "GET" }, "Could not check your session.");
	return authSessionResponseSchema.parse(body);
}

export async function signIn(email: string, password: string) {
	await requestJson(
		"/api/auth/sign-in/email",
		{ method: "POST", body: JSON.stringify({ email, password }) },
		"Sign in failed.",
	);
}

export async function signUp(name: string, email: string, password: string) {
	await requestJson(
		"/api/auth/sign-up/email",
		{ method: "POST", body: JSON.stringify({ name, email, password }) },
		"Sign up failed.",
	);
}

export async function signOut() {
	await requestJson("/api/auth/sign-out", { method: "POST", body: "{}" }, "Sign out failed.");
}

export async function listOrganizations(): Promise<OrganizationResponse[]> {
	const body = await requestJson("/api/auth/organization/list", { method: "GET" }, "Could not load workspaces.");
	return organizationListSchema.parse(body);
}

export async function createOrganization(name: string): Promise<OrganizationResponse> {
	const slugBase = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	const slug = `${slugBase || "workspace"}-${crypto.randomUUID().slice(0, 8)}`;
	const body = await requestJson(
		"/api/auth/organization/create",
		{ method: "POST", body: JSON.stringify({ name, slug }) },
		"Could not create the workspace.",
	);
	return organizationResponseSchema.parse(body);
}

export async function listProjects(): Promise<ProjectResponse[]> {
	const body = await requestJson("/api/projects", { method: "GET" }, "Could not load projects.");
	return projectListSchema.parse(body);
}

export async function createProject(input: {
	organizationId: string;
	name: string;
	description?: string;
}): Promise<ProjectResponse> {
	const body = await requestJson(
		"/api/projects",
		{ method: "POST", body: JSON.stringify(input) },
		"Could not create the project.",
	);
	return projectResponseSchema.parse(body);
}

export async function updateProject(
	projectId: string,
	input: { name?: string; description?: string | null },
): Promise<ProjectResponse> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}`,
		{ method: "PATCH", body: JSON.stringify(input) },
		"Could not update the project.",
	);
	return projectResponseSchema.parse(body);
}

export async function runAiBatch(projectId: string, prompts: string[]) {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/ai/batch`,
		{ method: "POST", body: JSON.stringify({ prompts }) },
		"Batch generation failed.",
	);
	return projectAiBatchResultsResponseSchema.parse(body).results;
}

export type { GenerationActivity, GenerationProgressEvent };

export class GenerationRequestError extends ApiError {
	readonly runId?: string;
	readonly reason?: string;
	readonly resumable: boolean;
	readonly resumeAfterAt?: string | null;

	constructor(
		message: string,
		status: number,
		detail?: { runId?: string; reason?: string; resumable?: boolean; resumeAfterAt?: string | null },
	) {
		super(message, status);
		this.name = "GenerationRequestError";
		this.runId = detail?.runId;
		this.reason = detail?.reason;
		this.resumable = Boolean(detail?.resumable);
		this.resumeAfterAt = detail?.resumeAfterAt ?? null;
	}
}

export type GenerationStreamCallbacks = {
	onRun?: (runId: string, startedAt?: number) => void;
	onFile?: (path: string, action: "edit" | "create") => void;
	onProgress?: (stage: string) => void;
	onStage?: (event: GenerationProgressEvent) => void;
	onActivity?: (activity: GenerationActivity) => void;
};

async function readGenerationSseStream(
	response: Response,
	callbacks: GenerationStreamCallbacks,
): Promise<{ stack: StackSelection; version: ProjectVersion; summary: string }> {
	if (!response.ok || !response.body) {
		throw await readError(response, "App generation failed.");
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let seenRunId: string | undefined;
	let result: { status: number; body: unknown } | null = null;
	const handleFrame = (frame: string) => {
		let event = "message";
		const dataLines: string[] = [];
		for (const line of frame.split(/\r?\n/)) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
		}
		const rawData = dataLines.join("\n");
		if (!rawData) return;
		const data = JSON.parse(rawData) as GenerationProgressEvent & {
			runId?: string;
			startedAt?: number;
			path?: string;
			action?: "edit" | "create";
			status?: number;
			body?: unknown;
		};
		if (event === "run" && data.runId) {
			seenRunId = data.runId;
			callbacks.onRun?.(data.runId, data.startedAt);
		}
		if (event === "file" && data.path) callbacks.onFile?.(data.path, data.action === "edit" ? "edit" : "create");
		if (event === "progress" && data.stage) {
			callbacks.onProgress?.(data.stage);
			callbacks.onStage?.(data);
		}
		if (event === "activity") callbacks.onActivity?.(JSON.parse(rawData) as GenerationActivity);
		if (event === "result") result = { status: data.status ?? 500, body: data.body };
	};
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let boundary = buffer.match(/\r?\n\r?\n/);
			while (boundary?.index !== undefined) {
				handleFrame(buffer.slice(0, boundary.index));
				buffer = buffer.slice(boundary.index + boundary[0].length);
				boundary = buffer.match(/\r?\n\r?\n/);
			}
		}
	} catch (error) {
		if (error instanceof DOMException && error.name === "AbortError") throw error;
		throw new GenerationRequestError(
			"The connection was interrupted before generation finished. Completed phases and files are preserved.",
			0,
			{ runId: seenRunId, reason: "network", resumable: Boolean(seenRunId) },
		);
	}
	buffer += decoder.decode();
	if (buffer.trim()) handleFrame(buffer);

	const finished = result as { status: number; body: unknown } | null;
	if (!finished) {
		throw new GenerationRequestError(
			"The connection closed before generation finished. Completed phases and files are preserved.",
			0,
			{ runId: seenRunId, reason: "network", resumable: Boolean(seenRunId) },
		);
	}
	if (finished.status >= 400) {
		const errBody = finished.body as {
			error?: string;
			runId?: string;
			reason?: string;
			resumable?: boolean;
			resumeAfterAt?: string | null;
		} | null;
		throw new GenerationRequestError(errBody?.error ?? "App generation failed.", finished.status, {
			runId: errBody?.runId ?? seenRunId,
			reason: errBody?.reason,
			resumable: errBody?.resumable,
			resumeAfterAt: errBody?.resumeAfterAt ?? null,
		});
	}
	const body = finished.body as { stack: unknown; version: unknown; summary: string };
	return {
		stack: stackSelectionSchema.parse(body.stack),
		version: projectVersionSchema.parse(body.version),
		summary: String(body.summary ?? ""),
	};
}

export async function generateProjectApp(
	projectId: string,
	prompt: string,
	templateId: "auto" | "react-vite-tailwind" | "fullstack-cloudflare" | "hono-api" = "auto",
	onFile?: (path: string, action: "edit" | "create") => void,
	plan?: string,
	onProgress?: (stage: string) => void,
	signal?: AbortSignal,
	onActivity?: (activity: GenerationActivity) => void,
	images?: { mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; data: string }[],
	extra?: Pick<GenerationStreamCallbacks, "onRun" | "onStage"> & {
		imagePreviews?: { mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; data: string }[];
	},
): Promise<{ stack: StackSelection; version: ProjectVersion; summary: string }> {
	const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/generate/stream`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
		body: JSON.stringify({
			prompt,
			templateId,
			...(plan ? { plan } : {}),
			...(images?.length ? { images } : {}),
			...(extra?.imagePreviews?.length ? { imagePreviews: extra.imagePreviews } : {}),
		}),
		signal,
	});
	return readGenerationSseStream(response, {
		onFile,
		onProgress,
		onActivity,
		onRun: extra?.onRun,
		onStage: extra?.onStage,
	});
}

export async function listProjectGenerations(projectId: string): Promise<GenerationRunSummary[]> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/generations`,
		{ method: "GET" },
		"Could not load build runs.",
	);
	return generationRunListSchema.parse(body).runs;
}

export async function getProjectGeneration(projectId: string, runId: string): Promise<GenerationRunSummary> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/generations/${encodeURIComponent(runId)}`,
		{ method: "GET" },
		"Could not load build status.",
	);
	return generationRunSummarySchema.parse(body);
}

export async function resumeProjectGeneration(
	projectId: string,
	runId: string,
	callbacks: GenerationStreamCallbacks & { signal?: AbortSignal } = {},
): Promise<{ stack: StackSelection; version: ProjectVersion; summary: string }> {
	const response = await fetch(
		`/api/projects/${encodeURIComponent(projectId)}/generations/${encodeURIComponent(runId)}/resume`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
			body: "{}",
			signal: callbacks.signal,
		},
	);
	return readGenerationSseStream(response, callbacks);
}

export async function cancelProjectGeneration(projectId: string, runId: string): Promise<GenerationRunSummary> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/generations/${encodeURIComponent(runId)}/cancel`,
		{ method: "POST", body: "{}" },
		"Could not cancel the build.",
	);
	return generationRunSummarySchema.parse(body);
}

export async function attachToGenerationEvents(
	projectId: string,
	runId: string,
	callbacks: GenerationStreamCallbacks & { signal?: AbortSignal; after?: number } = {},
): Promise<{ stack: StackSelection; version: ProjectVersion; summary: string }> {
	const query = callbacks.after ? `?after=${encodeURIComponent(String(callbacks.after))}` : "";
	const response = await fetch(
		`/api/projects/${encodeURIComponent(projectId)}/generations/${encodeURIComponent(runId)}/events${query}`,
		{
			method: "GET",
			headers: { Accept: "text/event-stream" },
			signal: callbacks.signal,
		},
	);
	return readGenerationSseStream(response, callbacks);
}

export async function getByokStatus(): Promise<ByokStatus> {
	const body = await requestJson("/api/ai/byok", { method: "GET" }, "Could not load API key status.");
	return byokStatusSchema.parse(body);
}

export async function saveByokKey(apiKey: string, enabled = true): Promise<ByokStatus> {
	const body = await requestJson(
		"/api/ai/byok",
		{ method: "PUT", body: JSON.stringify({ apiKey, enabled }) },
		"Could not save your API key.",
	);
	return byokStatusSchema.parse(body);
}

export async function toggleByokKey(enabled: boolean): Promise<ByokStatus> {
	const body = await requestJson(
		"/api/ai/byok",
		{ method: "PATCH", body: JSON.stringify({ enabled }) },
		"Could not update your API key setting.",
	);
	return byokStatusSchema.parse(body);
}

export async function deleteByokKey(): Promise<ByokStatus> {
	const body = await requestJson(
		"/api/ai/byok",
		{ method: "DELETE", body: "{}" },
		"Could not remove your API key.",
	);
	return byokStatusSchema.parse(body);
}


export async function listProjectVersions(
	projectId: string,
): Promise<{ currentVersionId: string | null; versions: ProjectVersion[] }> {
	const body = (await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/versions`,
		{ method: "GET" },
		"Could not load version history.",
	)) as { currentVersionId: string | null; versions: unknown[] };
	return {
		currentVersionId: body.currentVersionId,
		versions: projectVersionSchema.array().parse(body.versions),
	};
}

export async function getProjectDatabase(projectId: string): Promise<ProjectDatabase> {
	return projectDatabaseSchema.parse(await summarizePreviewDatabase(projectId));
}

export async function provisionProjectDatabase(projectId: string): Promise<ProjectDatabase> {
	await syncPreviewDatabase(projectId);
	return getProjectDatabase(projectId);
}

const pendingPreviewSyncs = new Map<string, Promise<void>>();

// Applies the head version's migrations to the browser database. Runs after each build and before the panel opens.
export async function syncPreviewDatabase(projectId: string): Promise<void> {
	const syncPromise = (async () => {
		const files = await loadHeadFiles(projectId);
		await syncPreviewMigrations(projectId, files);
	})();
	pendingPreviewSyncs.set(projectId, syncPromise);
	try {
		await syncPromise;
	} finally {
		if (pendingPreviewSyncs.get(projectId) === syncPromise) {
			pendingPreviewSyncs.delete(projectId);
		}
	}
}

// Ensures any in-flight migration sync for this project has completed before preview API calls read/write sql.js.
export async function ensurePreviewDatabaseReady(projectId: string): Promise<void> {
	const existing = pendingPreviewSyncs.get(projectId);
	if (existing) {
		await existing.catch(() => undefined);
	}
}

// The head version's files. A project with no saved version has none yet.
async function loadHeadFiles(projectId: string): Promise<{ path: string; content: string }[]> {
	try {
		const bundle = await exportProjectBundle(projectId);
		return bundle.files;
	} catch {
		return [];
	}
}

export type TablePageRequest = {
	limit: number;
	offset: number;
	search?: string;
	sort?: string;
	direction?: "asc" | "desc";
};

export async function getProjectDatabaseTable(
	projectId: string,
	tableName: string,
	page: TablePageRequest = { limit: 50, offset: 0 },
): Promise<ProjectDatabaseTable> {
	return projectDatabaseTableSchema.parse(
		await readPreviewTable(projectId, tableName, {
			limit: page.limit,
			offset: page.offset,
			search: page.search,
			sort: page.sort,
			direction: page.direction,
		}),
	);
}

export async function getProjectBackend(projectId: string): Promise<ProjectBackend> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/backend`,
		{ method: "GET" },
		"Could not load the project backend.",
	);
	return projectBackendSchema.parse(body);
}

export async function listProjectSecrets(projectId: string): Promise<ProjectSecret[]> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/secrets`,
		{ method: "GET" },
		"Could not load the secrets.",
	);
	return projectSecretListSchema.parse(body).secrets;
}

export async function saveProjectSecret(projectId: string, name: string, value: string): Promise<ProjectSecret> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`,
		{ method: "PUT", body: JSON.stringify({ value }) },
		"Could not save the secret.",
	);
	return projectSecretSchema.parse(body);
}

export async function deleteProjectSecret(projectId: string, name: string): Promise<void> {
	await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`,
		{ method: "DELETE" },
		"Could not delete the secret.",
	);
}

export async function provisionProjectStorage(projectId: string): Promise<{ bucketName: string }> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/storage/provision`,
		{ method: "POST" },
		"Could not create the storage bucket.",
	);
	return projectStorageBucketSchema.parse(body);
}

// Preview lives in the browser; production is a Cloudflare D1 database that exists once it is created.
export async function getProjectEnvironments(projectId: string): Promise<ProjectEnvironments> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/environments`,
		{ method: "GET" },
		"Could not load environments.",
	);
	const environments = projectEnvironmentsSchema.parse(body);
	return { ...environments, preview: { ...environments.preview, storage: await storageMode() } };
}

export async function createProductionEnvironment(projectId: string): Promise<ProjectEnvironments["production"]> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/environments/production`,
		{ method: "POST" },
		"Could not create the production environment.",
	);
	return projectEnvironmentsSchema.shape.production.parse(body);
}

export async function runProjectSql(projectId: string, sql: string): Promise<ProjectSqlResult> {
	return projectSqlResultSchema.parse(await runPreviewSql(projectId, sql));
}

export async function saveProjectMigration(
	projectId: string,
	request: { name: string; sql: string },
): Promise<ProjectMigrationResult> {
	// Apply the migration to the browser database first: a migration that fails is never committed.
	const files = await loadHeadFiles(projectId);
	const path = nextMigrationPath(files.map((file) => file.path), request.name);
	await syncPreviewMigrations(projectId, [...files, { path, content: `${request.sql.trim()}\n` }]);
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database/migrations`,
		{ method: "POST", body: JSON.stringify(request) },
		"Could not save the migration.",
	);
	return projectMigrationResultSchema.parse(body);
}

export async function runPreviewAuth(projectId: string, request: PreviewAuthRequest): Promise<PreviewAuthResponse> {
	return previewAuthResponseSchema.parse(await runLocalAuth(projectId, request));
}

export async function askProjectDatabase(projectId: string, question: string): Promise<ProjectDatabaseAskResult> {
	// Step 1: the server plans a SELECT from the schema. Step 2: the browser runs it. Step 3: the server writes the answer.
	const tables = await previewSchemaForQuestions(projectId);
	const plan = databaseAskPlanResponseSchema.parse(
		await requestJson(
			`/api/projects/${encodeURIComponent(projectId)}/database/ask/plan`,
			{ method: "POST", body: JSON.stringify({ question, tables }) },
			"Could not plan the question.",
		),
	);
	if (!plan.sql) {
		return projectDatabaseAskResultSchema.parse({
			answer: plan.reason ?? "I could not find a query that answers this question.",
			sql: null,
			columns: [],
			rows: [],
		});
	}
	let result: Awaited<ReturnType<typeof runPreviewQuestion>>;
	try {
		result = await runPreviewQuestion(projectId, plan.sql);
	} catch (error) {
		if (error instanceof D1ReadOnlyError) {
			return projectDatabaseAskResultSchema.parse({ answer: error.message, sql: null, columns: [], rows: [] });
		}
		throw error;
	}
	const answer = databaseAskAnswerResponseSchema.parse(
		await requestJson(
			`/api/projects/${encodeURIComponent(projectId)}/database/ask/answer`,
			{
				method: "POST",
				body: JSON.stringify({
					question,
					sql: result.sql,
					columns: result.columns,
					rows: result.rows.slice(0, 50),
				}),
			},
			"Could not write the answer.",
		),
	).answer;
	return projectDatabaseAskResultSchema.parse({ answer, sql: result.sql, columns: result.columns, rows: result.rows });
}

export async function getProjectDatabaseRow(projectId: string, tableName: string, rowKey: string): Promise<ProjectDatabaseRow> {
	return projectDatabaseRowSchema.parse(await readPreviewRow(projectId, tableName, rowKey));
}

export async function createProjectDatabaseRow(
	projectId: string,
	tableName: string,
	values: ProjectDatabaseRow,
): Promise<ProjectDatabaseRow> {
	return projectDatabaseRowSchema.parse(await insertPreviewRow(projectId, tableName, values));
}

export async function updateProjectDatabaseRow(
	projectId: string,
	tableName: string,
	rowKey: string,
	values: ProjectDatabaseRow,
): Promise<ProjectDatabaseRow> {
	return projectDatabaseRowSchema.parse(await updatePreviewRow(projectId, tableName, rowKey, values));
}

export async function deleteProjectDatabaseRow(projectId: string, tableName: string, rowKey: string): Promise<ProjectDatabaseRow> {
	return projectDatabaseRowSchema.parse(await deletePreviewRow(projectId, tableName, rowKey));
}

export async function getVersionFiles(
	projectId: string,
	versionId: string,
): Promise<ProjectFileMeta[]> {
	const body = (await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/files`,
		{ method: "GET" },
		"Could not load project files.",
	)) as { files: unknown[] };
	return projectFileMetaSchema.array().parse(body.files);
}

export async function getVersionFileContent(
	projectId: string,
	versionId: string,
	path: string,
): Promise<{ path: string; sha256: string; sizeBytes: number; content: string }> {
	return (await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/file?path=${encodeURIComponent(path)}`,
		{ method: "GET" },
		"Could not load file content.",
	)) as { path: string; sha256: string; sizeBytes: number; content: string };
}

export async function planProjectApp(projectId: string, prompt: string, signal?: AbortSignal): Promise<string> {
	const body = projectPlanResponseSchema.parse(
		await requestJson(
			`/api/projects/${encodeURIComponent(projectId)}/plan`,
			{
				method: "POST",
				body: JSON.stringify({ prompt }),
				signal,
			},
			"Plan generation failed.",
		),
	);
	return body.plan;
}

// Declares the packages the project code imports but package.json does not list. Returns the package.json to
// apply to the draft; nothing is saved here.
export async function syncProjectDependencies(
	projectId: string,
	files: { path: string; content: string }[],
): Promise<{ changed: boolean; added: { name: string; version: string }[]; upsertFiles: { path: string; content: string }[] }> {
	const body = (await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/dependencies/sync`,
		{ method: "POST", body: JSON.stringify({ files }) },
		"Could not check the project dependencies.",
	)) as { changed: boolean; added: { name: string; version: string }[]; upsertFiles: { path: string; content: string }[] };
	return body;
}

// Saves a revision. expectedVersionId is the version the edits were made on; the server refuses the save (409) if the
// project has moved on. packageJson is set when the server changed package.json to match the imports it saved.
export async function commitProjectRevision(
	projectId: string,
	input: {
		message: string;
		upsertFiles: { path: string; content: string }[];
		deletePaths?: string[];
		expectedVersionId?: string | null;
	},
): Promise<{ version: ProjectVersion; packageJson: string | null; added: { name: string; version: string }[] }> {
	const body = (await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/versions`,
		{
			method: "POST",
			body: JSON.stringify({
				message: input.message,
				checkpointType: "manual",
				upsertFiles: input.upsertFiles,
				deletePaths: input.deletePaths ?? [],
				...(input.expectedVersionId === undefined ? {} : { expectedVersionId: input.expectedVersionId }),
			}),
		},
		"Could not save revision.",
	)) as {
		version: unknown;
		dependencies?: { added?: { name: string; version: string }[]; packageJson?: string | null };
	};
	return {
		version: projectVersionSchema.parse(body.version),
		packageJson: body.dependencies?.packageJson ?? null,
		added: body.dependencies?.added ?? [],
	};
}

export async function restoreProjectVersion(
	projectId: string,
	targetVersionId: string,
): Promise<ProjectVersion> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/versions/restore`,
		{ method: "POST", body: JSON.stringify({ targetVersionId }) },
		"Could not restore version.",
	);
	return projectVersionSchema.parse(body);
}

export async function exportProjectBundle(
	projectId: string,
	versionId?: string,
): Promise<{ versionId: string; files: { path: string; sha256: string; content: string }[] }> {
	const query = versionId ? `?versionId=${encodeURIComponent(versionId)}` : "";
	return (await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/export${query}`,
		{ method: "GET" },
		"Could not export project.",
	)) as { versionId: string; files: { path: string; sha256: string; content: string }[] };
}

export async function deployProject(
	projectId: string,
	environment: "preview" | "production",
	versionId?: string,
	customDomain?: string,
): Promise<ProjectDeployment> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/deployments`,
		{ method: "POST", body: JSON.stringify({ environment, versionId, customDomain }) },
		"Deployment failed.",
	);
	return projectDeploymentSchema.parse(body);
}

export async function listProjectDeployments(projectId: string): Promise<ProjectDeployment[]> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/deployments`,
		{ method: "GET" },
		"Could not load deployments.",
	);
	return projectDeploymentListSchema.parse(body).deployments;
}

export async function rollbackProjectDeployment(
	projectId: string,
	targetDeploymentId: string,
	restoreDatabase: boolean,
): Promise<ProjectDeployment> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/deployments/rollback`,
		{ method: "POST", body: JSON.stringify({ targetDeploymentId, restoreDatabase }) },
		"Rollback failed.",
	);
	return projectDeploymentSchema.parse(body);
}

export async function listProjectBackups(projectId: string): Promise<DatabaseBackup[]> {
	const local = await listPreviewBackups(projectId);
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/backups`,
		{ method: "GET" },
		"Could not load backups.",
	);
	// Preview backups now live in the browser; older preview backups on the server are no longer offered.
	return [...local, ...databaseBackupListSchema.parse(body).backups.filter((backup) => backup.environment === "production")];
}

export async function createProjectBackup(projectId: string, environment: "preview" | "production"): Promise<DatabaseBackup> {
	if (environment === "preview") return createPreviewBackup(projectId);
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/backups`,
		{ method: "POST", body: JSON.stringify({ environment }) },
		"Could not create the backup.",
	);
	return databaseBackupSchema.parse(body);
}

export async function restoreProjectBackup(projectId: string, backupKey: string): Promise<void> {
	if (isPreviewBackupKey(projectId, backupKey)) {
		await restorePreviewBackup(projectId, backupKey);
		return;
	}
	await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/backups/restore`,
		{ method: "POST", body: JSON.stringify({ backupKey }) },
		"Could not restore the backup.",
	);
}
