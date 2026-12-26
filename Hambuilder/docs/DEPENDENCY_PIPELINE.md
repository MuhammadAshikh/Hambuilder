# Dependency pipeline

Written for: engineers working on the builder API, the preview and deployments.

Status: **tested locally, not yet verified against a live Cloudflare account.** The API suite and a browser run
against the local Worker pass. Deploy and rollback against Cloudflare were not run. Remaining limitations are at the end.

## Production bundles

- All package code is bundled by esbuild into the Worker script and the client asset. The script contains no
  runtime imports from any package host and no `esm.sh` text (asserted in `apps/api/test/dependency-integrity.spec.ts`).
  esm.sh is used only as the source during the build.
- Tailwind compilation is unchanged. Its output is still served as `/assets/app.css`.

## Versions

- One resolver, `packages/shared-types/src/dependencies.ts`, is used by the preview and the build.
- Exact, `^x.y.z` and `~x.y.z` specifiers pin to the version they name. Anything else (`latest`, `*`, git/file/workspace
  specs) fails the save, the build or the preview with a message.
- react and react-dom must share one version.
- Range matching for dependency and peer ranges is `apps/api/src/build/semver-range.ts`. See "Range matching" below.

## Declaring imported packages

`apps/api/src/build/dependency-sync.ts` runs in four places: after AI generation, in the build (deploy), from
`POST /api/projects/:projectId/dependencies/sync` (used by the builder when the preview reports a missing package),
and **on every save that changes source or package.json** (`apps/api/src/build/revision-dependencies.ts`).

- Every bare import in the project's source files is checked. Type-only imports, relative paths, `@/` aliases and
  `node:` built-ins are ignored. Packages already listed in `package.json` keep their pins as written.
- An unlisted package with a catalog version gets that exact version. Any other unlisted package gets the newest
  stable, non-deprecated version from `registry.npmjs.org` that works with the app's React and satisfies any range a
  declared package requires of it.
- Declared packages are checked too: a React peer that excludes the app's React, or a declared pin whose peers
  conflict with another declared pin, fails with a message.
- Limits: at most 15 new packages per sync and 40 registry lookups. Beyond that the project must pin by hand.
- **On save** (`POST /api/projects/:projectId/versions`), the save is applied to the base revision's sources and synced.
  If the sync changes package.json, the revision includes the new package.json, and the response returns it so the
  builder updates its draft. A save fails with 422 if a pin cannot be resolved or an import cannot be satisfied, so a
  revision that cannot build is not saved. Saves that touch no source and no package.json skip the sync.
- The builder applies a repaired package.json to the draft as an unsaved change. Each missing-package error is
  repaired at most once per session, so a repair cannot loop.

## Saving and concurrent edits

- A save names the version it was edited on (`expectedVersionId`). If the project has moved on, the save is refused
  with 409 before any work is done.
- The head moves with a conditional update (`WHERE currentVersionId = <the head read>`). A save that loses that race
  is removed, with its file rows, so history never shows a revision the project does not point at.
- Two saves that pick the same next revision number are stopped by the unique index on (project, revision), and the
  loser gets 409 as well.
- The builder shows the refusal next to the Save button and keeps the unsaved edits in the editor. Drafts are not
  persisted, so a reload discards them: the user has to copy them before reloading.

## Sync endpoint authorization

- `POST /api/projects/:projectId/dependencies/sync` needs a session (401 otherwise), a membership of the project
  (404 for a project the user cannot see), and the owner or editor role (403 for viewers).
- Registry lookups stop for the rest of a sync once the registry is unreachable, rate-limited (429) or failing (5xx).
  Each later package then fails at once, instead of waiting for another timeout.

## Range matching

- `satisfiesRange` and `isSupportedRange` implement the npm forms used by package.json and peerDependencies: exact,
  partial and x-ranges, `^`, `~`, comparators (with or without a space after the operator), hyphen ranges, and `||`.
- Ranges the matcher does not implement are rejected, not guessed at: prerelease or build tags, `~>`, tags, URLs,
  file and workspace specs. A dependency whose range is rejected fails the sync with a message.
