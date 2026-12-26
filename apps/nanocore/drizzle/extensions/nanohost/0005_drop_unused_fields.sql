DROP TABLE `receipt_prune_horizon`;
--> statement-breakpoint
DROP VIEW harness_residency;
--> statement-breakpoint
CREATE TABLE `new_harness_handles` (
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
	`schema_version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT `harness_handles_setup_generation_check` CHECK (`effective_setup_generation` >= 1),
	CONSTRAINT `harness_handles_turn_sequence_check` CHECK (`next_turn_sequence` >= 0)
);
--> statement-breakpoint
INSERT INTO `new_harness_handles` (
  harness_handle_id, harness_instance_id, launch_id,
  workspace_id, thread_id, binding_compatibility_key,
  effective_setup_generation, native_handle_state, native_handle_digest,
  next_turn_sequence, cleanup_state, created_at,
  updated_at, image_digest, native_environment_json,
  native_environment_applied, schema_version
)
SELECT
  harness_handle_id, harness_instance_id, launch_id,
  workspace_id, thread_id, binding_compatibility_key,
  effective_setup_generation, native_handle_state, native_handle_digest,
  next_turn_sequence, cleanup_state, created_at,
  updated_at, image_digest, native_environment_json,
  native_environment_applied, schema_version
FROM `harness_handles`;
--> statement-breakpoint
DROP TABLE `harness_handles`;
--> statement-breakpoint
ALTER TABLE `new_harness_handles` RENAME TO `harness_handles`;
--> statement-breakpoint
CREATE INDEX harness_handles_harness_idx ON harness_handles (harness_instance_id);
--> statement-breakpoint
CREATE UNIQUE INDEX `harness_handles_launch_idx` ON `harness_handles` (`launch_id`);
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
ALTER TABLE `harness_instance_records` DROP COLUMN `operation_sequence`;
--> statement-breakpoint
ALTER TABLE `harness_instance_records` DROP COLUMN `command_body_json`;
--> statement-breakpoint
ALTER TABLE `harness_instance_records` DROP COLUMN `command_fingerprint`;
--> statement-breakpoint
CREATE TABLE `new_worker_backend_sessions` (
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
	`schema_version` integer DEFAULT 1 NOT NULL,
	CONSTRAINT `worker_backend_sessions_route_binding_v1_check` CHECK (
		`worker_route_binding_json` IS NULL OR (json_valid(`worker_route_binding_json`) AND json_extract(`worker_route_binding_json`, '$.version') IS 1)
	)
);
--> statement-breakpoint
INSERT INTO `new_worker_backend_sessions` (
  attempt_id, workspace_id, thread_id,
  turn_id, launch_id, package_snapshot_id,
  backend_kind, deployment_id, backend_version,
  worker_image, placement, backend_session_id,
  staging_directory_ref, transient_provider_instance_id, workspace_handoff_state,
  state, physical_cleaned_at, created_at,
  updated_at, runtime_target_id, origin_physical_epoch,
  backend_lineage_json, sandbox_binding_ref, original_placement_json,
  worker_route_binding_json, schema_version
)
SELECT
  attempt_id, workspace_id, thread_id,
  turn_id, launch_id, package_snapshot_id,
  backend_kind, deployment_id, backend_version,
  worker_image, placement, backend_session_id,
  staging_directory_ref, transient_provider_instance_id, workspace_handoff_state,
  state, physical_cleaned_at, created_at,
  updated_at, runtime_target_id, origin_physical_epoch,
  backend_lineage_json, sandbox_binding_ref, original_placement_json,
  worker_route_binding_json, schema_version
FROM `worker_backend_sessions`;
--> statement-breakpoint
DROP TABLE `worker_backend_sessions`;
--> statement-breakpoint
ALTER TABLE `new_worker_backend_sessions` RENAME TO `worker_backend_sessions`;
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
ALTER TABLE `lifecycle_original_commits` DROP COLUMN `receipt_seq`;
