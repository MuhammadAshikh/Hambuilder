interface Env {
	APP_ENV: string;
	APP_ORIGIN: string;
	BETTER_AUTH_SECRET: string;
	EMAIL_FROM: string;
	EMAIL: SendEmail;
	ANTHROPIC_API_KEY?: string;
}
