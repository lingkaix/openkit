-- S3 §4.2 & DA-1: One-way lossless conversion of `app_metadata` removing duplicate `schema_json`
-- and definition-derived `title`/`purpose`, replacing actor and definition_source JSON with closed
-- typed columns and root `schema_version`, and refusing damaged or unconverted populated databases
-- before modifying them.
CREATE TABLE `app_metadata_s3_new` (
  `app_id` text PRIMARY KEY NOT NULL CHECK (length(`app_id`) > 0),
  `workspace_id` text NOT NULL CHECK (length(`workspace_id`) > 0),
  `schema_version` integer NOT NULL DEFAULT 1 CHECK (`schema_version` = 1),
  `app_revision` integer NOT NULL CHECK (typeof(`app_revision`) = 'integer' AND `app_revision` > 0),
  `schema_revision` integer NOT NULL CHECK (typeof(`schema_revision`) = 'integer' AND `schema_revision` > 0),
  `schema_digest` text NOT NULL CHECK (length(`schema_digest`) = 71 AND substr(`schema_digest`, 1, 7) = 'sha256:'),
  `lifecycle` text NOT NULL CHECK (`lifecycle` IN ('active', 'retired')),
  `created_at` text NOT NULL CHECK (length(`created_at`) > 0),
  `updated_at` text NOT NULL CHECK (length(`updated_at`) > 0),
  `creator_kind` text NOT NULL CHECK (`creator_kind` IN ('user', 'agent', 'automation', 'integration', 'system')),
  `creator_id` text NOT NULL CHECK (length(`creator_id`) > 0),
  `creator_responsible_user_id` text CHECK (`creator_responsible_user_id` IS NULL OR length(`creator_responsible_user_id`) > 0),
  `last_mutator_kind` text NOT NULL CHECK (`last_mutator_kind` IN ('user', 'agent', 'automation', 'integration', 'system')),
  `last_mutator_id` text NOT NULL CHECK (length(`last_mutator_id`) > 0),
  `last_mutator_responsible_user_id` text CHECK (`last_mutator_responsible_user_id` IS NULL OR length(`last_mutator_responsible_user_id`) > 0),
  `create_request_id` text NOT NULL CHECK (length(`create_request_id`) > 0),
  `last_request_id` text NOT NULL CHECK (length(`last_request_id`) > 0),
  `kernel_format_version` integer NOT NULL DEFAULT 1 CHECK (`kernel_format_version` = 1),
  `definition_source_entry_id` text CHECK (`definition_source_entry_id` IS NULL OR length(`definition_source_entry_id`) > 0),
  `definition_source_digest` text CHECK (`definition_source_digest` IS NULL OR (length(`definition_source_digest`) = 71 AND substr(`definition_source_digest`, 1, 7) = 'sha256:')),
  `extensions_json` text,
  CHECK ((`creator_kind` = 'user' AND `creator_responsible_user_id` IS NULL) OR `creator_kind` <> 'user'),
  CHECK ((`last_mutator_kind` = 'user' AND `last_mutator_responsible_user_id` IS NULL) OR `last_mutator_kind` <> 'user'),
  CHECK ((`definition_source_entry_id` IS NULL) = (`definition_source_digest` IS NULL))
);
--> statement-breakpoint
INSERT INTO `app_metadata_s3_new` (
  `app_id`,
  `workspace_id`,
  `schema_version`,
  `app_revision`,
  `schema_revision`,
  `schema_digest`,
  `lifecycle`,
  `created_at`,
  `updated_at`,
  `creator_kind`,
  `creator_id`,
  `creator_responsible_user_id`,
  `last_mutator_kind`,
  `last_mutator_id`,
  `last_mutator_responsible_user_id`,
  `create_request_id`,
  `last_request_id`,
  `kernel_format_version`,
  `definition_source_entry_id`,
  `definition_source_digest`,
  `extensions_json`
)
SELECT
  `app_id`,
  `workspace_id`,
  1,
  `app_revision`,
  `schema_revision`,
  `schema_digest`,
  `lifecycle`,
  `created_at`,
  `updated_at`,
  CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name LIKE 'c\_%' ESCAPE '\'
        AND (sql LIKE '%creator_json%' OR sql LIKE '%last_mutator_json%')
    )
    AND json_valid(`schema_json`) AND json_type(`schema_json`) = 'object'
    AND json_valid(`creator_json`) AND json_type(`creator_json`) = 'object'
    AND json_type(`creator_json`, '$.kind') = 'text'
    AND json_type(`creator_json`, '$.id') = 'text'
    AND length(json_extract(`creator_json`, '$.id')) > 0
    AND (
      json_type(`creator_json`, '$.responsibleUserId') IS NULL
      OR json_type(`creator_json`, '$.responsibleUserId') = 'null'
      OR (
        json_type(`creator_json`, '$.responsibleUserId') = 'text'
        AND length(json_extract(`creator_json`, '$.responsibleUserId')) > 0
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(`creator_json`)
      WHERE key NOT IN ('kind', 'id', 'responsibleUserId')
    )
    AND (
      `definition_source_json` IS NULL
      OR (
        json_valid(`definition_source_json`) AND json_type(`definition_source_json`) = 'object'
        AND json_type(`definition_source_json`, '$.entryId') = 'text'
        AND length(json_extract(`definition_source_json`, '$.entryId')) > 0
        AND json_type(`definition_source_json`, '$.digest') = 'text'
        AND length(json_extract(`definition_source_json`, '$.digest')) = 71
        AND substr(json_extract(`definition_source_json`, '$.digest'), 1, 7) = 'sha256:'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(`definition_source_json`)
          WHERE key NOT IN ('entryId', 'digest')
        )
      )
    )
      THEN json_extract(`creator_json`, '$.kind')
    ELSE NULL
  END,
  CASE
    WHEN json_valid(`creator_json`) AND json_type(`creator_json`) = 'object'
      AND json_type(`creator_json`, '$.id') = 'text'
      THEN json_extract(`creator_json`, '$.id')
    ELSE NULL
  END,
  CASE
    WHEN json_valid(`creator_json`) AND json_type(`creator_json`) = 'object'
      AND json_type(`creator_json`, '$.responsibleUserId') = 'text'
      THEN json_extract(`creator_json`, '$.responsibleUserId')
    ELSE NULL
  END,
  CASE
    WHEN json_valid(`last_mutator_json`) AND json_type(`last_mutator_json`) = 'object'
    AND json_type(`last_mutator_json`, '$.kind') = 'text'
    AND json_type(`last_mutator_json`, '$.id') = 'text'
    AND length(json_extract(`last_mutator_json`, '$.id')) > 0
    AND (
      json_type(`last_mutator_json`, '$.responsibleUserId') IS NULL
      OR json_type(`last_mutator_json`, '$.responsibleUserId') = 'null'
      OR (
        json_type(`last_mutator_json`, '$.responsibleUserId') = 'text'
        AND length(json_extract(`last_mutator_json`, '$.responsibleUserId')) > 0
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(`last_mutator_json`)
      WHERE key NOT IN ('kind', 'id', 'responsibleUserId')
    )
      THEN json_extract(`last_mutator_json`, '$.kind')
    ELSE NULL
  END,
  CASE
    WHEN json_valid(`last_mutator_json`) AND json_type(`last_mutator_json`) = 'object'
      AND json_type(`last_mutator_json`, '$.id') = 'text'
      THEN json_extract(`last_mutator_json`, '$.id')
    ELSE NULL
  END,
  CASE
    WHEN json_valid(`last_mutator_json`) AND json_type(`last_mutator_json`) = 'object'
      AND json_type(`last_mutator_json`, '$.responsibleUserId') = 'text'
      THEN json_extract(`last_mutator_json`, '$.responsibleUserId')
    ELSE NULL
  END,
  `create_request_id`,
  `last_request_id`,
  `kernel_format_version`,
  CASE
    WHEN `definition_source_json` IS NULL THEN NULL
    ELSE json_extract(`definition_source_json`, '$.entryId')
  END,
  CASE
    WHEN `definition_source_json` IS NULL THEN NULL
    ELSE json_extract(`definition_source_json`, '$.digest')
  END,
  NULL
FROM `app_metadata`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `audit_events_app_owner_insert`;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `audit_events_app_owner_update`;
--> statement-breakpoint
DROP TABLE `app_metadata`;
--> statement-breakpoint
ALTER TABLE `app_metadata_s3_new` RENAME TO `app_metadata`;
--> statement-breakpoint
CREATE TRIGGER `app_metadata_single_owner_insert` BEFORE INSERT ON `app_metadata`
WHEN EXISTS (SELECT 1 FROM `app_metadata` WHERE `app_id` IS NOT NEW.`app_id` OR `workspace_id` IS NOT NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Light App app_metadata allows only one (app_id, workspace_id) owner per database.'); END;
--> statement-breakpoint
CREATE TRIGGER `app_metadata_owner_immutable` BEFORE UPDATE OF `app_id`, `workspace_id` ON `app_metadata`
WHEN NEW.`app_id` IS NOT OLD.`app_id` OR NEW.`workspace_id` IS NOT OLD.`workspace_id`
BEGIN SELECT RAISE(ABORT, 'Light App app_metadata app_id and workspace_id are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_app_owner_insert` BEFORE INSERT ON `audit_events`
WHEN NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `app_metadata` WHERE `workspace_id` = NEW.`workspace_id`)
  OR NEW.`notebook_admission_json` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'App audit_events must belong to the owning Workspace and carry no notebook admission.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_app_owner_update` BEFORE UPDATE OF `workspace_id`, `notebook_admission_json` ON `audit_events`
WHEN NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `app_metadata` WHERE `workspace_id` = NEW.`workspace_id`)
  OR NEW.`notebook_admission_json` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'App audit_events must belong to the owning Workspace and carry no notebook admission.'); END;
--> statement-breakpoint
ALTER TABLE `idempotency_requests` ADD COLUMN `schema_version` integer NOT NULL DEFAULT 1 CHECK (`schema_version` = 1);
--> statement-breakpoint
CREATE INDEX `idx_idempotency_requests_due` ON `idempotency_requests` (`expires_at`, `request_key`) WHERE `expires_at` IS NOT NULL;
