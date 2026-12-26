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
ALTER TABLE vault_references ADD COLUMN workers_may_hold INTEGER NOT NULL DEFAULT 1 CHECK (workers_may_hold IN (0, 1));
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
ALTER TABLE vault_grants ADD COLUMN share_id TEXT;
--> statement-breakpoint
CREATE TABLE workspace_members_new (
  membership_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  `workspace_id` text NOT NULL,
  `user_id` text NOT NULL,
  `status` text NOT NULL,
  `invitation_id` text,
  `joined_at` text NOT NULL,
  `removed_at` text,
  `revision` integer DEFAULT 1 NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  PRIMARY KEY (`workspace_id`, `user_id`),
  FOREIGN KEY (`invitation_id`) REFERENCES `workspace_invitations`(`invitation_id`) ON UPDATE no action ON DELETE no action,
  CONSTRAINT `workspace_members_status_check` CHECK (`status` IN ('active', 'removed')),
  CONSTRAINT `workspace_members_revision_check` CHECK (typeof(`revision`) = 'integer' AND `revision` > 0),
  CONSTRAINT `workspace_members_lifecycle_check` CHECK (
    (`status` = 'active' AND `removed_at` IS NULL)
    OR (`status` = 'removed' AND `removed_at` IS NOT NULL)
  )
);
--> statement-breakpoint
INSERT INTO workspace_members_new (workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at)
  SELECT workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at FROM workspace_members;
--> statement-breakpoint
DROP TABLE workspace_members;
--> statement-breakpoint
ALTER TABLE workspace_members_new RENAME TO workspace_members;
--> statement-breakpoint
CREATE INDEX `workspace_members_user_id_idx` ON `workspace_members` (`user_id`, `status`, `workspace_id`);
--> statement-breakpoint
CREATE TRIGGER `workspace_member_tombstone_delete_guard`
BEFORE DELETE ON `workspace_members`
BEGIN
  SELECT RAISE(ABORT, 'workspace_member_tombstone_required');
END;
