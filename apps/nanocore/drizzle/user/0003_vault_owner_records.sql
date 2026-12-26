CREATE TABLE vault_material (
  reference_id TEXT PRIMARY KEY NOT NULL,
  material_version INTEGER NOT NULL CHECK (material_version > 0),
  format_version INTEGER NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN fields_json TEXT NOT NULL DEFAULT '[{"id":"value","type":"concealed"}]' CHECK (json_valid(fields_json));
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN workers_may_hold INTEGER NOT NULL DEFAULT 0 CHECK (workers_may_hold IN (0, 1));
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN people_may_see INTEGER NOT NULL DEFAULT 0 CHECK (people_may_see IN (0, 1));
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN destinations_json TEXT CHECK (destinations_json IS NULL OR json_valid(destinations_json));
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN expires_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN created_by_json TEXT CHECK (created_by_json IS NULL OR json_valid(created_by_json));
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN ended_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN ended_by_json TEXT CHECK (ended_by_json IS NULL OR json_valid(ended_by_json));
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN ended_reason TEXT CHECK (
  (ended_at IS NULL) = (ended_by_json IS NULL) AND (ended_at IS NULL) = (ended_reason IS NULL)
);
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN field TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN destination TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN connection_id TEXT CHECK (
  (connection_id IS NULL AND instr(json(allowed_injection_paths), '"core-connection"') = 0)
  OR (connection_id IS NOT NULL AND json(allowed_injection_paths) = '["core-connection"]')
);
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN ended_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN ended_by_json TEXT CHECK (ended_by_json IS NULL OR json_valid(ended_by_json));
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN ended_reason TEXT CHECK (
  (ended_at IS NULL) = (ended_by_json IS NULL) AND (ended_at IS NULL) = (ended_reason IS NULL)
);
--> statement-breakpoint
CREATE TABLE vault_use_records (
  use_id TEXT PRIMARY KEY NOT NULL,
  owner_scope TEXT NOT NULL CHECK (owner_scope = 'user'),
  workspace_id TEXT,
  vault_reference_id TEXT NOT NULL,
  material_version INTEGER,
  resolving_path TEXT NOT NULL,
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
  holder_kind TEXT CHECK (holder_kind IN ('worker', 'program', 'unknown')),
  holder_id TEXT,
  holder_place_json TEXT CHECK (holder_place_json IS NULL OR json_valid(holder_place_json)),
  delivered_at TEXT,
  delivery_proof_json TEXT CHECK (delivery_proof_json IS NULL OR json_valid(delivery_proof_json)),
  value_expires_at TEXT,
  holder_ended_at TEXT,
  holder_end_proof TEXT
);
--> statement-breakpoint
CREATE INDEX vault_use_records_open_stop_wish_idx ON vault_use_records (launch_id)
  WHERE stop_requested_at IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_user_owner_insert` BEFORE INSERT ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'user' OR NEW.`workspace_id` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'User vault_use_records requires user owner_scope and null workspace_id.'); END;
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_user_owner_update` BEFORE UPDATE OF `owner_scope`, `workspace_id` ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'user' OR NEW.`workspace_id` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'User vault_use_records requires user owner_scope and null workspace_id.'); END;
--> statement-breakpoint
CREATE TABLE vault_shares (
  share_id TEXT PRIMARY KEY NOT NULL,
  vault_reference_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('own-work', 'workspace')),
  workers_may_hold INTEGER NOT NULL CHECK (workers_may_hold IN (0, 1)),
  membership_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  ended_at TEXT,
  ended_by_json TEXT CHECK (ended_by_json IS NULL OR json_valid(ended_by_json)),
  ended_reason TEXT CHECK (
  (ended_at IS NULL) = (ended_by_json IS NULL) AND (ended_at IS NULL) = (ended_reason IS NULL)
)
);
