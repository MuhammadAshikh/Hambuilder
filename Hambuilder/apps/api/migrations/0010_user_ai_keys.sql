CREATE TABLE IF NOT EXISTS `user_ai_key` (
	`user_id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL DEFAULT 'anthropic',
	`ciphertext` text NOT NULL,
	`iv` text NOT NULL,
	`masked_hint` text NOT NULL,
	`enabled` integer NOT NULL DEFAULT 1,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
