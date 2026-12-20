-- Appended additive migration (ENG-FORMAT-OCP-1220): admit 'external-agent' in the
-- pending_requests requester_kind closed core set. SQLite cannot widen a CHECK in place;
-- the table is rebuilt with every row and rowid carried across, then its indexes and
-- goal-scope triggers are recreated verbatim. Runtime readers still fail closed on the
-- new value until its feature lands (DA-2).
-- legacy_alter_table: the rename carries no references to rewrite (nothing points at the
-- temporary name), and the default rewrite pass cannot parse the goal-scope triggers while
-- the old table is dropped. Toggled for this migration only and restored at its end.
PRAGMA legacy_alter_table = ON;
--> statement-breakpoint
CREATE TABLE "pending_requests_new" (
  `request_id` text PRIMARY KEY NOT NULL,
  `workspace_id` text NOT NULL,
  `thread_id` text NOT NULL,
  `raising_turn_id` text NOT NULL,
  `request_item_id` text NOT NULL,
  `kind` text NOT NULL,
  `requester_kind` text NOT NULL,
  `agent_id` text,
  `launch_id` text,
  `responsible_user_id` text NOT NULL,
  `state` text NOT NULL,
  `resolution` text,
  `deciding_actor_kind` text,
  `deciding_actor_id` text,
	`deciding_actor_context_json` text,
  `decided_at` text,
  `answer_map_json` text,
  `ending` text,
  `invalidating_event` text,
  `ending_actor_kind` text,
  `ending_actor_id` text,
  `ended_at` text,
  `server_id` text,
  `catalog_revision` text,
  `schema_snapshot_id` text,
  `tool_name` text,
  `canonical_arguments_json` text,
  `arguments_digest` text,
  `package_digest` text,
  `policy_decision_id` text,
  `authorization_context_json` text,
  `governed_intent_json` text,
  `questions_json` text,
  `approval_kind` text,
  `title` text,
  `description` text,
  `claim` text NOT NULL,
  `execution_call_id` text,
  `disposition` text,
  `disposition_reason` text,
  `held_result_json` text,
  `publication_turn_id` text,
  `invalidation_turn_id` text,
  `delivery` text NOT NULL,
  `delivery_turn_id` text,
  `delivery_cause` text,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  assistant_handoff_json text,
  schema_version integer DEFAULT 1 NOT NULL,
  read_goal_id text,
  CONSTRAINT `pending_requests_kind_check` CHECK (`kind` IN ('approval', 'user-input')),
  CONSTRAINT `pending_requests_requester_kind_check` CHECK (`requester_kind` IN ('worker', 'assistant', 'coordinator', 'person', 'automation', 'external-agent')),
  CONSTRAINT `pending_requests_outcome_check` CHECK (
    (state = 'pending' AND resolution IS NULL AND ending IS NULL)
    OR (state = 'resolved' AND ending IS NULL AND (
      (kind = 'approval' AND (resolution IS 'granted' OR resolution IS 'denied'))
      OR (kind = 'user-input' AND resolution IS 'answered')
    ))
    OR (state = 'ended' AND (ending IS 'withdrawn' OR ending IS 'invalidated') AND (
      (kind = 'approval' AND resolution IS 'denied')
      OR (kind = 'user-input' AND resolution IS NULL)
    ))
  ),
  CONSTRAINT `pending_requests_deciding_actor_kind_check` CHECK (`deciding_actor_kind` IS NULL OR `deciding_actor_kind` IN ('user', 'system')),
  CONSTRAINT `pending_requests_ending_actor_kind_check` CHECK (`ending_actor_kind` IS NULL OR `ending_actor_kind` IN ('user', 'system')),
  CONSTRAINT `pending_requests_claim_check` CHECK (`claim` IN ('unclaimed', 'claimed', 'finished')),
  CONSTRAINT `pending_requests_disposition_check` CHECK (`disposition` IS NULL OR `disposition` IN ('approved-executed', 'denied-not-executed', 'execution-error', 'outcome-unknown')),
  CONSTRAINT `pending_requests_delivery_check` CHECK (`delivery` IN ('undelivered', 'frozen', 'delivered', 'delivery-unknown', 'closed-out')),
  CONSTRAINT `pending_requests_delivery_cause_check` CHECK (`delivery_cause` IS NULL OR `delivery_cause` IN ('outcome', 'carried')),
  CONSTRAINT `pending_requests_approval_kind_check` CHECK (`approval_kind` IS NULL OR `approval_kind` IN ('permission', 'destructive-action'))
);;
--> statement-breakpoint
INSERT INTO `pending_requests_new` (`rowid`, `request_id`, `workspace_id`, `thread_id`, `raising_turn_id`, `request_item_id`, `kind`, `requester_kind`, `agent_id`, `launch_id`, `responsible_user_id`, `state`, `resolution`, `deciding_actor_kind`, `deciding_actor_id`, `deciding_actor_context_json`, `decided_at`, `answer_map_json`, `ending`, `invalidating_event`, `ending_actor_kind`, `ending_actor_id`, `ended_at`, `server_id`, `catalog_revision`, `schema_snapshot_id`, `tool_name`, `canonical_arguments_json`, `arguments_digest`, `package_digest`, `policy_decision_id`, `authorization_context_json`, `governed_intent_json`, `questions_json`, `approval_kind`, `title`, `description`, `claim`, `execution_call_id`, `disposition`, `disposition_reason`, `held_result_json`, `publication_turn_id`, `invalidation_turn_id`, `delivery`, `delivery_turn_id`, `delivery_cause`, `created_at`, `updated_at`, `assistant_handoff_json`, `schema_version`, `read_goal_id`) SELECT `rowid`, `request_id`, `workspace_id`, `thread_id`, `raising_turn_id`, `request_item_id`, `kind`, `requester_kind`, `agent_id`, `launch_id`, `responsible_user_id`, `state`, `resolution`, `deciding_actor_kind`, `deciding_actor_id`, `deciding_actor_context_json`, `decided_at`, `answer_map_json`, `ending`, `invalidating_event`, `ending_actor_kind`, `ending_actor_id`, `ended_at`, `server_id`, `catalog_revision`, `schema_snapshot_id`, `tool_name`, `canonical_arguments_json`, `arguments_digest`, `package_digest`, `policy_decision_id`, `authorization_context_json`, `governed_intent_json`, `questions_json`, `approval_kind`, `title`, `description`, `claim`, `execution_call_id`, `disposition`, `disposition_reason`, `held_result_json`, `publication_turn_id`, `invalidation_turn_id`, `delivery`, `delivery_turn_id`, `delivery_cause`, `created_at`, `updated_at`, `assistant_handoff_json`, `schema_version`, `read_goal_id` FROM `pending_requests`;
--> statement-breakpoint
DROP TABLE `pending_requests`;
--> statement-breakpoint
ALTER TABLE `pending_requests_new` RENAME TO `pending_requests`;
--> statement-breakpoint
CREATE INDEX pending_requests_goal_active_idx ON pending_requests(workspace_id,read_goal_id,created_at,request_id) WHERE state='pending';
--> statement-breakpoint
CREATE INDEX `pending_requests_thread_active_idx` ON `pending_requests` (`workspace_id`,`thread_id`,`created_at`,`request_id`) WHERE state='pending';
--> statement-breakpoint
CREATE INDEX `pending_requests_thread_state_idx` ON `pending_requests` (`workspace_id`, `thread_id`, `state`);
--> statement-breakpoint
CREATE TRIGGER pending_requests_goal_scope_insert AFTER INSERT ON pending_requests BEGIN
UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=NEW.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=NEW.thread_id LIMIT 1) WHERE request_id=NEW.request_id;
END;
--> statement-breakpoint
CREATE TRIGGER pending_requests_goal_scope_update AFTER UPDATE OF thread_id ON pending_requests BEGIN
UPDATE pending_requests SET read_goal_id=(SELECT goal_id FROM goals WHERE thread_id=NEW.thread_id UNION ALL SELECT goal_id FROM goal_card_tasks WHERE thread_id=NEW.thread_id LIMIT 1) WHERE request_id=NEW.request_id;
END;
--> statement-breakpoint
PRAGMA legacy_alter_table = OFF;
