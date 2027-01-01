-- Only Vault follows an interactive login across successive versions of the same item.
ALTER TABLE vault_material ADD COLUMN login_version INTEGER;
--> statement-breakpoint
ALTER TABLE vault_material ADD COLUMN login_started_at TEXT;
--> statement-breakpoint
CREATE TABLE vault_session_fields (
  reference_id TEXT NOT NULL,
  material_version INTEGER NOT NULL,
  field_id TEXT NOT NULL,
  required INTEGER NOT NULL,
  expires_at TEXT,
  PRIMARY KEY (reference_id, material_version, field_id)
);
