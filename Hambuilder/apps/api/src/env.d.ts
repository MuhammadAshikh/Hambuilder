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
	// Platform VPS PostgreSQL admin connection string used to isolate per-project databases for Cloud Pro.
	POSTGRES_ADMIN_URL?: string;
	// Zone that hosts Cloudflare for SaaS custom hostnames. Required only for custom-domain deploys.
	CLOUDFLARE_SAAS_ZONE_ID?: string;
	// Workers for Platforms namespace for custom-domain production Workers. Defaults to generated-apps-production.
	CLOUDFLARE_DISPATCH_NAMESPACE?: string;
	// Feature flag for the phased planning/checkpoint pipeline ("false" disables multi-phase planning).
	PHASED_GENERATION_ENABLED?: string;
	// Optional Durable Object coordinator and Queue burst dispatcher for background/high-concurrency builds.
	GENERATION_RUNNER?: DurableObjectNamespace;
	BUILD_QUEUE?: Queue<BuildQueueMessage>;
	BACKGROUND_DO_EXECUTION?: string;
	QUEUE_DISPATCH_ENABLED?: string;
	MAX_CONCURRENT_SHARED_BUILDS?: string;
	// Optional daily org/project AI token budgets ("0" or "unlimited" disables daily caps).
	ORG_DAILY_AI_TOKENS?: string;
	PROJECT_DAILY_AI_TOKENS?: string;
}

type BuildQueueMessage = {
	type: "execute";
	runId: string;
	projectId: string;
	orgId: string;
	userId: string;
	phasedEnabled?: string;
	resumed: boolean;
	ipAddress?: string;
};
