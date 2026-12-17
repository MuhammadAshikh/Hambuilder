// Vendored WebAssembly binaries (esbuild) are imported as compiled modules by Wrangler.
declare module "*.wasm" {
	const module: WebAssembly.Module;
	export default module;
}

