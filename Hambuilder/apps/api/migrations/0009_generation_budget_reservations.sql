ALTER TABLE `generation_run` ADD COLUMN `reserved_input_tokens` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `generation_run` ADD COLUMN `reserved_output_tokens` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `generation_run` ADD COLUMN `reserved_retries` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `ai_budget_reservation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text NOT NULL,
	`reserved_tokens` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `ai_budget_reservation_org_idx` ON `ai_budget_reservation` (`organization_id`, `expires_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `ai_budget_reservation_proj_idx` ON `ai_budget_reservation` (`project_id`, `expires_at`);
