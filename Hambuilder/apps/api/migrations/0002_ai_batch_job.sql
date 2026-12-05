CREATE TABLE IF NOT EXISTS "ai_batch_job" (
	"id" TEXT PRIMARY KEY NOT NULL,
	"project_id" TEXT NOT NULL REFERENCES "project"("id") ON DELETE CASCADE,
	"created_by" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"provider_batch_id" TEXT NOT NULL,
	"status" TEXT NOT NULL,
	"prompt_count" INTEGER NOT NULL,
	"results" TEXT,
	"created_at" INTEGER NOT NULL,
	"updated_at" INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS "ai_batch_job_project_id_idx" ON "ai_batch_job" ("project_id");
