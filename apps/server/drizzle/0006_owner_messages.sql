CREATE TABLE `owner_messages` (
	`no` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`entity_id` text NOT NULL,
	`text` text NOT NULL,
	`sent_at` integer NOT NULL,
	`status` text NOT NULL,
	`error` text,
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_owner_messages_id` ON `owner_messages` (`id`);--> statement-breakpoint
CREATE INDEX `idx_owner_messages_entity` ON `owner_messages` (`entity_id`,`no`);