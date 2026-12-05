import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const configPath = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));
const config = JSON.parse(await readFile(configPath, "utf8"));
const database = config.d1_databases?.find((binding) => binding.binding === "DB");

if (
	!database ||
	!database.database_name ||
	!database.migrations_dir ||
	! /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
		database.database_id ?? "",
	)
) {
	console.error(
		"Deployment blocked: provision a real D1 database and add its binding, database ID, and migrations directory to apps/api/wrangler.jsonc.",
	);
	process.exitCode = 1;
}

if (config.vars?.APP_ENV !== "production") {
	console.error(
		"Deployment blocked: production Wrangler configuration must set APP_ENV to production.",
	);
	process.exitCode = 1;
}

if (config.secrets?.required?.includes("BETTER_AUTH_SECRET") !== true) {
	console.error(
		"Deployment blocked: BETTER_AUTH_SECRET must be declared as a required Worker secret.",
	);
	process.exitCode = 1;
}

if (
	!config.send_email?.some((binding) => binding.name === "EMAIL") ||
	!config.vars?.EMAIL_FROM ||
	config.vars.EMAIL_FROM !== "no-reply@hamshake.com"
) {
	console.error(
		"Deployment blocked: configure the EMAIL send_email binding and an onboarded Cloudflare Email Service sender in apps/api/wrangler.jsonc.",
	);
	process.exitCode = 1;
}

for (const name of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
	if (config.secrets?.required?.includes(name) !== true) {
		console.error(
			`Deployment blocked: ${name} must be declared as a required Worker secret for GitHub OAuth.`,
		);
		process.exitCode = 1;
	}
}
