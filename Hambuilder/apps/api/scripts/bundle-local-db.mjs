// Bundles the browser database operations into one ES module so scripts/check-local-db.mjs can run them in Node.
import { build } from "esbuild";
import { resolve } from "node:path";

await build({
	entryPoints: [resolve(import.meta.dirname, "../../web/src/lib/local-db/operations.ts")],
	bundle: true,
	format: "esm",
	platform: "node",
	outfile: resolve(import.meta.dirname, "local-db-ops.mjs"),
	logLevel: "warning",
});
console.log("bundled local-db operations");
