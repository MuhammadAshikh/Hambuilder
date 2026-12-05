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