- Conformance: `apps/api/test/semver-conformance.spec.ts` checks every supported range (81 ranges in total) against 31
  versions. The expected results were generated with npm's `semver` 7.8.6 by
  `apps/api/scripts/generate-semver-fixture.mjs` and committed as `test/fixtures/semver-conformance.json`. All of them
  agree.
- Why not the `semver` package: its own tests pass in Node, and it returns correct results in a production Worker
  bundle (checked with `wrangler dev` and esbuild). Under the Workers test runtime (`@cloudflare/vitest-pool-workers`)
  it fails: loading `semver/classes/range.js` throws `Right-hand side of 'instanceof' is not callable`. Inlining it
  removes that error, but `satisfies("7.5.0", "^7.4.0")` then returns `false` there. The earlier claim that semver
  fails in the Workers runtime was wrong for production and is corrected here. The matcher stays because it can be
  tested in the Workers runtime, and it is checked against npm's output.

## Shared import parser

- `importSpecifiersOf` in `packages/shared-types/src/dependencies.ts` is the one parser for module specifiers. It
  covers static imports, re-exports, side-effect imports and `import()`, and it marks type-only imports.
- `collectPackageImports` (sync), `findImportProblems` (generation checks) and `findUnrenderedComponents` (generation)
  use it. The generation check and the sync now agree on which imports need a package.
- The duplicate regexes in `apps/api/src/ai/code-validation.ts` and `apps/api/src/ai/file-generation.ts` were removed.

## Preview router fix

- The preview's router shim is now built only for the router the app imports. Before, it resolved `react-router` for
  every preview, so any project that pins only `react-router-dom` (the starter template does) showed
  "The app imports "react-router", which is not listed in package.json" and rendered nothing. This bug was in the
  committed code. The browser run below reproduced it, and it renders after the fix.

## Lock (v2), one per build

Stored per deployment at `projects/<projectId>/deployments/<deploymentId>/dependency-lock.json`. It records:
- `dependencies`: the resolved direct versions and their source (manifest or catalog);
- `modules`: every package file the bundler walked (direct and transitive), with its SHA-256 and size;
- `toolchain`: the esbuild version and the build options that change its output;
- `scriptSha256`: the hash of the compiled Worker script.

## Content-addressed storage

- Package files are stored once per SHA-256 at `packages/sha256/<hash>.js`. A URL index at
  `packages/index/<sha256 of URL>.json` maps each URL to its hash. This package store is public npm code only, so
  it is shared across tenants. It holds no project data.
- Every read re-hashes the blob. A corrupted, missing or malformed entry is a miss, and the file is fetched again.
  A write repairs a corrupted blob.
- Registry metadata is cached in R2 for 24 hours (`packages/metadata/<sha256 of name>.json`) and a stale copy is used
  when the registry is down.

## Restoration without esm.sh

- Each deployment stores its compiled script next to its lock, at `.../deployments/<id>/worker.js`.
- A rollback reuses that script only if its hash matches the lock's `scriptSha256`. If it does not match, the rollback
  rebuilds from the stored lock and cache.
- `apps/api/test/rollback-source.spec.ts` covers this for a source-built project. The rollback ships the first build's
  script and lock hash, and makes no package request. The test empties the package store first, so a rebuild would
  have to download packages, and the test fails if the stored script is not reused (checked by disabling the reuse).
- Version restoration in the builder (history "Restore") was run in the browser: it writes a new head with the
  restored source and package.json.

## Fetch controls

- Only `https://esm.sh` is trusted for build sources. The check runs on the URL of every import, including relative
  imports and redirect targets.
- Redirects are followed by hand, up to 3 hops, and every hop is checked.
- Each fetch has a 20-second timeout. Response bodies are capped at 2 MB, both from the declared length and while
  streaming. A build loads at most 400 package files and 20 MB of package source.

## Build execution

- Builds run esbuild in-process. Package install scripts never run, because nothing is installed.
- No container, Docker or npm registry resolver is involved.

## Tests

Run with `npm test` in `apps/api`. Latest full run: see the last section.

