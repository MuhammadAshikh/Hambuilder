import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import { authSchema } from "../db/schema";
import { sendAuthEmail } from "./email";

const authEnvironmentSchema = z.object({
	APP_ENV: z.enum(["development", "test", "production"]).optional(),
	APP_ORIGIN: z.string().url(),
	BETTER_AUTH_SECRET: z.string().min(32),
	EMAIL_FROM: z.string().min(1),
	GITHUB_CLIENT_ID: z.string().min(1).optional(),
	GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
}).refine(
	(value) => Boolean(value.GITHUB_CLIENT_ID) === Boolean(value.GITHUB_CLIENT_SECRET),
);

export class AuthConfigurationError extends Error {
	constructor() {
		super("Authentication is not configured.");
		this.name = "AuthConfigurationError";
	}
}

function getApplicationOrigin(env: Env): string {
	const parsed = authEnvironmentSchema.safeParse(env);
	if (!parsed.success) {
		throw new AuthConfigurationError();
	}

	const origin = new URL(parsed.data.APP_ORIGIN);
	const isLocalOrigin =
		origin.protocol === "http:" &&
		(origin.hostname === "localhost" || origin.hostname === "127.0.0.1");

	if (
		origin.username ||
		origin.password ||
		origin.pathname !== "/" ||
		origin.search ||
		origin.hash ||
		(origin.protocol !== "https:" &&
			!(parsed.data.APP_ENV !== "production" && isLocalOrigin))
	) {
		throw new AuthConfigurationError();
	}

	return origin.origin;
}

export function createAuth(env: Env) {
	const parsed = authEnvironmentSchema.safeParse(env);
	if (!parsed.success) {
		throw new AuthConfigurationError();
	}

	const origin = getApplicationOrigin(env);
	const testMode = parsed.data.APP_ENV === "test";
	const github = parsed.data.GITHUB_CLIENT_ID && parsed.data.GITHUB_CLIENT_SECRET
		? {
			clientId: parsed.data.GITHUB_CLIENT_ID,
			clientSecret: parsed.data.GITHUB_CLIENT_SECRET,
		}
		: undefined;

	return betterAuth({
		appName: "Hambuilder",
		baseURL: `${origin}/api/auth`,
		secret: parsed.data.BETTER_AUTH_SECRET,
		trustedOrigins: [origin],
		disabledPaths: ["/get-access-token", "/refresh-token"],
		database: drizzleAdapter(drizzle(env.DB), {
			provider: "sqlite",
			schema: authSchema,
		}),
		account: {
			encryptOAuthTokens: true,
		},
		socialProviders: github ? { github } : {},
		emailAndPassword: {
			enabled: true,
			minPasswordLength: 12,
			maxPasswordLength: 128,
			requireEmailVerification: !testMode,
			sendResetPassword: async ({ user, url }) => {
				await sendAuthEmail(env, {
					to: user.email,
					subject: "Reset your Hambuilder password",
					text: `Reset your password using this one-time link:\n\n${url}\n\nIf you did not request this, you can ignore this message.`,
				});
			},
		},
		emailVerification: {
			sendOnSignUp: true,
			sendOnSignIn: true,
			sendVerificationEmail: async ({ user, url }) => {
				await sendAuthEmail(env, {
					to: user.email,
					subject: "Verify your Hambuilder email",
					text: `Verify your email address using this one-time link:\n\n${url}\n\nIf you did not create an account, you can ignore this message.`,
				});
			},
		},
		session: {
			expiresIn: 60 * 60 * 24 * 7,
			updateAge: 60 * 60 * 24,
		},
		rateLimit: {
			enabled: true,
			storage: "database",
			window: 60,
			max: 100,
			customRules: {
				"/sign-in/email": {
					window: 60,
					max: 5,
				},
				"/sign-up/email": {
					window: 60,
					max: 3,
				},
				"/request-password-reset": {
					window: 60,
					max: 3,
				},
			},
		},
		advanced: {
			ipAddress: {
				ipAddressHeaders: ["cf-connecting-ip"],
			},
		},
		plugins: [
			organization({
				creatorRole: "owner",
				organizationLimit: 5,
				allowUserToCreateOrganization: true,
				sendInvitationEmail: async (invitation) => {
					const inviteUrl = new URL("/invite", origin);
					inviteUrl.searchParams.set("invitationId", invitation.id);

					await sendAuthEmail(env, {
						to: invitation.email,
						subject: `You're invited to ${invitation.organization.name}`,
						text: `${invitation.inviter.user.name} invited you to join ${invitation.organization.name} as ${invitation.role}.\n\nAccept the invitation:\n\n${inviteUrl}`,
					});
				},
			}),
		],
	});
}
