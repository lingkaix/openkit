ALTER TABLE `permission_decisions` ADD COLUMN `consumption_count` integer DEFAULT 0 NOT NULL CHECK (`consumption_count` >= 0);
--> statement-breakpoint
CREATE TABLE `policy_statement_uses` (
  `decision_id` text NOT NULL REFERENCES `permission_decisions`(`decision_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `statement_id` text NOT NULL,
  `statement_digest` text NOT NULL,
  `grant_id` text,
  `use_no` integer NOT NULL CHECK (`use_no` > 0),
  PRIMARY KEY (`decision_id`, `ordinal`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `standing_use` ON `policy_statement_uses` (`statement_id`, `statement_digest`, `use_no`) WHERE `grant_id` IS NULL;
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
CREATE TABLE `token_workspaces` (
  `token_id` text NOT NULL REFERENCES `openkit_access_tokens`(`token_id`),
  `workspace_id` text NOT NULL,
  PRIMARY KEY (`token_id`, `workspace_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_idempotency_requests_due` ON `idempotency_requests` (`expires_at`, `request_key`) WHERE `expires_at` IS NOT NULL;
