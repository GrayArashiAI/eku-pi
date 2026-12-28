CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`platform` text NOT NULL,
	`name` text NOT NULL,
	`credentials_enc` text NOT NULL,
	`bot_platform_user_id` text,
	`markdown_enabled` integer DEFAULT true NOT NULL,
	`ws_session_id` text,
	`ws_last_seq` integer,
	`ws_intents` integer,
	`status` text DEFAULT 'stopped' NOT NULL,
	`last_error` text,
	`self_mention_ids_json` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `alerts` (
	`id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`severity` text NOT NULL,
	`source` text NOT NULL,
	`title` text NOT NULL,
	`detail_json` text DEFAULT '{}' NOT NULL,
	`count` integer DEFAULT 1 NOT NULL,
	`last_at` integer,
	`acknowledged_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_alerts_created` ON `alerts` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_alerts_ack` ON `alerts` (`acknowledged_at`);--> statement-breakpoint
CREATE TABLE `app_secrets` (
	`key` text PRIMARY KEY NOT NULL,
	`secret_enc` text NOT NULL,
	`secret_mask` text NOT NULL,
	`invalid_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `auth_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`subject` text NOT NULL,
	`display_name` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `entities` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`persona_id` text NOT NULL,
	`model_group_id` text NOT NULL,
	`chat_type` text DEFAULT 'group' NOT NULL,
	`is_at_only_group` integer DEFAULT false NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`active_pi_session_path` text,
	`last_delivered_seq` integer,
	`context_started_at` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`persona_id`) REFERENCES `personas`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`model_group_id`) REFERENCES `model_groups`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_entity_account_group` ON `entities` (`account_id`,`group_id`);--> statement-breakpoint
CREATE TABLE `group_mappings` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`account_id` text NOT NULL,
	`platform_group_id` text NOT NULL,
	`platform_group_name` text,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_group_mapping_acc_plat` ON `group_mappings` (`account_id`,`platform_group_id`);--> statement-breakpoint
