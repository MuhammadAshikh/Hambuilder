interface Env {
	APP_ENV: string;
	APP_ORIGIN: string;
	BETTER_AUTH_SECRET: string;
	EMAIL_FROM: string;
	EMAIL: SendEmail;
	ANTHROPIC_API_KEY?: string;
	STORAGE?: R2Bucket;
	SANDBOX?: DurableObjectNamespace;
	CLOUDFLARE_API_TOKEN?: string;
	CLOUDFLARE_ACCOUNT_ID?: string;
	SECRETS_ENCRYPTION_KEY?: string;
	// Zone that hosts Cloudflare for SaaS custom hostnames. Required only for custom-domain deploys.
	CLOUDFLARE_SAAS_ZONE_ID?: string;
	// Workers for Platforms namespace for custom-domain production Workers. Defaults to generated-apps-production.
	CLOUDFLARE_DISPATCH_NAMESPACE?: string;
	// Feature flag for the phased planning/checkpoint pipeline ("false" disables multi-phase planning).
	PHASED_GENERATION_ENABLED?: string;
}
