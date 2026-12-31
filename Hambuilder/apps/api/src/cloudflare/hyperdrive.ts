import { sha256Hex } from "@hambuilder/virtual-fs";
import { MIGRATION_TRACKING_TABLE, MIGRATIONS_PREFIX, isTransactionControlStatement, splitSqlStatements } from "@hambuilder/sql-tools";
import { and, eq } from "drizzle-orm";
import postgres from "postgres";
import { projectResource } from "../db/schema";
import { decryptValue, encryptValue } from "../secrets/service";
import { cloudflareRequest, type CloudflareCredentials, type DeploymentEnvironment } from "./d1";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

const SAFE_PG_IDENT_RE = /^[a-z][a-z0-9_]{3,60}$/;

export class PostgresProvisioningError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PostgresProvisioningError";
	}
}

export type ParsedPostgresOrigin = {
	host: string;
	port: number;
	user: string;
	password: string;
	database: string;
	sslMode: string | null;
	url: string;
};

export function parsePostgresUrl(rawUrl: string | undefined, label = "POSTGRES_ADMIN_URL"): ParsedPostgresOrigin {
	const trimmed = rawUrl?.trim() ?? "";
	if (!trimmed) {
		throw new PostgresProvisioningError(
			`Cloud Pro PostgreSQL server (${label}) is not configured. Set ${label} on the API Worker.`,
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new PostgresProvisioningError(`${label} is not a valid PostgreSQL connection URL.`);
	}
	if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
		throw new PostgresProvisioningError(`${label} must use the postgres:// or postgresql:// scheme.`);
	}
	const host = parsed.hostname;
	const user = decodeURIComponent(parsed.username);
	const password = decodeURIComponent(parsed.password);
	const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")) || "postgres";
	const port = parsed.port ? Number(parsed.port) : 5432;
	if (!host || !user || !password || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new PostgresProvisioningError(`${label} must include host, port, username, password, and database name.`);
	}
	return {
		host,
		port,
		user,
		password,
		database,
		sslMode: parsed.searchParams.get("sslmode"),
		url: trimmed,
	};
}

function assertSafePgIdentifier(ident: string): string {
	if (!SAFE_PG_IDENT_RE.test(ident)) {
		throw new PostgresProvisioningError(`Unsafe PostgreSQL identifier generated: ${ident}`);
	}
	return ident;
}

function quotePgIdent(ident: string): string {
	return `"${assertSafePgIdentifier(ident)}"`;
}

export function buildProjectPostgresIdentifiers(projectId: string, environment: DeploymentEnvironment) {
	const clean = projectId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "project";
	const envSuffix = environment === "preview" ? "prev" : "prod";
	const databaseName = assertSafePgIdentifier(`hb_p_${clean}_${envSuffix}`);
	const roleName = assertSafePgIdentifier(`hb_r_${clean}_${envSuffix}`);
	return { databaseName, roleName };
}

export function buildHyperdriveConfigName(projectSlug: string, projectId: string, environment: DeploymentEnvironment) {
	const safeSlug = projectSlug.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 28) || "app";
	const suffix = projectId.slice(0, 8).toLowerCase();
	return `hb-hd-${safeSlug}-${suffix}-${environment}`;
}

function generateRolePassword(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(24));
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sslOptionForUrl(sslMode: string | null): false | "require" | "prefer" {
	if (sslMode === "disable") return false;
	if (sslMode === "prefer" || sslMode === "allow") return "prefer";
	return "require";
}

function buildPostgresConnectionUrl(input: {
	host: string;
	port: number;
	user: string;
	password: string;
	database: string;
	sslMode: string | null;
}): string {
	const u = encodeURIComponent(input.user);
	const p = encodeURIComponent(input.password);
	const db = encodeURIComponent(input.database);
	const query = input.sslMode ? `?sslmode=${encodeURIComponent(input.sslMode)}` : "?sslmode=require";
	return `postgresql://${u}:${p}@${input.host}:${input.port}/${db}${query}`;
}

type StoredHyperdriveConfig = {
	databaseName: string;
	roleName?: string;
	host?: string;
	port?: number;
	ciphertext?: string;
	iv?: string;
};

