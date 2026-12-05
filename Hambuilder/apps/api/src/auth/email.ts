export interface AuthEmail {
	to: string;
	subject: string;
	text: string;
}

export async function sendAuthEmail(env: Env, message: AuthEmail): Promise<void> {
	if (String(env.APP_ENV) === "test") {
		return;
	}

	if (!env.EMAIL_FROM || !env.EMAIL) {
		throw new Error("Cloudflare Email Service is not configured.");
	}

	await env.EMAIL.send({
		from: env.EMAIL_FROM,
		to: message.to,
		subject: message.subject,
		text: message.text,
	});
}
