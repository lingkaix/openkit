-- Keep incoming references enabled. Recreate the parent under the original name before the native journal transaction commits.
PRAGMA defer_foreign_keys = ON;
--> statement-breakpoint
CREATE TEMP TABLE saved_work_policy_statements AS SELECT * FROM work_policy_statements;
--> statement-breakpoint
DROP TABLE work_policy_statements;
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
  `founding_decision_id` text,
  `authority_kind` text DEFAULT 'workspace-membership' NOT NULL CHECK (`authority_kind` IN ('workspace-membership', 'administrator-access-token', 'administrator-auth-session', 'local-deployment-administrator')),
  `membership_id` text,
  `authority_revision` text,
  `credential_id` text,
  `auth_session_id` text,
  `deployment_id` text,
  `created_at` text NOT NULL,
  `extensions_json` text,
  CHECK (
    (
      `authority_kind` = 'workspace-membership'
      AND `membership_id` IS NOT NULL AND length(`membership_id`) > 0
      AND `authority_revision` IS NOT NULL AND length(`authority_revision`) > 0
      AND (`credential_id` IS NULL OR length(`credential_id`) > 0)
      AND `auth_session_id` IS NULL
      AND `deployment_id` IS NULL
    )
    OR (
      `authority_kind` = 'administrator-access-token'
      AND `membership_id` IS NULL
      AND `authority_revision` IS NULL
      AND `credential_id` IS NOT NULL AND `credential_id` GLOB 'tok_*' AND length(`credential_id`) > 4
      AND `auth_session_id` IS NULL
      AND `deployment_id` IS NULL
    )
    OR (
      `authority_kind` = 'administrator-auth-session'
      AND `membership_id` IS NULL
      AND `authority_revision` IS NULL
      AND `credential_id` IS NOT NULL AND `credential_id` GLOB 'tok_*' AND length(`credential_id`) > 4
      AND `auth_session_id` IS NOT NULL AND `auth_session_id` GLOB 'auth_*' AND length(`auth_session_id`) > 5
      AND `deployment_id` IS NULL
    )
    OR (
      `authority_kind` = 'local-deployment-administrator'
      AND `membership_id` IS NULL
      AND `authority_revision` IS NULL
      AND `credential_id` IS NULL
      AND `auth_session_id` IS NULL
      AND `deployment_id` IS NOT NULL AND `deployment_id` GLOB 'dep_*' AND length(`deployment_id`) > 4
    )
  )
);
--> statement-breakpoint
INSERT INTO `work_policy_statements` (
  `grant_id`,
  `schema_version`,
  `statement_id`,
  `statement_digest`,
  `anchor_kind`,
  `anchor_id`,
  `parent_grant_id`,
  `author_kind`,
  `author_id`,
  `responsible_user_id`,
  `effect`,
  `not_after_ms`,
  `max_uses`,
  `founding_decision_id`,
  `authority_kind`,
  `membership_id`,
  `authority_revision`,
  `credential_id`,
  `auth_session_id`,
  `deployment_id`,
  `created_at`,
  `extensions_json`
)
SELECT
  `grant_id`,
  `schema_version`,
  `statement_id`,
  `statement_digest`,
  `anchor_kind`,
  `anchor_id`,
  `parent_grant_id`,
  `author_kind`,
  `author_id`,
  `responsible_user_id`,
  `effect`,
  `not_after_ms`,
  `max_uses`,
  `founding_decision_id`,
  'workspace-membership',
  `membership_id`,
  `authority_revision`,
  `credential_id`,
  NULL,
  NULL,
  `created_at`,
  `extensions_json`
FROM saved_work_policy_statements;
--> statement-breakpoint
DROP TABLE saved_work_policy_statements;
--> statement-breakpoint
CREATE INDEX `statements_by_anchor` ON `work_policy_statements` (`anchor_kind`, `anchor_id`, `grant_id`);
--> statement-breakpoint
CREATE INDEX `statements_by_parent` ON `work_policy_statements` (`parent_grant_id`, `grant_id`) WHERE `parent_grant_id` IS NOT NULL;
--> statement-breakpoint
CREATE TEMP TABLE work_policy_authority_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
--> statement-breakpoint
INSERT INTO work_policy_authority_fk_check SELECT count(*) FROM pragma_foreign_key_check;
--> statement-breakpoint
DROP TABLE work_policy_authority_fk_check;
