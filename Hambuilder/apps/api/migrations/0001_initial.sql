CREATE TABLE IF NOT EXISTS "user" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"name" TEXT NOT NULL,
	"email" TEXT NOT NULL UNIQUE,
	"emailVerified" INTEGER NOT NULL DEFAULT 0,
	"image" TEXT,
	"createdAt" INTEGER NOT NULL,
	"updatedAt" INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS "session" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"expiresAt" INTEGER NOT NULL,
	"token" TEXT NOT NULL UNIQUE,
	"createdAt" INTEGER NOT NULL,
	"updatedAt" INTEGER NOT NULL,
	"ipAddress" TEXT,
	"userAgent" TEXT,
	"userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"activeOrganizationId" TEXT
);
CREATE INDEX IF NOT EXISTS "session_user_id_idx" ON "session" ("userId");

CREATE TABLE IF NOT EXISTS "account" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"accountId" TEXT NOT NULL,
	"providerId" TEXT NOT NULL,
	"userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"accessToken" TEXT,
	"refreshToken" TEXT,
	"idToken" TEXT,
	"accessTokenExpiresAt" INTEGER,
	"refreshTokenExpiresAt" INTEGER,
	"scope" TEXT,
	"password" TEXT,
	"createdAt" INTEGER NOT NULL,
	"updatedAt" INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS "account_user_id_idx" ON "account" ("userId");

CREATE TABLE IF NOT EXISTS "verification" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"identifier" TEXT NOT NULL,
	"value" TEXT NOT NULL,
	"expiresAt" INTEGER NOT NULL,
	"createdAt" INTEGER,
	"updatedAt" INTEGER
);
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");

CREATE TABLE IF NOT EXISTS "rateLimit" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"key" TEXT NOT NULL,
	"count" INTEGER NOT NULL,
	"lastRequest" INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS "organization" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"name" TEXT NOT NULL,
	"slug" TEXT NOT NULL UNIQUE,
	"logo" TEXT,
	"createdAt" INTEGER NOT NULL,
	"metadata" TEXT
);

CREATE TABLE IF NOT EXISTS "member" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"organizationId" TEXT NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
	"userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"role" TEXT NOT NULL,
	"createdAt" INTEGER NOT NULL,
	UNIQUE ("organizationId", "userId")
);
CREATE INDEX IF NOT EXISTS "member_user_id_idx" ON "member" ("userId");

CREATE TABLE IF NOT EXISTS "invitation" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"organizationId" TEXT NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
	"email" TEXT NOT NULL,
	"role" TEXT NOT NULL,
	"status" TEXT NOT NULL,
	"expiresAt" INTEGER NOT NULL,
	"createdAt" INTEGER NOT NULL,
	"inviterId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "invitation_organization_id_idx" ON "invitation" ("organizationId");
CREATE INDEX IF NOT EXISTS "invitation_email_idx" ON "invitation" ("email");

CREATE TABLE IF NOT EXISTS "project" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"organization_id" TEXT NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
	"name" TEXT NOT NULL,
	"slug" TEXT NOT NULL,
	"description" TEXT,
	"created_by" TEXT NOT NULL REFERENCES "user"("id") ON DELETE RESTRICT,
	"created_at" INTEGER NOT NULL,
	"updated_at" INTEGER NOT NULL,
	UNIQUE ("organization_id", "slug")
);
CREATE INDEX IF NOT EXISTS "project_organization_id_idx" ON "project" ("organization_id");

CREATE TABLE IF NOT EXISTS "project_member" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"project_id" TEXT NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
	"user_id" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"role" TEXT NOT NULL CHECK ("role" IN ('owner', 'editor', 'viewer')),
	"created_at" INTEGER NOT NULL,
	UNIQUE ("project_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "project_member_user_id_idx" ON "project_member" ("user_id");