export async function findProjectHyperdrive(
	db: Database,
	input: { projectId: string; environment: DeploymentEnvironment },
): Promise<{ hyperdriveId: string; databaseName: string; config: StoredHyperdriveConfig } | null> {
	const row = await db
		.select()
		.from(projectResource)
		.where(
			and(
				eq(projectResource.projectId, input.projectId),
				eq(projectResource.environment, input.environment),
				eq(projectResource.resourceType, "hyperdrive"),
			),
		)
		.limit(1)
		.get();
	if (!row?.externalId) return null;
	let parsed: StoredHyperdriveConfig = { databaseName: row.resourceName };
	if (row.configJson) {
		try {
			const obj = JSON.parse(row.configJson) as StoredHyperdriveConfig;
			parsed = { ...parsed, ...obj };
		} catch {
			// Fall back to resourceName when configJson is unreadable.
		}
	}
	return {
		hyperdriveId: row.externalId,
		databaseName: parsed.databaseName || row.resourceName,
		config: parsed,
	};
}

export async function ensureProjectPostgresDatabase(
	db: Database,
	credentials: CloudflareCredentials,
	input: {
		projectId: string;
		projectSlug: string;
		environment: DeploymentEnvironment;
		postgresAdminUrl?: string;
		secretsKey?: string;
		pgFactory?: typeof postgres;
	},
): Promise<{ hyperdriveId: string; databaseName: string; originUrl: string }> {
	const existing = await findProjectHyperdrive(db, {
		projectId: input.projectId,
		environment: input.environment,
	});
	if (existing && existing.config.ciphertext && existing.config.iv && input.secretsKey) {
		const originUrl = await decryptValue(input.secretsKey, {
			ciphertext: existing.config.ciphertext,
			iv: existing.config.iv,
		});
		return {
			hyperdriveId: existing.hyperdriveId,
			databaseName: existing.databaseName,
			originUrl,
		};
	}

	if (!input.secretsKey) {
		throw new PostgresProvisioningError(
			"Cloud Pro requires SECRETS_ENCRYPTION_KEY on the API Worker to store database credentials safely.",
		);
	}
	const admin = parsePostgresUrl(input.postgresAdminUrl);
	const { databaseName, roleName } = buildProjectPostgresIdentifiers(input.projectId, input.environment);
	const rolePassword = generateRolePassword();
	const ssl = sslOptionForUrl(admin.sslMode);

	const createPg = input.pgFactory ?? postgres;
	// 1. Provision an isolated per-project PostgreSQL role + database inside the platform VPS instance.
	const adminSql = createPg(admin.url, { max: 1, ssl, fetch_types: false });
	try {
		const existingRole = await adminSql`SELECT 1 FROM pg_roles WHERE rolname = ${roleName}`;
		if (existingRole.length === 0) {
			await adminSql.unsafe(
				`CREATE ROLE ${quotePgIdent(roleName)} WITH LOGIN PASSWORD '${rolePassword}' CONNECTION LIMIT 20`,
			);
		} else {
			await adminSql.unsafe(
				`ALTER ROLE ${quotePgIdent(roleName)} WITH LOGIN PASSWORD '${rolePassword}' CONNECTION LIMIT 20`,
			);
		}
		const existingDb = await adminSql`SELECT 1 FROM pg_database WHERE datname = ${databaseName}`;
		if (existingDb.length === 0) {
			await adminSql.unsafe(`CREATE DATABASE ${quotePgIdent(databaseName)} OWNER ${quotePgIdent(roleName)}`);
		}
		await adminSql.unsafe(`REVOKE ALL ON DATABASE ${quotePgIdent(databaseName)} FROM PUBLIC`);
		await adminSql.unsafe(`GRANT ALL ON DATABASE ${quotePgIdent(databaseName)} TO ${quotePgIdent(roleName)}`);
	} catch (err) {
		throw new PostgresProvisioningError(
			`Failed to provision VPS PostgreSQL database: ${err instanceof Error ? err.message : "connection failed"}`,
		);
	} finally {
		await adminSql.end({ timeout: 2 }).catch(() => undefined);
	}

	// Ensure schema privileges inside the newly created project database.
	const targetAdminUrl = buildPostgresConnectionUrl({
		host: admin.host,
		port: admin.port,
		user: admin.user,
		password: admin.password,
		database: databaseName,
		sslMode: admin.sslMode,
	});
	const targetAdminSql = createPg(targetAdminUrl, { max: 1, ssl, fetch_types: false });
	try {
		await targetAdminSql.unsafe(`GRANT ALL ON SCHEMA public TO ${quotePgIdent(roleName)}`);
	} catch (err) {
		throw new PostgresProvisioningError(
			`Failed to configure schema permissions on ${databaseName}: ${err instanceof Error ? err.message : "error"}`,
		);
	} finally {
		await targetAdminSql.end({ timeout: 2 }).catch(() => undefined);
	}

	// 2. Register a Cloudflare Hyperdrive config pointing to the isolated VPS project database.
	// Caching is disabled by default so transactional writes, auth sessions, and dashboards have strict read-after-write consistency.
	const hyperdriveName = buildHyperdriveConfigName(input.projectSlug, input.projectId, input.environment);
	const hyperdrive = await cloudflareRequest<{ id: string }>(credentials, "/hyperdrive/configs", {
		name: hyperdriveName,
		origin: {
			host: admin.host,
			port: admin.port,
			database: databaseName,
			user: roleName,
			password: rolePassword,
			scheme: "postgres",
		},
		caching: { disabled: true },
	}).catch((err) => {
		throw new PostgresProvisioningError(
			`Cloudflare Hyperdrive provisioning failed: ${err instanceof Error ? err.message : "request failed"}`,
		);
	});

	const originUrl = buildPostgresConnectionUrl({
		host: admin.host,
		port: admin.port,
		user: roleName,
		password: rolePassword,
		database: databaseName,
		sslMode: admin.sslMode,
	});
	const encrypted = await encryptValue(input.secretsKey, originUrl);

	await db.insert(projectResource).values({
		id: crypto.randomUUID(),
		projectId: input.projectId,
		environment: input.environment,
		resourceType: "hyperdrive",
		resourceName: hyperdriveName,
		externalId: hyperdrive.id,
		configJson: JSON.stringify({
			databaseName,
			roleName,
			host: admin.host,
			port: admin.port,
			ciphertext: encrypted.ciphertext,
			iv: encrypted.iv,
		} satisfies StoredHyperdriveConfig),
		createdAt: new Date(),
	});

	return { hyperdriveId: hyperdrive.id, databaseName, originUrl };
}

