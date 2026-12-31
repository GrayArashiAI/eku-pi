CREATE TABLE `owner_files` (
	`entity_id` text NOT NULL,
	`path` text NOT NULL,
	`sent_at` integer NOT NULL,
	`content_id` text NOT NULL,
	PRIMARY KEY(`entity_id`, `path`, `sent_at`),
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE cascade
);
