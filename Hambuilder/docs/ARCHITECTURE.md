# Hambuilder Platform Architecture

## 1. Stack & Subsystems

- **Web App (`apps/web`)**: React 19, Vite, TypeScript, Tailwind CSS, Lucide icons, TanStack Query, Monaco Editor (`@monaco-editor/react`).
- **Control-Plane API (`apps/api`)**: Hono on Cloudflare Workers, Drizzle ORM + Cloudflare D1, Better Auth (email/password + organization RBAC), Cloudflare Email (`send_email`), Anthropic Claude Haiku 5.5 (`claude-haiku-5-5`).
- **Shared Packages**:
  - `packages/shared-types`: Zod schemas for API requests/responses, stack selection, VCS manifests, and deployments.
  - `packages/virtual-fs`: Path normalization, traversal/secret/`node_modules` rejection (`assertSafeProjectFilePath`), and Web Crypto SHA-256 hashing (`sha256Hex`).

## 2. R2 Storage Layout

All generated source files, manifests, builds, and backups are isolated by tenant and project ID:

- `tenants/{orgId}/projects/{projectId}/blobs/{sha256}` — Deduplicated, immutable file content (max 512 KiB/file, 50 MiB/project).
- `tenants/{orgId}/projects/{projectId}/versions/{versionId}/manifest.json` — Immutable version manifest with SHA-256 `manifestHash`.
- `tenants/{orgId}/projects/{projectId}/builds/{buildId}/{file}` — Build artifacts.
- `tenants/{orgId}/projects/{projectId}/backups/{timestamp}.json` — Project backups.
- `templates/{templateId}/{version}/{path}` — Standardized starter template files.

## 3. D1 Metadata Tables (`0003_vcs_deployments_security.sql`)

- `project_version`, `project_file`, `project_head` — Native R2+D1 version control (`init`, `pre_ai`, `post_ai`, `manual`, `restore` checkpoints, monotonic revisions, non-destructive restore, diff, and export).
- `project_deployment`, `project_resource` — Preview & production deployment records, isolated worker names (`hb-{slug}-{id8}-preview` vs `hb-{slug}-{id8}`), and rollback targets.
- `usage_record`, `audit_log` — Per-org/project/user resource usage and security audit trail.

## 4. Environment Variables & Resource Bindings

### Required in `apps/api/wrangler.jsonc` / Worker Secrets
- `DB` (D1 binding): Control-plane database (`hambuilder-prod`).
- `STORAGE` (R2Bucket binding): Production object storage (`hambuilder-storage-prod`).
- `EMAIL` (`send_email` binding): Email verification and notifications.
- `APP_ENV`, `APP_ORIGIN`, `EMAIL_FROM`: Runtime configuration.
- `ANTHROPIC_API_KEY`, `BETTER_AUTH_SECRET`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`: Required Worker secrets (all configured on `hambuilder`).

### Optional / Provisioning-Dependent Bindings
- `SANDBOX` (Cloudflare Container Durable Object): Implemented in `apps/api/src/sandbox/runner.ts` (`BuildSandboxContainer`) with `@cloudflare/sandbox` (`DirectoryBackupGateway`, `S3Gateway`) exported from `apps/api/src/index.ts` and exposed via `POST /api/projects/:projectId/build`. Deploying `containers` + `new_sqlite_classes` in `wrangler.jsonc` returned `Authentication error [code: 10000]` from the Cloudflare API with the current account/OAuth session, so `SANDBOX` is not yet bound in `apps/api/wrangler.jsonc` (`/build` returns `503` until bound).
