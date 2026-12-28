ALTER TABLE vault_references ADD COLUMN creation_request_json TEXT;
--> statement-breakpoint
ALTER TABLE vault_shares ADD COLUMN creation_request_json TEXT;
