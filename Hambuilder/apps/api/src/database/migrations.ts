const NUMBERED_MIGRATION = /^migrations\/(\d{4})_[a-z0-9_]+\.sql$/;
const MAX_MIGRATION_NUMBER = 9999;

// Returns the path of the next numbered migration, e.g. migrations/0003_add_notes.sql after 0002 exists.
// Existing migrations are never renamed or edited; a new change always gets a higher number.
export function nextMigrationPath(existingPaths: string[], name: string): string {
	let highest = 0;
	for (const path of existingPaths) {
		const match = NUMBERED_MIGRATION.exec(path);
		if (match) highest = Math.max(highest, Number(match[1]));
	}
	const next = highest + 1;
	if (next > MAX_MIGRATION_NUMBER) {
		throw new Error("This project has too many migrations to add another.");
	}
	return `migrations/${String(next).padStart(4, "0")}_${name}.sql`;
}
