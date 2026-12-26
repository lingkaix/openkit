-- OpenKit v0.2.0 fresh-root core baseline.
CREATE TABLE `account` (
  `id` text PRIMARY KEY NOT NULL,
  `account_id` text NOT NULL,
  `provider_id` text NOT NULL,
  `user_id` text NOT NULL,
  `access_token` text,
  `refresh_token` text,
  `id_token` text,
  `access_token_expires_at` integer,
  `refresh_token_expires_at` integer,
  `scope` text,
  `password` text,
  `created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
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
	`occurred_at` text NOT NULL
, `permission_decision_id` text, `vault_grant_id` text, `actor_json` text, `delegated_by_json` text CHECK (`delegated_by_json` IS NULL OR (json_valid(`delegated_by_json`) AND json_type(`delegated_by_json`) = 'array' AND json_array_length(`delegated_by_json`) BETWEEN 1 AND 8)), `subject_json` text, `resource_revision` integer
CHECK (`resource_revision` IS NULL OR (typeof(`resource_revision`) = 'integer' AND `resource_revision` > 0)), `notebook_admission_json` text, `schema_version` integer NOT NULL, `policy_invocation_json` text, `policy_write_outcome_json` text, `authentication_json` text, `kernel_evidence_json` text, `supply_publication_json` text CHECK (`supply_publication_json` IS NULL OR (json_valid(`supply_publication_json`) AND json_type(`supply_publication_json`) = 'object' AND json_extract(`supply_publication_json`, '$.version') = 1)));
--> statement-breakpoint
CREATE TABLE `control_execution_steps` (
  `execution_id` text NOT NULL REFERENCES `control_executions` (`id`),
  `step_id` text NOT NULL CHECK (length(`step_id`) > 0),
  `schema_version` integer NOT NULL CHECK (`schema_version` = 1),
  `ordinal` integer NOT NULL CHECK (typeof(`ordinal`) = 'integer' AND `ordinal` BETWEEN 1 AND 9007199254740991),
  `parent_step_id` text CHECK (`parent_step_id` IS NULL OR `parent_step_id` <> `step_id`),
  `state` text NOT NULL CHECK (`state` IN ('intent', 'completed', 'failed', 'unknown', 'cancelled')),
  `invocation_id` text NOT NULL CHECK (length(`invocation_id`) > 0),
  `control_json` text NOT NULL CHECK (COALESCE(json_valid(`control_json`) AND json_type(`control_json`) = 'object' AND json_type(`control_json`, '$.definitionVersion') = 'text' AND json_extract(`control_json`, '$.kind') IN ('admit', 'queue-capacity-wait', 'reserve', 'resolve-setup', 'validate-setup', 'materialize', 'open-session', 'inspect-session', 'deliver-start', 'observe', 'collect', 'terminal-publication', 'cancel', 'human-wait', 'consume-receipt', 'inspect-cleanup', 'fence', 'release') AND json_type(`control_json`, '$.workId') = 'text' AND json_extract(`control_json`, '$.invocationId') = `invocation_id` AND json_type(`control_json`, '$.actor') = 'object' AND json_type(`control_json`, '$.inputRefs') = 'array' AND json_type(`control_json`, '$.outputRefs') = 'array' AND json_type(`control_json`, '$.authorityRefs') = 'array' AND json_type(`control_json`, '$.physicalFenceRefs') = 'array' AND json_type(`control_json`, '$.retryPermitted') IN ('true', 'false') AND json_type(`control_json`, '$.deadlineUnixNano') IN ('text', 'null') AND json_type(`control_json`, '$.target') IN ('object', 'null'), 0)),
  `invocation_json` text NOT NULL CHECK (COALESCE(json_valid(`invocation_json`) AND json_type(`invocation_json`) = 'object' AND json_type(`invocation_json`, '$.parent') IN ('object', 'null') AND json_type(`invocation_json`, '$.carriage') = 'object' AND json_type(`invocation_json`, '$.clock') = 'object' AND json_type(`invocation_json`, '$.clock.processWitness') = 'text' AND json_type(`invocation_json`, '$.clock.admittedUnixNano') = 'text' AND json_type(`invocation_json`, '$.clock.admittedMonotonicNano') = 'text' AND json_type(`invocation_json`, '$.remainingMs') IS NULL, 0)),
  `span_json` text NOT NULL CHECK (COALESCE(json_valid(`span_json`) AND json_type(`span_json`) = 'object' AND json_type(`span_json`, '$.startTimeUnixNano') = 'text' AND json_type(`span_json`, '$.endTimeUnixNano') IN ('text', 'null'), 0)),
  `inspected_execution_id` text,
  `inspected_step_id` text,
  PRIMARY KEY (`execution_id`, `step_id`),
  FOREIGN KEY (`execution_id`, `parent_step_id`) REFERENCES `control_execution_steps` (`execution_id`, `step_id`),
  FOREIGN KEY (`inspected_execution_id`, `inspected_step_id`) REFERENCES `control_execution_steps` (`execution_id`, `step_id`),
  CHECK ((`inspected_execution_id` IS NULL) = (`inspected_step_id` IS NULL)),
  CHECK (`inspected_execution_id` IS NULL OR `inspected_execution_id` <> `execution_id` OR `inspected_step_id` <> `step_id`),
  CHECK (COALESCE((`state` = 'intent' AND json_type(`span_json`, '$.endTimeUnixNano') = 'null') OR (`state` <> 'intent' AND json_type(`span_json`, '$.endTimeUnixNano') = 'text'), 0)),
  CHECK (`state` <> 'unknown' OR COALESCE(json_extract(`span_json`, '$.status.code') = 'ERROR', 0))
);
--> statement-breakpoint
CREATE TABLE `control_executions` (
  `id` text PRIMARY KEY NOT NULL CHECK (length(`id`) > 0),
  `schema_version` integer NOT NULL CHECK (`schema_version` = 1),
  `owner_json` text NOT NULL CHECK (COALESCE(json_valid(`owner_json`) AND json_type(`owner_json`) = 'object' AND json_extract(`owner_json`, '$.kind') = 'server' AND json_type(`owner_json`, '$.workspaceId') IS NULL AND json_type(`owner_json`, '$.userId') IS NULL, 0)),
  `work_id` text NOT NULL CHECK (length(`work_id`) > 0),
  `definition_version` text NOT NULL CHECK (length(`definition_version`) > 0),
  `input_fingerprint` text NOT NULL CHECK (length(`input_fingerprint`) > 0),
  `phase` text NOT NULL CHECK (`phase` IN ('open', 'closing', 'closed')),
  `revision` integer NOT NULL CHECK (typeof(`revision`) = 'integer' AND `revision` BETWEEN 1 AND 9007199254740991),
  `terminal_cause` text,
  `exclusion_refs_json` text NOT NULL CHECK (COALESCE(json_valid(`exclusion_refs_json`) AND json_type(`exclusion_refs_json`) = 'array', 0)),
  `span_json` text NOT NULL CHECK (COALESCE(json_valid(`span_json`) AND json_type(`span_json`) = 'object' AND json_type(`span_json`, '$.startTimeUnixNano') = 'text' AND json_type(`span_json`, '$.endTimeUnixNano') IN ('text', 'null'), 0))
);
--> statement-breakpoint
CREATE TABLE `host_desired_revisions` (
	`target_id` text PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL CHECK (`revision` BETWEEN 0 AND 9007199254740991),
	`last_sync_epoch` text,
	`last_sync_generation` integer,
	`last_sync_seq` integer,
	`last_sync_digest` text,
	`last_sent_revision` integer CHECK (`last_sent_revision` IS NULL OR (`last_sent_revision` BETWEEN 0 AND 9007199254740991)),
	`updated_at` text NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1)
);
--> statement-breakpoint
CREATE TABLE `host_desired_objects` (
	`target_id` text NOT NULL,
	`object_id` text NOT NULL,
	`kind` text NOT NULL CHECK (`kind` IN ('image', 'sandbox', 'storage', 'transfer')),
	`want` text NOT NULL CHECK (`want` IN ('run', 'absent', 'forget')),
	`spec_json` text NOT NULL CHECK (json_valid(`spec_json`) AND json_type(`spec_json`) = 'object'),
	`spec_digest` text NOT NULL,
	`desired_revision` integer NOT NULL CHECK (`desired_revision` BETWEEN 1 AND 9007199254740991),
	`ever_contacted` integer DEFAULT 0 NOT NULL CHECK (`ever_contacted` IN (0, 1, 2)),
	`origin_epoch_id` text,
	`settlement_meta_json` text CHECK (`settlement_meta_json` IS NULL OR (json_valid(`settlement_meta_json`) AND json_type(`settlement_meta_json`) = 'object')),
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_observed_epoch` text,
	`last_observed_seq` integer,
	`last_observed_attempt` integer,
	`last_status_json` text CHECK (`last_status_json` IS NULL OR (json_valid(`last_status_json`) AND json_type(`last_status_json`) = 'object')),
	`settled_at` text,
	`forgotten_at` text,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	PRIMARY KEY (`target_id`, `object_id`)
);
--> statement-breakpoint
CREATE TABLE `host_object_blobs` (
	`digest` text PRIMARY KEY NOT NULL CHECK (`digest` GLOB 'sha256:*' AND length(`digest`) = 71),
	`byte_length` integer NOT NULL CHECK (`byte_length` BETWEEN 1 AND 262144),
	`content_base64` text NOT NULL,
	`created_at` text NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1)
);
--> statement-breakpoint
CREATE TABLE `host_native_handoff_outbox` (
	`handoff_id` text PRIMARY KEY NOT NULL,
	`target_id` text NOT NULL,
	`object_id` text NOT NULL,
	`handoff_kind` text NOT NULL CHECK (`handoff_kind` IN ('image-prepared', 'sandbox-runtime', 'storage-binding')),
	`original_key` text NOT NULL,
	`result_digest` text NOT NULL,
	`projection_json` text NOT NULL CHECK (json_valid(`projection_json`) AND json_type(`projection_json`) = 'object'),
	`state` text DEFAULT 'pending' NOT NULL CHECK (`state` IN ('pending', 'completed')),
	`created_at` text NOT NULL,
	`completed_at` text,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1)
);
--> statement-breakpoint
CREATE INDEX `host_native_handoff_outbox_pending_idx` ON `host_native_handoff_outbox` (`state`, `created_at`);
--> statement-breakpoint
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
  `schema_version` integer DEFAULT 1 NOT NULL,
  CHECK ((command_name IN ('channel.inbound', 'relay-pairing-audit') AND response_kind = 'storage-receipt' AND expires_at IS NULL)
    OR (command_name IN ('admit-thread', 'admit-turn', 'settle-turn', 'admit-call', 'settle-call', 'settle-usage') AND response_kind = 'storage-receipt' AND expires_at IS NULL)
    OR (command_name IN ('fence-vault-epoch', 'workspace.backup-restore', 'workspace.lifecycle-delete') AND response_kind = 'storage-receipt' AND expires_at IS NULL)
    OR (command_name = 'core-write.receipt' AND ((acknowledged_at IS NULL AND expires_at IS NULL) OR (acknowledged_at IS NOT NULL AND expires_at IS NOT NULL)))
    OR (command_name NOT IN ('channel.inbound', 'relay-pairing-audit', 'admit-thread', 'admit-turn', 'settle-turn', 'admit-call', 'settle-call', 'settle-usage', 'fence-vault-epoch', 'workspace.backup-restore', 'workspace.lifecycle-delete', 'core-write.receipt') AND expires_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE `receipt_prune_horizon` (
  `id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1),
  `pruned_through_seq` integer DEFAULT 0 NOT NULL,
  `pruned_through_ms` integer DEFAULT 0 NOT NULL,
  `prune_generation` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `openkit_access_tokens` (
	`token_id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`scope` text NOT NULL,
	`workspace_ids_json` text NOT NULL,
	`status` text NOT NULL,
	`issued_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`revoked_at` text,
	`predecessor_token_id` text,
	`rotated_grace_expires_at` text,
	`last_used_at` text,
	`last_used_channel` text,
	`last_used_source` text, `schema_version` integer DEFAULT 1 NOT NULL, `issuer_ref_json` text, `principal_ref_json` text, `run_subject_json` text,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `permission_decisions` (
	`decision_id` text PRIMARY KEY NOT NULL,
	`owner_scope` text NOT NULL,
	`workspace_id` text,
	`policy_engine_version` text NOT NULL,
	`policy_snapshot_id` text NOT NULL,
	`subject_summary_json` text NOT NULL,
	`action` text NOT NULL,
	`resource_summary_json` text NOT NULL,
	`context_summary_json` text NOT NULL,
	`result` text NOT NULL,
	`reason_code` text NOT NULL,
	`enforcement_point` text NOT NULL,
	`required_approval_kind` text,
	`approval_id` text,
	`audit_event_id` text,
	`created_at` text NOT NULL
, `schema_version` integer NOT NULL, `mediation_json` text);
--> statement-breakpoint
CREATE TABLE `scheduler_admission_entries` (
	`backend_id` text NOT NULL,
	`input_hash` text NOT NULL,
	`queue_entry_id` text PRIMARY KEY NOT NULL,
	`request_id` text,
	`trigger_actor_json` text NOT NULL,
	`server_admin_token_id` text,
	`credential_ref_json` text,
	`workspace_cwd` text,
	`workspace_roots_json` text NOT NULL,
	`workspace_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`input_id` text NOT NULL CHECK (length(`input_id`) > 0),
	`input_digest` text NOT NULL CHECK (length(`input_digest`) = 64 AND `input_digest` NOT GLOB '*[^0-9a-f]*'),
	`worker_storage_choice_json` text,
	`requested_agent_id` text NOT NULL,
	`profile_ref` text,
	`model_id` text,
	`reasoning_effort` text,
	`enqueued_at` text NOT NULL,
	`status` text NOT NULL,
	`denial_reason` text
, `schema_version` integer DEFAULT 1 NOT NULL);
--> statement-breakpoint
CREATE TABLE `scheduler_execution_attempts` (
  `attempt_id` text PRIMARY KEY NOT NULL,
  `queue_entry_id` text NOT NULL,
  `workspace_id` text NOT NULL,
  `thread_id` text NOT NULL,
  `turn_id` text NOT NULL,
  `launch_id` text,
  `input_ref` text,
  `binding_ref` text,
  `phase` text NOT NULL CHECK (`phase` IN ('open','closing','closed')),
  `disposition` text NOT NULL CHECK (`disposition` IN ('not_accepted','accepted','unknown')),
  `operation_id` text,
  `deadline` text,
  `terminal_cause` text,
  `created_at` text NOT NULL,
  `schema_version` integer DEFAULT 1 NOT NULL,
  `input_obligations_json` text CHECK (`input_obligations_json` IS NULL OR (json_valid(`input_obligations_json`) AND json_type(`input_obligations_json`, '$.inputs') = 'array' AND json_extract(`input_obligations_json`, '$.version') = 1)),
  `loopback_digests_json` text CHECK (`loopback_digests_json` IS NULL OR (json_valid(`loopback_digests_json`) AND json_type(`loopback_digests_json`) = 'array' AND json_array_length(`loopback_digests_json`) = 2)),
  CONSTRAINT `scheduler_execution_attempts_admission_scope_fk`
    FOREIGN KEY (`queue_entry_id`, `workspace_id`, `thread_id`, `turn_id`)
    REFERENCES `scheduler_admission_entries` (`queue_entry_id`, `workspace_id`, `thread_id`, `turn_id`)
);
--> statement-breakpoint
CREATE TABLE `server_settings` (
  `key` text PRIMARY KEY NOT NULL,
  `value` text NOT NULL,
  `updated_at` text NOT NULL
, `schema_version` integer DEFAULT 1 NOT NULL);
--> statement-breakpoint
CREATE TABLE `session` (
  `id` text PRIMARY KEY NOT NULL,
  `expires_at` integer NOT NULL,
  `token` text NOT NULL,
  `created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
  `updated_at` integer NOT NULL,
  `ip_address` text,
  `user_agent` text,
  `user_id` text NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
  UNIQUE(`token`)
);
--> statement-breakpoint
CREATE TABLE `users` (
  `id` text PRIMARY KEY NOT NULL,
  `display_name` text NOT NULL,
  `email` text NOT NULL,
  `email_verified` integer DEFAULT false NOT NULL,
  `image` text,
  `created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
  `updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
  `kind` text DEFAULT 'human' NOT NULL,
  `last_seen_at` text, `status` text DEFAULT 'active' NOT NULL
CHECK (`status` IN ('active', 'disabled')), `disabled_at` text, `personal_workspace_id` text,
  UNIQUE(`email`)
);
--> statement-breakpoint
CREATE TABLE `vault_grants` (
	`grant_id` text PRIMARY KEY NOT NULL,
	`issuance` text NOT NULL CONSTRAINT `vault_grants_issuance_check` CHECK (`issuance` IN ('target', 'imported-history')),
	`vault_reference_id` text NOT NULL,
	`reference_scope` text NOT NULL CHECK (`reference_scope` IN ('server','user','workspace')),
	`reference_owner_id` text NOT NULL,
	`reference_generation` integer NOT NULL CHECK (`reference_generation` > 0),
	`owner_scope` text DEFAULT 'server' NOT NULL CHECK (`owner_scope` = 'server' AND `workspace_id` IS NULL AND `user_id` IS NULL),
	`workspace_id` text,
	`user_id` text,
	`subject_summary` text,
	`target_agent_id` text,
	`target_launch_id` text,
	`target_capability_id` text,
	`allowed_injection_paths` text NOT NULL,
	`lifetime` text NOT NULL,
	`policy_decision_id` text,
	`approval_id` text,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text
, schema_version integer DEFAULT 1 NOT NULL);
--> statement-breakpoint
CREATE TABLE `vault_injection_plans` (
	`plan_id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`grant_scope` text NOT NULL CHECK (`grant_scope` IN ('server','user','workspace')),
	`grant_owner_id` text NOT NULL,
	`grant_generation` integer NOT NULL CHECK (`grant_generation` > 0),
	`material_version` integer NOT NULL CHECK (`material_version` > 0),
	`package_snapshot_id` text,
	`capability_id` text,
	`injection_visibility` text NOT NULL,
	`target_path` text,
	`target_env_var_name` text,
	`expiration_behavior` text NOT NULL,
	`revocation_behavior` text NOT NULL,
	`redaction_rule` text NOT NULL,
	`backend_capability_requirement` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `vault_injection_receipts` (
	`receipt_id` text PRIMARY KEY NOT NULL,
	`plan_id` text NOT NULL,
	`grant_id` text NOT NULL,
	`grant_scope` text NOT NULL CHECK (`grant_scope` IN ('server','user','workspace')),
	`grant_owner_id` text NOT NULL,
	`grant_generation` integer NOT NULL CHECK (`grant_generation` > 0),
	`launch_id` text,
	`capability_call_id` text,
	`backend_summary` text NOT NULL,
	`injected_at` text NOT NULL,
	`expires_at` text,
	`revocation_status` text NOT NULL,
	`audit_event_id` text,
	`attempt_id` text,
	`exposure_class` text,
	`exposure_ended_at` text,
	CONSTRAINT `vault_injection_receipts_exposure_class_check` CHECK (`exposure_class` IN ('mediated-handle', 'short-lived-token', 'guest-direct-bytes'))
);
--> statement-breakpoint
CREATE TABLE `vault_references` (
	`reference_id` text PRIMARY KEY NOT NULL,
	`owner_scope` text DEFAULT 'server' NOT NULL CHECK (`owner_scope` = 'server' AND `workspace_id` IS NULL AND `user_id` IS NULL),
	`workspace_id` text,
	`user_id` text,
	`display_name` text NOT NULL,
	`secret_kind` text NOT NULL,
	`backend_kind` text NOT NULL,
	`backend_locator` text,
	`status` text NOT NULL,
	`current_version` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
, `login_provider` text, `login_account_id` text, `login_quarantined` integer, `login_observations_json` text, `credential_writer_json` text);
--> statement-breakpoint
CREATE TABLE `vault_use_records` (
	`use_id` text PRIMARY KEY NOT NULL,
	`owner_scope` text NOT NULL,
	`workspace_id` text,
	`vault_reference_id` text NOT NULL,
	`material_version` integer,
	`backend_kind` text NOT NULL,
	`resolving_path` text NOT NULL,
	`grant_id` text,
	`plan_id` text,
	`receipt_id` text,
	`launch_id` text,
	`capability_call_id` text,
	`outcome` text NOT NULL,
	`failure_code` text,
	`audit_event_id` text,
	`used_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `verification` (
  `id` text PRIMARY KEY NOT NULL,
  `identifier` text NOT NULL,
  `value` text NOT NULL,
  `expires_at` integer NOT NULL,
  `created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
  `updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_registry" (
  `workspace_id` text PRIMARY KEY NOT NULL,
  `owner_user_id` text NOT NULL,
  `status` text NOT NULL,
  `lifecycle_state` text DEFAULT 'active' NOT NULL,
  `active_db_generation` integer DEFAULT 1,
  `delete_after` integer DEFAULT 0 NOT NULL,
  `revision` integer DEFAULT 1 NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE restrict,
  CONSTRAINT `workspace_registry_status_check` CHECK (`status` IN ('active', 'deleting', 'deleted', 'retired')),
  CONSTRAINT `workspace_lifecycle_state_check` CHECK (`lifecycle_state` IN ('active', 'archiving', 'archived', 'restoring', 'deleted')),
  CONSTRAINT `workspace_db_generation_check` CHECK (`active_db_generation` > 0 OR `lifecycle_state` IN ('restoring', 'deleted')),
  CONSTRAINT `workspace_delete_after_check` CHECK (`delete_after` IN (0, 1)),
  CONSTRAINT `workspace_registry_revision_check` CHECK (typeof(`revision`) = 'integer' AND `revision` > 0)
);
--> statement-breakpoint
CREATE INDEX `account_userId_idx` ON `account` (`user_id`);
--> statement-breakpoint
CREATE INDEX `audit_events_capability_call_idx` ON `audit_events` (`capability_call_id`);
--> statement-breakpoint
CREATE INDEX `audit_events_permission_decision_idx` ON `audit_events` (`permission_decision_id`);
--> statement-breakpoint
CREATE INDEX `audit_events_request_idx` ON `audit_events` (`request_id`);
--> statement-breakpoint
CREATE INDEX `audit_events_security_window_idx` ON `audit_events` (`action`,`created_at`,`resource`);
--> statement-breakpoint
CREATE INDEX `audit_events_turn_action_idx` ON `audit_events` (`turn_id`, `action`, `created_at`, `audit_event_id`);
--> statement-breakpoint
CREATE INDEX `audit_events_vault_grant_idx` ON `audit_events` (`vault_grant_id`);
--> statement-breakpoint
CREATE INDEX `audit_events_workspace_idx` ON `audit_events` (`workspace_id`,`category`,`created_at`);
--> statement-breakpoint
CREATE INDEX `audit_events_supply_publication_idx` ON `audit_events` (`workspace_id`, `outcome`, `resource_revision`, `audit_event_id`) WHERE `supply_publication_json` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `audit_events_supply_admission_unique_idx` ON `audit_events` (json_extract(`supply_publication_json`, '$.admissionAuditEventId')) WHERE `supply_publication_json` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `command_log_channel_inbound_event_idx` ON `idempotency_requests` (request_id)
  WHERE command_name = 'channel.inbound';
--> statement-breakpoint
CREATE INDEX `command_receipts_pending_target_idx` ON `idempotency_requests` (coalesce(json_extract(scope_json,'$.approvalRequestId'),json_extract(scope_json,'$.userInputRequestId'),json_extract(scope_json,'$.pendingRequestId')));
--> statement-breakpoint
CREATE INDEX `control_executions_recovery_scope_idx` ON `control_executions` (`work_id`, `phase`)
WHERE `definition_version` = 'core-workspace-recovery/v1';
--> statement-breakpoint
CREATE UNIQUE INDEX `control_execution_steps_recovery_stage_idx`
ON `control_execution_steps` (json_extract(`invocation_json`, '$.carriage.requestId'), json_extract(`invocation_json`, '$.carriage.sequence'))
WHERE json_extract(`control_json`, '$.definitionVersion') = 'core-workspace-recovery/v1';
--> statement-breakpoint
CREATE INDEX `control_executions_containment_recent_idx`
ON `control_executions` (CAST(json_extract(`span_json`, '$.startTimeUnixNano') AS INTEGER))
WHERE `definition_version` = 'containment';
--> statement-breakpoint
CREATE INDEX `control_execution_steps_containment_clock_idx`
ON `control_execution_steps` (CAST(json_extract(`invocation_json`, '$.clock.admittedUnixNano') AS INTEGER))
WHERE json_extract(`control_json`, '$.definitionVersion') = 'containment'
AND json_extract(`control_json`, '$.kind') = 'fence';
--> statement-breakpoint
CREATE INDEX `control_execution_steps_containment_pending_idx`
ON `control_execution_steps` (`state`)
WHERE json_extract(`control_json`, '$.definitionVersion') = 'containment'
AND json_extract(`control_json`, '$.kind') = 'fence';
--> statement-breakpoint
CREATE INDEX `control_execution_steps_scope_operation_idx`
ON `control_execution_steps` (
  json_extract(`invocation_json`, '$.carriage.bindingRef'),
  json_extract(`control_json`, '$.definitionVersion'),
  json_extract(`invocation_json`, '$.carriage.operation')
)
WHERE json_extract(`invocation_json`, '$.carriage.bindingRef') IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `control_execution_steps_inspection_idx` ON `control_execution_steps` (`inspected_execution_id`, `inspected_step_id`, `execution_id`, `ordinal`);
--> statement-breakpoint
CREATE UNIQUE INDEX `control_execution_steps_invocation_idx` ON `control_execution_steps` (`invocation_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `control_execution_steps_order_idx` ON `control_execution_steps` (`execution_id`, `ordinal`);
--> statement-breakpoint
CREATE INDEX `control_execution_steps_state_idx` ON `control_execution_steps` (`execution_id`, `state`, `ordinal`);
--> statement-breakpoint
CREATE UNIQUE INDEX `openkit_access_tokens_hash_idx` ON `openkit_access_tokens` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `openkit_access_tokens_live_run_idx` ON `openkit_access_tokens` (json_extract(`run_subject_json`,'$.planId')) WHERE `run_subject_json` IS NOT NULL AND `revoked_at` IS NULL;
--> statement-breakpoint
CREATE INDEX `openkit_access_tokens_run_idx` ON `openkit_access_tokens` (json_extract(`run_subject_json`,'$.attemptId')) WHERE `run_subject_json` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `openkit_access_tokens_plan_idx` ON `openkit_access_tokens` (json_extract(`run_subject_json`,'$.planId')) WHERE `run_subject_json` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `openkit_access_tokens_owner_idx` ON `openkit_access_tokens` (`owner_user_id`,`status`);
--> statement-breakpoint
CREATE INDEX `permission_decisions_enforcement_idx` ON `permission_decisions` (`enforcement_point`,`created_at`);
--> statement-breakpoint
CREATE INDEX `permission_decisions_owner_idx` ON `permission_decisions` (`owner_scope`,`workspace_id`,`created_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `scheduler_admission_entries_non_terminal_turn_idx` ON `scheduler_admission_entries` (`turn_id`) WHERE `status` IN ('queued','admitted');
--> statement-breakpoint
CREATE INDEX `scheduler_admission_entries_queue_idx` ON `scheduler_admission_entries` (`status`,`enqueued_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `scheduler_admission_entries_attempt_scope_idx` ON `scheduler_admission_entries` (`queue_entry_id`,`workspace_id`,`thread_id`,`turn_id`);
--> statement-breakpoint
CREATE INDEX `scheduler_admission_entries_workspace_idx` ON `scheduler_admission_entries` (`workspace_id`,`status`,`enqueued_at`);
--> statement-breakpoint
CREATE INDEX `scheduler_execution_attempts_deadline_idx` ON `scheduler_execution_attempts` (`phase`, `deadline`);
--> statement-breakpoint
CREATE INDEX `scheduler_execution_attempts_lineage_idx` ON `scheduler_execution_attempts` (`workspace_id`, `thread_id`, `turn_id`, `launch_id`, `input_ref`);
--> statement-breakpoint
CREATE UNIQUE INDEX `scheduler_execution_attempts_live_launch_idx` ON `scheduler_execution_attempts` (`launch_id`) WHERE `phase` <> 'closed' AND `launch_id` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `scheduler_execution_attempts_live_thread_idx` ON `scheduler_execution_attempts` (`workspace_id`, `thread_id`) WHERE `phase` <> 'closed';
--> statement-breakpoint
CREATE UNIQUE INDEX `scheduler_execution_attempts_live_turn_idx` ON `scheduler_execution_attempts` (`turn_id`) WHERE `phase` <> 'closed';
--> statement-breakpoint
CREATE INDEX `scheduler_execution_attempts_queue_idx` ON `scheduler_execution_attempts` (`queue_entry_id`);
--> statement-breakpoint
CREATE INDEX `session_userId_idx` ON `session` (`user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_personal_workspace_id_unique` ON `users` (`personal_workspace_id`);
--> statement-breakpoint
CREATE INDEX `vault_grants_lifetime_idx` ON `vault_grants` (`lifetime`,`status`);
--> statement-breakpoint
CREATE INDEX `vault_grants_owner_idx` ON `vault_grants` (`owner_scope`,`workspace_id`,`user_id`,`status`);
--> statement-breakpoint
CREATE INDEX `vault_grants_reference_idx` ON `vault_grants` (`vault_reference_id`,`status`);
--> statement-breakpoint
CREATE INDEX `vault_injection_plans_capability_idx` ON `vault_injection_plans` (`capability_id`,`status`);
--> statement-breakpoint
CREATE INDEX `vault_injection_plans_open_idx` ON `vault_injection_plans` (`grant_id`,`grant_scope`,`grant_owner_id`,`grant_generation`) WHERE `status`='active';
--> statement-breakpoint
CREATE INDEX `vault_injection_plans_grant_idx` ON `vault_injection_plans` (`grant_id`,`status`);
--> statement-breakpoint
CREATE INDEX `vault_injection_receipts_open_idx` ON `vault_injection_receipts` (`grant_id`,`grant_scope`,`grant_owner_id`,`grant_generation`) WHERE `revocation_status`='active';
--> statement-breakpoint
CREATE INDEX `vault_injection_receipts_grant_idx` ON `vault_injection_receipts` (`grant_id`,`revocation_status`);
--> statement-breakpoint
CREATE INDEX `vault_injection_receipts_plan_idx` ON `vault_injection_receipts` (`plan_id`,`revocation_status`);
--> statement-breakpoint
CREATE INDEX `vault_injection_receipts_launch_idx` ON `vault_injection_receipts` (`launch_id`,`revocation_status`);
--> statement-breakpoint
CREATE INDEX `vault_references_writer_idx` ON `vault_references` (`reference_id`) WHERE `credential_writer_json` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `vault_references_backend_idx` ON `vault_references` (`backend_kind`,`status`);
--> statement-breakpoint
CREATE INDEX `vault_references_owner_idx` ON `vault_references` (`owner_scope`,`workspace_id`,`user_id`,`status`);
--> statement-breakpoint
CREATE INDEX `vault_use_records_actor_idx` ON `vault_use_records` (`launch_id`,`capability_call_id`);
--> statement-breakpoint
CREATE INDEX `vault_use_records_owner_idx` ON `vault_use_records` (`owner_scope`,`workspace_id`,`outcome`);
--> statement-breakpoint
CREATE INDEX `vault_use_records_reference_idx` ON `vault_use_records` (`vault_reference_id`,`material_version`,`outcome`);
--> statement-breakpoint
CREATE INDEX `vault_use_records_resolution_idx` ON `vault_use_records` (`grant_id`,`plan_id`,`receipt_id`);
--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);
--> statement-breakpoint
CREATE INDEX `workspace_registry_owner_user_id_idx` ON `workspace_registry` (`owner_user_id`);
--> statement-breakpoint
CREATE INDEX `host_desired_objects_active_idx` ON `host_desired_objects` (`target_id`, `forgotten_at`, `desired_revision`);
--> statement-breakpoint
CREATE TRIGGER `control_execution_steps_parent_prior` BEFORE INSERT ON `control_execution_steps`
WHEN NEW.`parent_step_id` IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM `control_execution_steps` WHERE `execution_id` = NEW.`execution_id` AND `step_id` = NEW.`parent_step_id` AND `ordinal` < NEW.`ordinal`
)
BEGIN SELECT RAISE(ABORT, 'Execution parent must be a prior step in the same execution.'); END;
--> statement-breakpoint
CREATE TRIGGER `control_execution_steps_root_identity` BEFORE INSERT ON `control_execution_steps`
WHEN NOT EXISTS (
  SELECT 1 FROM `control_executions` WHERE `id` = NEW.`execution_id`
    AND `work_id` = json_extract(NEW.`control_json`, '$.workId')
    AND `definition_version` = json_extract(NEW.`control_json`, '$.definitionVersion')
)
BEGIN SELECT RAISE(ABORT, 'Execution step control must match its root identity.'); END;
--> statement-breakpoint
CREATE TRIGGER `control_execution_steps_settle_once` BEFORE UPDATE ON `control_execution_steps`
WHEN OLD.`state` <> 'intent' OR NEW.`state` = 'intent'
  OR NEW.`execution_id` IS NOT OLD.`execution_id` OR NEW.`step_id` IS NOT OLD.`step_id`
  OR NEW.`schema_version` IS NOT OLD.`schema_version` OR NEW.`ordinal` IS NOT OLD.`ordinal`
  OR NEW.`parent_step_id` IS NOT OLD.`parent_step_id` OR NEW.`invocation_id` IS NOT OLD.`invocation_id`
  OR NEW.`inspected_execution_id` IS NOT OLD.`inspected_execution_id` OR NEW.`inspected_step_id` IS NOT OLD.`inspected_step_id`
  OR NEW.`invocation_json` IS NOT OLD.`invocation_json`
  OR json_remove(NEW.`control_json`, '$.outputRefs') IS NOT json_remove(OLD.`control_json`, '$.outputRefs')
  OR json_extract(NEW.`span_json`, '$.traceId') IS NOT json_extract(OLD.`span_json`, '$.traceId')
  OR json_extract(NEW.`span_json`, '$.spanId') IS NOT json_extract(OLD.`span_json`, '$.spanId')
  OR json_extract(NEW.`span_json`, '$.parentSpanId') IS NOT json_extract(OLD.`span_json`, '$.parentSpanId')
  OR json_extract(NEW.`span_json`, '$.startTimeUnixNano') IS NOT json_extract(OLD.`span_json`, '$.startTimeUnixNano')
  OR json_extract(NEW.`span_json`, '$.name') IS NOT json_extract(OLD.`span_json`, '$.name')
  OR json_extract(NEW.`span_json`, '$.kind') IS NOT json_extract(OLD.`span_json`, '$.kind')
BEGIN SELECT RAISE(ABORT, 'Execution step identity is immutable and an outcome settles once.'); END;
--> statement-breakpoint
CREATE TRIGGER `control_executions_identity_immutable` BEFORE UPDATE ON `control_executions`
WHEN NEW.`id` IS NOT OLD.`id` OR NEW.`schema_version` IS NOT OLD.`schema_version`
  OR NEW.`owner_json` IS NOT OLD.`owner_json` OR NEW.`work_id` IS NOT OLD.`work_id`
  OR NEW.`definition_version` IS NOT OLD.`definition_version` OR NEW.`input_fingerprint` IS NOT OLD.`input_fingerprint`
  OR json_extract(NEW.`span_json`, '$.traceId') IS NOT json_extract(OLD.`span_json`, '$.traceId')
  OR json_extract(NEW.`span_json`, '$.spanId') IS NOT json_extract(OLD.`span_json`, '$.spanId')
  OR json_extract(NEW.`span_json`, '$.startTimeUnixNano') IS NOT json_extract(OLD.`span_json`, '$.startTimeUnixNano')
  OR (OLD.`phase` = 'closed' AND NEW.`phase` <> 'closed')
BEGIN SELECT RAISE(ABORT, 'Execution identity is immutable and closed executions cannot reopen.'); END;
--> statement-breakpoint
CREATE TABLE `capability_calls` (
	`call_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text CHECK (`workspace_id` IS NULL),
	`thread_id` text,
	`turn_id` text,
	`item_id` text,
	`agent_id` text,
	`launch_id` text,
	`request_id` text,
	`source_ids_json` text NOT NULL DEFAULT '[]',
	`capability_id` text NOT NULL,
	`family` text NOT NULL,
	`operation` text NOT NULL,
	`status` text NOT NULL,
	`summary` text,
	`provider_ref` text,
	`service_ref` text,
	`redaction_class` text NOT NULL,
	`error_code` text,
	`started_at` text,
	`completed_at` text
, `package_snapshot_id` text, `schema_snapshot_id` text, `runtime_origin_ref` text, `runtime_cache_lineage_ref` text, `system_prompt_digest` text,
	`extensions_json` text, `schema_version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT `capability_calls_system_prompt_digest_check` CHECK (`system_prompt_digest` IS NULL OR `family` = 'llm')
);
--> statement-breakpoint
CREATE TABLE `control_product_entries` (
  `kind` text NOT NULL CHECK (`kind` IN ('item', 'event')),
  `turn_id` text NOT NULL REFERENCES `control_turns` (`id`),
  `sequence` integer NOT NULL CHECK (`sequence` > 0),
  `id` text NOT NULL,
  `revision` integer NOT NULL CHECK (`revision` > 0),
  `schema_version` integer NOT NULL CHECK (`schema_version` = 1),
  `content_json` text NOT NULL CHECK (json_valid(`content_json`)),
  `identity_json` text NOT NULL CHECK (json_valid(`identity_json`)), `read_metadata_json` text, `is_current` integer NOT NULL DEFAULT 0, `turn_admission_order` integer NOT NULL DEFAULT 0, `item_order` integer NOT NULL DEFAULT 0,
  PRIMARY KEY (`kind`, `turn_id`, `sequence`)
);
--> statement-breakpoint
CREATE TABLE `control_threads` (
  `id` text PRIMARY KEY NOT NULL,
  `workspace_id` text CHECK (`workspace_id` IS NULL),
  `status` text NOT NULL CHECK (`status` IN ('active', 'archived')),
  `schema_version` integer NOT NULL CHECK (`schema_version` = 1),
  `revision` integer NOT NULL CHECK (`revision` > 0),
  `record_json` text NOT NULL CHECK (json_valid(`record_json`))
);
--> statement-breakpoint
CREATE TABLE `control_turns` (
  `id` text PRIMARY KEY NOT NULL,
  `thread_id` text NOT NULL REFERENCES `control_threads` (`id`),
  `status` text NOT NULL CHECK (`status` IN ('Queued', 'Running', 'Waiting', 'Cancelling', 'Completed', 'Failed', 'Cancelled'))
    CHECK (`status` <> 'Cancelled' OR (json_type(`record_json`, '$.terminalReason') IS 'text' AND length(json_extract(`record_json`, '$.terminalReason')) > 0))
    CHECK (json_type(`record_json`, '$.status') IS NULL AND json_type(`record_json`, '$.lifecycleState') IS NULL AND json_type(`record_json`, '$.launchId') IS NULL),
  `schema_version` integer NOT NULL CHECK (`schema_version` = 1),
  `revision` integer NOT NULL CHECK (`revision` > 0),
  `record_json` text NOT NULL CHECK (json_valid(`record_json`))
, `admission_order` integer NOT NULL DEFAULT 0 CHECK (`admission_order` >= 0 AND `admission_order` <= 9007199254740991), `thread_read_order` integer NOT NULL DEFAULT 0);
--> statement-breakpoint
CREATE TABLE `control_work_observations` (
  `turn_id` text NOT NULL REFERENCES `control_turns` (`id`),
  `sequence` integer NOT NULL CHECK (`sequence` > 0),
  `id` text NOT NULL,
  `schema_version` integer NOT NULL CHECK (`schema_version` = 1),
  `record_json` text NOT NULL CHECK (json_valid(`record_json`)),
  `content` blob,
  PRIMARY KEY (`turn_id`, `sequence`),
  UNIQUE (`turn_id`, `id`)
);
--> statement-breakpoint
CREATE TABLE `evidence_bundles` (
  `evidence_bundle_id` text PRIMARY KEY NOT NULL,
  `workspace_id` text CHECK (`workspace_id` IS NULL),
  `thread_id` text,
  `goal_id` text,
  `turn_id` text,
  `launch_id` text,
  `backend_type` text,
  `source_kind` text NOT NULL,
  `summary` text NOT NULL,
  `raw_evidence_refs_json` text NOT NULL,
  `redacted_evidence_refs_json` text NOT NULL,
  `content_digests_json` text NOT NULL,
  `retention_class` text NOT NULL,
  `sensitivity_class` text NOT NULL,
  `import_status` text NOT NULL,
  `required_features_json` text NOT NULL,
  `created_at` text NOT NULL
, `schema_version` integer DEFAULT 1 NOT NULL);
--> statement-breakpoint
CREATE TABLE `usage_records` (
	`usage_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text CHECK (`workspace_id` IS NULL),
	`thread_id` text,
	`turn_id` text,
	`item_id` text,
	`capability_call_id` text,
	`request_id` text,
	`agent_id` text,
	`launch_id` text,
	`source_ids_json` text NOT NULL DEFAULT '[]',
	`category` text NOT NULL,
	`unit` text NOT NULL,
	`quantity` real NOT NULL,
	`model_id` text,
	`provider_ref` text,
	`source` text,
	`recorded_at` text NOT NULL
, `responsible_user_id` text, `schema_version` integer DEFAULT 1 NOT NULL, `provider_model` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `capability_calls_idempotency_idx` ON `capability_calls` (`request_id`,`family`,`operation`);
--> statement-breakpoint
CREATE INDEX `capability_calls_thread_idx` ON `capability_calls` (`thread_id`,`turn_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `control_items_causation_idx` ON `control_product_entries` (json_extract(identity_json,'$.causationId')) WHERE kind='item' AND is_current=1;
--> statement-breakpoint
CREATE INDEX `control_items_request_idx` ON `control_product_entries` (json_extract(read_metadata_json,'$.requestId')) WHERE kind='item' AND is_current=1;
--> statement-breakpoint
CREATE INDEX `control_items_thread_actor_idx` ON `control_product_entries` (json_extract(identity_json, '$.threadId'), json_extract(identity_json, '$.actor.id')) WHERE kind='item' AND revision=1;
--> statement-breakpoint
CREATE INDEX `control_items_thread_read_idx` ON `control_product_entries` (json_extract(identity_json,'$.threadId'),json_extract(identity_json,'$.type'),turn_admission_order,item_order) WHERE kind='item' AND is_current=1;
--> statement-breakpoint
CREATE INDEX `control_items_turn_status_idx` ON `control_product_entries` (turn_id,json_extract(identity_json,'$.type'),json_extract(read_metadata_json,'$.status'),item_order) WHERE kind='item' AND is_current=1;
--> statement-breakpoint
CREATE INDEX `control_items_turn_type_idx` ON `control_product_entries` (`turn_id`, json_extract(identity_json, '$.type'), `sequence`) WHERE kind='item' AND revision=1;
--> statement-breakpoint
CREATE UNIQUE INDEX `control_product_current_idx` ON `control_product_entries` (`kind`,`id`) WHERE is_current=1;
--> statement-breakpoint
CREATE UNIQUE INDEX `control_product_entries_revision_idx` ON `control_product_entries` (`kind`, `id`, `revision`);
--> statement-breakpoint
CREATE UNIQUE INDEX `control_turns_active_thread_idx` ON `control_turns` (`thread_id`) WHERE `status` IN ('Queued', 'Running', 'Waiting', 'Cancelling');
--> statement-breakpoint
CREATE UNIQUE INDEX `control_turns_admission_order_idx` ON `control_turns` (`admission_order`);
--> statement-breakpoint
CREATE INDEX `control_turns_thread_admission_idx` ON `control_turns` (`thread_id`, `admission_order`);
--> statement-breakpoint
CREATE INDEX `control_turns_thread_idx` ON `control_turns` (`thread_id`, `id`);
--> statement-breakpoint
CREATE INDEX `control_turns_thread_read_order_idx` ON `control_turns` (`thread_id`,`thread_read_order`);
--> statement-breakpoint
CREATE INDEX `evidence_bundles_status_idx` ON `evidence_bundles` (`import_status`,`retention_class`);
--> statement-breakpoint
CREATE INDEX `evidence_bundles_thread_idx` ON `evidence_bundles` (`thread_id`,`turn_id`);
--> statement-breakpoint
CREATE INDEX `usage_records_capability_call_idx` ON `usage_records` (`capability_call_id`);
--> statement-breakpoint
CREATE INDEX `usage_records_thread_idx` ON `usage_records` (`thread_id`,`turn_id`,`recorded_at`);
--> statement-breakpoint
CREATE TRIGGER control_product_read_index_insert AFTER INSERT ON control_product_entries BEGIN
  UPDATE control_product_entries SET is_current=0 WHERE kind=NEW.kind AND id=NEW.id AND is_current=1;
  UPDATE control_product_entries SET is_current=1,
    turn_admission_order=(SELECT admission_order FROM control_turns WHERE id=NEW.turn_id),
    item_order=(SELECT sequence FROM control_product_entries WHERE kind=NEW.kind AND id=NEW.id AND revision=1)
    WHERE rowid=NEW.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER `control_turns_assign_admission_order` AFTER INSERT ON `control_turns`
WHEN NEW.admission_order = 0
BEGIN
  UPDATE control_turns SET admission_order = (SELECT max(admission_order) + 1 FROM control_turns) WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER `control_turns_keep_admission_order` BEFORE UPDATE OF admission_order ON `control_turns`
WHEN OLD.admission_order > 0 AND NEW.admission_order != OLD.admission_order
BEGIN
  SELECT RAISE(ABORT, 'Turn admission order is immutable');
END;
--> statement-breakpoint
CREATE TRIGGER control_turns_read_order_delete AFTER DELETE ON control_turns BEGIN
  UPDATE control_turns SET thread_read_order=thread_read_order-1 WHERE thread_id=OLD.thread_id AND thread_read_order>OLD.thread_read_order;
END;
--> statement-breakpoint
CREATE TRIGGER control_turns_read_order_insert AFTER INSERT ON control_turns BEGIN
  UPDATE control_turns SET thread_read_order=(SELECT coalesce(max(thread_read_order),0)+1 FROM control_turns WHERE thread_id=NEW.thread_id AND id<>NEW.id) WHERE id=NEW.id;
END;
--> statement-breakpoint
CREATE TABLE `lifecycle_original_commits` (
  `original_key` text PRIMARY KEY NOT NULL,
  `owner_module` text NOT NULL,
  `object_name` text NOT NULL,
  `edge_id` text,
  `request_id` text,
  `committed_state` text NOT NULL,
  `intent_json` text NOT NULL,
  `receipt_digest` text NOT NULL,
  `committed_at` text NOT NULL,
  `acknowledged_at` text,
  `expires_at` text,
  `receipt_seq` integer
);
--> statement-breakpoint
CREATE INDEX `lifecycle_original_commits_request_idx` ON `lifecycle_original_commits` (`request_id`);
--> statement-breakpoint
CREATE TABLE channel_account_bindings (
  revision TEXT PRIMARY KEY NOT NULL,
  channel_kind TEXT NOT NULL CHECK (channel_kind = 'discord'),
  external_account_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  paired_at INTEGER NOT NULL,
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX channel_bindings_active_account
  ON channel_account_bindings(channel_kind, external_account_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX channel_bindings_active_user
  ON channel_account_bindings(channel_kind, user_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE channel_pairing_challenges (
  digest TEXT PRIMARY KEY NOT NULL,
  channel_kind TEXT NOT NULL CHECK (channel_kind = 'discord'),
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
--> statement-breakpoint
CREATE INDEX channel_pairing_open_user
  ON channel_pairing_challenges(channel_kind, user_id) WHERE consumed_at IS NULL;
--> statement-breakpoint
CREATE TABLE channel_disclosures (
  token_digest TEXT PRIMARY KEY NOT NULL,
  channel_kind TEXT NOT NULL CHECK (channel_kind = 'discord'),
  external_account_id TEXT NOT NULL,
  binding_revision TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  pending_request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'user-input')),
  content_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE notification_attention (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('approval-request', 'user-input-request', 'security-notice')),
  request_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL,
  channel TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, thread_id, source_kind, request_id, recipient_user_id)
);
--> statement-breakpoint
CREATE INDEX notification_attention_recipient
  ON notification_attention(recipient_user_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE TABLE notification_delivery_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attention_id TEXT NOT NULL REFERENCES notification_attention(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed-no-send', 'delivery-unknown')),
  failure_code TEXT CHECK (failure_code IN ('authority-unavailable', 'transport-refused', 'transport-unknown', 'restart')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  CHECK ((status = 'sending' AND finished_at IS NULL AND failure_code IS NULL)
    OR (status = 'sent' AND finished_at IS NOT NULL AND failure_code IS NULL)
    OR (status = 'failed-no-send' AND finished_at IS NOT NULL AND failure_code IS NOT NULL AND failure_code IN ('authority-unavailable', 'transport-refused'))
    OR (status = 'delivery-unknown' AND finished_at IS NOT NULL AND failure_code IS NOT NULL AND failure_code IN ('transport-unknown', 'restart')))
);
--> statement-breakpoint
CREATE INDEX notification_attempt_attention
  ON notification_delivery_attempts(attention_id, id DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX notification_one_active_attempt
  ON notification_delivery_attempts(attention_id) WHERE status = 'sending';
