-- Scoped Workspace Policy revisions: single mutable head pointer, immutable normalized documents, closed origins, owning Workspace guard (m2-authority-1227).
CREATE TABLE `policy_revisions` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL CHECK (
    length(`revision_id`) = 71 AND `revision_id` GLOB 'sha256:*' AND substr(`revision_id`, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  `predecessor_revision_id` text,
  `origin` text NOT NULL CHECK (`origin` IN ('shipped-defaults', 'admitted-import', 'publication')),
  `content_digest` text NOT NULL CHECK (
    length(`content_digest`) = 71 AND `content_digest` GLOB 'sha256:*' AND substr(`content_digest`, 8) NOT GLOB '*[^0-9a-f]*'
  ),
  `document_schema_version` integer NOT NULL CHECK (`document_schema_version` = 1),
  `required_format_version` integer NOT NULL CHECK (`required_format_version` = 1),
  `has_groups_field` integer NOT NULL CHECK (`has_groups_field` IN (0, 1)),
  `source_identity` text,
  `source_format` text CHECK (
    `source_format` IS NULL OR `source_format` IN ('shipped-template-v1', 'legacy-workspace-jsonc-v1')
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
  )
);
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
CREATE TRIGGER `policy_revisions_workspace_owner_insert` BEFORE INSERT ON `policy_revisions`
WHEN NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`scope_id`)
BEGIN SELECT RAISE(ABORT, 'Workspace policy_revisions must belong to the owning Workspace.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revisions_no_update` BEFORE UPDATE ON `policy_revisions`
BEGIN SELECT RAISE(ABORT, 'policy_revisions rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revisions_no_delete` BEFORE DELETE ON `policy_revisions`
BEGIN SELECT RAISE(ABORT, 'policy_revisions rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_heads` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  PRIMARY KEY (`scope_kind`, `scope_id`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`)
    REFERENCES `policy_revisions`(`scope_kind`, `scope_id`, `revision_id`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_heads_initial_insert_check` BEFORE INSERT ON `policy_heads`
WHEN NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`scope_id`)
  OR NOT EXISTS (
    SELECT 1 FROM `policy_revisions`
    WHERE `scope_kind` = NEW.`scope_kind`
      AND `scope_id` = NEW.`scope_id`
      AND `revision_id` = NEW.`revision_id`
      AND `predecessor_revision_id` IS NULL
  )
BEGIN SELECT RAISE(ABORT, 'policy_heads must initialize at an owning Workspace initial revision.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_heads_advance_check` BEFORE UPDATE ON `policy_heads`
WHEN NEW.`scope_kind` IS NOT OLD.`scope_kind`
  OR NEW.`scope_id` IS NOT OLD.`scope_id`
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`scope_id`)
  OR NOT EXISTS (
    SELECT 1 FROM `policy_revisions`
    WHERE `scope_kind` = NEW.`scope_kind`
      AND `scope_id` = NEW.`scope_id`
      AND `revision_id` = NEW.`revision_id`
      AND `predecessor_revision_id` = OLD.`revision_id`
  )
BEGIN SELECT RAISE(ABORT, 'policy_heads may only advance to a revision whose predecessor is the current head.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_heads_no_delete` BEFORE DELETE ON `policy_heads`
BEGIN SELECT RAISE(ABORT, 'policy_heads rows cannot be deleted.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_groups` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `group_ordinal` integer NOT NULL CHECK (typeof(`group_ordinal`) = 'integer' AND `group_ordinal` >= 0),
  `group_id` text NOT NULL CHECK (length(`group_id`) > 0),
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `group_ordinal`),
  UNIQUE (`scope_kind`, `scope_id`, `revision_id`, `group_id`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`)
    REFERENCES `policy_revisions`(`scope_kind`, `scope_id`, `revision_id`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_groups_no_update` BEFORE UPDATE ON `policy_revision_groups`
BEGIN SELECT RAISE(ABORT, 'policy_revision_groups rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_groups_no_delete` BEFORE DELETE ON `policy_revision_groups`
BEGIN SELECT RAISE(ABORT, 'policy_revision_groups rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_group_members` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `group_ordinal` integer NOT NULL CHECK (typeof(`group_ordinal`) = 'integer' AND `group_ordinal` >= 0),
  `member_ordinal` integer NOT NULL CHECK (typeof(`member_ordinal`) = 'integer' AND `member_ordinal` >= 0),
  `user_id` text NOT NULL CHECK (`user_id` GLOB 'usr_?*'),
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `group_ordinal`, `member_ordinal`),
  UNIQUE (`scope_kind`, `scope_id`, `revision_id`, `group_ordinal`, `user_id`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `group_ordinal`)
    REFERENCES `policy_revision_groups`(`scope_kind`, `scope_id`, `revision_id`, `group_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_group_members_no_update` BEFORE UPDATE ON `policy_revision_group_members`
BEGIN SELECT RAISE(ABORT, 'policy_revision_group_members rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_group_members_no_delete` BEFORE DELETE ON `policy_revision_group_members`
BEGIN SELECT RAISE(ABORT, 'policy_revision_group_members rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_statements` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL CHECK (typeof(`statement_ordinal`) = 'integer' AND `statement_ordinal` >= 0),
  `statement_id` text NOT NULL CHECK (length(`statement_id`) > 0),
  `kind` text NOT NULL CHECK (`kind` IN ('binding', 'permission', 'delegation', 'managed-boundary', 'agent-principal')),
  `state` text NOT NULL CHECK (`state` IN ('inactive', 'shadow', 'active')),
  `author_kind` text NOT NULL CHECK (`author_kind` IN ('human', 'agent')),
  `author_id` text NOT NULL CHECK (length(`author_id`) > 0),
  `authority_kind` text NOT NULL CHECK (`authority_kind` IN ('human', 'delegation')),
  `authority_user_id` text,
  `authority_statement_id` text,
  `authority_statement_digest` text,
  `authored_at` text NOT NULL,
  `lifetime_anchor_owner_kind` text NOT NULL CHECK (`lifetime_anchor_owner_kind` IN ('server', 'workspace', 'user')),
  `lifetime_anchor_owner_id` text,
  `lifetime_anchor_kind` text NOT NULL CHECK (length(`lifetime_anchor_kind`) > 0),
  `lifetime_anchor_id` text NOT NULL CHECK (length(`lifetime_anchor_id`) > 0),
  `lifetime_not_after` text,
  `lifetime_uses` integer CHECK (`lifetime_uses` IS NULL OR (typeof(`lifetime_uses`) = 'integer' AND `lifetime_uses` > 0)),
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`),
  UNIQUE (`scope_kind`, `scope_id`, `revision_id`, `statement_id`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`)
    REFERENCES `policy_revisions`(`scope_kind`, `scope_id`, `revision_id`),
  CHECK (
    (`authority_kind` = 'human' AND `authority_user_id` IS NOT NULL AND `authority_statement_id` IS NULL AND `authority_statement_digest` IS NULL)
    OR (`authority_kind` = 'delegation' AND `authority_user_id` IS NULL AND `authority_statement_id` IS NOT NULL AND `authority_statement_digest` IS NOT NULL)
  ),
  CHECK (
    (`lifetime_anchor_owner_kind` = 'server' AND `lifetime_anchor_owner_id` IS NULL)
    OR (`lifetime_anchor_owner_kind` IN ('workspace', 'user') AND `lifetime_anchor_owner_id` IS NOT NULL)
  ),
  CHECK (`kind` = 'binding' OR `state` IN ('inactive', 'active'))
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statements_no_update` BEFORE UPDATE ON `policy_revision_statements`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statements rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statements_no_delete` BEFORE DELETE ON `policy_revision_statements`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statements rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_statement_subjects` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `selector_role` text NOT NULL CHECK (`selector_role` IN ('scope', 'input-disclosure')),
  `item_ordinal` integer NOT NULL CHECK (typeof(`item_ordinal`) = 'integer' AND `item_ordinal` >= 0),
  `subject_kind` text NOT NULL CHECK (`subject_kind` IN ('human', 'agent', 'process', 'group')),
  `principal_id` text,
  `group_id` text,
  `process_workspace_id` text,
  `process_thread_id` text,
  `process_turn_id` text,
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`, `selector_role`, `item_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_statements`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`),
  CHECK (
    (`subject_kind` IN ('human', 'agent') AND `principal_id` IS NOT NULL AND `group_id` IS NULL AND `process_workspace_id` IS NULL AND `process_thread_id` IS NULL AND `process_turn_id` IS NULL)
    OR (`subject_kind` = 'group' AND `group_id` IS NOT NULL AND `principal_id` IS NULL AND `process_workspace_id` IS NULL AND `process_thread_id` IS NULL AND `process_turn_id` IS NULL)
    OR (`subject_kind` = 'process' AND `principal_id` IS NULL AND `group_id` IS NULL AND `process_workspace_id` IS NOT NULL AND `process_thread_id` IS NOT NULL AND `process_turn_id` IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statement_subjects_no_update` BEFORE UPDATE ON `policy_revision_statement_subjects`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statement_subjects rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statement_subjects_no_delete` BEFORE DELETE ON `policy_revision_statement_subjects`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statement_subjects rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_statement_actions` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `selector_role` text NOT NULL CHECK (`selector_role` IN ('scope', 'input-disclosure')),
  `item_ordinal` integer NOT NULL CHECK (typeof(`item_ordinal`) = 'integer' AND `item_ordinal` >= 0),
  `action_name` text NOT NULL CHECK (length(`action_name`) > 0),
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`, `selector_role`, `item_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_statements`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statement_actions_no_update` BEFORE UPDATE ON `policy_revision_statement_actions`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statement_actions rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statement_actions_no_delete` BEFORE DELETE ON `policy_revision_statement_actions`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statement_actions rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_statement_resources` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `selector_role` text NOT NULL CHECK (`selector_role` IN ('scope', 'input-disclosure')),
  `item_ordinal` integer NOT NULL CHECK (typeof(`item_ordinal`) = 'integer' AND `item_ordinal` >= 0),
  `resource_kind` text NOT NULL CHECK (`resource_kind` IN ('container', 'mcp-tool', 'external-action', 'action')),
  `container_owner_kind` text CHECK (`container_owner_kind` IS NULL OR `container_owner_kind` IN ('server', 'workspace', 'user')),
  `container_owner_id` text,
  `container_kind` text,
  `container_id` text,
  `mcp_workspace_id` text,
  `mcp_server_id` text,
  `mcp_tool_name` text,
  `ext_workspace_id` text,
  `ext_action_origin` text CHECK (`ext_action_origin` IS NULL OR `ext_action_origin` IN ('connector', 'mcp')),
  `ext_connection_id` text,
  `ext_action_id` text,
  `ext_action_version` text,
  `act_workspace_id` text,
  `act_source_kind` text CHECK (`act_source_kind` IS NULL OR `act_source_kind` IN ('connector', 'mcp', 'app')),
  `act_source_scope` text CHECK (`act_source_scope` IS NULL OR `act_source_scope` IN ('server', 'workspace')),
  `act_source_id` text,
  `act_member_name` text,
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`, `selector_role`, `item_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_statements`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statement_resources_no_update` BEFORE UPDATE ON `policy_revision_statement_resources`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statement_resources rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_statement_resources_no_delete` BEFORE DELETE ON `policy_revision_statement_resources`
BEGIN SELECT RAISE(ABORT, 'policy_revision_statement_resources rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_bindings` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `operation` text NOT NULL CHECK (length(`operation`) > 0),
  `stage` text NOT NULL CHECK (`stage` IN ('propose', 'decide', 'commit', 'completed')),
  `mode` text NOT NULL CHECK (`mode` IN ('observe', 'advise', 'gate', 'transform')),
  `participant_kind` text NOT NULL CHECK (`participant_kind` IN ('deterministic', 'agent')),
  `participant_id` text NOT NULL CHECK (length(`participant_id`) > 0),
  `participant_version` text NOT NULL,
  `binding_order` integer NOT NULL CHECK (typeof(`binding_order`) = 'integer' AND `binding_order` >= 0),
  `timeout_ms` integer NOT NULL CHECK (typeof(`timeout_ms`) = 'integer' AND `timeout_ms` BETWEEN 1 AND 60000),
  `failure_mode` text NOT NULL CHECK (`failure_mode` IN ('escalate-to-human', 'continue', 'error')),
  `circuit_failures` integer NOT NULL CHECK (typeof(`circuit_failures`) = 'integer' AND `circuit_failures` BETWEEN 1 AND 100),
  `circuit_recovery_after_ms` integer NOT NULL CHECK (typeof(`circuit_recovery_after_ms`) = 'integer' AND `circuit_recovery_after_ms` BETWEEN 1 AND 3600000),
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_statements`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_bindings_no_update` BEFORE UPDATE ON `policy_revision_bindings`
BEGIN SELECT RAISE(ABORT, 'policy_revision_bindings rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_bindings_no_delete` BEFORE DELETE ON `policy_revision_bindings`
BEGIN SELECT RAISE(ABORT, 'policy_revision_bindings rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_permissions` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `effect` text NOT NULL CHECK (`effect` IN ('allow', 'prohibit', 'require_approval')),
  `grant_kind` text NOT NULL CHECK (
    `grant_kind` IN ('ordinary', 'agent-process', 'worker-git-read-maintenance')
  ),
  `grant_agent_id` text,
  `grant_network_grant_id` text,
  `grant_host` text,
  `grant_port` integer,
  `grant_protocol` text CHECK (`grant_protocol` IS NULL OR `grant_protocol` = 'rest'),
  `grant_valid_from` text,
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_statements`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_permissions_no_update` BEFORE UPDATE ON `policy_revision_permissions`
BEGIN SELECT RAISE(ABORT, 'policy_revision_permissions rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_permissions_no_delete` BEFORE DELETE ON `policy_revision_permissions`
BEGIN SELECT RAISE(ABORT, 'policy_revision_permissions rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_permission_values` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `value_kind` text NOT NULL CHECK (`value_kind` IN ('repository-path', 'binary')),
  `item_ordinal` integer NOT NULL CHECK (typeof(`item_ordinal`) = 'integer' AND `item_ordinal` >= 0),
  `value_text` text NOT NULL CHECK (length(`value_text`) > 0),
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`, `value_kind`, `item_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_permissions`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_permission_values_no_update` BEFORE UPDATE ON `policy_revision_permission_values`
BEGIN SELECT RAISE(ABORT, 'policy_revision_permission_values rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_permission_values_no_delete` BEFORE DELETE ON `policy_revision_permission_values`
BEGIN SELECT RAISE(ABORT, 'policy_revision_permission_values rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_delegations` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `delegate_kind` text NOT NULL CHECK (`delegate_kind` IN ('human', 'agent')),
  `delegate_id` text NOT NULL CHECK (length(`delegate_id`) > 0),
  `purpose` text NOT NULL CHECK (`purpose` = 'goal-domain'),
  `source_workspace_id` text NOT NULL,
  `source_goal_id` text NOT NULL,
  `source_plan_version_id` text NOT NULL,
  `source_plan_digest` text NOT NULL,
  `source_approval_request_id` text NOT NULL,
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_statements`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_delegations_no_update` BEFORE UPDATE ON `policy_revision_delegations`
BEGIN SELECT RAISE(ABORT, 'policy_revision_delegations rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_delegations_no_delete` BEFORE DELETE ON `policy_revision_delegations`
BEGIN SELECT RAISE(ABORT, 'policy_revision_delegations rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE `policy_revision_agent_principals` (
  `scope_kind` text NOT NULL CHECK (`scope_kind` = 'workspace'),
  `scope_id` text NOT NULL CHECK (`scope_id` GLOB 'ws_?*'),
  `revision_id` text NOT NULL,
  `statement_ordinal` integer NOT NULL,
  `agent_id` text NOT NULL,
  `creator_kind` text NOT NULL CHECK (`creator_kind` IN ('human', 'agent')),
  `creator_id` text NOT NULL,
  `responsible_human_id` text NOT NULL,
  `responsibility_kind` text NOT NULL CHECK (`responsibility_kind` IN ('human', 'agent')),
  `responsibility_id` text NOT NULL,
  PRIMARY KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`),
  FOREIGN KEY (`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
    REFERENCES `policy_revision_statements`(`scope_kind`, `scope_id`, `revision_id`, `statement_ordinal`)
);
--> statement-breakpoint
CREATE TRIGGER `policy_revision_agent_principals_no_update` BEFORE UPDATE ON `policy_revision_agent_principals`
BEGIN SELECT RAISE(ABORT, 'policy_revision_agent_principals rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `policy_revision_agent_principals_no_delete` BEFORE DELETE ON `policy_revision_agent_principals`
BEGIN SELECT RAISE(ABORT, 'policy_revision_agent_principals rows are immutable.'); END;
