// Declares the packages a project imports but its package.json does not list. Each new package gets one exact
// version, chosen from npm registry metadata: stable, not deprecated, compatible with the app's React, and
// matching any range a declared package requires of it. Declared pins are never changed.
import {
	CATALOG_VERSIONS,
	DependencyError,
	collectPackageImports,
	isValidPackageName,
	pinnedVersionOf,
} from "@hambuilder/shared-types";
import { compareVersions, isStableVersion, isSupportedRange, satisfiesRange } from "./semver-range";

// Metadata is only read from these origins. Every URL, including redirect targets, is checked against this list.
export const TRUSTED_REGISTRY_ORIGINS = ["https://registry.npmjs.org"];
const REGISTRY = "https://registry.npmjs.org";
export const METADATA_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ADDED_PACKAGES = 15;
// Registry requests per sync. A project that needs more than this is asked to pin its packages instead.
export const MAX_REGISTRY_LOOKUPS = 40;
const METADATA_FETCH_TIMEOUT_MS = 10_000;
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const REACT_PEERS = ["react", "react-dom"];

export type PackageVersionInfo = {
	deprecated: boolean;
	dependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
	optionalPeers: string[];
};

// Only the fields the resolver reads. Prerelease versions are dropped when the metadata is read.
export type PackageMetadata = {
	name: string;
	fetchedAt: number;
	versions: Record<string, PackageVersionInfo>;
};

export type MetadataLookup = (name: string) => Promise<PackageMetadata | undefined>;

// The registry could not answer (unreachable, timed out, throttled or failing). Lookups stop for the rest of the sync
// instead of waiting for a timeout on every package.
export class RegistryUnavailableError extends DependencyError {
	constructor(message: string) {
		super(message, "unresolvable");
		this.name = "RegistryUnavailableError";
	}
}

export type AddedDependency = { name: string; version: string; source: "catalog" | "registry" };
export type DependencySyncResult = { changed: boolean; packageJson: string | null; added: AddedDependency[] };

export function assertTrustedRegistryUrl(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new DependencyError("The package registry returned a malformed URL.", "unresolvable");
	}
	if (parsed.protocol !== "https:" || !TRUSTED_REGISTRY_ORIGINS.includes(parsed.origin)) {
		throw new DependencyError(`Package metadata may not come from ${parsed.origin}.`, "unresolvable");
	}
	return parsed.href;
}

