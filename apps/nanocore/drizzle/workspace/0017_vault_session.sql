-- Session validity belongs to the exact current material. A holder-supplied version can also be rejected.
ALTER TABLE vault_material ADD COLUMN verified_account TEXT;
--> statement-breakpoint
ALTER TABLE vault_material ADD COLUMN session_expires_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_material ADD COLUMN session_invalidated_at TEXT;