export async function applyPostgresMigrations(
	originUrl: string,
	files: { path: string; content: string }[],
	pgFactory: typeof postgres = postgres,
): Promise<{ applied: string[] }> {
	const migrations = files
		.filter((f) => f.path.startsWith(MIGRATIONS_PREFIX) && f.path.endsWith(".sql"))
		.sort((a, b) => a.path.localeCompare(b.path));
	if (migrations.length === 0) return { applied: [] };

	const parsed = parsePostgresUrl(originUrl, "Project Postgres origin");
	const sql = pgFactory(originUrl, { max: 1, ssl: sslOptionForUrl(parsed.sslMode), fetch_types: false });
	const applied: string[] = [];
	try {
		await sql.unsafe(
			`CREATE TABLE IF NOT EXISTS ${MIGRATION_TRACKING_TABLE} (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
		);
		const recordedRows = await sql.unsafe(`SELECT name, sha256 FROM ${MIGRATION_TRACKING_TABLE}`);
		const recorded = new Map(recordedRows.map((r) => [String(r.name), String(r.sha256)]));

		await sql.begin(async (tx) => {
			const txClient = tx as unknown as typeof sql;
			for (const migration of migrations) {
				const sha256 = await sha256Hex(migration.content);
				const previous = recorded.get(migration.path);
				if (previous) {
					if (previous !== sha256) {
						throw new PostgresProvisioningError(
							`Migration "${migration.path}" was edited after it was applied. Add a new migration instead.`,
						);
					}
					continue;
				}
				for (const statement of splitSqlStatements(migration.content)) {
					if (isTransactionControlStatement(statement)) continue;
					await txClient.unsafe(statement);
				}
				await txClient.unsafe(`INSERT INTO ${MIGRATION_TRACKING_TABLE} (name, sha256) VALUES ($1, $2)`, [
					migration.path,
					sha256,
				]);
				applied.push(migration.path);
			}
		});
		return { applied };
	} catch (err) {
		if (err instanceof PostgresProvisioningError) throw err;
		throw new PostgresProvisioningError(
			`PostgreSQL migration failed and was rolled back: ${err instanceof Error ? err.message : "unknown error"}`,
		);
	} finally {
		await sql.end({ timeout: 2 }).catch(() => undefined);
	}
}
