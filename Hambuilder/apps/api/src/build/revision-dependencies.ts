// Keeps a saved revision's package.json consistent with the source files it contains. A save that touches source or
// the manifest declares any package the code now imports, and rejects a manifest whose pins cannot be resolved, so
// the revision the user saves is the one the preview and the deployment build from.
import { DependencyError, isSourceFilePath, resolveDependencyVersions } from "@hambuilder/shared-types";
import type { drizzle } from "drizzle-orm/d1";
import { readRevisionSourceFiles } from "../vcs/service";
import { type AddedDependency, type MetadataLookup, syncDependencies } from "./dependency-sync";

type Database = ReturnType<typeof drizzle>;

export type SavedDependencies = {
	upsertFiles: { path: string; content: string }[];
	added: AddedDependency[];
	// The package.json the revision now contains, when the save changed it.
	packageJson: string | null;
};

// True when a save changes something the dependency sync reads.
export function touchesDependencies(
	upsertFiles: ReadonlyArray<{ path: string }>,
	deletePaths: ReadonlyArray<string>,
): boolean {
	const relevant = (path: string) => isSourceFilePath(path) || path === "package.json";
	return upsertFiles.some((file) => relevant(file.path)) || deletePaths.some(relevant);
}

// Applies the save to the base revision's sources, runs the sync, and adds package.json to the save when the sync
// changed it. Throws DependencyError for a manifest or import the builder cannot satisfy.
export async function syncSavedDependencies(input: {
	db: Database;
	bucket: R2Bucket;
	projectId: string;
	baseVersionId: string | null;
	upsertFiles: { path: string; content: string }[];
	deletePaths: string[];
	lookup?: MetadataLookup;
}): Promise<SavedDependencies> {
	if (!touchesDependencies(input.upsertFiles, input.deletePaths)) {
		return { upsertFiles: input.upsertFiles, added: [], packageJson: null };
	}
	const texts = await readRevisionSourceFiles(input.db, input.bucket, input.projectId, input.baseVersionId);
	for (const path of input.deletePaths) texts.delete(path);
	for (const file of input.upsertFiles) texts.set(file.path, file.content);

	const synced = await syncDependencies(
		[...texts].map(([path, content]) => ({ path, content })),
		{ lookup: input.lookup },
	);
	const manifest = synced.packageJson ?? texts.get("package.json");
	if (manifest !== undefined) {
		const parsed = safeManifestDependencies(manifest);
		// Every pin must resolve now, not at the next build: an unpinnable range would otherwise be saved silently.
		resolveDependencyVersions(parsed);
	}
	if (!synced.changed || synced.packageJson === null) {
		return { upsertFiles: input.upsertFiles, added: synced.added, packageJson: null };
	}
	const upsertFiles = [
		...input.upsertFiles.filter((file) => file.path !== "package.json"),
		{ path: "package.json", content: synced.packageJson },
	];
	return { upsertFiles, added: synced.added, packageJson: synced.packageJson };
}

function safeManifestDependencies(manifest: string): Record<string, string> {
	let parsed: { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
	try {
		parsed = JSON.parse(manifest);
	} catch {
		throw new DependencyError("package.json is not valid JSON.", "invalid");
	}
	const pick = (record: Record<string, unknown> | undefined) =>
		Object.fromEntries(Object.entries(record ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
	return { ...pick(parsed.devDependencies), ...pick(parsed.dependencies) };
}
