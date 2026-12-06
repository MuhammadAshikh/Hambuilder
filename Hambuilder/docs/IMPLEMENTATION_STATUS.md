# Implementation status

This checklist tracks the requested system by implementation phase. A phase is only marked complete after its code and relevant checks are present. Hambuilder is not production-ready yet.

## Plan and technical decisions

- Keep the builder in this isolated `Hambuilder` workspace; do not modify the parent Scoop checkout.
- Use an npm-workspaces monorepo. The API is a Hono Worker; the React/Vite SPA is served as Worker Static Assets and calls `/api/*`.
- Use Better Auth with D1-backed Drizzle storage for passwords, sessions, verification tokens, password-reset tokens, organization memberships/invitations, and auth rate limits.
- Copilot inference and its isolated runtime are not implemented.
- Require verified email before sessions in every non-test environment. Deliver verification, reset, and organization-invitation mail through the Cloudflare Email Service Worker binding; no third-party mail API key is used.
- Treat the D1 IDs in `wrangler.local.jsonc` and `wrangler.test.jsonc` as local-only Miniflare identifiers. Production deployment uses only `wrangler.jsonc`, has no fake database ID, and is guarded until a real D1 binding and required secrets are configured.
- Keep generated code out of the trusted API process. Sandbox/deployment integrations must use supported Cloudflare isolation controls and remain unavailable until configured.
- Cloudflare's current Sandbox documentation distinguishes the legacy `@cloudflare/sandbox` 0.x SDK from the newer container/Durable Object model. Re-evaluate the exact stable API at the sandbox phase; do not copy legacy examples into a new integration.
- Local Worker emulation is for trusted platform code only. Cloudflare documents Miniflare/workerd as not a hardened boundary for executing untrusted generated code.
- No production Cloudflare resources were provisioned or deployed.

## Phases

- [x] Phase 1 — Monorepo foundation, shared types, React/Vite client, Hono Worker, API health check, and initial virtual-path safety helper.
- [~] Phase 2 — Authentication and project-control-plane foundation: verified-email/password auth, password reset, organization/invitation plugin, D1 schema/migration, project CRUD, project roles, tenant membership checks, and CSRF-origin checks. Organization/project UI and production configuration remain.
- [ ] Phase 3 — Tenant-scoped R2 source/assets storage and virtual file system synchronization.
- [ ] Phase 4 — Content-addressed versions, diffs, restore, concurrency control, and retention.
- [ ] Phase 5 — Isolated sandbox lifecycle and resource limits using the currently supported Cloudflare APIs.
- [ ] Phase 6 — Per-user Copilot runtime and AI orchestration, validated tools, streaming, cancellation, and tenant budgets.
- [ ] Phase 7 — Authorized live preview and bounded automatic repair.
- [~] Phase 8 — Per-project D1 provisioning, tracked migrations with bookmark-based recovery, database rollback (opt-in), and database backup/restore are implemented for Worker deployments (see below). The build step that produces `dist/worker.js` remains blocked on the Containers/Sandbox binding.
- [ ] Phase 9 — Isolated Workers for Platforms deployment, domains, and rollback.
- [ ] Phase 10 — Usage accounting, server-enforced quotas, billing abstraction, and administration.
- [ ] Phase 11 — Tenant-isolation/security tests, failure recovery, observability, and hardening.
- [ ] Phase 12 — Setup/deployment documentation and production-readiness verification.

## Implemented phase-2 boundaries

- Better Auth verifies email outside the test-only Wrangler config, requires 12–128 character passwords, uses seven-day sessions, and stores rate-limit counters in D1.
- Better Auth trusts only the configured application origin and uses Cloudflare's `CF-Connecting-IP` header for IP-based throttling.
- API mutations require the exact configured `Origin`, authenticated session cookies, and schema-validated JSON.
- Project list/detail operations query project membership; project creation verifies organization membership and requires an organization owner/admin; updates and deletes enforce project roles.
- Project creation writes the project and its owner membership in one D1 batch. Project IDs do not authorize access.
- API errors return generic client messages and log request correlation ID, path, and error class without request bodies, tokens, or provider responses.
- The test Wrangler config has a test-only verification bypass and mail sink branch. It must not be used for deployment.

## Current limitations and prerequisites