- `dependency-lock.spec.ts`, `dependency-integrity.spec.ts`, `build-bundle.spec.ts`: pinning, lock contents, the store,
  CDN outage with warm and corrupted caches, origins and redirects, size limits, the no-esm.sh output check.
- `dependency-sync.spec.ts`, `dependency-resilience.spec.ts`: version choice, peer conflicts, limits, registry failure
  handling, the circuit breaker, unsupported ranges, the shared import parser.
- `semver-conformance.spec.ts`: the matcher against npm's `semver` output.
- `revision-save.spec.ts`: save-time sync and its 422, the 409 for stale saves and for two saves from one version,
  no orphaned revisions, catalog additions returned to the builder, membership and the editor-only sync endpoint.
- `rollback-source.spec.ts`: rollback of a source-built deployment (stored script and lock reuse, no package request).
- `platform.spec.ts`: template init, revisions, diffs, restore, export, and a mocked deploy with rollback for a static
  project.

## Browser run (local)

Edge 159 driven by `playwright-core` against `wrangler dev` (local D1 and R2) and the Vite dev server. The harness is
outside the repository. Results:

1. **Existing project opens.** The starter's preview failed with the router error above. After the preview fix it
   renders "Starter App".
2. **Manual import of an undeclared package.** The import of `date-fns` in `src/App.tsx` (not saved) made the preview
   report the missing package. The builder repaired the draft (Save appeared), the preview rendered, and the save
   stored `"date-fns": "4.4.0"` in package.json as a new revision.
3. **Two sessions on one project.** Session B saved. Session A's save was refused with
   "The project changed in another session. Reload it, then save again." Exactly one revision was written.
4. **Restore from history.** A saved edit was restored from the first revision. The restore wrote a new head with the
   first revision's source and a valid package.json.
5. **Deploy without Cloudflare credentials.** The dialog reported "Cloudflare deployment credentials ... are not
   configured" (503). Nothing was deployed.

Local-only setup, not part of the product: the local email binding stores no verification mail, so the test user was
marked verified in the local D1 database. A `.dev.vars` file with a random auth secret was created for the local
Worker and removed afterwards.

## Limitations

- **Deploy and rollback against Cloudflare are not verified.** Deploys were not run with real credentials. The
  automated rollback tests mock the Cloudflare API.
- **Preview still loads packages from esm.sh at runtime.** It is a development path. Its versions match the build's,
  but its URLs differ (`?external=react,react-dom` in preview, `?deps=` in the build).
- **No global rate limit on the sync endpoint.** A per-user or per-IP limit needs a Cloudflare Rate Limiting binding,
  which was not added. Mitigations in place: the editor role check, 40 lookups per sync, the 24-hour R2 metadata cache,
  and the registry circuit breaker. A signed-in editor can still send many requests, and each costs up to 40 registry
  lookups while the cache is cold.
- **Save-time sync reads the base revision's source files** on each source save (bounded by the project size limit),
  and the dependency check runs on the save request. Cloudflare CPU and latency were not measured.
- **Existing `package.json` pins are not rewritten.** Only missing declarations are added. A `^` or `~` pin still
  resolves to the version it names.
- **Deploy does not pass a previous lock on a normal redeploy.** Only a rollback reuses a stored build.
- **The lock is per deployment, not per revision.** A revision stores package.json, but the package file hashes are
  recorded when it is built.
- **The first build of a new package still needs esm.sh.** Cached packages rebuild without it.
- **Worker test exits were not fully explained.** See "Test runtime" below.

## Test runtime

- The Workers pool (`@cloudflare/vitest-plugin`) reported "Worker exited unexpectedly" for 4 to 14 small spec files
  per run, on Node 20 and on Node 22, with and without file parallelism, and the files passed when run alone. The
  error is raised when the runtime's WebSocket closes during teardown. The root cause in the plugin was not isolated.
- The fix is in `apps/api/vitest.config.mts`: `isolate: false` shares one Worker runtime across files. With it, the
  full run reports no worker exits. The trade-off is that specs must not depend on module state being fresh per file.
- `testTimeout` is 15 seconds for these specs. They run real D1, R2 and esbuild work, and the heaviest took about
  4 to 5 seconds on this machine under normal load.
