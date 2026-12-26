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
ALTER TABLE vault_use_records ADD COLUMN consumer_workspace_id TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN share_id TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN field TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN injection_path TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN target TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN connection_id TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN holder_kind TEXT CHECK (holder_kind IN ('worker', 'program', 'unknown'));
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN holder_id TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN holder_place_json TEXT CHECK (holder_place_json IS NULL OR json_valid(holder_place_json));
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN delivered_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN delivery_proof_json TEXT CHECK (delivery_proof_json IS NULL OR json_valid(delivery_proof_json));
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN value_expires_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN holder_ended_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_use_records ADD COLUMN holder_end_proof TEXT;
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN subscription_provider_id TEXT;
--> statement-breakpoint
ALTER TABLE vault_references ADD COLUMN subscription_account_slot_id TEXT CHECK (
  (subscription_provider_id IS NULL AND subscription_account_slot_id IS NULL)
  OR (subscription_provider_id IS NOT NULL AND subscription_account_slot_id IS NOT NULL
      AND secret_kind = 'provider-subscription-oauth')
);
--> statement-breakpoint
CREATE TABLE vault_key_check (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  format_version INTEGER NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE vault_restores (
  restore_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('whole', 'workspace')),
  workspace_id TEXT,
  backup_id TEXT NOT NULL,
  backup_started_at TEXT NOT NULL,
  restored_at TEXT NOT NULL,
  unreadable_owners_json TEXT NOT NULL CHECK (json_valid(unreadable_owners_json)),
  confirmed_by_json TEXT CHECK (confirmed_by_json IS NULL OR json_valid(confirmed_by_json)),
  confirmed_at TEXT,
  CHECK ((kind = 'workspace') = (workspace_id IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE vault_unreturnable_epochs (
  host_id TEXT NOT NULL,
  physical_epoch TEXT NOT NULL,
  restore_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (host_id, physical_epoch)
);
