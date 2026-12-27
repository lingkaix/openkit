CREATE TABLE vault_use_records_new (
  use_id TEXT PRIMARY KEY NOT NULL,
  owner_scope TEXT NOT NULL,
  workspace_id TEXT,
  vault_reference_id TEXT NOT NULL,
  material_version INTEGER,
  resolving_path TEXT NOT NULL CHECK (resolving_path IN ('grant', 'admin', 'provider', 'person')),
  grant_id TEXT,
  launch_id TEXT,
  capability_call_id TEXT,
  outcome TEXT NOT NULL,
  failure_code TEXT,
  audit_event_id TEXT,
  used_at TEXT NOT NULL,
  stop_requested_at TEXT CHECK (stop_requested_at IS NULL OR length(stop_requested_at) > 0),
  consumer_workspace_id TEXT,
  share_id TEXT,
  field TEXT,
  injection_path TEXT,
  target TEXT,
  connection_id TEXT,
  holder_kind TEXT CHECK (holder_kind IN ('worker', 'program')),
  holder_id TEXT,
  holder_place_json TEXT CHECK (holder_place_json IS NULL OR json_valid(holder_place_json)),
  delivered_at TEXT,
  delivery_proof_json TEXT CHECK (delivery_proof_json IS NULL OR json_valid(delivery_proof_json)),
  value_expires_at TEXT,
  holder_ended_at TEXT,
  holder_end_proof TEXT
);
--> statement-breakpoint
INSERT INTO vault_use_records_new (
  use_id, owner_scope, workspace_id, vault_reference_id,
  material_version, resolving_path, grant_id, launch_id,
  capability_call_id, outcome, failure_code, audit_event_id,
  used_at, stop_requested_at, consumer_workspace_id, share_id,
  field, injection_path, target, connection_id,
  holder_kind, holder_id, holder_place_json, delivered_at,
  delivery_proof_json, value_expires_at, holder_ended_at, holder_end_proof)
SELECT
  use_id, owner_scope, workspace_id, vault_reference_id,
  material_version, resolving_path, grant_id, launch_id,
  capability_call_id, outcome, failure_code, audit_event_id,
  used_at, stop_requested_at, consumer_workspace_id, share_id,
  field, injection_path, target, connection_id,
  CASE WHEN holder_kind IN ('worker', 'program') THEN holder_kind END, holder_id, holder_place_json, delivered_at,
  delivery_proof_json, value_expires_at, holder_ended_at, holder_end_proof
FROM vault_use_records
WHERE resolving_path <> 'plan';
--> statement-breakpoint
DROP TABLE vault_use_records;
--> statement-breakpoint
ALTER TABLE vault_use_records_new RENAME TO vault_use_records;
--> statement-breakpoint
CREATE INDEX `vault_use_records_actor_idx` ON `vault_use_records` (`launch_id`,`capability_call_id`);
--> statement-breakpoint
CREATE INDEX `vault_use_records_open_stop_wish_idx` ON `vault_use_records` (`launch_id`) WHERE `stop_requested_at` IS NOT NULL AND `holder_ended_at` IS NULL;
--> statement-breakpoint
CREATE INDEX `vault_use_records_owner_idx` ON `vault_use_records` (`owner_scope`,`workspace_id`,`outcome`);
--> statement-breakpoint
CREATE INDEX `vault_use_records_reference_idx` ON `vault_use_records` (`vault_reference_id`,`material_version`,`outcome`);
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_workspace_owner_insert` BEFORE INSERT ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'workspace'
  OR NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Workspace vault_use_records must belong to the owning Workspace.'); END;
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_workspace_owner_update` BEFORE UPDATE OF `owner_scope`, `workspace_id` ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'workspace'
  OR NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Workspace vault_use_records must belong to the owning Workspace.'); END;
