ALTER TABLE vault_references ADD COLUMN creation_request_json TEXT;
--> statement-breakpoint
ALTER TABLE vault_grants ADD COLUMN creation_request_json TEXT;
