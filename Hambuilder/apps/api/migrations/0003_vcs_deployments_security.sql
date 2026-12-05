CREATE TABLE `project_version` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`parent_version_id` text,
	`revision_number` integer NOT NULL,
	`checkpoint_type` text NOT NULL,
	`message` text NOT NULL,
	`manifest_hash` text NOT NULL,
	`manifest_r2_key` text NOT NULL,
	`file_count` integer NOT NULL,
	`total_bytes` integer NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `project_version_project_id_idx` ON `project_version` (`project_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_version_project_rev_unique` ON `project_version` (`project_id`,`revision_number`);
--> statement-breakpoint
CREATE TABLE `project_file` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`version_id` text NOT NULL,
	`path` text NOT NULL,
	`sha256` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`blob_r2_key` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`version_id`) REFERENCES `project_version`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_file_version_id_idx` ON `project_file` (`version_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_file_version_path_unique` ON `project_file` (`version_id`,`path`);
--> statement-breakpoint
CREATE TABLE `project_head` (
	`project_id` text PRIMARY KEY NOT NULL,
	`current_version_id` text NOT NULL,
	`undo_version_id` text,
	`redo_version_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`current_version_id`) REFERENCES `project_version`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE TABLE `project_deployment` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`version_id` text NOT NULL,
	`environment` text NOT NULL,
	`status` text NOT NULL,
	`url` text,
	`cf_deployment_id` text,
	`worker_name` text NOT NULL,
	`error_message` text,
	`deployed_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`version_id`) REFERENCES `project_version`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`deployed_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `project_deployment_project_id_idx` ON `project_deployment` (`project_id`);
--> statement-breakpoint
CREATE TABLE `project_resource` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment` text NOT NULL,
	`resource_type` text NOT NULL,
	`resource_name` text NOT NULL,
	`external_id` text,
	`config_json` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_resource_project_id_idx` ON `project_resource` (`project_id`);
--> statement-breakpoint
CREATE TABLE `usage_record` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`quantity` integer NOT NULL,
	`metadata_json` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `usage_record_org_id_idx` ON `usage_record` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `usage_record_project_id_idx` ON `usage_record` (`project_id`);
--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`project_id` text,
	`user_id` text NOT NULL,
	`action` text NOT NULL,
	`resource_type` text NOT NULL,
	`resource_id` text NOT NULL,
	`ip_address` text,
	`metadata_json` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_log_org_id_idx` ON `audit_log` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `audit_log_project_id_idx` ON `audit_log` (`project_id`);
