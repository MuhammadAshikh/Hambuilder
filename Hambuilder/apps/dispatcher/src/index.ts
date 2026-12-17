// Routes requests for Cloudflare for SaaS custom hostnames to the user Worker named in the
// hostname's custom_metadata. Set by apps/api when a custom-domain deployment is created.
export interface Env {
	DISPATCHER: DispatchNamespace;
}

const EXPECTED_NAMESPACE = "generated-apps-production";
const WORKER_NAME_PATTERN = /^hb-[a-z0-9-]{1,60}$/;

type HostMetadata = { workerName?: unknown; dispatchNamespace?: unknown };

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const cf = (request as Request & { cf?: { hostMetadata?: HostMetadata } }).cf;
		const metadata = cf?.hostMetadata;
		const workerName = typeof metadata?.workerName === "string" ? metadata.workerName : undefined;

		if (
			!workerName ||
			!WORKER_NAME_PATTERN.test(workerName) ||
			metadata?.dispatchNamespace !== EXPECTED_NAMESPACE
		) {
			return new Response("Not found", { status: 404 });
		}

		try {
			return await env.DISPATCHER.get(workerName).fetch(request);
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			if (/not found/i.test(message)) {
				return new Response("Not found", { status: 404 });
			}
			return new Response("Bad gateway", { status: 502 });
		}
	},
} satisfies ExportedHandler<Env>;
