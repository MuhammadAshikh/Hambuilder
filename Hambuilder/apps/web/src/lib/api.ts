import {
	apiErrorResponseSchema,
	authSessionResponseSchema,
	organizationResponseSchema,
	projectAiBatchResultsResponseSchema,
	projectResponseSchema,
	type AuthSessionResponse,
	type OrganizationResponse,
	type ProjectResponse,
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
