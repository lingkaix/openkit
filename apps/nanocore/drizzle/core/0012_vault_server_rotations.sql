CREATE TABLE vault_server_rotations (
  reference_id TEXT NOT NULL,
  material_version INTEGER NOT NULL CHECK (
    typeof(material_version) = 'integer' AND material_version BETWEEN 2 AND 9007199254740991
  ),
  request_key TEXT UNIQUE,
  input_hash TEXT,
  created_at TEXT,
  PRIMARY KEY (reference_id, material_version),
  CHECK ((request_key IS NULL) = (input_hash IS NULL) AND (request_key IS NULL) = (created_at IS NULL))
);
--> statement-breakpoint
-- Only the stopped upgrade records where command attribution begins for an older item.
INSERT INTO vault_server_rotations(reference_id, material_version)
SELECT reference_id, current_version FROM vault_references
WHERE owner_scope = 'server' AND secret_kind = 'mcp-credential' AND current_version > 1;
