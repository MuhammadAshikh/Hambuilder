import {
	apiErrorResponseSchema,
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
	projectDatabaseRowResponseSchema,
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

export async function runAiBatch(projectId: string, prompts: string[]) {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/ai/batch`,
		{ method: "POST", body: JSON.stringify({ prompts }) },
		"Batch generation failed.",
	);
	return projectAiBatchResultsResponseSchema.parse(body).results;
}

export type GenerationActivity = {
	kind: "plan" | "read" | "write" | "repair" | "done" | "retry";
	path?: string;
	message?: string;
};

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
): Promise<{ stack: StackSelection; version: ProjectVersion; summary: string }> {
	const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/generate/stream`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
		body: JSON.stringify({
			prompt,
			templateId,
			...(plan ? { plan } : {}),
			...(images?.length ? { images } : {}),
		}),
		signal,
	});
	if (!response.ok || !response.body) {
		throw await readError(response, "App generation failed.");
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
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
		const data = JSON.parse(rawData) as {
			path?: string;
			action?: "edit" | "create";
			stage?: string;
			status?: number;
			body?: unknown;
		};
		if (event === "file" && data.path) onFile?.(data.path, data.action === "edit" ? "edit" : "create");
		if (event === "progress" && data.stage) onProgress?.(data.stage);
		if (event === "activity") onActivity?.(JSON.parse(rawData) as GenerationActivity);
		if (event === "result") result = { status: data.status ?? 500, body: data.body };
	};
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
	buffer += decoder.decode();
	if (buffer.trim()) handleFrame(buffer);

	const finished = result as { status: number; body: unknown } | null;
	if (!finished) {
		throw new Error("The connection closed before generation finished. Check your project versions before retrying.");
	}
	if (finished.status >= 400) {
		const message = (finished.body as { error?: string } | null)?.error;
		throw new Error(message ?? "App generation failed.");
	}
	const body = finished.body as { stack: unknown; version: unknown; summary: string };
	return {
		stack: stackSelectionSchema.parse(body.stack),
		version: projectVersionSchema.parse(body.version),
		summary: String(body.summary ?? ""),
	};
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
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database`,
		{ method: "GET" },
		"Could not load the project database.",
	);
	return projectDatabaseSchema.parse(body);
}

export async function provisionProjectDatabase(projectId: string): Promise<ProjectDatabase> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database/provision`,
		{ method: "POST" },
		"Could not provision the project database.",
	);
	return projectDatabaseSchema.parse(body);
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
	const query = new URLSearchParams({ limit: String(page.limit), offset: String(page.offset) });
	if (page.search) query.set("q", page.search);
	if (page.sort) query.set("sort", page.sort);
	if (page.direction) query.set("dir", page.direction);
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database/tables/${encodeURIComponent(tableName)}?${query}`,
		{ method: "GET" },
		"Could not load the table.",
	);
	return projectDatabaseTableSchema.parse(body);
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

export async function runProjectSql(projectId: string, sql: string): Promise<ProjectSqlResult> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database/query`,
		{ method: "POST", body: JSON.stringify({ sql }) },
		"Could not run the SQL.",
	);
	return projectSqlResultSchema.parse(body);
}

export async function saveProjectMigration(
	projectId: string,
	request: { name: string; sql: string },
): Promise<ProjectMigrationResult> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database/migrations`,
		{ method: "POST", body: JSON.stringify(request) },
		"Could not save the migration.",
	);
	return projectMigrationResultSchema.parse(body);
}

export async function runPreviewAuth(projectId: string, request: PreviewAuthRequest): Promise<PreviewAuthResponse> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database/auth`,
		{ method: "POST", body: JSON.stringify(request) },
		"Could not reach the preview auth.",
	);
	return previewAuthResponseSchema.parse(body);
}

export async function askProjectDatabase(projectId: string, question: string): Promise<ProjectDatabaseAskResult> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/database/ask`,
		{ method: "POST", body: JSON.stringify({ question }) },
		"Could not answer from the database.",
	);
	return projectDatabaseAskResultSchema.parse(body);
}

function rowUrl(projectId: string, tableName: string, rowKey?: string): string {
	const base = `/api/projects/${encodeURIComponent(projectId)}/database/tables/${encodeURIComponent(tableName)}/rows`;
	return rowKey === undefined ? base : `${base}/${encodeURIComponent(rowKey)}`;
}

export async function getProjectDatabaseRow(projectId: string, tableName: string, rowKey: string): Promise<ProjectDatabaseRow> {
	const body = await requestJson(rowUrl(projectId, tableName, rowKey), { method: "GET" }, "Could not load the row.");
	return projectDatabaseRowResponseSchema.parse(body).row;
}

export async function createProjectDatabaseRow(
	projectId: string,
	tableName: string,
	values: ProjectDatabaseRow,
): Promise<ProjectDatabaseRow> {
	const body = await requestJson(
		rowUrl(projectId, tableName),
		{ method: "POST", body: JSON.stringify(values) },
		"Could not create the row.",
	);
	return projectDatabaseRowResponseSchema.parse(body).row;
}

export async function updateProjectDatabaseRow(
	projectId: string,
	tableName: string,
	rowKey: string,
	values: ProjectDatabaseRow,
): Promise<ProjectDatabaseRow> {
	const body = await requestJson(
		rowUrl(projectId, tableName, rowKey),
		{ method: "PATCH", body: JSON.stringify(values) },
		"Could not update the row.",
	);
	return projectDatabaseRowResponseSchema.parse(body).row;
}

export async function deleteProjectDatabaseRow(projectId: string, tableName: string, rowKey: string): Promise<ProjectDatabaseRow> {
	const body = await requestJson(rowUrl(projectId, tableName, rowKey), { method: "DELETE" }, "Could not delete the row.");
	return projectDatabaseRowResponseSchema.parse(body).row;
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

export async function commitProjectRevision(
	projectId: string,
	input: {
		message: string;
		upsertFiles: { path: string; content: string }[];
		deletePaths?: string[];
	},
): Promise<ProjectVersion> {
	const body = (await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/versions`,
		{
			method: "POST",
			body: JSON.stringify({
				message: input.message,
				checkpointType: "manual",
				upsertFiles: input.upsertFiles,
				deletePaths: input.deletePaths ?? [],
			}),
		},
		"Could not save revision.",
	)) as { version: unknown };
	return projectVersionSchema.parse(body.version);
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
): Promise<ProjectDeployment> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/deployments`,
		{ method: "POST", body: JSON.stringify({ environment, versionId }) },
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
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/backups`,
		{ method: "GET" },
		"Could not load backups.",
	);
	return databaseBackupListSchema.parse(body).backups;
}

export async function createProjectBackup(projectId: string, environment: "preview" | "production"): Promise<DatabaseBackup> {
	const body = await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/backups`,
		{ method: "POST", body: JSON.stringify({ environment }) },
		"Could not create the backup.",
	);
	return databaseBackupSchema.parse(body);
}

export async function restoreProjectBackup(projectId: string, backupKey: string): Promise<void> {
	await requestJson(
		`/api/projects/${encodeURIComponent(projectId)}/backups/restore`,
		{ method: "POST", body: JSON.stringify({ backupKey }) },
		"Could not restore the backup.",
	);
}