function stringRecord(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

// Keeps the fields the resolver needs from a registry document. Returns undefined when it has no usable versions.
export function trimPackageMetadata(name: string, raw: unknown, fetchedAt: number): PackageMetadata | undefined {
	const versionsRaw = (raw as { versions?: unknown } | null)?.versions;
	if (!versionsRaw || typeof versionsRaw !== "object") return undefined;
	const versions: Record<string, PackageVersionInfo> = {};
	for (const [version, info] of Object.entries(versionsRaw)) {
		if (!isStableVersion(version) || !info || typeof info !== "object") continue;
		const entry = info as Record<string, unknown>;
		const peerMeta = (entry.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean } | undefined>;
		versions[version] = {
			deprecated: typeof entry.deprecated === "string" && entry.deprecated.length > 0,
			dependencies: stringRecord(entry.dependencies),
			peerDependencies: stringRecord(entry.peerDependencies),
			optionalPeers: Object.keys(peerMeta).filter((peer) => peerMeta[peer]?.optional === true),
		};
	}
	return Object.keys(versions).length > 0 ? { name, fetchedAt, versions } : undefined;
}

async function readLimitedText(res: Response, name: string): Promise<string> {
	const tooLarge = () => new DependencyError(`The package registry returned too much data for "${name}".`, "unresolvable");
	if (Number(res.headers.get("content-length") ?? "0") > MAX_METADATA_BYTES) throw tooLarge();
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_METADATA_BYTES) {
			await reader.cancel();
			throw tooLarge();
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

// Reads one package's metadata from the registry. Returns undefined for a package the registry does not have.
export async function fetchPackageMetadata(
	name: string,
	options: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<PackageMetadata | undefined> {
	if (!isValidPackageName(name)) throw new DependencyError(`"${name}" is not a valid package name.`, "invalid");
	const url = assertTrustedRegistryUrl(`${REGISTRY}/${name.replace("/", "%2f")}`);
	let res: Response;
	try {
		res = await (options.fetch ?? fetch)(url, {
			redirect: "manual",
			headers: { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" },
			signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
		});
	} catch {
		throw new RegistryUnavailableError(`Could not reach the package registry for "${name}".`);
	}
	if (res.status === 404) return undefined;
	if (res.status === 429 || res.status >= 500) {
		throw new RegistryUnavailableError(`The package registry is busy or unavailable for "${name}" (HTTP ${res.status}).`);
	}
	if (!res.ok) throw new DependencyError(`The package registry could not describe "${name}" (HTTP ${res.status}).`, "unresolvable");
	const text = await readLimitedText(res, name);
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new DependencyError(`The package registry sent unreadable data for "${name}".`, "unresolvable");
	}
	const meta = trimPackageMetadata(name, raw, (options.now ?? Date.now)());
	if (!meta) throw new DependencyError(`"${name}" has no stable versions in the package registry.`, "unresolvable");
	return meta;
}

export type MetadataCache = {
	get(name: string): Promise<PackageMetadata | undefined>;
	put(name: string, meta: PackageMetadata): Promise<void>;
};

function isCachedMetadata(value: unknown): value is PackageMetadata {
	const meta = value as PackageMetadata | null;
	return Boolean(meta && typeof meta === "object" && typeof meta.fetchedAt === "number" && meta.versions && typeof meta.versions === "object");
}

// Serves registry metadata from the cache while it is fresh. When the registry is unreachable, stale entries are used.
export function cachedMetadataLookup(
	fetchMetadata: (name: string) => Promise<PackageMetadata | undefined>,
	cache: MetadataCache | undefined,
	now: () => number = Date.now,
): MetadataLookup {
	const memo = new Map<string, Promise<PackageMetadata | undefined>>();
	let unavailable: RegistryUnavailableError | undefined;
	return (name) => {
		let pending = memo.get(name);
		if (!pending) {
			pending = (async () => {
				const cached = await cache?.get(name).catch(() => undefined);
				const fresh = cached && isCachedMetadata(cached) && now() - cached.fetchedAt < METADATA_TTL_MS ? cached : undefined;
				if (fresh) return fresh;
				if (unavailable) {
					if (cached && isCachedMetadata(cached)) return cached;
					throw unavailable;
				}
				try {
					const meta = await fetchMetadata(name);
					if (meta) await cache?.put(name, meta).catch(() => undefined);
					return meta;
				} catch (error) {
					if (cached && isCachedMetadata(cached)) return cached;
					if (error instanceof RegistryUnavailableError) unavailable = error;
					throw error;
				}
			})();
			memo.set(name, pending);
		}
		return pending;
	};
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Registry metadata cached in R2 for a day, keyed by package name.
export function r2MetadataCache(bucket: R2Bucket): MetadataCache {
	const keyFor = async (name: string) => `packages/metadata/${await sha256Hex(name)}.json`;
	return {
		async get(name) {
			const object = await bucket.get(await keyFor(name));
			if (!object) return undefined;
			const parsed: unknown = JSON.parse(await object.text());
			return isCachedMetadata(parsed) ? parsed : undefined;
		},
		async put(name, meta) {
			await bucket.put(await keyFor(name), JSON.stringify(meta), { httpMetadata: { contentType: "application/json" } });
		},
	};
}

function reactPeersAccept(info: PackageVersionInfo, reactVersion: string): boolean {
	return REACT_PEERS.every((peer) => {
		const range = info.peerDependencies[peer];
		return range === undefined || satisfiesRange(reactVersion, range);
	});
}

// Newest stable version that works with the app's React and satisfies every range a declared package requires.
export function chooseCompatibleVersion(
	meta: PackageMetadata,
	rules: { reactVersion: string; constraints: string[] },
): string | null {
	const candidates = Object.entries(meta.versions)
		.filter(
			([version, info]) =>
				!info.deprecated &&
				rules.constraints.every((range) => satisfiesRange(version, range)) &&
				reactPeersAccept(info, rules.reactVersion),
		)
		.map(([version]) => version);
	candidates.sort((a, b) => compareVersions(b, a));
	return candidates[0] ?? null;
}

function recordOf(value: unknown): Record<string, string> {
	return stringRecord(value);
}

function sortedRecord(record: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// Adds an exact version for every package the sources import but the manifest does not list, and checks that the
// React peers of every package the app uses accept the app's React. Throws DependencyError when that is impossible.
export async function syncDependencies(
	files: ReadonlyArray<{ path: string; content: string }>,
	options: { lookup?: MetadataLookup; maxAdditions?: number } = {},
): Promise<DependencySyncResult> {
	const raw = files.find((file) => file.path === "package.json")?.content;
	let manifest: Record<string, unknown> = {};
	if (raw !== undefined) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new DependencyError("package.json is not valid JSON.", "invalid");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new DependencyError("package.json must be a JSON object.", "invalid");
		}
		manifest = parsed as Record<string, unknown>;
	}
	const ownDependencies = recordOf(manifest.dependencies);
	const declared: Record<string, string> = { ...recordOf(manifest.devDependencies), ...ownDependencies };
	const reactVersion = pinnedVersionOf(declared.react ?? "") ?? CATALOG_VERSIONS.react;
	const lookup = options.lookup;
	const maxAdditions = options.maxAdditions ?? MAX_ADDED_PACKAGES;

	let lookups = 0;
	const memo = new Map<string, Promise<PackageMetadata | undefined>>();
	const metadataFor = (name: string): Promise<PackageMetadata | undefined> => {
		if (!lookup) return Promise.resolve(undefined);
		let pending = memo.get(name);
		if (!pending) {
			lookups += 1;
			pending =
				lookups > MAX_REGISTRY_LOOKUPS
					? Promise.reject(new DependencyError("This project needs too many package lookups. Pin its packages in package.json.", "limit"))
					: lookup(name);
			memo.set(name, pending);
		}
		return pending;
	};

	// The versions a declared package requires of `name`, from the exact version the project pins.
	const constraintsOn = async (name: string): Promise<string[]> => {
		const ranges: string[] = [];
		for (const parent of Object.keys(declared)) {
			if (parent === name) continue;
			const pinned = pinnedVersionOf(declared[parent]);
			if (!pinned) continue;
			const range = (await metadataFor(parent).catch(() => undefined))?.versions[pinned]?.dependencies[name];
			if (!range) continue;
			if (!isSupportedRange(range)) {
				throw new DependencyError(
					`${parent}@${pinned} requires ${name} ${range}, which the builder cannot evaluate. Pin ${name} to an exact version in package.json.`,
					"unresolvable",
				);
			}
			ranges.push(range);
		}
		return ranges;
	};

	const added: AddedDependency[] = [];
	const addedDependencies: Record<string, string> = {};
	const visited = new Set<string>();
	const queue = [...collectPackageImports(files)].sort();
	for (let index = 0; index < queue.length; index++) {
		const name = queue[index];
		if (visited.has(name) || declared[name] !== undefined) continue;
		visited.add(name);
		if (added.length >= maxAdditions) {
			throw new DependencyError(
				`Adding the app's packages would need more than ${maxAdditions} new dependencies. Add the rest to package.json with exact versions.`,
				"limit",
			);
		}

		const catalogVersion = name === "react-dom" ? reactVersion : CATALOG_VERSIONS[name];
		if (catalogVersion !== undefined) {
			declared[name] = catalogVersion;
			addedDependencies[name] = catalogVersion;
			added.push({ name, version: catalogVersion, source: "catalog" });
			continue;
		}
		if (!lookup) {
			throw new DependencyError(`The app imports "${name}", which is not listed in package.json with an exact version.`, "missing");
		}
		const meta = await metadataFor(name);
		if (!meta) {
			throw new DependencyError(`"${name}" is imported but was not found in the package registry. Check the import path.`, "unresolvable");
		}
		const constraints = await constraintsOn(name);
		const version = chooseCompatibleVersion(meta, { reactVersion, constraints });
		if (!version) {
			throw new DependencyError(
				`No version of "${name}" works with React ${reactVersion}${constraints.length > 0 ? " and the app's other packages" : ""}. Pin a compatible version in package.json.`,
				"peer-conflict",
			);
		}
		declared[name] = version;
		addedDependencies[name] = version;
		added.push({ name, version, source: "registry" });
		const info = meta.versions[version];
		for (const peer of Object.keys(info.peerDependencies)) {
			if (REACT_PEERS.includes(peer) || info.optionalPeers.includes(peer) || visited.has(peer)) continue;
			if (declared[peer] === undefined) queue.push(peer);
		}
	}

	// Every package the app uses must accept the app's React, and any package pinned by the project must satisfy the
	// peers of the others. Declared pins are kept as written; a conflict is reported instead of silently changed.
	if (lookup) {
		for (const name of Object.keys(declared)) {
			if (REACT_PEERS.includes(name)) continue;
			const version = pinnedVersionOf(declared[name]);
			if (!version) continue;
			const info = (await metadataFor(name).catch(() => undefined))?.versions[version];
			if (!info) continue;
			if (!reactPeersAccept(info, reactVersion)) {
				throw new DependencyError(`${name}@${version} does not support React ${reactVersion}. Pin a version that does in package.json.`, "peer-conflict");
			}
			for (const [peer, range] of Object.entries(info.peerDependencies)) {
				if (REACT_PEERS.includes(peer) || info.optionalPeers.includes(peer)) continue;
				const pinnedPeer = declared[peer] === undefined ? null : pinnedVersionOf(declared[peer]);
				if (pinnedPeer && !satisfiesRange(pinnedPeer, range)) {
					throw new DependencyError(
						`${name}@${version} needs ${peer} ${range}, but package.json pins ${peer} ${pinnedPeer}.`,
						"peer-conflict",
					);
				}
			}
		}
	}

	if (added.length === 0) return { changed: false, packageJson: null, added };
	const next = { ...manifest, dependencies: sortedRecord({ ...ownDependencies, ...addedDependencies }) };
	return { changed: true, packageJson: `${JSON.stringify(next, null, 2)}\n`, added };
}