CREATE INDEX `idx_group_mappings_group` ON `group_mappings` (`group_id`);--> statement-breakpoint
CREATE TABLE `group_member_profiles` (
	`group_id` text NOT NULL,
	`user_id` text NOT NULL,
	`short_id` integer NOT NULL,
	`nickname` text,
	`member_role` text DEFAULT 'member' NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`group_id`, `user_id`),
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_member_short_id` ON `group_member_profiles` (`group_id`,`short_id`);--> statement-breakpoint
CREATE TABLE `groups` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`notes` text,
	`last_message_seq` integer DEFAULT 0 NOT NULL,
	`last_user_short_id` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `handled_env_keys` (
	`env_var_name` text PRIMARY KEY NOT NULL,
	`handled_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `judgment_config_versions` (
	`hash` text PRIMARY KEY NOT NULL,
	`json` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `judgment_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`entity_id` text,
	`message_id` text,
	`stage` text NOT NULL,
	`turn_id` text,
	`model_id` text,
	`provider_id` text,
	`serialized_input` text NOT NULL,
	`input_media_json` text DEFAULT '[]' NOT NULL,
	`input_pruned_at` integer,
	`questions_json` text NOT NULL,
	`answers_json` text NOT NULL,
	`thresholds_json` text NOT NULL,
	`pace_snapshot_json` text,
	`attempts_json` text DEFAULT '[]' NOT NULL,
	`config_hash` text NOT NULL,
	`decision_json` text,
	`outcome` text NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`config_hash`) REFERENCES `judgment_config_versions`(`hash`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_judgment_entity_created` ON `judgment_logs` (`entity_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_judgment_turn` ON `judgment_logs` (`turn_id`);--> statement-breakpoint
CREATE TABLE `judgment_points` (
	`id` text PRIMARY KEY NOT NULL,
	`entity_id` text,
	`message_id` text NOT NULL,
	`log_id` text,
	`question_ids_json` text DEFAULT '[]' NOT NULL,
	`signal` text,
	`route` text NOT NULL,
	`decision` text NOT NULL,
	`chime_end` text,
	`chime_still_score` real,
	`chime_detail_json` text,
	`turn_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`log_id`) REFERENCES `judgment_logs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_judgment_points_message` ON `judgment_points` (`message_id`);--> statement-breakpoint
CREATE INDEX `idx_judgment_points_entity_created` ON `judgment_points` (`entity_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_judgment_points_turn` ON `judgment_points` (`turn_id`);--> statement-breakpoint
CREATE INDEX `idx_judgment_points_log` ON `judgment_points` (`log_id`);--> statement-breakpoint
CREATE TABLE `judgment_question_templates` (
	`hash` text PRIMARY KEY NOT NULL,
	`json` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `media_describe_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`content_id` text NOT NULL,
	`demand` text NOT NULL,
	`media_class` text NOT NULL,
	`input_form` text NOT NULL,
	`outcome` text NOT NULL,
	`provider_id` text,
	`model_id` text,
	`thinking_level` text,
	`duration_ms` integer,
	`input_tokens` integer,
	`output_tokens` integer,
	`media_tokens` integer,
	`attempts_json` text DEFAULT '[]' NOT NULL,
	`question` text,
	`answer` text,
	`error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`content_id`) REFERENCES `media_items`(`content_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_media_describe_logs_content` ON `media_describe_logs` (`content_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `media_items` (
	`content_id` text PRIMARY KEY NOT NULL,
	`hash_type` text NOT NULL,
	`media_kind` text NOT NULL,
	`mime_type` text NOT NULL,
	`file_path` text,
	`byte_size` integer DEFAULT 0 NOT NULL,
	`width` integer,
	`height` integer,
	`duration_ms` integer,
	`dhash_hex` text,
	`avg_rgb_json` text,
	`auto_kind` text,
	`auto_description` text,
	`auto_ocr_text` text,
	`manual_description` text,
	`last_seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`origin` text DEFAULT 'source' NOT NULL,
	`frame_count` integer,
	`grey_stdev` real,
	`video_codec` text,
	`analyzed_at` integer,
	`analysis_error` text,
	`describe_status` text DEFAULT 'none' NOT NULL,
	`describe_error` text,
	`described_at` integer,
	`describe_failed_at` integer,
	`described_step` text,
	`described_from` text,
	`describe_heads_json` text DEFAULT '[]' NOT NULL,
	`evicted_at` integer,
	`send_compress_failed` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_media_last_seen` ON `media_items` (`last_seen_at`);--> statement-breakpoint
CREATE INDEX `idx_media_items_describe` ON `media_items` (`describe_status`,`created_at`);--> statement-breakpoint
CREATE TABLE `media_links` (
	`from_content_id` text NOT NULL,
	`relation` text NOT NULL,
	`to_content_id` text NOT NULL,
	`params_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`from_content_id`, `relation`),
	FOREIGN KEY (`to_content_id`) REFERENCES `media_items`(`content_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_media_links_to` ON `media_links` (`to_content_id`);--> statement-breakpoint
CREATE TABLE `media_pending_updates` (
	`entity_id` text NOT NULL,
	`message_id` text NOT NULL,
	`content_id` text NOT NULL,
	`demand` text NOT NULL,
	`turn_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`entity_id`, `message_id`, `content_id`),
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_media_pending_updates_entity` ON `media_pending_updates` (`entity_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `memories` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`persona_id` text NOT NULL,
	`category` text NOT NULL,
	`content` text NOT NULL,
	`about_group` integer DEFAULT false NOT NULL,
	`about_user_ids_json` text DEFAULT '[]' NOT NULL,
	`about_names_json` text DEFAULT '{}' NOT NULL,
	`source_message_ids_json` text DEFAULT '[]' NOT NULL,
	`source_last_msg_at` integer NOT NULL,
	`last_reviewed_at` integer NOT NULL,
	`half_life_factor` real NOT NULL,
	`review_count` integer DEFAULT 0 NOT NULL,
	`origin` text NOT NULL,
	`is_kept` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`merged_into_id` text,
	`ended_at` integer,
	`end_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`persona_id`) REFERENCES `personas`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "memories_about_present" CHECK("about_group" = 1 OR "about_user_ids_json" <> '[]'),
	CONSTRAINT "memories_about_exclusive" CHECK(NOT ("about_group" = 1 AND "about_user_ids_json" <> '[]'))
);
--> statement-breakpoint
CREATE INDEX `idx_memories_scope_status` ON `memories` (`group_id`,`persona_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_memories_merged_into` ON `memories` (`merged_into_id`);--> statement-breakpoint
CREATE TABLE `memory_log_entries` (
	`log_id` text NOT NULL,
	`memory_id` text NOT NULL,
	PRIMARY KEY(`log_id`, `memory_id`),
	FOREIGN KEY (`log_id`) REFERENCES `memory_logs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`memory_id`) REFERENCES `memories`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_memory_log_entries_memory` ON `memory_log_entries` (`memory_id`);--> statement-breakpoint
CREATE TABLE `memory_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`entity_id` text,
	`group_id` text,
	`persona_id` text,
	`action` text NOT NULL,
	`detail_json` text DEFAULT '{}' NOT NULL,
	`model_used` text,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`turn_id` text,
	`status` text DEFAULT 'ok' NOT NULL,
	`error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`persona_id`) REFERENCES `personas`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_memory_logs_entity_created` ON `memory_logs` (`entity_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_memory_logs_book_created` ON `memory_logs` (`group_id`,`persona_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `memory_spans` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`account_id` text NOT NULL,
	`persona_id` text,
	`start_after_seq` integer NOT NULL,
	`end_seq` integer,
	`extracted_to_seq` integer NOT NULL,
	`release_to_seq` integer NOT NULL,
	`batch_failures` integer DEFAULT 0 NOT NULL,
	`failure_streak` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer,
	`last_run_at` integer,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`persona_id`) REFERENCES `personas`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "memory_spans_order" CHECK("start_after_seq" <= "extracted_to_seq" AND "extracted_to_seq" <= "release_to_seq"),
	CONSTRAINT "memory_spans_end" CHECK("end_seq" IS NULL OR "release_to_seq" <= "end_seq")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_memory_spans_open` ON `memory_spans` (`group_id`,`account_id`) WHERE "end_seq" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_memory_spans_book` ON `memory_spans` (`group_id`,`persona_id`);--> statement-breakpoint
CREATE TABLE `message_media` (
	`message_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`group_id` text NOT NULL,
	`account_id` text,
	`kind` text NOT NULL,
	`content_id` text,
	`status` text NOT NULL,
	`label` text,
	`asr_text` text,
	`download_url` text,
	`declared_size` integer,
	`width` integer,
	`height` integer,
	`error` text,
	`updated_at` integer NOT NULL,
	`card_app` text,
	`card_status` text,
	`card_preview_url` text,
	`card_result_json` text,
	PRIMARY KEY(`message_id`, `ordinal`),
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_message_media_view_content` ON `message_media` (`group_id`,`account_id`,`content_id`);--> statement-breakpoint
CREATE INDEX `idx_message_media_status` ON `message_media` (`status`);--> statement-breakpoint
CREATE INDEX `idx_message_media_card_status` ON `message_media` (`card_status`);--> statement-breakpoint
CREATE TABLE `messages` (
	`pk` integer PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`group_id` text NOT NULL,
	`account_id` text,
	`seq` integer NOT NULL,
	`user_id` text,
	`platform_msg_id` text,
	`msg_idx` text,
	`ref_msg_idx` text,
	`ref_message_id` text,
	`ref_fallback_text` text,
	`direction` text NOT NULL,
	`trigger_kind` text,
	`is_at_bot` integer DEFAULT false NOT NULL,
	`member_event` text,
	`raw_content` text DEFAULT '' NOT NULL,
	`normalized_content` text DEFAULT '' NOT NULL,
	`mentioned_user_ids_json` text DEFAULT '[]' NOT NULL,
	`recalled_at` integer,
	`passive_reply_expires_at` integer,
	`passive_reply_remaining` integer DEFAULT 0 NOT NULL,
	`passive_reply_seq_used` integer DEFAULT 0 NOT NULL,
	`reply_mode` text,
	`turn_id` text,
	`inferred_to_json` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_messages_id` ON `messages` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_messages_group_seq` ON `messages` (`group_id`,`seq`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_messages_account_plat` ON `messages` (`account_id`,`platform_msg_id`);--> statement-breakpoint
CREATE INDEX `idx_messages_view_seq` ON `messages` (`group_id`,`account_id`,`seq`);--> statement-breakpoint
CREATE INDEX `idx_messages_view_msg_idx` ON `messages` (`group_id`,`account_id`,`msg_idx`);--> statement-breakpoint
CREATE INDEX `idx_messages_group_created` ON `messages` (`group_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `model_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`roles_json` text DEFAULT '{}' NOT NULL,
	`role_modes_json` text DEFAULT '{}' NOT NULL,
	`options_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `model_role_positions` (
	`model_group_id` text NOT NULL,
	`role` text NOT NULL,
	`step_json` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`model_group_id`, `role`),
	FOREIGN KEY (`model_group_id`) REFERENCES `model_groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `persona_skills` (
	`persona_id` text NOT NULL,
	`skill_id` text NOT NULL,
	PRIMARY KEY(`persona_id`, `skill_id`),
	FOREIGN KEY (`persona_id`) REFERENCES `personas`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`skill_id`) REFERENCES `skills`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `persona_sticker_packs` (
	`persona_id` text NOT NULL,
	`pack_id` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`persona_id`, `pack_id`),
	FOREIGN KEY (`persona_id`) REFERENCES `personas`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`pack_id`) REFERENCES `sticker_packs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `personas` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`aliases_json` text DEFAULT '[]' NOT NULL,
	`system_prompt` text DEFAULT '' NOT NULL,
	`background` text DEFAULT '' NOT NULL,
	`judgment_rules` text DEFAULT '' NOT NULL,
	`capabilities_json` text DEFAULT '{}' NOT NULL,
	`judgment_config_json` text DEFAULT '{}' NOT NULL,
	`memory_config_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `provider_models` (
	`id` text PRIMARY KEY NOT NULL,
	`provider_id` text NOT NULL,
	`model_id` text NOT NULL,
	`display_name` text NOT NULL,
	`category` text DEFAULT 'llm' NOT NULL,
	`vision_mode` text DEFAULT 'disabled' NOT NULL,
	`supports_thinking` integer DEFAULT false NOT NULL,
	`context_window` integer DEFAULT 128000 NOT NULL,
	`max_output_tokens` integer DEFAULT 8192 NOT NULL,
	`tool_termination_closure` integer DEFAULT false NOT NULL,
	`cache_ttl_sec` integer DEFAULT 300 NOT NULL,
	`compaction_policy_json` text DEFAULT '{}' NOT NULL,
	`pricing_json` text DEFAULT '{}' NOT NULL,
	`listed_pricing_json` text DEFAULT '{}' NOT NULL,
	`idle_compact_ratio` real DEFAULT 0.5 NOT NULL,
	`deprecated_at` integer,
	FOREIGN KEY (`provider_id`) REFERENCES `providers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_provider_model` ON `provider_models` (`provider_id`,`model_id`);--> statement-breakpoint
CREATE TABLE `providers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`base_url` text,
	`models_url` text,
	`extra_headers_json` text DEFAULT '{}' NOT NULL,
	`session_header` text,
	`secret_source` text DEFAULT 'none' NOT NULL,
	`env_var_name` text,
	`secret_enc` text DEFAULT '' NOT NULL,
	`secret_mask` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `qq_file_info_cache` (
	`account_id` text NOT NULL,
	`chat_type` text NOT NULL,
	`target_id` text NOT NULL,
	`content_id` text NOT NULL,
	`file_info` text NOT NULL,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `chat_type`, `target_id`, `content_id`),
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `raw_inbox_events` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`event_type` text NOT NULL,
	`payload_json` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`error` text,
	`received_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_inbox_status` ON `raw_inbox_events` (`status`,`received_at`);--> statement-breakpoint
CREATE TABLE `skills` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text NOT NULL,
	`repo` text NOT NULL,
	`path` text NOT NULL,
	`ref` text,
	`commit_sha` text NOT NULL,
	`files_json` text NOT NULL,
	`dir` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `skills_name_unique` ON `skills` (`name`);--> statement-breakpoint
CREATE TABLE `sticker_packs` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `stickers` (
	`id` text PRIMARY KEY NOT NULL,
	`pack_id` text NOT NULL,
	`content_id` text NOT NULL,
	`short_code` text NOT NULL,
	`description` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`pack_id`) REFERENCES `sticker_packs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`content_id`) REFERENCES `media_items`(`content_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_sticker_pack_code` ON `stickers` (`pack_id`,`short_code`);--> statement-breakpoint
CREATE INDEX `idx_stickers_content` ON `stickers` (`content_id`);--> statement-breakpoint
CREATE TABLE `system_prompt_versions` (
	`hash` text PRIMARY KEY NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `turn_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`entity_id` text,
	`group_id` text,
	`trigger_type` text NOT NULL,
	`outcome` text NOT NULL,
	`provider_id` text NOT NULL,
	`model_id` text NOT NULL,
	`system_prompt_hash` text NOT NULL,
	`session_file` text,
	`from_entry_id` text,
	`to_entry_id` text,
	`delivered_from_seq` integer,
	`delivered_to_seq` integer,
	`turn_entries_json` text NOT NULL,
	`turn_note` text DEFAULT '' NOT NULL,
	`steered_json` text DEFAULT '[]' NOT NULL,
	`sent_message_ids_json` text DEFAULT '[]' NOT NULL,
	`uncalled_send_anomaly` integer DEFAULT false NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`cached_input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`estimated_cost_usd` real DEFAULT 0 NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`error` text,
	`recalled_memory_ids_json` text DEFAULT '[]' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`system_prompt_hash`) REFERENCES `system_prompt_versions`(`hash`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_turn_snapshots_entity_created` ON `turn_snapshots` (`entity_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_turn_snapshots_group_created` ON `turn_snapshots` (`group_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_turn_snapshots_created` ON `turn_snapshots` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_turn_snapshots_from_entry` ON `turn_snapshots` (`entity_id`,`from_entry_id`);--> statement-breakpoint
CREATE TABLE `url_cache` (
	`cache_key` text PRIMARY KEY NOT NULL,
	`payload_json` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_url_cache_expires` ON `url_cache` (`expires_at`);--> statement-breakpoint
CREATE TABLE `usage_ledger` (
	`id` text PRIMARY KEY NOT NULL,
	`entity_id` text,
	`group_id` text,
	`role` text NOT NULL,
	`provider_id` text,
	`model_id` text NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`cached_input_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`estimated_cost_usd` real DEFAULT 0 NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`group_id`) REFERENCES `groups`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_usage_created` ON `usage_ledger` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_usage_entity` ON `usage_ledger` (`entity_id`);--> statement-breakpoint
CREATE INDEX `idx_usage_group` ON `usage_ledger` (`group_id`);--> statement-breakpoint
CREATE TABLE `user_mappings` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`account_id` text NOT NULL,
	`platform_user_id` text NOT NULL,
	`union_openid` text,
	`platform_username` text,
	`avatar_url` text,
	`is_bot_platform` integer DEFAULT false NOT NULL,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_user_mapping_acc_plat` ON `user_mappings` (`account_id`,`platform_user_id`);--> statement-breakpoint
CREATE INDEX `idx_user_mappings_union` ON `user_mappings` (`union_openid`);--> statement-breakpoint
CREATE INDEX `idx_user_mappings_user` ON `user_mappings` (`user_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`display_name` text DEFAULT '' NOT NULL,
	`is_operator` integer DEFAULT false NOT NULL,
	`salutation` text,
	`is_bot_manual` integer DEFAULT false NOT NULL,
	`bot_allow_at_reply` integer DEFAULT false NOT NULL,
	`bot_count_in_pace` integer DEFAULT false NOT NULL,
	`decision_odds_multiplier` real DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `wakeups` (
	`id` text PRIMARY KEY NOT NULL,
	`entity_id` text NOT NULL,
	`no` integer NOT NULL,
	`fire_at` integer NOT NULL,
	`prompt` text NOT NULL,
	`status` text NOT NULL,
	`status_reason` text,
	`created_by` text NOT NULL,
	`origin_non_operator` integer NOT NULL,
	`turn_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`entity_id`) REFERENCES `entities`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_wakeups_entity_no` ON `wakeups` (`entity_id`,`no`);--> statement-breakpoint
CREATE INDEX `idx_wakeups_due` ON `wakeups` (`status`,`fire_at`);--> statement-breakpoint
CREATE INDEX `idx_wakeups_entity_status` ON `wakeups` (`entity_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_wakeups_turn` ON `wakeups` (`turn_id`);
--> statement-breakpoint
-- drizzle-kit cannot express virtual tables or triggers, so everything below is written by hand.
-- Full-text index over messages.normalized_content (external content keyed on the pk rowid alias).
-- trigram needs 3+ characters per query term; shorter queries use LIKE instead.
CREATE VIRTUAL TABLE `messages_fts` USING fts5(`normalized_content`, content='messages', content_rowid='pk', tokenize='trigram');
--> statement-breakpoint
CREATE TRIGGER `trg_messages_fts_ai` AFTER INSERT ON `messages` BEGIN
  INSERT INTO `messages_fts` (rowid, `normalized_content`) VALUES (new.`pk`, new.`normalized_content`);
END;
--> statement-breakpoint
CREATE TRIGGER `trg_messages_fts_ad` AFTER DELETE ON `messages` BEGIN
  INSERT INTO `messages_fts` (`messages_fts`, rowid, `normalized_content`) VALUES ('delete', old.`pk`, old.`normalized_content`);
END;
--> statement-breakpoint
CREATE TRIGGER `trg_messages_fts_au` AFTER UPDATE OF `normalized_content` ON `messages` BEGIN
  INSERT INTO `messages_fts` (`messages_fts`, rowid, `normalized_content`) VALUES ('delete', old.`pk`, old.`normalized_content`);
  INSERT INTO `messages_fts` (rowid, `normalized_content`) VALUES (new.`pk`, new.`normalized_content`);
END;
