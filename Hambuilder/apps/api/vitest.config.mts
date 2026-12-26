import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest(async () => {
			const migrations = await readD1Migrations(
				fileURLToPath(new URL("./migrations", import.meta.url)),
			);

			return {
				wrangler: { configPath: "./wrangler.test.jsonc" },
				miniflare: {
					bindings: { TEST_MIGRATIONS: migrations },
				},
			};
		}),
	],
	test: {
		setupFiles: ["./test/apply-migrations.ts"],
		// One Worker runtime per file made the Workers pool report "Worker exited unexpectedly" for small files on
		// Windows (4 to 14 errors per run, under Node 20 and 22, parallel or not). Sharing the runtime across files
		// removes that teardown race. Specs must not rely on module state being fresh per file.
		isolate: false,
		// These specs run real D1, R2 and esbuild work inside the Worker runtime. On Windows the default 5 second limit
		// was exceeded by the heaviest ones (about 4 to 5 seconds each) under normal machine load.
		testTimeout: 15_000,
	},
});
