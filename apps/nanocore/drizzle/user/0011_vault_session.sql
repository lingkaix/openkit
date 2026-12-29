-- Session validity belongs to the exact current material. A holder-supplied version can also be rejected.
ALTER TABLE vault_material ADD COLUMN verified_account TEXT;
--> statement-breakpoint
ALTER TABLE vault_material ADD COLUMN session_expires_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_material ADD COLUMN session_invalidated_at TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN replacement_program TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN replacement_release TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN replacement_connection TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN replacement_account TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN replacement_author TEXT;
