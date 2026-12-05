import { auditLog, usageRecord } from "../db/schema";

type Database = ReturnType<typeof import("drizzle-orm/d1").drizzle>;

export async function recordAuditLog(
	db: Database,
	input: {
		organizationId: string;
		projectId?: string | null;
		userId: string;
		action: string;
		resourceType: string;
		resourceId: string;
		ipAddress?: string | null;
		metadata?: Record<string, unknown>;
	},
) {
	await db.insert(auditLog).values({
		id: crypto.randomUUID(),
		organizationId: input.organizationId,
		projectId: input.projectId ?? null,
		userId: input.userId,
		action: input.action,
		resourceType: input.resourceType,
		resourceId: input.resourceId,
		ipAddress: input.ipAddress ?? null,
		metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
		createdAt: new Date(),
	});
}

export async function recordUsage(
	db: Database,
	input: {
		organizationId: string;
		projectId?: string | null;
		userId: string;
		kind: "ai_tokens" | "storage_bytes" | "deployment" | "build_ms";
		quantity: number;
		metadata?: Record<string, unknown>;
	},
) {
	await db.insert(usageRecord).values({
		id: crypto.randomUUID(),
		organizationId: input.organizationId,
		projectId: input.projectId ?? null,
		userId: input.userId,
		kind: input.kind,
		quantity: Math.max(0, Math.round(input.quantity)),
		metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
		createdAt: new Date(),
	});
}
