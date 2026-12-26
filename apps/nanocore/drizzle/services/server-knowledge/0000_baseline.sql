CREATE TABLE `idempotency_requests` (
	`request_key` text PRIMARY KEY NOT NULL,
	`command_name` text NOT NULL,
	`request_id` text NOT NULL,
	`scope_json` text NOT NULL,
	`input_hash` text NOT NULL,
	`response_kind` text NOT NULL,
	`response_id` text NOT NULL,
	`response_json` text,
	`created_at` text NOT NULL,
	`expires_at` text,
	`acknowledged_at` text,
	`receipt_seq` integer,
	`schema_version` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `receipt_prune_horizon` (
	`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1),
	`pruned_through_seq` integer DEFAULT 0 NOT NULL,
	`pruned_through_ms` integer DEFAULT 0 NOT NULL,
	`prune_generation` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `audit_events` (
	`audit_event_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text,
	`protocol_version` text,
	`thread_id` text,
	`turn_id` text,
	`item_id` text,
	`capability_call_id` text,
	`request_id` text,
	`agent_id` text,
	`launch_id` text,
	`category` text NOT NULL,
	`action` text NOT NULL,
	`resource` text,
	`outcome` text NOT NULL,
	`severity` text NOT NULL,
	`summary` text NOT NULL,
	`error_code` text,
	`created_at` text NOT NULL,
	`occurred_at` text NOT NULL,
	`permission_decision_id` text,
	`vault_grant_id` text,
	`actor_json` text,
	`delegated_by_json` text CHECK (`delegated_by_json` IS NULL OR (json_valid(`delegated_by_json`) AND json_type(`delegated_by_json`) = 'array' AND json_array_length(`delegated_by_json`) BETWEEN 1 AND 8)),
	`subject_json` text,
	`resource_revision` integer,
	`notebook_admission_json` text,
	`schema_version` integer NOT NULL,
	`policy_invocation_json` text,
	`policy_write_outcome_json` text,
	`authentication_json` text,
	CHECK (`workspace_id` IS NULL),
	CHECK (`resource_revision` IS NULL OR (typeof(`resource_revision`) = 'integer' AND `resource_revision` > 0))
);
--> statement-breakpoint
CREATE INDEX `audit_events_request_idx` ON `audit_events` (`request_id`);
--> statement-breakpoint
CREATE INDEX `audit_events_notebook_admit_candidate_idx` ON `audit_events` (`workspace_id`,json_extract(`notebook_admission_json`, '$.candidateRevision')) WHERE `action` = 'knowledge.notebook.admit';
--> statement-breakpoint
CREATE INDEX `audit_events_created_idx` ON `audit_events` (`created_at`, `audit_event_id`);
--> statement-breakpoint
CREATE TABLE `notebook_heads` (
	`knowledge_base_id` text PRIMARY KEY NOT NULL,
	`notebook_commit` text NOT NULL CHECK (length(`notebook_commit`) = 64 AND `notebook_commit` NOT GLOB '*[^0-9a-f]*'),
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1)
);
--> statement-breakpoint
CREATE TABLE `notebook_proposals` (
	`proposal_id` text NOT NULL,
	`version_number` integer NOT NULL CHECK (`version_number` >= 1),
	`knowledge_base_id` text NOT NULL REFERENCES `notebook_heads` (`knowledge_base_id`),
	`actor_json` text NOT NULL CHECK (json_valid(`actor_json`) AND json_type(`actor_json`) = 'object'),
	`request_id` text NOT NULL,
	`base_revision` text NOT NULL CHECK (length(`base_revision`) = 64 AND `base_revision` NOT GLOB '*[^0-9a-f]*'),
	`proposed_revision` text NOT NULL CHECK (length(`proposed_revision`) = 64 AND `proposed_revision` NOT GLOB '*[^0-9a-f]*'),
	`kind` text NOT NULL CHECK (`kind` = 'edit'),
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	`created_at` text NOT NULL,
	PRIMARY KEY (`proposal_id`, `version_number`),
	UNIQUE (`proposal_id`, `proposed_revision`),
	UNIQUE (`proposal_id`, `request_id`)
);
--> statement-breakpoint
CREATE INDEX `notebook_proposals_kb_created_idx` ON `notebook_proposals` (`knowledge_base_id`, `created_at`, `proposal_id`, `version_number`);
--> statement-breakpoint
CREATE TRIGGER `notebook_proposals_no_update` BEFORE UPDATE ON `notebook_proposals` BEGIN
  SELECT RAISE(ABORT, 'notebook_proposals rows are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `notebook_proposals_no_delete` BEFORE DELETE ON `notebook_proposals` BEGIN
  SELECT RAISE(ABORT, 'notebook_proposals rows cannot be deleted');
END;
--> statement-breakpoint
CREATE TRIGGER `notebook_proposals_before_insert` BEFORE INSERT ON `notebook_proposals` BEGIN
  SELECT RAISE(ABORT, 'notebook_proposals version requires prior version in same knowledge base')
  WHERE NEW.`version_number` > 1 AND NOT EXISTS (
    SELECT 1 FROM `notebook_proposals`
    WHERE `proposal_id` = NEW.`proposal_id`
      AND `version_number` = NEW.`version_number` - 1
      AND `knowledge_base_id` = NEW.`knowledge_base_id`
  );
  SELECT RAISE(ABORT, 'notebook_proposals cannot add version after terminal decision')
  WHERE EXISTS (
    SELECT 1 FROM `notebook_decisions`
    WHERE `proposal_id` = NEW.`proposal_id`
      AND `decision` IN ('accepted', 'rejected')
  );
END;
--> statement-breakpoint
CREATE TABLE `notebook_decisions` (
	`decision_id` text PRIMARY KEY NOT NULL,
	`proposal_id` text NOT NULL,
	`version_number` integer NOT NULL,
	`actor_id` text NOT NULL CHECK (`actor_id` GLOB 'usr_?*'),
	`request_id` text NOT NULL,
	`decision` text NOT NULL CHECK (`decision` IN ('accepted', 'rejected', 'deferred', 'reversed')),
	`published_revision` text CHECK ((`decision` IN ('accepted', 'reversed') AND length(`published_revision`) = 64 AND `published_revision` NOT GLOB '*[^0-9a-f]*') OR (`decision` IN ('rejected', 'deferred') AND `published_revision` IS NULL)),
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	`decided_at` text NOT NULL,
	FOREIGN KEY (`proposal_id`, `version_number`) REFERENCES `notebook_proposals` (`proposal_id`, `version_number`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notebook_decisions_terminal_idx` ON `notebook_decisions` (`proposal_id`) WHERE `decision` IN ('accepted', 'rejected');
--> statement-breakpoint
CREATE UNIQUE INDEX `notebook_decisions_reversed_idx` ON `notebook_decisions` (`proposal_id`) WHERE `decision` = 'reversed';
--> statement-breakpoint
CREATE INDEX `notebook_decisions_proposal_idx` ON `notebook_decisions` (`proposal_id`, `version_number`, `decided_at`, `decision_id`);
--> statement-breakpoint
CREATE TRIGGER `notebook_decisions_before_insert` BEFORE INSERT ON `notebook_decisions` BEGIN
  SELECT RAISE(ABORT, 'notebook_decisions must name the newest proposal version')
  WHERE NEW.`decision` IN ('accepted', 'rejected', 'deferred')
    AND NEW.`version_number` <> (SELECT MAX(`version_number`) FROM `notebook_proposals` WHERE `proposal_id` = NEW.`proposal_id`);
  SELECT RAISE(ABORT, 'notebook_decisions proposal already has terminal decision')
  WHERE NEW.`decision` IN ('accepted', 'rejected', 'deferred')
    AND EXISTS (
      SELECT 1 FROM `notebook_decisions`
      WHERE `proposal_id` = NEW.`proposal_id`
        AND `decision` IN ('accepted', 'rejected')
    );
  SELECT RAISE(ABORT, 'notebook_decisions reversal requires accepted decision for same version')
  WHERE NEW.`decision` = 'reversed'
    AND NOT EXISTS (
      SELECT 1 FROM `notebook_decisions`
      WHERE `proposal_id` = NEW.`proposal_id`
        AND `version_number` = NEW.`version_number`
        AND `decision` = 'accepted'
    );
END;
--> statement-breakpoint
CREATE TRIGGER `notebook_decisions_no_update` BEFORE UPDATE ON `notebook_decisions` BEGIN
  SELECT RAISE(ABORT, 'notebook_decisions rows are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `notebook_decisions_no_delete` BEFORE DELETE ON `notebook_decisions` BEGIN
  SELECT RAISE(ABORT, 'notebook_decisions rows cannot be deleted');
END;
--> statement-breakpoint
CREATE TABLE `notebook_suppressions` (
	`suppression_id` text PRIMARY KEY NOT NULL,
	`knowledge_base_id` text NOT NULL,
	`page_id` text NOT NULL,
	`kind` text NOT NULL CHECK (`kind` = 'mask'),
	`last_revision` text NOT NULL CHECK (length(`last_revision`) = 64 AND `last_revision` NOT GLOB '*[^0-9a-f]*'),
	`page_digest` text NOT NULL CHECK (length(`page_digest`) = 71 AND `page_digest` GLOB 'sha256:*' AND substr(`page_digest`, 8) NOT GLOB '*[^0-9a-f]*'),
	`source_references_json` text NOT NULL CHECK (json_valid(`source_references_json`) AND json_type(`source_references_json`) = 'array'),
	`actor_id` text NOT NULL CHECK (`actor_id` GLOB 'usr_?*'),
	`request_id` text NOT NULL,
	`reason` text NOT NULL CHECK (length(trim(`reason`)) > 0 AND length(`reason`) <= 2048),
	`created_at` text NOT NULL,
	`lifted_at` text,
	`lifted_by` text CHECK (`lifted_by` IS NULL OR `lifted_by` GLOB 'usr_?*'),
	`lifted_request_id` text,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	CHECK ((`lifted_at` IS NULL AND `lifted_by` IS NULL AND `lifted_request_id` IS NULL) OR (`lifted_at` IS NOT NULL AND `lifted_by` IS NOT NULL AND `lifted_request_id` IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notebook_suppressions_active_idx` ON `notebook_suppressions` (`knowledge_base_id`, `page_id`) WHERE `lifted_at` IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `notebook_suppressions_request_idx` ON `notebook_suppressions` (`actor_id`, `request_id`, `page_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `notebook_suppressions_lifted_request_idx` ON `notebook_suppressions` (`lifted_by`, `lifted_request_id`, `page_id`) WHERE `lifted_request_id` IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER `notebook_suppressions_lift_only` BEFORE UPDATE ON `notebook_suppressions` BEGIN
  SELECT RAISE(ABORT, 'notebook_suppressions rows may only be lifted once')
  WHERE OLD.`lifted_at` IS NOT NULL
    OR NEW.`lifted_at` IS NULL
    OR NEW.`suppression_id` <> OLD.`suppression_id`
    OR NEW.`knowledge_base_id` <> OLD.`knowledge_base_id`
    OR NEW.`page_id` <> OLD.`page_id`
    OR NEW.`kind` <> OLD.`kind`
    OR NEW.`last_revision` <> OLD.`last_revision`
    OR NEW.`page_digest` <> OLD.`page_digest`
    OR NEW.`source_references_json` <> OLD.`source_references_json`
    OR NEW.`actor_id` <> OLD.`actor_id`
    OR NEW.`request_id` <> OLD.`request_id`
    OR NEW.`reason` <> OLD.`reason`
    OR NEW.`created_at` <> OLD.`created_at`
    OR NEW.`schema_version` <> OLD.`schema_version`;
END;
--> statement-breakpoint
CREATE TRIGGER `notebook_suppressions_no_delete` BEFORE DELETE ON `notebook_suppressions` BEGIN
  SELECT RAISE(ABORT, 'notebook_suppressions rows cannot be deleted');
END;
