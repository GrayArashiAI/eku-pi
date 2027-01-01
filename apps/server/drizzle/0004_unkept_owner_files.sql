PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_owner_files` (
	`entity_id` text NOT NULL,
	`path` text NOT NULL,
	`sent_at` integer NOT NULL,
	`content_id` text,
	PRIMARY KEY(`entity_id`, `path`, `sent_at`),
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_owner_files`("entity_id", "path", "sent_at", "content_id") SELECT "entity_id", "path", "sent_at", "content_id" FROM `owner_files`;--> statement-breakpoint
DROP TABLE `owner_files`;--> statement-breakpoint
ALTER TABLE `__new_owner_files` RENAME TO `owner_files`;--> statement-breakpoint
PRAGMA foreign_keys=ON;