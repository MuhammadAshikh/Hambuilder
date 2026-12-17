# Dependency pipeline

Written for: engineers working on the builder API, the preview and deployments.

Status: **not production-ready.** The tests below pass locally. Remaining limitations are listed at the end.

## Production bundles

- All package code is bundled by esbuild into the Worker script and the client asset. The script contains no
  runtime imports from any package host (asserted with `not.toMatch(/from\s*["']https?:/)`, test in
  `apps/api/test/dependency-integrity.spec.ts`). esm.sh is used only as the source during the build.
- Tailwind compilation is unchanged. Its output is still served as `/assets/app.css`.

## Versions

- One resolver, `packages/shared-types/src/dependencies.ts`, is used by the preview and the build.
- Exact, `^x.y.z` and `~x.y.z` specifiers pin to the version they name. Anything else (`latest`, `*`, ranges,
  git/file/workspace specs) fails the build or the preview with a message.
- `normalizeManifest` rewrites a manifest to exact versions. It is a helper: stored `package.json` files are
  not rewritten yet (see limitations).
- react and react-dom must share one version.

## Lock (v2), one per build

Stored per deployment at `projects/<projectId>/deployments/<deploymentId>/dependency-lock.json`. It records:
- `dependencies`: the resolved direct versions and their source (manifest or catalog);
- `modules`: every package file the bundler walked (direct and transitive), with its SHA-256 and size;
- `toolchain`: the esbuild version and the build options that change its output;
- `scriptSha256`: the hash of the compiled Worker script.

## Content-addressed storage

- Package files are stored once per SHA-256 at `packages/sha256/<hash>.js`. A URL index at
  `packages/index/<sha256 of URL>.json` maps each URL to its hash. This package store is public npm code
  only, so it is shared across tenants. It holds no project data.
- Every read re-hashes the blob. A corrupted, missing or malformed entry is a miss, and the file is fetched
  again. A write repairs a corrupted blob.

## Restoration without esm.sh

- Each deployment stores its compiled script next to its lock, at `.../deployments/<id>/worker.js`.
- A rollback reuses that script only if its hash matches the lock's `scriptSha256`. If it does not match, the
  rollback rebuilds from the stored lock and cache.

## Fetch controls

- Only `https://esm.sh` is trusted. The check runs on the URL of every import, including relative imports and
  redirect targets.
- Redirects are followed by hand, up to 3 hops, and every hop is checked.
- Each fetch has a 20-second timeout. Response bodies are capped at 2 MB, both from the declared length and
  while streaming.
- A build loads at most 400 package files and 20 MB of package source.

## Build execution

- Builds run esbuild in-process. Package install scripts never run, because nothing is installed.
- No container, Docker or npm registry resolver is involved.

## Tests

`apps/api/test/dependency-lock.spec.ts`, `apps/api/test/dependency-integrity.spec.ts` and
`apps/api/test/build-bundle.spec.ts` cover:
- version pinning rules, the catalog and the react/react-dom rule;
- lock contents and determinism, the lock's build options and script hash;
- the content-addressed store, including corrupted and malformed entries and repair on write;
- CDN outage with a warm cache, and with a corrupted cache;
- untrusted origins, redirect chains and redirects to untrusted origins, oversize responses, HTTP errors;
- preview and build resolving the same versions for the same manifest;
- the lock-to-script verification that rollback relies on.

Passing: 37 tests across the three bundle-related files, and the whole API suite (107 tests, 3 skipped).

## Limitations

- **Preview still loads from esm.sh at runtime.** It is a development path, not a production one. Its versions
  match the build's, but its URLs differ (`?external=react,react-dom` in preview, `?deps=` in the build).
- **Rollback is not covered by an automated test.** The lock-to-script check is tested. The rollback path
  itself (`rollbackDeployment` reusing the stored script) needs a database-backed test that this change does
  not include.
- **Deploy does not pass a previous lock on rebuild.** Only a rollback reuses a stored build. A normal redeploy
  rebuilds without the prior lock's hash check.
- **Stored `package.json` files are not rewritten** to exact versions. Resolution happens at build time.
- **No Cloudflare benchmark was run.** CPU, memory and concurrency were not measured against Worker limits.
  The configured caps above are the only enforced bounds. Builds run in the API Worker, not a separate build
  Worker.
- **Concurrency is not limited** per tenant or globally.
- **The full test pool is unstable on this machine.** A full API run reports 2 to 3 "Worker exited
  unexpectedly" errors from the Cloudflare test pool, in different spec files each time. Those files pass when
  run alone. I did not verify whether this predates the change.
- **Package bundling is not offline-first for a new package.** The first build of a package still needs esm.sh.
  Cached packages rebuild without it.
