-- S3 §4.2: Remove duplicate app_metadata.schema_json and definition-derived title/purpose;
-- replace actor and definition_source JSON with closed typed columns and root schema_version.
DROP TABLE `app_metadata`;
--> statement-breakpoint
CREATE TABLE `app_metadata` (
  `app_id` text PRIMARY KEY NOT NULL,
  `workspace_id` text NOT NULL,
  `schema_version` integer NOT NULL DEFAULT 1 CHECK (`schema_version` = 1),
  `app_revision` integer NOT NULL CHECK (typeof(`app_revision`) = 'integer' AND `app_revision` > 0),
  `schema_revision` integer NOT NULL CHECK (typeof(`schema_revision`) = 'integer' AND `schema_revision` > 0),
  `schema_digest` text NOT NULL,
  `lifecycle` text NOT NULL CHECK (`lifecycle` IN ('active', 'retired')),
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  `creator_kind` text NOT NULL CHECK (`creator_kind` IN ('user', 'agent', 'automation', 'integration', 'system')),
  `creator_id` text NOT NULL,
  `creator_responsible_user_id` text,
  `last_mutator_kind` text NOT NULL CHECK (`last_mutator_kind` IN ('user', 'agent', 'automation', 'integration', 'system')),
  `last_mutator_id` text NOT NULL,
  `last_mutator_responsible_user_id` text,
  `create_request_id` text NOT NULL,
  `last_request_id` text NOT NULL,
  `kernel_format_version` integer NOT NULL DEFAULT 1 CHECK (`kernel_format_version` = 1),
  `definition_source_entry_id` text,
  `definition_source_digest` text,
  `extensions_json` text,
  CHECK ((`creator_kind` = 'user' AND `creator_responsible_user_id` IS NULL) OR `creator_kind` <> 'user'),
  CHECK ((`last_mutator_kind` = 'user' AND `last_mutator_responsible_user_id` IS NULL) OR `last_mutator_kind` <> 'user'),
  CHECK ((`definition_source_entry_id` IS NULL) = (`definition_source_digest` IS NULL))
);
--> statement-breakpoint
CREATE TRIGGER `app_metadata_single_owner_insert` BEFORE INSERT ON `app_metadata`
WHEN EXISTS (SELECT 1 FROM `app_metadata` WHERE `app_id` IS NOT NEW.`app_id` OR `workspace_id` IS NOT NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Light App app_metadata allows only one (app_id, workspace_id) owner per database.'); END;
--> statement-breakpoint
CREATE TRIGGER `app_metadata_owner_immutable` BEFORE UPDATE OF `app_id`, `workspace_id` ON `app_metadata`
WHEN NEW.`app_id` IS NOT OLD.`app_id` OR NEW.`workspace_id` IS NOT OLD.`workspace_id`
BEGIN SELECT RAISE(ABORT, 'Light App app_metadata app_id and workspace_id are immutable.'); END;
--> statement-breakpoint
ALTER TABLE `idempotency_requests` ADD COLUMN `schema_version` integer NOT NULL DEFAULT 1 CHECK (`schema_version` = 1);
--> statement-breakpoint
CREATE INDEX `idx_idempotency_requests_due` ON `idempotency_requests` (`expires_at`, `request_key`) WHERE `expires_at` IS NOT NULL;
