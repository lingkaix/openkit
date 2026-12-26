DROP INDEX vault_references_backend_idx;
--> statement-breakpoint
ALTER TABLE vault_references DROP COLUMN backend_kind;
--> statement-breakpoint
ALTER TABLE vault_use_records DROP COLUMN backend_kind;
