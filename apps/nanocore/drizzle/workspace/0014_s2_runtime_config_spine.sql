-- S2 Workspace runtime configuration spine, supply catalog, skill candidates, and turn_config_refs (20261228-s2_runtime_config_spine).
CREATE TABLE IF NOT EXISTS config_revisions (
      scope_kind TEXT NOT NULL CHECK (scope_kind = 'workspace'),
      owner_id TEXT NOT NULL CHECK (owner_id GLOB 'ws_?*'),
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
      scope_kind TEXT NOT NULL CHECK (scope_kind = 'workspace'),
      owner_id TEXT NOT NULL CHECK (owner_id GLOB 'ws_?*'),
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
CREATE TABLE IF NOT EXISTS config_workspace_settings_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        channels TEXT CHECK (channels IS NULL OR channels = 'off'),
        has_default_agent_id INTEGER NOT NULL CHECK (has_default_agent_id IN (0, 1)),
        default_agent_id TEXT, work_capture_value TEXT, work_capture_tasks_json TEXT,
        knowledge_maintenance_json TEXT, assistant_repo_inspection_enabled INTEGER NOT NULL CHECK (assistant_repo_inspection_enabled IN (0, 1)),
        required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS config_workspace_settings_items (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        item_kind TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK (ordinal >= 0), item_id TEXT NOT NULL, detail_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal)
      );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS config_workspace_data_sources (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), source_id TEXT NOT NULL, source_kind TEXT NOT NULL,
        display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
        access TEXT NOT NULL, sensitivity TEXT NOT NULL, vault_grant_ref TEXT, status TEXT NOT NULL,
        locator_json TEXT NOT NULL, allowed_slot_kinds_json TEXT NOT NULL,
        repo_role TEXT, repo_default_branch TEXT, repo_worktree_mode TEXT,
        sync_options_json TEXT, required_features_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, source_id)
      );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS turn_config_refs (
        turn_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        document_digest TEXT NOT NULL,
        PRIMARY KEY (turn_id, scope_kind, owner_id, kind, instance_id)
      );
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS turn_config_refs_key_rev_idx
        ON turn_config_refs(scope_kind, owner_id, kind, instance_id, revision_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_versions (
      family TEXT NOT NULL CHECK (family IN ('skill', 'mcp', 'plugin', 'connector', 'light-app')),
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      format TEXT NOT NULL,
      created_at TEXT NOT NULL,
      producer_kind TEXT,
      producer_id TEXT,
      publisher_label TEXT,
      publisher_version TEXT,
      base_digest TEXT,
      parent_digest TEXT,
      source_locator TEXT,
      source_commit TEXT,
      source_subpath TEXT,
      uploaded_source_id TEXT,
      plugin_version_digest TEXT,
      plugin_member_key TEXT,
      mcp_transport_kind TEXT CHECK (mcp_transport_kind IS NULL OR mcp_transport_kind IN ('http', 'stdio')),
      mcp_endpoint TEXT,
      mcp_command TEXT,
      mcp_cwd TEXT,
      mcp_package_root_digest TEXT,
      definition_json TEXT,
      schema_version INTEGER NOT NULL CHECK (schema_version = 1),
      extensions_json TEXT,
      PRIMARY KEY (family, entry_id, digest)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_skill_inventory (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
      executable INTEGER NOT NULL CHECK (executable IN (0, 1)),
      size INTEGER NOT NULL CHECK (size >= 0),
      sha256 TEXT,
      PRIMARY KEY (entry_id, digest, ordinal)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_mcp_headers (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      header_name TEXT NOT NULL,
      header_value TEXT NOT NULL,
      PRIMARY KEY (entry_id, digest, ordinal),
      UNIQUE (entry_id, digest, header_name)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_mcp_stdio_items (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      item_kind TEXT NOT NULL CHECK (item_kind IN ('arg', 'env', 'env-slot')),
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (entry_id, digest, item_kind, ordinal)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_plugin_members (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      package_key TEXT NOT NULL,
      member_kind TEXT NOT NULL CHECK (member_kind IN ('skill', 'mcp')),
      catalog_id TEXT NOT NULL,
      version_digest TEXT NOT NULL,
      PRIMARY KEY (entry_id, digest, ordinal)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_entries (
      revision_id TEXT NOT NULL,
      family TEXT NOT NULL CHECK (family IN ('skill', 'mcp', 'plugin', 'connector', 'light-app')),
      entry_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      availability TEXT NOT NULL CHECK (availability IN ('available', 'removed')),
      display_name TEXT,
      description TEXT,
      selected_digest TEXT,
      PRIMARY KEY (revision_id, family, entry_id),
      UNIQUE (revision_id, family, ordinal)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_revision_versions (
      revision_id TEXT NOT NULL,
      family TEXT NOT NULL CHECK (family IN ('skill', 'mcp', 'plugin', 'connector', 'light-app')),
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      PRIMARY KEY (revision_id, family, entry_id, digest),
      UNIQUE (revision_id, family, entry_id, ordinal)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_pins (
      revision_id TEXT NOT NULL,
      family TEXT NOT NULL CHECK (family IN ('skill', 'light-app')),
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      pin_audit_ref TEXT,
      PRIMARY KEY (revision_id, family, entry_id)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_disabled_shared_mcp (
      revision_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      server_id TEXT NOT NULL,
      PRIMARY KEY (revision_id, server_id),
      UNIQUE (revision_id, ordinal)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_mcp_bindings (
      revision_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
      schema_policy TEXT NOT NULL CHECK (schema_policy IN ('pinned', 'tracking')),
      pinned_schema_snapshot_id TEXT,
      package_data_key TEXT NOT NULL,
      binding_revision INTEGER NOT NULL CHECK (binding_revision >= 0),
      allowed_tools_json TEXT NOT NULL,
      credential_bindings_json TEXT NOT NULL,
      person_actions_json TEXT,
      PRIMARY KEY (revision_id, entry_id)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_connector_bindings (
      revision_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      binding_revision INTEGER NOT NULL CHECK (binding_revision >= 0),
      connection_json TEXT NOT NULL,
      PRIMARY KEY (revision_id, entry_id)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_plugin_installations (
      revision_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      version_digest TEXT NOT NULL,
      selected_package_keys_json TEXT NOT NULL,
      member_overrides_json TEXT NOT NULL,
      PRIMARY KEY (revision_id, plugin_id)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS supply_payload_state (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      content_state TEXT NOT NULL CHECK (content_state IN ('retained', 'purged')),
      purged_at TEXT,
      purge_audit_ref TEXT,
      schema_version INTEGER NOT NULL CHECK (schema_version = 1),
      extensions_json TEXT,
      PRIMARY KEY (entry_id, digest)
    );
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS skill_candidates (
        id TEXT PRIMARY KEY NOT NULL,
        entry_id TEXT NOT NULL,
        producer_kind TEXT NOT NULL,
        producer_id TEXT NOT NULL,
        submitter_kind TEXT,
        submitter_id TEXT,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL,
        base_digest TEXT,
        candidate_digest TEXT NOT NULL,
        disposition TEXT NOT NULL CHECK (disposition IN ('proposed', 'withdrawn', 'rejected', 'promoted')),
        decision_audit_ref TEXT,
        decider_kind TEXT,
        decider_id TEXT,
        decided_at TEXT,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        extensions_json TEXT
      );
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS skill_candidates_entry_disposition_idx
        ON skill_candidates(entry_id, disposition);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS skill_candidate_evidence (
        candidate_id TEXT NOT NULL REFERENCES skill_candidates(id),
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        evidence_ref TEXT NOT NULL,
        PRIMARY KEY (candidate_id, ordinal)
      );