- The React interface does not yet expose organization management, project CRUD, password recovery, or project-share management.
- App generation calls `claude-haiku-5-5` through the Anthropic Messages API from `POST /api/projects/:projectId/ai` when the `ANTHROPIC_API_KEY` Worker secret is set; without it the endpoint returns 503. Batch generation is available through `POST /api/projects/:projectId/ai/batch` (synchronous, up to 10 prompts, bounded concurrency, per-item results) and `POST /api/projects/:projectId/ai/batch-jobs` plus `GET /api/projects/:projectId/ai/batch-jobs/:jobId` (asynchronous through the Anthropic Message Batches API at a lower cost; the GET polls and stores results when the batch ends). The dashboard has sign-in and sign-up (email verification required), first-workspace creation, project creation and listing, and a "Build apps" panel for the synchronous endpoint only (project selection from each project card, example prompts, per-prompt copy and retry, Ctrl+Enter to run); the asynchronous job flow is API-only. The signed-out landing page explains the workflow beside the auth form. Generated files are not yet persisted, sandboxed, or previewed.
- Generated-app deployment (`POST /api/projects/:projectId/deployments`) accepts only pre-built output: `dist/worker.js` (a Worker, deployed with a `DB` D1 binding) or `index.html` (a static site, deployed inline with no database). Source-only projects return 503 until a build step exists; raw TypeScript is never uploaded as a Worker.
- Each project gets its own D1 database per environment (`preview`, `production`), created on the first Worker deployment through the Cloudflare D1 REST API and recorded in `project_resource`. Migrations in `migrations/*.sql` are applied in filename order and tracked in `hb_schema_migrations` by SHA-256. An already-applied migration that changed is rejected. Migrations run before the Worker upload, so a failed deploy leaves the live Worker in place.
- Migration atomicity: the D1 REST API has no transactional batch, so each migration run takes a Time Travel bookmark first. If any statement fails, the database is restored to that bookmark. If the restore itself fails, the error includes the bookmark for manual restore. If the Worker upload fails after migrations ran, the database is restored to the pre-deploy bookmark so the live Worker still matches its schema.
- Each successful Worker deployment stores the database bookmark taken after its migrations (`project_deployment.db_bookmark`). Rollback redeploys code only by default. Passing `restoreDatabase: true` to `POST /api/projects/:projectId/deployments/rollback` also restores the database to the target deployment's bookmark; it is rejected when that deployment has no bookmark (for example, static deployments). Restoring discards data written after that point.
- Backups: `POST /api/projects/:projectId/backups` exports the project database (`environment`: `preview` or `production`) as SQL into the private R2 prefix `tenants/{org}/projects/{project}/backups/{env}/{timestamp}.sql`, with the Time Travel bookmark in object metadata. `GET /api/projects/:projectId/backups` lists them. `POST /api/projects/:projectId/backups/restore` (`backupKey`) restores the database to the bookmark recorded for that backup and returns the previous bookmark so the restore can be undone. Backups are limited to 25 MB. Restores do not change source code or deployments.
- Unverified against live Cloudflare: the response shapes of the Time Travel bookmark, restore, and polling export endpoints, and whether the API token has the required D1 permissions. Time Travel retention is limited (about 30 days), so bookmarks older than that cannot be restored.
- Known gaps: the `SANDBOX` container build is not bound, so builds that need `dist/worker.js` cannot yet be produced; React source projects are not built into static assets, so they cannot run in production; the Time Travel restore is not atomic with respect to writes that happen during the restore.

- Production email uses `no-reply@hamshake.com`, an address on the enabled `hamshake.com` Cloudflare Email Service domain. The Worker uses the native `send_email` binding with an allowed-sender-address restriction.
- `BETTER_AUTH_SECRET` is a required self-hosted Better Auth cryptographic secret, not a Better Auth API key.
- Cloudflare account credentials, production origin, D1/R2 resources, AI provider credentials, domain configuration, and billing requirements are not available in this workspace.
- Generated-code storage and file generation, file editing, sandboxing, previews, generated-app databases, deployment, billing, and administration remain unimplemented.

## Official documentation used

- [Cloudflare Hono framework guide](https://developers.cloudflare.com/workers/framework-guides/web-apps/more-web-frameworks/hono/) — official React SPA + Hono Worker structure.
- [Better Auth Cloudflare guide](https://better-auth.com/docs/guides/cloudflare) — Node.js compatibility, per-request bindings, Worker IP handling, and runtime limitations.
- [Better Auth Drizzle adapter](https://better-auth.com/docs/adapters/drizzle) and [organization plugin](https://better-auth.com/docs/plugins/organization) — D1 schema and organization behavior.
- [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/) — local secret files and required production secrets.
- [Cloudflare Email Service Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) — native Worker `send_email` binding for transactional email.
- [Copilot SDK multi-tenancy](https://github.com/github/copilot-sdk/blob/main/docs/setup/multi-tenancy.md) — per-user tokens and empty-mode isolation requirements for the future runtime.
- [Workers Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/) — D1 binding test setup.
- [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/) — serving the built SPA from the Worker.
- [Cloudflare Sandbox SDK documentation](https://developers.cloudflare.com/sandbox/sdk/) and [Sandbox getting started](https://developers.cloudflare.com/sandbox/get-started/) — current SDK/container distinction and execution setup.
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) — plan/pricing prerequisites to re-check before infrastructure provisioning.
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) — per-database/account constraints to account for in schema and tenant layout.
- [R2 limits](https://developers.cloudflare.com/r2/platform/limits/) — object-key and upload constraints for storage design.
- [Workers for Platforms getting started](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/get-started/) — dispatch namespace and per-user Worker deployment model.
