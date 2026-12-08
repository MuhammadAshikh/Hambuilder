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
}
