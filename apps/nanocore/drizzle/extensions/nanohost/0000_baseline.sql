CREATE TABLE `harness_handle_image_digests` (
	`harness_handle_id` text NOT NULL,
	`image_digest` text NOT NULL,
	`copied_at` text NOT NULL,
	PRIMARY KEY (`harness_handle_id`, `image_digest`)
);
--> statement-breakpoint
CREATE TABLE `harness_handles` (
	`harness_handle_id` text PRIMARY KEY NOT NULL,
	`harness_instance_id` text NOT NULL REFERENCES `harness_instance_records`(`harness_instance_id`) ON DELETE CASCADE,
	`launch_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`binding_compatibility_key` text NOT NULL,
	`effective_setup_generation` integer NOT NULL,
	`native_handle_state` text NOT NULL,
	`native_handle_digest` text,
	`next_turn_sequence` integer NOT NULL,
	`cleanup_state` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`image_digest` text NOT NULL,
	`native_environment_json` text,
	`native_environment_applied` integer DEFAULT 0 NOT NULL,
	`inference_loopback_credential_digest` text,
	`capability_loopback_credential_digest` text,
	`runtime_env_check_versions_json` text, `schema_version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT `harness_handles_loopback_digest_check` CHECK ((`inference_loopback_credential_digest` IS NULL) = (`capability_loopback_credential_digest` IS NULL) AND (`inference_loopback_credential_digest` IS NULL OR `inference_loopback_credential_digest` <> `capability_loopback_credential_digest`)),
	CONSTRAINT `harness_handles_setup_generation_check` CHECK (`effective_setup_generation` >= 1),
	CONSTRAINT `harness_handles_turn_sequence_check` CHECK (`next_turn_sequence` >= 0)
);
--> statement-breakpoint
CREATE TABLE `harness_instance_records` (
	`harness_instance_id` text PRIMARY KEY NOT NULL,
	`sandbox_runtime_id` text NOT NULL REFERENCES `sandbox_runtime_records`(`sandbox_runtime_id`) ON DELETE CASCADE,
	`harness_binding_ref` text NOT NULL,
	`harness_compatibility_key` text NOT NULL,
	`runtime_family` text NOT NULL,
	`adapter_id` text NOT NULL,
	`adapter_version` text NOT NULL,
	`protocol_version` integer NOT NULL,
	`capabilities_json` text NOT NULL,
	`max_open_sessions` integer NOT NULL,
	`max_active_turns` integer NOT NULL,
	`open_session_count` integer NOT NULL,
	`active_turn_count` integer NOT NULL,
	`lifecycle_state` text NOT NULL,
	`drain_state` text NOT NULL,
	`next_sequence` integer NOT NULL,
	`operation_state` text NOT NULL,
	`operation_id` text,
	`operation_sequence` integer,
	`operation` text,
	`command_body_json` text,
	`command_fingerprint` text,
	`result_json` text,
	`result_fingerprint` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL, `schema_version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT `harness_instance_records_protocol_check` CHECK (`protocol_version` = 1),
	CONSTRAINT `harness_instance_records_open_capacity_check` CHECK (`max_open_sessions` >= 2 AND `open_session_count` >= 0 AND `open_session_count` <= `max_open_sessions`),
	CONSTRAINT `harness_instance_records_turn_capacity_check` CHECK (`max_active_turns` >= 1 AND `active_turn_count` >= 0 AND `active_turn_count` <= `max_active_turns`)
);
--> statement-breakpoint
CREATE TABLE `nanohost_integration_identities` (
	`identity_id` text PRIMARY KEY NOT NULL,
	`deployment_id` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`decommissioned_at` text
);
--> statement-breakpoint
CREATE TABLE `nanohost_runtime_targets` (
	`target_id` text PRIMARY KEY NOT NULL,
	`identity_id` text NOT NULL,
	`deployment_id` text NOT NULL,
	`connection_generation` integer NOT NULL,
	`predecessor_fenced` integer NOT NULL,
	`ready` integer NOT NULL,
	`fresh_empty` integer NOT NULL,
	`physical_epoch` text,
	`receipt_store_id` text,
	`observed_at` text NOT NULL,
	`slot_count` integer NOT NULL,
	`last_fresh_ready_at` text,
	`vault_epoch_fence_json` text, `lifecycle_state` text DEFAULT 'Unreachable' NOT NULL CHECK (`lifecycle_state` IN ('Online', 'Unreachable', 'Fenced')), `reattach_pending` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `nanohost_ready_online` CHECK (`ready` = 0 OR `lifecycle_state` = 'Online')
);
--> statement-breakpoint
CREATE TABLE `nanohost_physical_epochs` (
	`deployment_id` text NOT NULL,
	`runtime_target_id` text NOT NULL REFERENCES `nanohost_runtime_targets`(`target_id`) ON DELETE CASCADE,
	`physical_epoch` text NOT NULL,
	`closed_up_to_generation` integer NOT NULL DEFAULT 0 CHECK (`closed_up_to_generation` BETWEEN 0 AND 9007199254740991),
	`fenced_by_epoch` text,
	`fence_proof_ref` text,
	PRIMARY KEY (`deployment_id`, `runtime_target_id`, `physical_epoch`),
	CHECK ((`fenced_by_epoch` IS NULL AND `fence_proof_ref` IS NULL) OR (`fenced_by_epoch` IS NOT NULL AND `fenced_by_epoch` <> `physical_epoch` AND `fence_proof_ref` IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE `nanohost_transport_tokens` (
	`token_id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`owner_nanohost_identity_id` text NOT NULL,
	`token_type` text NOT NULL,
	`scope` text NOT NULL,
	`deployment_id` text NOT NULL,
	`status` text NOT NULL,
	`issued_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`revoked_at` text,
	`predecessor_token_id` text,
	`rotation_overlap_expires_at` text,
	`responsible_server_admin_actor_id` text NOT NULL,
	`last_used_at` text,
	`last_used_channel` text,
	`last_used_source` text
);
--> statement-breakpoint
CREATE TABLE `sandbox_participants` (
	`workspace_id` text NOT NULL,
	`db_generation` integer NOT NULL CHECK (`db_generation` > 0),
	`sandbox_id` text NOT NULL,
	`sandbox_incarnation` text NOT NULL,
	`participant_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`run_occurrence_id` text NOT NULL,
	`turn_occupied` integer DEFAULT 0 NOT NULL CHECK (`turn_occupied` IN (0, 1)),
	`task_id` text,
	`goal_id` text,
	`principal_id` text NOT NULL,
	`role` text NOT NULL,
	`sharing_group` text NOT NULL,
	`exposure_digest` text NOT NULL,
	`exposure_version` text NOT NULL,
	`physical_group_id` text NOT NULL,
	`original_launch_ref` text NOT NULL UNIQUE,
	`launch_spec_digest` text NOT NULL,
	`original_placement_ref` text NOT NULL,
	`attempt_id` text NOT NULL,
	`volume_id` text,
	`volume_generation` integer,
	`storage_ref` text,
	`attachment_generation` integer,
	`work_slot_ref` text,
	`harness_handle_id` text NOT NULL,
	`harness_instance_id` text NOT NULL,
	`harness_sequence` integer NOT NULL,
	`state` text NOT NULL CHECK (`state` IN ('claimed', 'closing', 'disposed')),
	`schema_version` integer NOT NULL,
	PRIMARY KEY (`workspace_id`, `db_generation`, `sandbox_id`, `sandbox_incarnation`, `participant_id`),
	CHECK ((`volume_id` IS NULL AND `volume_generation` IS NULL AND `storage_ref` IS NULL AND `attachment_generation` IS NULL AND `work_slot_ref` IS NULL) OR
	       (`volume_id` IS NOT NULL AND `volume_generation` IS NOT NULL AND `storage_ref` IS NOT NULL AND `attachment_generation` IS NOT NULL AND `work_slot_ref` IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE `sandbox_runtime_records` (
	`sandbox_runtime_id` text PRIMARY KEY NOT NULL,
	`runtime_target_id` text NOT NULL REFERENCES `nanohost_runtime_targets`(`target_id`) ON DELETE RESTRICT,
	`origin_physical_epoch` text NOT NULL,
	`sandbox_binding_ref` text NOT NULL,
	`sandbox_integration_binding_ref` text NOT NULL,
	`sandbox_compatibility_key` text NOT NULL,
	`image_digest` text NOT NULL,
	`environment_class` text NOT NULL,
	`max_open_sessions` integer NOT NULL,
	`max_harnesses` integer NOT NULL,
	`max_active_turns` integer NOT NULL,
	`lifecycle_state` text NOT NULL CHECK (`lifecycle_state` IN ('allocating', 'open', 'closing', 'lost', 'stopped')),
	`health_state` text NOT NULL CHECK (`health_state` IN ('allocating', 'ready', 'unknown')),
	`drain_state` text NOT NULL CHECK (`drain_state` IN ('accepting', 'draining')),
	`cleanup_state` text NOT NULL CHECK (`cleanup_state` IN ('clean', 'unknown')),
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL, `create_request_id` text, `alloc_deadline_at` text, `stop_request_id` text, `stop_deadline_at` text, `first_send_state` text CHECK (`first_send_state` IN ('unsent', 'sent')), `membership_revision` integer DEFAULT 0 NOT NULL, `whole_retirement_pinned` integer DEFAULT 0 NOT NULL, `adoption_boot_id` text, `adoption_membership_revision` integer, `delete_repeat_count` integer DEFAULT 0 NOT NULL, `delete_next_repeat_at` text, `idle_expires_at` text,
	CONSTRAINT `sandbox_runtime_records_cleanup_check` CHECK ((`cleanup_state` = 'unknown') = (`lifecycle_state` = 'lost')),
	CONSTRAINT `sandbox_runtime_records_open_capacity_check` CHECK (`max_open_sessions` >= 2),
	CONSTRAINT `sandbox_runtime_records_harness_capacity_check` CHECK (`max_harnesses` >= 2),
	CONSTRAINT `sandbox_runtime_records_turn_capacity_check` CHECK (`max_active_turns` >= 1)
);
--> statement-breakpoint
CREATE TABLE `worker_backend_sessions` (
	`attempt_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`launch_id` text NOT NULL,
	`package_snapshot_id` text NOT NULL,
	`backend_kind` text NOT NULL,
	`deployment_id` text NOT NULL,
	`backend_version` text,
	`worker_image` text,
	`placement` text,
	`backend_session_id` text NOT NULL,
	`staging_directory_ref` text NOT NULL,
	`transient_provider_instance_id` text,
	`workspace_handoff_state` text NOT NULL,
	`state` text NOT NULL,
	`physical_cleaned_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`runtime_target_id` text,
	`origin_physical_epoch` text NOT NULL,
	`backend_lineage_json` text,
	`sandbox_binding_ref` text,
	`original_placement_json` text,
	`worker_route_binding_json` text,
	`worker_recovery_json` text,
	`schema_version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT `worker_backend_sessions_recovery_v1_check` CHECK (
		`worker_recovery_json` IS NULL OR (json_valid(`worker_recovery_json`) AND json_extract(`worker_recovery_json`, '$.version') IS 1)
	),
	CONSTRAINT `worker_backend_sessions_route_binding_v1_check` CHECK (
		`worker_route_binding_json` IS NULL OR (json_valid(`worker_route_binding_json`) AND json_extract(`worker_route_binding_json`, '$.version') IS 1)
	)
);
--> statement-breakpoint
CREATE TABLE `worker_control_records` (
	`workspace_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`launch_id` text NOT NULL,
	`package_snapshot_id` text NOT NULL,
	`request_id` text,
	`operation` text NOT NULL,
	`record_key` text NOT NULL,
	`sequence` integer,
	`record_json` text NOT NULL,
	`accepted_at` text NOT NULL, `schema_version` integer DEFAULT 1 NOT NULL,
	PRIMARY KEY(`launch_id`, `package_snapshot_id`, `operation`, `record_key`)
);
--> statement-breakpoint
CREATE TABLE `worker_control_rejected_evidence` (
	`rejection_id` text NOT NULL PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`launch_id` text NOT NULL,
	`package_snapshot_id` text NOT NULL,
	`request_id` text,
	`route` text NOT NULL,
	`operation` text NOT NULL,
	`error_code` text NOT NULL,
	`http_status` integer NOT NULL,
	`message` text NOT NULL,
	`rejected_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `worker_control_sequence_fingerprints` (
	`workspace_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`turn_id` text NOT NULL,
	`launch_id` text NOT NULL,
	`package_snapshot_id` text NOT NULL,
	`request_id` text,
	`operation` text NOT NULL,
	`sequence` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`accepted_at` text NOT NULL,
	PRIMARY KEY(`launch_id`, `package_snapshot_id`, `operation`, `sequence`)
);
--> statement-breakpoint
CREATE TABLE `worker_image_settlements` (
  `request_id` text PRIMARY KEY NOT NULL,
  `operation` text NOT NULL CHECK (`operation` IN ('image.acquire', 'image.build')),
  `authored_artifact_id` text NOT NULL,
  `authored_artifact_version` integer NOT NULL CHECK (`authored_artifact_version` = 1),
  `authored_content_digest` text NOT NULL,
  `input_digest` text NOT NULL,
  `outcome` text NOT NULL,
  `image_digest` text,
  `failure_code` text,
	`native_environment_json` text,
  `created_at` text NOT NULL, `schema_version` integer DEFAULT 1 NOT NULL,
  CHECK ((`outcome` = 'success' AND `image_digest` IS NOT NULL AND `failure_code` IS NULL)
      OR (`outcome` = 'failure' AND `image_digest` IS NULL AND `failure_code` = 'effect_failed'))
);
--> statement-breakpoint
CREATE TABLE `worker_retirement_coverage` (
	`retirement_ref` text NOT NULL,
	`member_key` text NOT NULL,
	`physical_key` text NOT NULL,
	`record_json` text NOT NULL,
	`schema_version` integer NOT NULL CHECK (`schema_version` = 1),
	PRIMARY KEY (`retirement_ref`, `member_key`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_retirement_coverage_original` ON `worker_retirement_coverage` (`physical_key`) WHERE `member_key` = 'original';
--> statement-breakpoint
CREATE TABLE `worker_storage_bindings` (
	`storage_ref` text PRIMARY KEY NOT NULL,
	`runtime_target_id` text NOT NULL REFERENCES `nanohost_runtime_targets`(`target_id`) ON DELETE RESTRICT,
	`deployment_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`scope_digest` text NOT NULL,
	`layout_digest` text NOT NULL,
	`layout_family` text,
	`layout_version` text,
	`platform_os` text NOT NULL,
	`platform_architecture` text NOT NULL,
	`owner_uid` integer NOT NULL,
	`owner_gid` integer NOT NULL,
	`working_directory` text NOT NULL,
	`targets_json` text NOT NULL,
	`revision` integer NOT NULL,
	`attachment_generation` integer NOT NULL,
	`state` text NOT NULL,
	`current_work_slot_ref` text,
	`current_sandbox_binding_ref` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`purged_at` text, `schema_version` integer DEFAULT 1 NOT NULL, `writer_hold` integer DEFAULT 0 NOT NULL, `delete_request_id` text, `delete_deadline_at` text, `host_store_id` text, `delete_loss_reason` text,
	CONSTRAINT `worker_storage_bindings_revision_check` CHECK (`revision` >= 1),
	CONSTRAINT `worker_storage_bindings_generation_check` CHECK (`attachment_generation` >= 0),
	CONSTRAINT `worker_storage_bindings_owner_check` CHECK (`owner_uid` >= 0 AND `owner_gid` >= 0),
	CONSTRAINT `worker_storage_bindings_state_check` CHECK (`state` IN ('idle', 'attached', 'unknown', 'purge-pending', 'purged')),
	CONSTRAINT `worker_storage_bindings_attachment_check` CHECK (
		(`state` = 'attached' AND `current_sandbox_binding_ref` IS NOT NULL AND `current_work_slot_ref` IS NOT NULL)
		OR (`state` = 'unknown' AND `current_work_slot_ref` IS NOT NULL)
		OR (`state` <> 'attached' AND `current_sandbox_binding_ref` IS NULL AND `current_work_slot_ref` IS NULL)
	),
	CONSTRAINT `worker_storage_bindings_purge_check` CHECK ((`state` = 'purged') = (`purged_at` IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE `worker_storage_contributors` (
	`contributor_ref` text PRIMARY KEY NOT NULL,
	`storage_ref` text NOT NULL REFERENCES `worker_storage_bindings`(`storage_ref`) ON DELETE CASCADE,
	`attachment_generation` integer NOT NULL,
	`workspace_id` text NOT NULL,
	`responsible_user_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`reservation_launch_id` text,
	`goal_id` text,
	`task_id` text,
	`purpose` text NOT NULL,
	`work_slot_ref` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `worker_storage_contributors_generation_check` CHECK (`attachment_generation` >= 1),
	CONSTRAINT `worker_storage_contributors_purpose_check` CHECK (`purpose` IN ('work', 'independent-review'))
);
--> statement-breakpoint
CREATE INDEX harness_handles_harness_idx ON harness_handles (harness_instance_id);
--> statement-breakpoint
CREATE INDEX sandbox_participants_thread_idx ON sandbox_participants(workspace_id,db_generation,thread_id,state);
--> statement-breakpoint
CREATE INDEX sandbox_participants_handle_idx ON sandbox_participants(harness_handle_id,harness_instance_id,state);
--> statement-breakpoint
CREATE VIEW participant_launches AS
 SELECT p.*, json_extract(c.intent_json,'$.launchId') AS launch_id
 FROM sandbox_participants p LEFT JOIN lifecycle_original_commits c
 ON c.original_key='participant-join:'||p.original_launch_ref;
--> statement-breakpoint
CREATE VIEW harness_residency AS
  SELECT b.*, p.participant_id, p.run_occurrence_id, e.committed_at AS run_end_at, p.state AS participant_state, p.db_generation, p.sandbox_incarnation,
    CASE WHEN p.turn_occupied = 1 THEN p.turn_id END AS occupied_turn_id,
    CASE WHEN p.turn_occupied = 1 THEN p.attempt_id END AS occupied_attempt_id
  FROM harness_handles b
  LEFT JOIN sandbox_participants p ON p.harness_handle_id=b.harness_handle_id
    AND p.harness_instance_id=b.harness_instance_id AND p.workspace_id=b.workspace_id AND p.thread_id=b.thread_id
    AND p.state IN ('claimed','closing')
  LEFT JOIN lifecycle_original_commits e
    ON e.original_key='participant-run-end:'||p.run_occurrence_id||':'||p.participant_id
    AND e.object_name='SandboxParticipant' AND e.committed_state='Released'
    AND json_extract(e.intent_json,'$.incarnationId')=p.sandbox_incarnation
    AND json_extract(e.intent_json,'$.dbGeneration')=p.db_generation
    AND json_extract(e.intent_json,'$.workspaceId')=p.workspace_id;
--> statement-breakpoint
CREATE UNIQUE INDEX `harness_handles_launch_idx` ON `harness_handles` (`launch_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `harness_instance_records_binding_idx` ON `harness_instance_records` (`harness_binding_ref`);
--> statement-breakpoint
CREATE UNIQUE INDEX `harness_instance_records_compatibility_idx` ON `harness_instance_records` (`sandbox_runtime_id`,`harness_compatibility_key`);
--> statement-breakpoint
CREATE UNIQUE INDEX `nanohost_transport_tokens_hash_idx` ON `nanohost_transport_tokens` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `nanohost_transport_tokens_owner_idx` ON `nanohost_transport_tokens` (`owner_nanohost_identity_id`,`deployment_id`,`status`);
--> statement-breakpoint
CREATE UNIQUE INDEX `sandbox_runtime_records_binding_idx` ON `sandbox_runtime_records` (`sandbox_binding_ref`);
--> statement-breakpoint
CREATE UNIQUE INDEX `sandbox_runtime_records_integration_binding_idx` ON `sandbox_runtime_records` (`sandbox_integration_binding_ref`);
--> statement-breakpoint
CREATE INDEX `sandbox_runtime_records_target_idx` ON `sandbox_runtime_records` (`runtime_target_id`,`lifecycle_state`);
--> statement-breakpoint
CREATE INDEX `worker_backend_sessions_backend_session_idx` ON `worker_backend_sessions` (`backend_session_id`);
--> statement-breakpoint
CREATE INDEX `worker_backend_sessions_lineage_idx` ON `worker_backend_sessions` (`workspace_id`,`thread_id`,`turn_id`,`launch_id`,`package_snapshot_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_backend_sessions_package_idx` ON `worker_backend_sessions` (`package_snapshot_id`);
--> statement-breakpoint
CREATE INDEX `worker_backend_sessions_sandbox_binding_idx` ON `worker_backend_sessions` (`sandbox_binding_ref`) WHERE `sandbox_binding_ref` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_backend_sessions_staging_idx` ON `worker_backend_sessions` (`staging_directory_ref`);
--> statement-breakpoint
CREATE INDEX `worker_backend_sessions_state_idx` ON `worker_backend_sessions` (`state`,`updated_at`);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_backend_sessions_transient_provider_idx` ON `worker_backend_sessions` (`transient_provider_instance_id`) WHERE `transient_provider_instance_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `worker_control_records_scope_idx` ON `worker_control_records` (`workspace_id`,`thread_id`,`turn_id`,`launch_id`,`package_snapshot_id`,`operation`,`record_key`);
--> statement-breakpoint
CREATE INDEX `worker_control_rejected_evidence_scope_idx` ON `worker_control_rejected_evidence` (`workspace_id`,`thread_id`,`turn_id`,`launch_id`,`package_snapshot_id`,`operation`,`error_code`);
--> statement-breakpoint
CREATE INDEX `worker_control_sequence_fingerprints_scope_idx` ON `worker_control_sequence_fingerprints` (`workspace_id`,`thread_id`,`turn_id`,`launch_id`,`package_snapshot_id`,`operation`,`sequence`);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_storage_bindings_current_sandbox_idx` ON `worker_storage_bindings` (`current_sandbox_binding_ref`);
--> statement-breakpoint
CREATE INDEX `worker_storage_bindings_target_idx` ON `worker_storage_bindings` (`runtime_target_id`,`state`);
--> statement-breakpoint
CREATE INDEX `worker_storage_bindings_workspace_idx` ON `worker_storage_bindings` (`workspace_id`,`state`);
--> statement-breakpoint
CREATE INDEX `worker_storage_contributors_audience_idx` ON `worker_storage_contributors` (`workspace_id`,`responsible_user_id`,`thread_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_storage_contributors_reservation_idx` ON `worker_storage_contributors` (`storage_ref`,`attachment_generation`) WHERE `reservation_launch_id` IS NOT NULL;
--> statement-breakpoint
CREATE INDEX `worker_storage_contributors_generation_idx` ON `worker_storage_contributors` (`storage_ref`,`attachment_generation`);
--> statement-breakpoint
CREATE INDEX `worker_storage_contributors_slot_idx` ON `worker_storage_contributors` (`storage_ref`,`work_slot_ref`);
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
	`committed_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `lifecycle_original_commits_request_idx` ON `lifecycle_original_commits` (`request_id`);
--> statement-breakpoint
CREATE TABLE `nanohost_desired_revisions` (
	`target_id` text PRIMARY KEY NOT NULL REFERENCES `nanohost_runtime_targets`(`target_id`) ON DELETE CASCADE,
	`revision` integer DEFAULT 0 NOT NULL CHECK (`revision` BETWEEN 0 AND 9007199254740991),
	`last_sync_epoch` text,
	`last_sync_generation` integer,
	`last_sync_seq` integer,
	`last_sync_digest` text,
	`updated_at` text NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1)
);
--> statement-breakpoint
CREATE TABLE `nanohost_desired_objects` (
	`target_id` text NOT NULL REFERENCES `nanohost_runtime_targets`(`target_id`) ON DELETE CASCADE,
	`object_id` text NOT NULL,
	`kind` text NOT NULL CHECK (`kind` IN ('image', 'sandbox', 'storage', 'transfer')),
	`want` text NOT NULL CHECK (`want` IN ('run', 'absent', 'forget')),
	`spec_json` text NOT NULL CHECK (json_valid(`spec_json`) AND json_type(`spec_json`) = 'object'),
	`spec_digest` text NOT NULL,
	`desired_revision` integer NOT NULL CHECK (`desired_revision` BETWEEN 1 AND 9007199254740991),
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
CREATE INDEX `nanohost_desired_objects_active_idx` ON `nanohost_desired_objects` (`target_id`, `forgotten_at`, `desired_revision`);
--> statement-breakpoint
CREATE TABLE `nanohost_object_blobs` (
	`digest` text PRIMARY KEY NOT NULL CHECK (`digest` GLOB 'sha256:*' AND length(`digest`) = 71),
	`byte_length` integer NOT NULL CHECK (`byte_length` BETWEEN 1 AND 262144),
	`content_base64` text NOT NULL,
	`created_at` text NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1)
);
