-- Keep incoming references enabled. Recreate the parent under the original name before the native journal transaction commits.
PRAGMA defer_foreign_keys = ON;
--> statement-breakpoint
CREATE TEMP TABLE saved_policy_revisions AS SELECT * FROM policy_revisions;
--> statement-breakpoint
DROP TRIGGER policy_heads_initial_insert_check;
--> statement-breakpoint
DROP TRIGGER policy_heads_advance_check;
--> statement-breakpoint
DROP TABLE policy_revisions;
--> statement-breakpoint
CREATE TABLE `policy_revisions` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'server'),
  `scope_id` text NOT NULL CHECK (`scope_id` = 'server'),
  `revision_id` text NOT NULL CHECK (
    length(`revision_id`) = 71 AND `revision_id` GLOB 'sha256:*' AND substr(`revision_id`, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  `predecessor_revision_id` text,
  `origin` text NOT NULL CHECK (`origin` IN ('shipped-defaults', 'admitted-import', 'publication', 'restore-authority-narrowing')),
  `content_digest` text NOT NULL CHECK (
    length(`content_digest`) = 71 AND `content_digest` GLOB 'sha256:*' AND substr(`content_digest`, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  `document_schema_version` integer NOT NULL CHECK (`document_schema_version` = 1),
  `required_format_version` integer NOT NULL CHECK (`required_format_version` = 1),
  `has_groups_field` integer NOT NULL CHECK (`has_groups_field` IN (0, 1)),
  `source_identity` text,
  `source_format` text CHECK (
    `source_format` IS NULL OR `source_format` IN ('shipped-template-v1', 'legacy-server-jsonc-v1')
  ),
  `source_digest` text CHECK (
    `source_digest` IS NULL OR (
      length(`source_digest`) = 71 AND `source_digest` GLOB 'sha256:*' AND substr(`source_digest`, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  `source_reason` text,
  `source_actor_kind` text CHECK (
    `source_actor_kind` IS NULL OR `source_actor_kind` IN ('user', 'agent', 'integration', 'system', 'automation')
  ),
  `source_actor_id` text,
  `source_decision_id` text,
  `proposer_kind` text CHECK (`proposer_kind` IS NULL OR `proposer_kind` IN ('human', 'agent')),
  `proposer_id` text,
  `rationale` text,
  `decision_id` text REFERENCES `permission_decisions`(`decision_id`),
  `deciding_actor_kind` text CHECK (
    `deciding_actor_kind` IS NULL OR `deciding_actor_kind` IN ('user', 'agent', 'integration', 'system', 'automation')
  ),
  `deciding_actor_id` text,
  `deciding_actor_responsible_user_id` text,
  `audit_event_id` text NOT NULL REFERENCES `audit_events`(`audit_event_id`),
  `published_at` text NOT NULL,
  `request_key` text,
  `original_input_hash` text,
  `target_generation_digest` text CHECK (
    `target_generation_digest` IS NULL OR (
      length(`target_generation_digest`) = 71 AND `target_generation_digest` GLOB 'sha256:*' AND substr(`target_generation_digest`, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  `candidate_artifact_id` text,
  `candidate_artifact_version` integer CHECK (`candidate_artifact_version` IS NULL OR `candidate_artifact_version` > 0),
  `candidate_content_digest` text CHECK (
    `candidate_content_digest` IS NULL OR (
      length(`candidate_content_digest`) = 71 AND `candidate_content_digest` GLOB 'sha256:*' AND substr(`candidate_content_digest`, 8) NOT GLOB '*[^0-9a-f]*'
    )
  ),
  `approval_request_id` text,
  `rollback_source_revision_id` text,
  `extensions_json` text CHECK (
    `extensions_json` IS NULL OR (json_valid(`extensions_json`) AND json_type(`extensions_json`) = 'object')
  ),
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `predecessor_revision_id`)
    REFERENCES `policy_revisions`(`scope_kind`, `scope_id`, `revision_id`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `rollback_source_revision_id`)
    REFERENCES `policy_revisions`(`scope_kind`, `scope_id`, `revision_id`),
  CHECK ((`source_actor_kind` IS NULL) = (`source_actor_id` IS NULL)),
  CHECK (
    (`candidate_artifact_id` IS NULL AND `candidate_artifact_version` IS NULL AND `candidate_content_digest` IS NULL)
    OR (`candidate_artifact_id` IS NOT NULL AND `candidate_artifact_version` IS NOT NULL AND `candidate_content_digest` IS NOT NULL)
  ),
  CHECK (
    (
      `origin` IN ('shipped-defaults', 'admitted-import')
      AND `predecessor_revision_id` IS NULL
      AND `source_identity` IS NOT NULL AND length(`source_identity`) > 0
      AND `source_format` IS NOT NULL
      AND `source_digest` IS NOT NULL
      AND (`origin` <> 'shipped-defaults' OR (`source_reason` IS NOT NULL AND length(`source_reason`) > 0))
      AND `proposer_kind` IS NULL AND `proposer_id` IS NULL AND `rationale` IS NULL
      AND `decision_id` IS NULL AND `deciding_actor_kind` IS NULL AND `deciding_actor_id` IS NULL
      AND `deciding_actor_responsible_user_id` IS NULL
      AND `request_key` IS NULL AND `original_input_hash` IS NULL AND `target_generation_digest` IS NULL
      AND `candidate_artifact_id` IS NULL AND `approval_request_id` IS NULL AND `rollback_source_revision_id` IS NULL
    )
    OR (
      `origin` = 'publication'
      AND `predecessor_revision_id` IS NOT NULL
      AND `source_identity` IS NULL AND `source_format` IS NULL AND `source_digest` IS NULL
      AND `source_reason` IS NULL AND `source_actor_kind` IS NULL AND `source_actor_id` IS NULL
      AND `source_decision_id` IS NULL
      AND `proposer_kind` IS NOT NULL AND `proposer_id` IS NOT NULL AND length(`proposer_id`) > 0
      AND `rationale` IS NOT NULL AND length(`rationale`) > 0
      AND `decision_id` IS NOT NULL
      AND `deciding_actor_kind` IS NOT NULL AND `deciding_actor_id` IS NOT NULL AND length(`deciding_actor_id`) > 0
      AND `request_key` IS NOT NULL AND length(`request_key`) > 0
      AND `original_input_hash` IS NOT NULL AND length(`original_input_hash`) > 0
      AND `target_generation_digest` IS NOT NULL
    )
    OR (
      `origin` = 'restore-authority-narrowing'
      AND `predecessor_revision_id` IS NOT NULL
      AND `source_identity` IS NULL AND `source_format` IS NULL AND `source_digest` IS NULL
      AND `source_reason` IS NULL AND `source_actor_kind` IS NULL AND `source_actor_id` IS NULL
      AND `source_decision_id` IS NULL
      AND `proposer_kind` IS NULL AND `proposer_id` IS NULL AND `rationale` IS NULL
      AND `decision_id` IS NULL
      AND `deciding_actor_kind` IS 'system' AND `deciding_actor_id` IS 'openkit-restore'
      AND `request_key` IS NOT NULL AND length(`request_key`) > 0
      AND `original_input_hash` IS NOT NULL AND length(`original_input_hash`) = 71
      AND `original_input_hash` GLOB 'sha256:*' AND substr(`original_input_hash`, 8) NOT GLOB '*[^0-9a-f]*'
      AND `target_generation_digest` IS NOT NULL
      AND `candidate_artifact_id` IS NULL AND `approval_request_id` IS NULL AND `rollback_source_revision_id` IS NULL
    )
  )
);
--> statement-breakpoint
INSERT INTO policy_revisions SELECT * FROM saved_policy_revisions;
--> statement-breakpoint
DROP TABLE saved_policy_revisions;
--> statement-breakpoint
CREATE UNIQUE INDEX `policy_revisions_unique_initial_idx`
  ON `policy_revisions`(`scope_kind`, `scope_id`)
  WHERE `predecessor_revision_id` IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `policy_revisions_request_key_idx`
  ON `policy_revisions`(`scope_kind`, `scope_id`, `request_key`)
  WHERE `request_key` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `policy_revisions_decision_idx`
  ON `policy_revisions`(`scope_kind`, `scope_id`, `decision_id`)
  WHERE `decision_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `policy_revisions_history_idx`
  ON `policy_revisions`(`scope_kind`, `scope_id`, `published_at`, `revision_id`);
--> statement-breakpoint
CREATE TRIGGER `policy_heads_initial_insert_check` BEFORE INSERT ON `policy_heads`
WHEN NOT EXISTS (
  SELECT 1 FROM `policy_revisions`
  WHERE `scope_kind` = NEW.`scope_kind`
    AND `scope_id` = NEW.`scope_id`
    AND `revision_id` = NEW.`revision_id`
    AND `predecessor_revision_id` IS NULL
)
BEGIN SELECT RAISE(ABORT, 'policy_heads must initialize at a scope initial revision.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_heads_advance_check` BEFORE UPDATE ON `policy_heads`
WHEN NEW.`scope_kind` IS NOT OLD.`scope_kind`
  OR NEW.`scope_id` IS NOT OLD.`scope_id`
  OR NOT EXISTS (
    SELECT 1 FROM `policy_revisions`
    WHERE `scope_kind` = NEW.`scope_kind`
      AND `scope_id` = NEW.`scope_id`
      AND `revision_id` = NEW.`revision_id`
      AND `predecessor_revision_id` = OLD.`revision_id`
  )
BEGIN SELECT RAISE(ABORT, 'policy_heads may only advance to a revision whose predecessor is the current head.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revisions_no_update` BEFORE UPDATE ON `policy_revisions`
BEGIN SELECT RAISE(ABORT, 'policy_revisions rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revisions_no_delete` BEFORE DELETE ON `policy_revisions`
BEGIN SELECT RAISE(ABORT, 'policy_revisions rows are immutable.'); END;
--> statement-breakpoint
CREATE TEMP TABLE policy_restore_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
--> statement-breakpoint
INSERT INTO policy_restore_fk_check SELECT count(*) FROM pragma_foreign_key_check;
--> statement-breakpoint
DROP TABLE policy_restore_fk_check;
