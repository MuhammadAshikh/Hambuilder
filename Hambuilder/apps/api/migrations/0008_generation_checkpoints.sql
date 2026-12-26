CREATE TABLE IF NOT EXISTS `generation_run` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`prompt_sha256` text NOT NULL,
	`base_version_id` text,
	`mode` text NOT NULL,
	`complexity` text NOT NULL,
	`template_id` text NOT NULL,
	`config_json` text NOT NULL,
	`status` text NOT NULL,
	`current_stage` text NOT NULL,
	`failure_reason` text,
	`failed_phase` text,
	`error_message` text,
	`input_tokens` integer NOT NULL DEFAULT 0,
	`output_tokens` integer NOT NULL DEFAULT 0,
	`retry_count` integer NOT NULL DEFAULT 0,
	`split_count` integer NOT NULL DEFAULT 0,
	`repair_count` integer NOT NULL DEFAULT 0,
	`total_planned_files` integer NOT NULL DEFAULT 0,
	`completed_files` integer NOT NULL DEFAULT 0,
	`checkpoint_r2_key` text NOT NULL,
	`result_version_id` text,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `generation_run_project_id_idx` ON `generation_run` (`project_id`, `created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `generation_run_status_idx` ON `generation_run` (`project_id`, `status`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `generation_phase` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`phase_key` text NOT NULL,
	`phase_order` integer NOT NULL,
	`status` text NOT NULL,
	`attempt` integer NOT NULL DEFAULT 0,
	`artifact_r2_key` text,
	`error_reason` text,
	`error_message` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `generation_run`(`id`) ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `generation_phase_run_key_unique` ON `generation_phase` (`run_id`, `phase_key`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `generation_file` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`project_id` text NOT NULL,
	`path` text NOT NULL,
	`wave` integer NOT NULL DEFAULT 0,
	`action` text NOT NULL,
	`status` text NOT NULL,
	`sha256` text,
	`blob_r2_key` text,
	`attempt` integer NOT NULL DEFAULT 0,
	`error_message` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `generation_run`(`id`) ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `generation_file_run_path_unique` ON `generation_file` (`run_id`, `path`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `project_generation_lock` (
	`project_id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`fencing_token` integer NOT NULL DEFAULT 1,
	`locked_by` text NOT NULL,
	`locked_until` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE cascade
);
