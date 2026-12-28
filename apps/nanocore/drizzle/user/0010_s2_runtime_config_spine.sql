-- S2 User runtime configuration spine and user preferences tables (20261228-s2_runtime_config_spine).
CREATE TABLE IF NOT EXISTS config_revisions (
      scope_kind TEXT NOT NULL CHECK (scope_kind = 'user'),
      owner_id TEXT NOT NULL CHECK (owner_id GLOB 'usr_?*'),
      kind TEXT NOT NULL CHECK (length(kind) > 0),
      instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
      revision_id TEXT NOT NULL CHECK (length(revision_id) = 71 AND revision_id GLOB 'sha256:*'),
      predecessor_id TEXT,
      document_digest TEXT NOT NULL CHECK (length(document_digest) = 71 AND document_digest GLOB 'sha256:*'),
      document_version INTEGER NOT NULL CHECK (document_version > 0),
      schema_version INTEGER NOT NULL CHECK (schema_version = 1),
      origin TEXT NOT NULL CHECK (origin IN ('shipped-defaults', 'admitted-import', 'publication')),
      proposer_kind TEXT,
      proposer_id TEXT,
      proposer_responsible_user_id TEXT,
      reason TEXT,
      decision_id TEXT,
      audit_event_id TEXT NOT NULL,
      published_at TEXT NOT NULL,
      target_generation TEXT NOT NULL,
      request_key TEXT,
      input_hash TEXT,
      approved_candidate_id TEXT,
      rollback_source_revision_id TEXT,
      removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
      extensions_json TEXT CHECK (extensions_json IS NULL OR (json_valid(extensions_json) AND json_type(extensions_json) = 'object')),
      PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id),
      FOREIGN KEY (scope_kind, owner_id, kind, instance_id, predecessor_id)
        REFERENCES config_revisions(scope_kind, owner_id, kind, instance_id, revision_id)
    );
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS config_revisions_unique_initial_idx
      ON config_revisions(scope_kind, owner_id, kind, instance_id)
      WHERE predecessor_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS config_revisions_request_key_idx
      ON config_revisions(scope_kind, owner_id, kind, instance_id, request_key)
      WHERE request_key IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS config_revisions_decision_idx
      ON config_revisions(decision_id)
      WHERE decision_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS config_revisions_history_idx
      ON config_revisions(scope_kind, owner_id, kind, instance_id, published_at, revision_id);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS config_revisions_no_update BEFORE UPDATE ON config_revisions
      BEGIN SELECT RAISE(ABORT, 'config_revisions rows are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS config_revisions_no_delete BEFORE DELETE ON config_revisions
      BEGIN SELECT RAISE(ABORT, 'config_revisions rows are immutable.'); END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS config_heads (
      scope_kind TEXT NOT NULL CHECK (scope_kind = 'user'),
      owner_id TEXT NOT NULL CHECK (owner_id GLOB 'usr_?*'),
      kind TEXT NOT NULL CHECK (length(kind) > 0),
      instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
      revision_id TEXT NOT NULL,
      PRIMARY KEY (scope_kind, owner_id, kind, instance_id),
      FOREIGN KEY (scope_kind, owner_id, kind, instance_id, revision_id)
        REFERENCES config_revisions(scope_kind, owner_id, kind, instance_id, revision_id)
    );
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS config_heads_initial_insert_check BEFORE INSERT ON config_heads
      WHEN NOT EXISTS (
        SELECT 1 FROM config_revisions
        WHERE scope_kind = NEW.scope_kind AND owner_id = NEW.owner_id
          AND kind = NEW.kind AND instance_id = NEW.instance_id
          AND revision_id = NEW.revision_id AND predecessor_id IS NULL
      )
      BEGIN SELECT RAISE(ABORT, 'config_heads must initialize at a scope initial revision.'); END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS config_heads_advance_check BEFORE UPDATE ON config_heads
      WHEN NEW.scope_kind IS NOT OLD.scope_kind OR NEW.owner_id IS NOT OLD.owner_id
        OR NEW.kind IS NOT OLD.kind OR NEW.instance_id IS NOT OLD.instance_id
        OR NOT EXISTS (
          SELECT 1 FROM config_revisions
          WHERE scope_kind = NEW.scope_kind AND owner_id = NEW.owner_id
            AND kind = NEW.kind AND instance_id = NEW.instance_id
            AND revision_id = NEW.revision_id AND predecessor_id = OLD.revision_id
        )
      BEGIN SELECT RAISE(ABORT, 'config_heads may only advance to a revision whose predecessor is current head.'); END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS config_heads_no_delete BEFORE DELETE ON config_heads
      BEGIN SELECT RAISE(ABORT, 'config_heads rows cannot be deleted.'); END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS config_knowledge_mounts (
      scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      mount_name TEXT NOT NULL, backend TEXT NOT NULL, namespace TEXT NOT NULL, root_path TEXT NOT NULL,
      is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
      PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
      UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, mount_name)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS config_user_preferences_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        knowledge_maintenance_json TEXT, required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS config_user_workspace_preferences (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), workspace_id TEXT NOT NULL,
        agent_id TEXT, profile_id TEXT, logical_model_id TEXT, internal_roles_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, workspace_id)
      );
