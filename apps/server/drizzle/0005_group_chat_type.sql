ALTER TABLE `groups` ADD `chat_type` text DEFAULT 'group' NOT NULL;--> statement-breakpoint
-- A private chat is a group whose every mapping is `dm:<peer>`. A group without a mapping lost it
-- with its account, and nothing tells any more what it was.
UPDATE `groups` SET `chat_type` = 'dm'
WHERE EXISTS (
    SELECT 1 FROM `group_mappings`
    WHERE `group_id` = `groups`.`id` AND substr(`platform_group_id`, 1, 3) = 'dm:'
  )
  AND NOT EXISTS (
    SELECT 1 FROM `group_mappings`
    WHERE `group_id` = `groups`.`id` AND substr(`platform_group_id`, 1, 3) <> 'dm:'
  );
