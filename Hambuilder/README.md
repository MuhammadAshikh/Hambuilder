# Hambuilder

Hambuilder is an AI application-builder foundation using React, Vite, TypeScript, Hono, open-source Better Auth, Drizzle, and Cloudflare Workers. Authentication, GitHub account linking, and tenant-scoped project APIs are implemented; Copilot generation, sandbox execution, source storage, versioning, and production deployment are not implemented yet.

## Requirements

- Node.js 22.12 or newer
- npm
- A Cloudflare account with Email Service enabled and a sender domain onboarded for real email delivery
- A GitHub OAuth app for users to authorize their own GitHub/Copilot accounts

## Local development

Use Node.js 22.12 or newer before running npm commands. On Windows with nvm-windows, if Node 22.12.0 is already installed, select it with `nvm use 22.12.0` and verify with `node --version`. If it is not installed, first run `nvm install 22.12.0`. Selecting a version affects the shared nvm symlink.

If `node --version` still reports an older version because another installation precedes nvm on `PATH`, prepend nvm's directory for the current PowerShell session:

```powershell
$env:PATH = "$env:NVM_SYMLINK;$env:PATH"
node --version
```

Install dependencies once:

```powershell
npm ci
```

Copy the Worker secret template beside the Wrangler config and replace the placeholders:

```powershell
Copy-Item apps/api/.dev.vars.example apps/api/.dev.vars
```

Generate `BETTER_AUTH_SECRET` with `openssl rand -base64 32`. This is Better Auth's self-hosted signing/encryption secret, not a paid Better Auth API key. The application sends verification, reset, and invitation email from `no-reply@hamshake.com`, which is allowlisted on Cloudflare Email Service's `EMAIL` binding. Local Wrangler email delivery is simulated unless you explicitly configure a remote binding. Do not commit `apps/api/.dev.vars`.

Apply the local D1 migration before starting the API:

```powershell
npm run db:migrate:local --workspace=@hambuilder/api
```

To provision the live production D1 database safely, run:

```powershell
npm run setup:d1
```

The command asks for the Cloudflare API token through a masked terminal prompt and then for the 32-character account ID. It does not write either value to `.env`, the repo, or PowerShell command history. The token needs account-level D1 Edit permission and access to the target account. The command creates `hambuilder-prod` if missing, adds its binding to `apps/api/wrangler.jsonc`, and applies the committed migrations remotely. Both values are removed from the process environment when setup finishes.

Run the API and frontend together:

```powershell
npm run dev
```

Stop both with Ctrl+C. To run them separately, use these commands in separate terminals:

```powershell
npm run dev:api
npm run dev:web
```

Open `http://127.0.0.1:5173` for the frontend and account form. The API at `http://127.0.0.1:8787` is a different origin and cannot be used to sign in with the local configuration. The frontend proxies `/api` requests to the Worker. The Worker uses Cloudflare Email Service for verification, password reset, and invitations. Local development uses Wrangler's simulated email binding: it does not send real email. After signing up, find the email text file path in the API terminal, open that file, and visit its verification link before signing in. The file contains a sensitive verification link; do not share it.

The Better Auth endpoints are mounted under `/api/auth/*`. Organization management and invitations use Better Auth's organization plugin. Project endpoints require a session, same-origin mutation requests, an organization membership, and explicit project membership. Project access is checked on the server; a project ID alone grants no access.

## Connecting GitHub

GitHub OAuth is how the app obtains a user's own GitHub authorization for Copilot; it is not a platform-owned Copilot subscription or a substitute for the user's consent. Create a GitHub OAuth app with callback URL `http://127.0.0.1:5173/api/auth/callback/github` for local development. Set the app's `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` together in `apps/api/.dev.vars`, and restart the API. For production, create an app whose callback URL is your public origin followed by `/api/auth/callback/github`, then set both values as Worker secrets. The user signs in and authorizes their own GitHub account in the browser. Never put user access tokens in environment variables or browser code.

Sign in to Hambuilder and select **Connect GitHub**. Better Auth requires the GitHub account's verified email to match the Hambuilder email. OAuth access tokens are encrypted at rest using the Better Auth secret; rotating that secret without a migration makes existing encrypted tokens unreadable. The provider-token retrieval and refresh HTTP endpoints are disabled; the server can access tokens through Better Auth's server API.

Connecting GitHub does **not** yet activate Copilot or verify that the account has Copilot access. The Copilot SDK runtime, per-user session isolation, generation tools, and deployment integration still need implementation. `POST /api/projects/:projectId/ai` returns HTTP 503 after authorization. No Workers AI binding is configured.

## Checks

```powershell
npm test
npm run lint
npm run build
npm audit
```

The test suite applies the committed D1 migration to an isolated local test database and exercises account signup, mocked GitHub OAuth linking and encrypted token storage, organization creation, project CRUD, cross-user access denial, CSRF origin checks, and path traversal validation. It does not make live GitHub or AI calls.

## Cloudflare deployment

No Cloudflare account resources or production credentials are configured here. The production Wrangler config intentionally has no D1 database ID, and the deploy command fails closed until a real D1 database is provisioned.

1. Authenticate Wrangler using your Cloudflare account.
2. Create a production database with `npx wrangler d1 create hambuilder-prod`.
3. Add its returned name and ID to `d1_databases` in `apps/api/wrangler.jsonc`, with binding `DB` and migrations directory `migrations`.
4. Onboard and verify an email sender domain in Cloudflare Email Service. Set `EMAIL_FROM` in the production `vars` of `apps/api/wrangler.jsonc` to an address from that domain. Configure the Worker secrets `APP_ORIGIN` (the exact public HTTPS origin), `BETTER_AUTH_SECRET` (at least 32 random characters), and the GitHub OAuth app's `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`:

   ```powershell
   npx wrangler secret put APP_ORIGIN --config apps/api/wrangler.jsonc
   npx wrangler secret put BETTER_AUTH_SECRET --config apps/api/wrangler.jsonc
   npx wrangler secret put GITHUB_CLIENT_ID --config apps/api/wrangler.jsonc
   npx wrangler secret put GITHUB_CLIENT_SECRET --config apps/api/wrangler.jsonc
   ```

5. Apply migrations with `npm run db:migrate:remote --workspace=@hambuilder/api`.
6. Deploy with `npm run deploy`.

Do not use `wrangler.local.jsonc` or `wrangler.test.jsonc` for deployment.

### Cloudflare Workers Builds settings

In the Cloudflare Worker build configuration, use the repository root and these commands:

- Root directory: `/`
- Build command: `npm ci && npm run build`
- Deploy command: `npm run deploy`

Do not use plain `npx wrangler deploy` as the deploy command for this monorepo. That command runs from the repository root but the Worker configuration and build output are in `apps/api` and `apps/web/dist`; the deploy script builds the SPA and invokes Wrangler with `apps/api/wrangler.jsonc`.

No real D1, R2, sandbox, container, preview, or Workers for Platforms resources are provisioned by this repository. A Cloudflare account login and a verified sending domain are required to provision and exercise the production Email Service binding.

## Remaining work

The current UI supports email authentication and GitHub account linking, but project management and AI generation are not connected. The application still needs project-file persistence in R2, versioning, secure sandboxing, Copilot orchestration, previews, generated-app databases, deployment, usage/billing, and end-to-end production tests.

See [implementation status](./docs/IMPLEMENTATION_STATUS.md) for phase tracking, architecture decisions, official references, and limitations.
