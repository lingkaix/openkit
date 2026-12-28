CREATE TABLE `turn_feedback` (
  `turn_id` text NOT NULL REFERENCES `control_turns`(`id`),
  `ordinal` integer NOT NULL CHECK (typeof(`ordinal`) = 'integer' AND `ordinal` >= 0),
  `schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
  `request_id` text,
  `actor_kind` text NOT NULL CHECK (`actor_kind` IN ('user', 'agent', 'automation', 'integration', 'system')),
  `actor_id` text NOT NULL CHECK (length(`actor_id`) > 0),
  `responsible_user_id` text,
  `submitted_at` text NOT NULL CHECK (length(`submitted_at`) > 0),
  `rating` text CHECK (`rating` IS NULL OR `rating` IN ('good', 'bad')),
  `note` text,
  `extensions_json` text,
  PRIMARY KEY (`turn_id`, `ordinal`),
  CHECK ((`actor_kind` = 'user' AND `responsible_user_id` IS NULL) OR `actor_kind` <> 'user')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_turn_feedback_turn_request` ON `turn_feedback` (`turn_id`, `request_id`) WHERE `request_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `idx_turn_feedback_turn_ordinal` ON `turn_feedback` (`turn_id`, `ordinal`);
--> statement-breakpoint
ALTER TABLE `permission_decisions` ADD COLUMN `consumption_count` integer DEFAULT 0 NOT NULL CHECK (`consumption_count` >= 0);
--> statement-breakpoint
CREATE TABLE `work_policy_statements` (
  `grant_id` text PRIMARY KEY NOT NULL,
  `schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
  `statement_id` text NOT NULL,
  `statement_digest` text NOT NULL,
  `anchor_kind` text NOT NULL CHECK (`anchor_kind` IN ('goal', 'task', 'thread', 'light_app_action', 'turn')),
  `anchor_id` text NOT NULL,
  `parent_grant_id` text REFERENCES `work_policy_statements`(`grant_id`),
  `author_kind` text NOT NULL CHECK (`author_kind` IN ('user', 'agent', 'automation', 'integration', 'system')),
  `author_id` text NOT NULL,
  `responsible_user_id` text NOT NULL,
  `effect` text NOT NULL CHECK (`effect` IN ('allow', 'prohibit', 'require_approval')),
  `not_after_ms` integer CHECK (`not_after_ms` IS NULL OR (typeof(`not_after_ms`) = 'integer' AND `not_after_ms` > 0)),
  `max_uses` integer CHECK (`max_uses` IS NULL OR (typeof(`max_uses`) = 'integer' AND `max_uses` > 0)),
  `plan_version_id` text,
  `approval_id` text,
  `founding_decision_id` text,
  `membership_id` text NOT NULL,
  `authority_revision` text NOT NULL,
  `credential_id` text,
  `created_at` text NOT NULL,
  `extensions_json` text
);
--> statement-breakpoint
CREATE TABLE `work_policy_statement_subjects` (
  `grant_id` text NOT NULL REFERENCES `work_policy_statements`(`grant_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `subject_kind` text NOT NULL,
  `subject_id` text NOT NULL,
  PRIMARY KEY (`grant_id`, `ordinal`),
  UNIQUE (`grant_id`, `subject_kind`, `subject_id`)
);
--> statement-breakpoint
CREATE TABLE `work_policy_statement_actions` (
  `grant_id` text NOT NULL REFERENCES `work_policy_statements`(`grant_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `action` text NOT NULL,
  PRIMARY KEY (`grant_id`, `ordinal`),
  UNIQUE (`grant_id`, `action`)
);
--> statement-breakpoint
CREATE TABLE `work_policy_statement_resources` (
  `grant_id` text NOT NULL REFERENCES `work_policy_statements`(`grant_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `resource_kind` text NOT NULL,
  `resource_id` text NOT NULL,
  PRIMARY KEY (`grant_id`, `ordinal`),
  UNIQUE (`grant_id`, `resource_kind`, `resource_id`)
);
--> statement-breakpoint
CREATE TABLE `scoped_policy_grants` (
  `grant_id` text PRIMARY KEY NOT NULL REFERENCES `work_policy_statements`(`grant_id`)
);
--> statement-breakpoint
CREATE TABLE `work_policy_grant_closures` (
  `grant_id` text PRIMARY KEY NOT NULL REFERENCES `work_policy_statements`(`grant_id`),
  `audit_event_id` text NOT NULL,
  `cause` text NOT NULL CHECK (`cause` IN ('container_closed', 'cancelled', 'plan_superseded', 'withdrawn', 'uses_exhausted', 'authority_lost', 'expired', 'quarantine_released')),
  `actor_kind` text,
  `actor_id` text,
  `responsible_user_id` text,
  `effective_at` text NOT NULL,
  `recorded_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_work_policy_grant_closures_audit` ON `work_policy_grant_closures` (`audit_event_id`);
--> statement-breakpoint
CREATE INDEX `statements_by_anchor` ON `work_policy_statements` (`anchor_kind`, `anchor_id`, `grant_id`);
--> statement-breakpoint
CREATE INDEX `statements_by_parent` ON `work_policy_statements` (`parent_grant_id`, `grant_id`) WHERE `parent_grant_id` IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `policy_statement_uses` (
  `decision_id` text NOT NULL REFERENCES `permission_decisions`(`decision_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `statement_id` text NOT NULL,
  `statement_digest` text NOT NULL,
  `grant_id` text REFERENCES `work_policy_statements`(`grant_id`),
  `use_no` integer NOT NULL CHECK (`use_no` > 0),
  PRIMARY KEY (`decision_id`, `ordinal`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `standing_use` ON `policy_statement_uses` (`statement_id`, `statement_digest`, `use_no`) WHERE `grant_id` IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `work_use` ON `policy_statement_uses` (`grant_id`, `use_no`) WHERE `grant_id` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_policy_statement_uses_decision_standing` ON `policy_statement_uses` (`decision_id`, `statement_id`, `statement_digest`) WHERE `grant_id` IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_policy_statement_uses_decision_work` ON `policy_statement_uses` (`decision_id`, `grant_id`) WHERE `grant_id` IS NOT NULL;
--> statement-breakpoint
ALTER TABLE `capability_calls` ADD COLUMN `policy_snapshot_id` text;
--> statement-breakpoint
ALTER TABLE `capability_calls` ADD COLUMN `admission_decision_id` text;
--> statement-breakpoint
CREATE INDEX `idx_capability_calls_admission_decision` ON `capability_calls` (`admission_decision_id`) WHERE `admission_decision_id` IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `call_route_entries` (
  `call_id` text NOT NULL REFERENCES `capability_calls`(`call_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `kind` text NOT NULL CHECK (`kind` IN ('attempt', 'unavailable')),
  `route_member_id` text NOT NULL,
  `outcome` text,
  `source_ref` text,
  PRIMARY KEY (`call_id`, `ordinal`)
);
--> statement-breakpoint
ALTER TABLE `audit_events` ADD COLUMN `purge_input_hash` text;
--> statement-breakpoint
ALTER TABLE `audit_events` ADD COLUMN `purge_outcome` text;
--> statement-breakpoint
ALTER TABLE `audit_events` ADD COLUMN `purge_state` text;
--> statement-breakpoint
ALTER TABLE `audit_events` ADD COLUMN `purge_revision` integer;
--> statement-breakpoint
ALTER TABLE `audit_events` ADD COLUMN `purge_decided_at` text;
--> statement-breakpoint
CREATE INDEX `idx_idempotency_requests_due` ON `idempotency_requests` (`expires_at`, `request_key`) WHERE `expires_at` IS NOT NULL;
