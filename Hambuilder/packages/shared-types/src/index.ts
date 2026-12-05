import { z } from "zod";

export const healthResponseSchema = z.object({
	status: z.literal("ok"),
	service: z.literal("builder-api"),
	timestamp: z.iso.datetime(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const apiErrorResponseSchema = z.object({
	error: z.string().min(1),
});

export const authSessionResponseSchema = z
	.object({
		user: z.object({
			id: z.string().min(1),
			name: z.string(),
			email: z.string().email(),
		}),
	})
	.nullable();

export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;

export const organizationResponseSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	slug: z.string().min(1),
});

export type OrganizationResponse = z.infer<typeof organizationResponseSchema>;

export type ApiErrorResponse = z.infer<typeof apiErrorResponseSchema>;

const projectNameSchema = z.string().trim().min(1).max(80);
const projectDescriptionSchema = z.string().trim().max(500);
const identifierSchema = z.string().trim().min(1).max(128);

export const projectCreateRequestSchema = z
	.object({
		organizationId: identifierSchema,
		name: projectNameSchema,
		description: projectDescriptionSchema.optional(),
	})
	.strict();

export const projectUpdateRequestSchema = z
	.object({
		name: projectNameSchema.optional(),
		description: projectDescriptionSchema.nullable().optional(),
	})
	.strict()
	.refine(
		(value) => value.name !== undefined || value.description !== undefined,
		"At least one field must be provided.",
	);

export const projectResponseSchema = z.object({
	id: identifierSchema,
	organizationId: identifierSchema,
	name: projectNameSchema,
	slug: z.string().min(1),
	description: projectDescriptionSchema.nullable(),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
});

export type ProjectResponse = z.infer<typeof projectResponseSchema>;

export const projectMemberRequestSchema = z
	.object({
		userId: identifierSchema,
		role: z.enum(["editor", "viewer"]),
	})
	.strict();

export const projectMemberResponseSchema = z.object({
	userId: identifierSchema,
	role: z.enum(["owner", "editor", "viewer"]),
});

export const projectAiRequestSchema = z.object({
	prompt: z.string().trim().min(1).max(8000),
}).strict();

export const projectAiResponseSchema = z.object({
	text: z.string().min(1).max(60000),
	finishReason: z.string().min(1).max(64),
});

export const MAX_AI_BATCH_PROMPTS = 10;

export const projectAiBatchRequestSchema = z.object({
	prompts: z
		.array(z.string().trim().min(1).max(8000))
		.min(1)
		.max(MAX_AI_BATCH_PROMPTS),
}).strict();

export const projectAiBatchItemSchema = z.discriminatedUnion("status", [
	projectAiResponseSchema.extend({
		index: z.number().int().nonnegative(),
		status: z.literal("succeeded"),
	}),
	z.object({
		index: z.number().int().nonnegative(),
		status: z.literal("failed"),
		error: z.string().min(1).max(200),
	}),
]);

export type ProjectAiBatchItem = z.infer<typeof projectAiBatchItemSchema>;

export const projectAiBatchResultsResponseSchema = z.object({
	results: z.array(projectAiBatchItemSchema),
});

export const projectAiBatchJobResponseSchema = z.object({
	id: identifierSchema,
	status: z.enum(["processing", "completed"]),
	promptCount: z.number().int().positive(),
	results: z.array(projectAiBatchItemSchema).nullable(),
});
