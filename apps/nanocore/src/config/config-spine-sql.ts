import { isDeepStrictEqual } from 'node:util';
import {
  type ConfigEntityKey,
  ConfigEntityKeySchema,
  type ConfigKindId,
  type ConfigScopeKind,
} from '@openkit/config-schema';
import type {
  ConfigReadSet,
  ConfigReadSetDependency,
} from '@openkit/config-schema/config-identity';
import { type ActorRef, canonicalJsonText, RequestIdSchema } from '@openkit/protocol';
import { OperationError } from '../operation-error-core.js';
import type { ConfigRevisionOrigin } from '../storage/schema/config-spine.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import {
  type AutomaticRestoreConfigEffect,
  type ConfigKindDescriptor,
  type ConfigSqlHandle,
  type ConfigStoredRevision,
  deriveConfigAutomaticRestoreRevisionId,
  deriveConfigInitialRevisionId,
  deriveConfigPublicationRevisionId,
  deriveRemovedDocumentDigest,
  requireConfigKindMeta,
} from './config-spine-contract.js';

/**
 * DDL for the unified `config_revisions` / `config_heads` spine and relational body tables (S2 §§4.6–4.7).
 * Enforces immutability triggers, single initial revision per `K`, head advance predecessor checks,
 * and scope checks. Shared across C (`server`), W (`workspace`), and U (`user`) databases.
 */
export function configSpineDdlStatements(scopeKind: ConfigScopeKind): readonly string[] {
  const scopeCheck = `CHECK (scope_kind = '${scopeKind}')`;
  const ownerCheck =
    scopeKind === 'server'
      ? `CHECK (owner_id = 'server')`
      : scopeKind === 'workspace'
        ? `CHECK (owner_id GLOB 'ws_?*')`
        : `CHECK (owner_id GLOB 'usr_?*')`;

  const statements: string[] = [
    `CREATE TABLE IF NOT EXISTS config_revisions (
      scope_kind TEXT NOT NULL ${scopeCheck},
      owner_id TEXT NOT NULL ${ownerCheck},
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
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS config_revisions_unique_initial_idx
      ON config_revisions(scope_kind, owner_id, kind, instance_id)
      WHERE predecessor_id IS NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS config_revisions_request_key_idx
      ON config_revisions(scope_kind, owner_id, kind, instance_id, request_key)
      WHERE request_key IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS config_revisions_decision_idx
      ON config_revisions(decision_id)
      WHERE decision_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS config_revisions_history_idx
      ON config_revisions(scope_kind, owner_id, kind, instance_id, published_at, revision_id)`,
    `CREATE TRIGGER IF NOT EXISTS config_revisions_no_update BEFORE UPDATE ON config_revisions
      BEGIN SELECT RAISE(ABORT, 'config_revisions rows are immutable.'); END`,
    `CREATE TRIGGER IF NOT EXISTS config_revisions_no_delete BEFORE DELETE ON config_revisions
      BEGIN SELECT RAISE(ABORT, 'config_revisions rows are immutable.'); END`,
    `CREATE TABLE IF NOT EXISTS config_heads (
      scope_kind TEXT NOT NULL ${scopeCheck},
      owner_id TEXT NOT NULL ${ownerCheck},
      kind TEXT NOT NULL CHECK (length(kind) > 0),
      instance_id TEXT NOT NULL CHECK (length(instance_id) > 0),
      revision_id TEXT NOT NULL,
      PRIMARY KEY (scope_kind, owner_id, kind, instance_id),
      FOREIGN KEY (scope_kind, owner_id, kind, instance_id, revision_id)
        REFERENCES config_revisions(scope_kind, owner_id, kind, instance_id, revision_id)
    )`,
    `CREATE TRIGGER IF NOT EXISTS config_heads_initial_insert_check BEFORE INSERT ON config_heads
      WHEN NOT EXISTS (
        SELECT 1 FROM config_revisions
        WHERE scope_kind = NEW.scope_kind AND owner_id = NEW.owner_id
          AND kind = NEW.kind AND instance_id = NEW.instance_id
          AND revision_id = NEW.revision_id AND predecessor_id IS NULL
      )
      BEGIN SELECT RAISE(ABORT, 'config_heads must initialize at a scope initial revision.'); END`,
    `CREATE TRIGGER IF NOT EXISTS config_heads_advance_check BEFORE UPDATE ON config_heads
      WHEN NEW.scope_kind IS NOT OLD.scope_kind OR NEW.owner_id IS NOT OLD.owner_id
        OR NEW.kind IS NOT OLD.kind OR NEW.instance_id IS NOT OLD.instance_id
        OR NOT EXISTS (
          SELECT 1 FROM config_revisions
          WHERE scope_kind = NEW.scope_kind AND owner_id = NEW.owner_id
            AND kind = NEW.kind AND instance_id = NEW.instance_id
            AND revision_id = NEW.revision_id AND predecessor_id = OLD.revision_id
        )
      BEGIN SELECT RAISE(ABORT, 'config_heads may only advance to a revision whose predecessor is current head.'); END`,
    `CREATE TRIGGER IF NOT EXISTS config_heads_no_delete BEFORE DELETE ON config_heads
      BEGIN SELECT RAISE(ABORT, 'config_heads rows cannot be deleted.'); END`,
    `CREATE TABLE IF NOT EXISTS config_knowledge_mounts (
      scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      mount_name TEXT NOT NULL, backend TEXT NOT NULL, namespace TEXT NOT NULL, root_path TEXT NOT NULL,
      is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
      PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
      UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, mount_name)
    )`,
  ];

  if (scopeKind === 'server') {
    statements.push(
      `CREATE TABLE IF NOT EXISTS config_server_runtime_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        auth_signup_enabled INTEGER, auth_trusted_proxy_hops INTEGER,
        file_reserve_bytes INTEGER, public_base_url TEXT, default_agent_id TEXT,
        work_capture_value TEXT, work_capture_native_log_max_bytes INTEGER,
        nanohost_max_sandboxes INTEGER, nanohost_max_active_turns_per_sandbox INTEGER,
        app_update_host TEXT, app_update_port INTEGER, app_update_user TEXT,
        app_update_identity_file TEXT, app_update_known_hosts_file TEXT,
        security_json TEXT, knowledge_maintenance_json TEXT, required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_server_runtime_cors_origins (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), origin TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, origin)
      )`,
      `CREATE TABLE IF NOT EXISTS config_gateway_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        default_logical_model_id TEXT, title_logical_model_id TEXT,
        transcription_auto_failover INTEGER, required_features_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_gateway_logical_models (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), logical_model_id TEXT NOT NULL, display_name TEXT NOT NULL,
        routing_strategy TEXT, routing_pick TEXT, compact_threshold INTEGER NOT NULL, routes_mode TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, logical_model_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_gateway_route_members (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        owner_section TEXT NOT NULL, logical_model_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        member_id TEXT NOT NULL, member_kind TEXT NOT NULL,
        provider_profile_id TEXT, provider_model TEXT, target_logical_model_id TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, owner_section, logical_model_id, ordinal)
      )`,
      `CREATE TABLE IF NOT EXISTS config_gateway_access_shapes (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), shape_id TEXT NOT NULL, shape_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, shape_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_model_preset_entries (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        tier TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK (ordinal >= 0), provider TEXT NOT NULL, model TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, tier, ordinal)
      )`,
      `CREATE TABLE IF NOT EXISTS config_model_catalog_entries (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        provider_key TEXT NOT NULL, model_key TEXT NOT NULL, family TEXT, context_limit INTEGER, output_limit INTEGER, metadata_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, provider_key, model_key)
      )`,
      `CREATE TABLE IF NOT EXISTS config_provider_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        provider_id TEXT NOT NULL, provider_kind TEXT NOT NULL, category TEXT, vendor TEXT, display_name TEXT NOT NULL,
        base_url TEXT, default_model TEXT, credential_source_kind TEXT NOT NULL,
        secret_ref TEXT, subscription_provider_id TEXT, subscription_slot_id TEXT, local_backend_id TEXT, required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_provider_models (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), model_id TEXT NOT NULL, metadata_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, model_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_subscription_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        subscription_provider_id TEXT NOT NULL, account_slot_id TEXT NOT NULL, display_name TEXT,
        codex_auto_use_weekly_reset INTEGER, codex_auto_use_expiring_reset INTEGER, codex_use_credits INTEGER,
        required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_local_ai_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        backend_id TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), selected_model_id TEXT NOT NULL,
        threads INTEGER NOT NULL CHECK (threads BETWEEN 1 AND 8),
        license_accepted_at TEXT NOT NULL, license_accepted_by_user_id TEXT, license_model_id TEXT NOT NULL,
        license_terms_digest TEXT, required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_agent_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        agent_id TEXT NOT NULL, display_name TEXT NOT NULL, default_profile_id TEXT,
        preferred_logical_model_id TEXT NOT NULL, reasoning_effort TEXT, allowed_models_all INTEGER NOT NULL CHECK (allowed_models_all IN (0, 1)),
        runtime_adapter TEXT NOT NULL, runtime_kind TEXT NOT NULL, runtime_version TEXT,
        runtime_image_kind TEXT NOT NULL, runtime_image_ref TEXT, runtime_image_pull_policy TEXT,
        runtime_image_build_json TEXT, runtime_environment_json TEXT, sandbox_json TEXT, workspace_json TEXT, required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_agent_items (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        item_kind TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK (ordinal >= 0), item_id TEXT NOT NULL, detail_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal)
      )`,
      `CREATE TABLE IF NOT EXISTS config_internal_roles_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        default_logical_model_id TEXT, required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_internal_role_profiles (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), profile_id TEXT NOT NULL, role_id TEXT NOT NULL,
        preferred_logical_model_id TEXT, reasoning_effort TEXT,
        max_model_turns INTEGER NOT NULL, max_tool_calls INTEGER NOT NULL, deadline_ms INTEGER NOT NULL,
        compatible_models_json TEXT NOT NULL, required_capabilities_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, profile_id)
      )`
    );
  }

  if (scopeKind === 'workspace') {
    statements.push(
      `CREATE TABLE IF NOT EXISTS config_workspace_settings_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        channels TEXT CHECK (channels IS NULL OR channels = 'off'),
        has_default_agent_id INTEGER NOT NULL CHECK (has_default_agent_id IN (0, 1)),
        default_agent_id TEXT, work_capture_value TEXT, work_capture_tasks_json TEXT,
        knowledge_maintenance_json TEXT, assistant_repo_inspection_enabled INTEGER NOT NULL CHECK (assistant_repo_inspection_enabled IN (0, 1)),
        required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_workspace_settings_items (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        item_kind TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK (ordinal >= 0), item_id TEXT NOT NULL, detail_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, item_kind, ordinal)
      )`,
      `CREATE TABLE IF NOT EXISTS config_workspace_data_sources (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), source_id TEXT NOT NULL, source_kind TEXT NOT NULL,
        display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
        access TEXT NOT NULL, sensitivity TEXT NOT NULL, vault_grant_ref TEXT, status TEXT NOT NULL,
        locator_json TEXT NOT NULL, allowed_slot_kinds_json TEXT NOT NULL,
        repo_role TEXT, repo_default_branch TEXT, repo_worktree_mode TEXT,
        sync_options_json TEXT, required_features_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, source_id)
      )`
    );
  }

  if (scopeKind === 'user') {
    statements.push(
      `CREATE TABLE IF NOT EXISTS config_user_preferences_bodies (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        knowledge_maintenance_json TEXT, required_features_json TEXT,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id)
      )`,
      `CREATE TABLE IF NOT EXISTS config_user_workspace_preferences (
        scope_kind TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, instance_id TEXT NOT NULL, revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0), workspace_id TEXT NOT NULL,
        agent_id TEXT, profile_id TEXT, logical_model_id TEXT, internal_roles_json TEXT NOT NULL,
        PRIMARY KEY (scope_kind, owner_id, kind, instance_id, revision_id, ordinal),
        UNIQUE (scope_kind, owner_id, kind, instance_id, revision_id, workspace_id)
      )`
    );
  }

  if (scopeKind === 'server' || scopeKind === 'workspace') {
    statements.push(
      `CREATE TABLE IF NOT EXISTS turn_config_refs (
        turn_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        document_digest TEXT NOT NULL,
        PRIMARY KEY (turn_id, scope_kind, owner_id, kind, instance_id)
      )`,
      `CREATE INDEX IF NOT EXISTS turn_config_refs_key_rev_idx
        ON turn_config_refs(scope_kind, owner_id, kind, instance_id, revision_id)`
    );
  }

  return statements;
}

/** Applies the config spine DDL statements on a SQLite handle. */
export function ensureConfigSpineSchema(tx: ConfigSqlHandle, scopeKind: ConfigScopeKind): void {
  for (const stmt of configSpineDdlStatements(scopeKind)) {
    tx.run(stmt);
  }
}

type ConfigReader = Pick<ConfigSqlHandle, 'get'>;
const spineTables = ['config_heads', 'config_revisions'] as const;

function hasSpineTable(tx: ConfigReader, table: (typeof spineTables)[number]): boolean {
  return !!tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table);
}

/** Some startup readers probe only for heads before selecting a document. */
export function hasConfigHeadsTableInTx(tx: ConfigReader): boolean {
  return hasSpineTable(tx, 'config_heads');
}

export function hasConfigTables(tx: ConfigReader): boolean {
  return spineTables.every((table) => hasSpineTable(tx, table));
}

export function hasAnyConfigHeadInTx(tx: ConfigReader): boolean {
  return !!tx.get('SELECT 1 FROM config_heads LIMIT 1');
}

/** A missing head cannot turn retained Server history into a fresh installation. */
export function hasServerConfigHistoryInTx(tx: ConfigReader): boolean {
  return spineTables.some(
    (table) => !!tx.get(`SELECT 1 FROM ${table} WHERE scope_kind = 'server' LIMIT 1`)
  );
}

/** Both active and historical rows must belong to this database. A singleton admits no other instance. */
export function assertConfigDatabaseOwnerInTx(
  tx: ConfigReader,
  scope: Pick<ConfigEntityKey, 'scopeKind' | 'ownerId'>,
  singleton?: ConfigKindId
): void {
  const { scopeKind, ownerId } = scope;
  for (const table of spineTables) {
    const foreign = tx.get<{ scope_kind: string; owner_id: string }>(
      `SELECT scope_kind, owner_id FROM ${table} WHERE scope_kind <> ? OR owner_id <> ? LIMIT 1`,
      scopeKind,
      ownerId
    );
    if (foreign)
      throw new OperationError(
        'recovery_required',
        singleton
          ? `Database ownership mismatch in ${table} for ${singleton}: expected ${scopeKind}/${ownerId}, found ${foreign.scope_kind}/${foreign.owner_id}.`
          : `Workspace ${ownerId} ${table} holds a row for another owner.`,
        409
      );
    if (!singleton) continue;
    const unexpected = tx.get<{ instance_id: string }>(
      `SELECT instance_id FROM ${table} WHERE kind = ? AND instance_id <> 'default' LIMIT 1`,
      singleton
    );
    if (unexpected)
      throw new OperationError(
        'recovery_required',
        `Unexpected ${singleton} instance "${unexpected.instance_id}" in ${table}.`,
        409
      );
  }
}

/** Raw SQLite projection of a `config_revisions` / `config_heads` row. */
export interface RawRevisionRow {
  readonly scope_kind: ConfigScopeKind;
  readonly owner_id: string;
  readonly kind: ConfigKindId;
  readonly instance_id: string;
  readonly revision_id: string;
  readonly predecessor_id: string | null;
  readonly document_digest: string;
  readonly document_version: number;
  readonly schema_version: number;
  readonly origin: ConfigRevisionOrigin;
  readonly proposer_kind: ActorRef['kind'] | null;
  readonly proposer_id: string | null;
  readonly proposer_responsible_user_id: string | null;
  readonly reason: string | null;
  readonly decision_id: string | null;
  readonly audit_event_id: string;
  readonly published_at: string;
  readonly target_generation: string;
  readonly request_key: string | null;
  readonly input_hash: string | null;
  readonly approved_candidate_id: string | null;
  readonly rollback_source_revision_id: string | null;
  readonly removed: number;
  readonly extensions_json: string | null;
}

function decodeProposer(row: RawRevisionRow): ActorRef | null {
  if (!row.proposer_kind || !row.proposer_id) return null;
  if (row.proposer_kind === 'user') {
    return { kind: 'user', id: row.proposer_id as `usr_${string}` };
  }
  return {
    kind: row.proposer_kind,
    id: row.proposer_id,
    responsibleUserId: (row.proposer_responsible_user_id ?? null) as `usr_${string}` | null,
  } as ActorRef;
}

function encodeProposer(proposer: ActorRef | null): {
  readonly kind: string | null;
  readonly id: string | null;
  readonly responsibleUserId: string | null;
} {
  if (!proposer) return { kind: null, id: null, responsibleUserId: null };
  if (proposer.kind === 'user') {
    return { kind: 'user', id: proposer.id, responsibleUserId: null };
  }
  return {
    kind: proposer.kind,
    id: proposer.id,
    responsibleUserId: proposer.responsibleUserId ?? null,
  };
}

function hydrateRevisionRow<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  row: RawRevisionRow
): ConfigStoredRevision<TDoc> {
  const key: ConfigEntityKey = ConfigEntityKeySchema.parse({
    scopeKind: row.scope_kind,
    ownerId: row.owner_id,
    kind: row.kind,
    instanceId: row.instance_id,
  });
  const removed = row.removed === 1;
  const extensions =
    row.extensions_json === null
      ? null
      : (JSON.parse(row.extensions_json) as Record<string, unknown>);
  let document: TDoc | null = null;
  if (!removed) {
    document = descriptor.readBodyInTx(tx, key, row.revision_id);
    const recomputed = descriptor.computeDocumentDigest(document);
    if (recomputed !== row.document_digest) {
      throw new OperationError(
        'recovery_required',
        `Configuration revision ${row.revision_id} for ${key.kind}/${key.instanceId} failed digest verification.`,
        503
      );
    }
  }
  return {
    key,
    revisionId: row.revision_id,
    predecessorId: row.predecessor_id,
    documentDigest: row.document_digest,
    documentVersion: row.document_version,
    schemaVersion: row.schema_version,
    origin: row.origin,
    proposer: decodeProposer(row),
    reason: row.reason,
    decisionId: row.decision_id,
    auditEventId: row.audit_event_id,
    publishedAt: row.published_at,
    targetGeneration: row.target_generation,
    requestKey: row.request_key,
    inputHash: row.input_hash,
    approvedCandidateId: row.approved_candidate_id,
    rollbackSourceRevisionId: row.rollback_source_revision_id,
    removed,
    document,
    extensions,
  };
}

/** Reads the current active head revision ID for `key`, or null if never created. */
export function readConfigHeadIdInTx(tx: ConfigSqlHandle, key: ConfigEntityKey): string | null {
  const row = tx.get<{ revision_id: string }>(
    `SELECT revision_id FROM config_heads
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId
  );
  return row?.revision_id ?? null;
}

/** Compare a live head and its immutable revision without hydrating a Turn's Agent body. */
export function isActiveConfigRevisionInTx(
  tx: ConfigReader,
  key: ConfigEntityKey,
  revisionId: string
): boolean {
  return !!tx.get(
    `SELECT 1 FROM config_heads h JOIN config_revisions r
     USING (scope_kind, owner_id, kind, instance_id, revision_id)
     WHERE h.scope_kind = ? AND h.owner_id = ? AND h.kind = ? AND h.instance_id = ?
       AND h.revision_id = ? AND r.removed = 0`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId
  );
}

export function countConfigRevisionsInTx(tx: ConfigReader, key: ConfigEntityKey): number {
  const row = tx.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId
  );
  return Number(row?.count ?? 0);
}

/** A predecessor walk needs only the link and its proof, not the body or extension data. */
export function readConfigRevisionLinkInTx(
  tx: ConfigReader,
  key: ConfigEntityKey,
  revisionId: string
) {
  return tx.get<Pick<RawRevisionRow, 'predecessor_id' | 'audit_event_id'>>(
    `SELECT predecessor_id, audit_event_id FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId
  );
}

/** Body readers reconstruct extensions from the same revision that supplied the typed fields. */
export function readRevisionExtensionsInTx(
  tx: ConfigReader,
  key: ConfigEntityKey,
  revisionId: string
): Record<string, unknown> | undefined {
  const row = tx.get<Pick<RawRevisionRow, 'extensions_json'>>(
    `SELECT extensions_json FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId
  );
  return row?.extensions_json ? JSON.parse(row.extensions_json) : undefined;
}

/** Reads one immutable configuration revision (and verifies its digest against its relational body). */
export function readConfigRevisionInTx<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  key: ConfigEntityKey,
  revisionId: string
): ConfigStoredRevision<TDoc> | null {
  const row = tx.get<RawRevisionRow>(
    `SELECT * FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId
  );
  if (!row) return null;
  return hydrateRevisionRow(tx, descriptor, row);
}

/** Reads the current head revision record for `key`, or null if never created. */
export function readConfigHeadInTx<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  key: ConfigEntityKey
): ConfigStoredRevision<TDoc> | null {
  const headId = readConfigHeadIdInTx(tx, key);
  if (!headId) return null;
  const rev = readConfigRevisionInTx(tx, descriptor, key, headId);
  if (!rev) {
    throw new OperationError(
      'recovery_required',
      `Dangling config_heads pointer ${headId} for ${key.kind}/${key.instanceId}.`,
      503
    );
  }
  return rev;
}

/** Lists all heads in an owner scope (optionally filtered by kind and removed state). */
export function listConfigHeadsInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly scopeKind: ConfigScopeKind;
    readonly ownerId: string;
    readonly kind?: ConfigKindId | undefined;
    readonly includeRemoved?: boolean | undefined;
  }
): readonly RawRevisionRow[] {
  const clauses = ['h.scope_kind = ?', 'h.owner_id = ?'];
  const params: unknown[] = [args.scopeKind, args.ownerId];
  if (args.kind !== undefined) {
    clauses.push('h.kind = ?');
    params.push(args.kind);
  }
  if (!args.includeRemoved) {
    clauses.push('r.removed = 0');
  }
  return tx.all<RawRevisionRow>(
    `SELECT r.* FROM config_heads h
     JOIN config_revisions r
       ON r.scope_kind = h.scope_kind AND r.owner_id = h.owner_id
      AND r.kind = h.kind AND r.instance_id = h.instance_id AND r.revision_id = h.revision_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY h.kind ASC, h.instance_id ASC`,
    ...params
  );
}

/** Lists immutable revision history for one key (newest first). */
export function listConfigRevisionsInTx<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  key: ConfigEntityKey,
  page: {
    readonly afterPublishedAt?: string | undefined;
    readonly afterRevisionId?: string | undefined;
    readonly limit?: number | undefined;
  } = {}
): { readonly items: readonly ConfigStoredRevision<TDoc>[]; readonly more: boolean } {
  const limit = Math.min(Math.max(page.limit ?? 50, 1), 200);
  const rows =
    page.afterPublishedAt && page.afterRevisionId
      ? tx.all<RawRevisionRow>(
          `SELECT * FROM config_revisions
           WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?
             AND (published_at < ? OR (published_at = ? AND revision_id < ?))
           ORDER BY published_at DESC, revision_id DESC
           LIMIT ?`,
          key.scopeKind,
          key.ownerId,
          key.kind,
          key.instanceId,
          page.afterPublishedAt,
          page.afterPublishedAt,
          page.afterRevisionId,
          limit + 1
        )
      : tx.all<RawRevisionRow>(
          `SELECT * FROM config_revisions
           WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?
           ORDER BY published_at DESC, revision_id DESC
           LIMIT ?`,
          key.scopeKind,
          key.ownerId,
          key.kind,
          key.instanceId,
          limit + 1
        );
  const more = rows.length > limit;
  const slice = more ? rows.slice(0, limit) : rows;
  return {
    items: slice.map((row) => hydrateRevisionRow(tx, descriptor, row)),
    more,
  };
}

type RequestEvidence = Pick<
  RawRevisionRow,
  | 'scope_kind'
  | 'owner_id'
  | 'kind'
  | 'instance_id'
  | 'revision_id'
  | 'predecessor_id'
  | 'document_digest'
  | 'removed'
  | 'published_at'
  | 'decision_id'
  | 'audit_event_id'
  | 'target_generation'
  | 'request_key'
  | 'input_hash'
  | 'rollback_source_revision_id'
>;

/** Replay checks the entire original request in its exact scope, not only the keys in the retry. */
export function listConfigRequestEvidenceInTx(
  tx: Pick<ConfigSqlHandle, 'all'>,
  scope: Pick<ConfigEntityKey, 'scopeKind' | 'ownerId'>,
  operation: 'config.apply' | 'config.bundle-apply',
  requestKey: string
) {
  const select = `SELECT scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
      document_digest, removed, published_at, decision_id, audit_event_id,
      target_generation, request_key, input_hash, rollback_source_revision_id
    FROM config_revisions WHERE scope_kind = ? AND owner_id = ?`;
  if (operation === 'config.apply')
    return tx.all<RequestEvidence>(
      `${select} AND request_key = ? ORDER BY kind, instance_id`,
      scope.scopeKind,
      scope.ownerId,
      requestKey
    );
  const prefix = `${requestKey}:`;
  return tx.all<RequestEvidence>(
    `${select} AND substr(request_key, 1, ?) = ? ORDER BY request_key`,
    scope.scopeKind,
    scope.ownerId,
    prefix.length,
    prefix
  );
}

/** Read the request binding before inspecting its decision or attempting body hydration. */
export function findConfigRequestRowInTx(
  tx: ConfigReader,
  key: ConfigEntityKey,
  requestKey: string
) {
  return tx.get<RawRevisionRow>(
    `SELECT * FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND request_key = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    requestKey
  );
}

/** Finds an earlier publication by its unique `(K, request_key)` binding (survives receipt pruning). */
export function findConfigRevisionByRequestKeyInTx<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  key: ConfigEntityKey,
  requestKey: string
): ConfigStoredRevision<TDoc> | null {
  const row = findConfigRequestRowInTx(tx, key, requestKey);
  return row ? hydrateRevisionRow(tx, descriptor, row) : null;
}

function extractDocumentExtensions(document: unknown): Readonly<Record<string, unknown>> | null {
  if (document && typeof document === 'object' && 'extensions' in document) {
    const ext = (document as { extensions?: unknown }).extensions;
    if (ext && typeof ext === 'object' && !Array.isArray(ext)) {
      return ext as Readonly<Record<string, unknown>>;
    }
  }
  return null;
}

/** Initializes the first revision and head for a key (shipped defaults or admitted import). */
export function initializeConfigRevisionInTx<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  args: {
    readonly key: ConfigEntityKey;
    readonly origin: 'shipped-defaults' | 'admitted-import';
    readonly document: TDoc;
    readonly auditEventId: string;
    readonly publishedAt: string;
    readonly targetGeneration: string;
    readonly reason?: string | undefined;
  }
): ConfigStoredRevision<TDoc> {
  const key = ConfigEntityKeySchema.parse(args.key);
  const existingHead = readConfigHeadInTx(tx, descriptor, key);
  if (existingHead) {
    throw new OperationError(
      'config_revision_conflict',
      `Configuration key ${key.kind}/${key.instanceId} is already initialized at ${existingHead.revisionId}.`,
      409
    );
  }
  const documentDigest = descriptor.computeDocumentDigest(args.document);
  const revisionId = deriveConfigInitialRevisionId({
    key,
    origin: args.origin,
    targetGeneration: args.targetGeneration,
    documentVersion: descriptor.documentVersion,
    documentDigest,
    auditEventId: args.auditEventId,
  });
  const extensions = extractDocumentExtensions(args.document);
  const extensionsJson = extensions ? canonicalJsonText(extensions) : null;
  tx.run(
    `INSERT INTO config_revisions (
       scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
       document_digest, document_version, schema_version, origin,
       proposer_kind, proposer_id, proposer_responsible_user_id, reason,
       decision_id, audit_event_id, published_at, target_generation,
       request_key, input_hash, approved_candidate_id, rollback_source_revision_id,
       removed, extensions_json
     ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, NULL, NULL, NULL, ?, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, 0, ?)`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId,
    documentDigest,
    descriptor.documentVersion,
    args.origin,
    args.reason ?? null,
    args.auditEventId,
    args.publishedAt,
    args.targetGeneration,
    extensionsJson
  );
  descriptor.writeBodyInTx(tx, key, revisionId, args.document);
  tx.run(
    `INSERT INTO config_heads (scope_kind, owner_id, kind, instance_id, revision_id)
     VALUES (?, ?, ?, ?, ?)`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId
  );
  return {
    key,
    revisionId,
    predecessorId: null,
    documentDigest,
    documentVersion: descriptor.documentVersion,
    schemaVersion: 1,
    origin: args.origin,
    proposer: null,
    reason: args.reason ?? null,
    decisionId: null,
    auditEventId: args.auditEventId,
    publishedAt: args.publishedAt,
    targetGeneration: args.targetGeneration,
    requestKey: null,
    inputHash: null,
    approvedCandidateId: null,
    rollbackSourceRevisionId: null,
    removed: false,
    document: args.document,
    extensions,
  };
}

/** Policy binds generation and the proposed edit in its review digest. Other kinds carry the resolved dependencies directly. */
export function configReviewMismatch(
  expected: ConfigReadSet | { expectedRevision: string; reviewContextDigest: string | undefined },
  current: ConfigReadSet | { expectedRevision: string; reviewContextDigest: string }
): 'head' | 'context' | undefined {
  if (expected.expectedRevision !== current.expectedRevision) return 'head';
  return isDeepStrictEqual(expected, current) ? undefined : 'context';
}

/** Check the resolved candidate, including any staged bundle members, before recording effects. */
export function checkConfigReadSet(expected: ConfigReadSet, current: ConfigReadSet): void {
  const mismatch = configReviewMismatch(expected, current);
  if (mismatch) {
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Entry',
      check: mismatch === 'head' ? 'config-expected-revision-stale' : 'config-read-set-stale',
      stage: 'execute',
    });
  }
}

/**
 * Publishes a new revision (create, replace, recreate after removal, or removal tombstone) with
 * strict compare-and-set head advancement and request-key idempotency (S2 §§4.6, 4.8).
 */
export function publishConfigRevisionInTx<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  args: {
    readonly key: ConfigEntityKey;
    readonly expectedReadSet: ConfigReadSet;
    readonly resolvedDependencies: readonly ConfigReadSetDependency[];
    readonly document: TDoc | null;
    readonly remove?: boolean | undefined;
    readonly proposer: ActorRef;
    readonly reason: string;
    readonly recordDecision: () => { readonly decisionId: string; readonly auditEventId: string };
    readonly publishedAt: string;
    readonly targetGeneration: string;
    readonly requestKey: string;
    readonly inputHash: string;
    readonly approvedCandidateId?: string | null | undefined;
    readonly rollbackSourceRevisionId?: string | null | undefined;
  }
): { readonly revision: ConfigStoredRevision<TDoc>; readonly replayed: boolean } {
  const key = ConfigEntityKeySchema.parse(args.key);
  const meta = requireConfigKindMeta(key.kind);
  const remove = Boolean(args.remove);

  if (remove && !meta.removable) {
    throw new OperationError(
      'invalid_request',
      `Configuration kind "${key.kind}" cannot be removed.`,
      400
    );
  }
  if (remove && args.document !== null) {
    throw new OperationError(
      'invalid_request',
      'Removal publication must not supply a replacement document body.',
      400
    );
  }
  if (!remove && args.document === null) {
    throw new OperationError(
      'invalid_request',
      'Non-removal publication requires a validated document body.',
      400
    );
  }

  // Check per-key request idempotency BEFORE checking expected base (S2 §4.8 step 2).
  const prior = findConfigRevisionByRequestKeyInTx(tx, descriptor, key, args.requestKey);
  if (prior) {
    if (prior.inputHash !== args.inputHash) {
      throw new OperationError(
        'idempotency_key_conflict',
        `Request key "${args.requestKey}" was already committed with different input.`,
        409
      );
    }
    return { revision: prior, replayed: true };
  }

  let currentHeadId: string | null;
  if (remove) {
    const head = readConfigHeadInTx(tx, descriptor, key);
    if (!head || head.removed) {
      throw new OperationError(
        'config_revision_conflict',
        'Cannot remove an absent configuration.',
        409
      );
    }
    currentHeadId = head.revisionId;
  } else {
    currentHeadId = readConfigHeadIdInTx(tx, key);
  }
  checkConfigReadSet(args.expectedReadSet, {
    expectedRevision: currentHeadId,
    targetGeneration: args.targetGeneration,
    dependencies: [...args.resolvedDependencies],
  });

  const { decisionId, auditEventId } = args.recordDecision();
  if (typeof decisionId !== 'string' || decisionId.trim().length === 0) {
    throw new OperationError(
      'invalid_request',
      'Ordinary configuration publication requires a non-empty decision identifier.',
      400
    );
  }

  const documentDigest = remove
    ? deriveRemovedDocumentDigest(key)
    : descriptor.computeDocumentDigest(args.document as TDoc);

  const revisionId = deriveConfigPublicationRevisionId({
    key,
    targetGeneration: args.targetGeneration,
    predecessorId: currentHeadId,
    decisionId,
    documentDigest,
    removed: remove,
  });

  const proposerCols = encodeProposer(args.proposer);
  const extensions = remove ? null : extractDocumentExtensions(args.document);
  const extensionsJson = extensions ? canonicalJsonText(extensions) : null;

  tx.run(
    `INSERT INTO config_revisions (
       scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
       document_digest, document_version, schema_version, origin,
       proposer_kind, proposer_id, proposer_responsible_user_id, reason,
       decision_id, audit_event_id, published_at, target_generation,
       request_key, input_hash, approved_candidate_id, rollback_source_revision_id,
       removed, extensions_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'publication', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId,
    currentHeadId,
    documentDigest,
    descriptor.documentVersion,
    proposerCols.kind,
    proposerCols.id,
    proposerCols.responsibleUserId,
    args.reason,
    decisionId,
    auditEventId,
    args.publishedAt,
    args.targetGeneration,
    args.requestKey,
    args.inputHash,
    args.approvedCandidateId ?? null,
    args.rollbackSourceRevisionId ?? null,
    remove ? 1 : 0,
    extensionsJson
  );

  if (!remove) {
    descriptor.writeBodyInTx(tx, key, revisionId, args.document as TDoc);
  }

  if (currentHeadId === null) {
    tx.run(
      `INSERT INTO config_heads (scope_kind, owner_id, kind, instance_id, revision_id)
       VALUES (?, ?, ?, ?, ?)`,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      revisionId
    );
  } else {
    const updated = tx.run(
      `UPDATE config_heads SET revision_id = ?
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
      revisionId,
      key.scopeKind,
      key.ownerId,
      key.kind,
      key.instanceId,
      currentHeadId
    );
    if (updated.changes !== 1) {
      throw new OperationError(
        'config_revision_conflict',
        `Concurrent head update detected for ${key.kind}/${key.instanceId}.`,
        409
      );
    }
  }

  return {
    revision: {
      key,
      revisionId,
      predecessorId: currentHeadId,
      documentDigest,
      documentVersion: descriptor.documentVersion,
      schemaVersion: 1,
      origin: 'publication',
      proposer: args.proposer,
      reason: args.reason,
      decisionId,
      auditEventId,
      publishedAt: args.publishedAt,
      targetGeneration: args.targetGeneration,
      requestKey: args.requestKey,
      inputHash: args.inputHash,
      approvedCandidateId: args.approvedCandidateId ?? null,
      rollbackSourceRevisionId: args.rollbackSourceRevisionId ?? null,
      removed: remove,
      document: remove ? null : (args.document as TDoc),
      extensions,
    },
    replayed: false,
  };
}

const AUTOMATIC_RESTORE_ALLOWED_ACTIONS: Readonly<
  Record<AutomaticRestoreConfigEffect, readonly string[]>
> = {
  'workspace-channel-refusal': ['workspace.channels.keep-refusal'],
  'supply-deactivation': [
    'workspace.restore.supply-deactivate',
    'backup.restore.supply-deactivate',
  ],
};

/** System actor shape permitted on automatic restore narrowing publications (`SUP-RESTORE-NO-DECISION-1228`). */
export type AutomaticRestoreSystemActor = {
  readonly kind: 'system';
  readonly id: string;
  readonly responsibleUserId: Extract<ActorRef, { readonly kind: 'user' }>['id'] | null;
};

function assertAutomaticRestoreTargetAllowed(
  restoreEffect: AutomaticRestoreConfigEffect,
  key: ConfigEntityKey
): void {
  if (restoreEffect === 'workspace-channel-refusal') {
    if (
      key.scopeKind !== 'workspace' ||
      key.kind !== 'workspace.settings' ||
      key.instanceId !== 'default'
    ) {
      throw new OperationError(
        'invalid_request',
        'Automatic restore Channel refusal may only publish workspace.settings/default in Workspace scope.',
        400
      );
    }
    return;
  }
  if (restoreEffect === 'supply-deactivation') {
    if (
      (key.scopeKind !== 'server' && key.scopeKind !== 'workspace') ||
      key.kind !== 'supply.catalog' ||
      key.instanceId !== 'default'
    ) {
      throw new OperationError(
        'invalid_request',
        'Automatic restore Supply deactivation may only publish supply.catalog/default in Server or Workspace scope.',
        400
      );
    }
    return;
  }
  throw new OperationError(
    'invalid_request',
    `Unsupported automatic restore configuration effect: ${String(restoreEffect)}.`,
    400
  );
}

function assertAutomaticRestoreTargetGeneration(
  key: ConfigEntityKey,
  targetGeneration: string
): string {
  const trimmed = targetGeneration.trim();
  if (!trimmed || trimmed === '0') {
    throw new OperationError(
      'recovery_required',
      `Automatic restore publication for ${key.kind}/${key.instanceId} requires a verified non-zero owner targetGeneration.`,
      409
    );
  }
  if (key.scopeKind === 'workspace' && !/^[1-9]\d*$/.test(trimmed)) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore publication for Workspace ${key.ownerId} requires a positive integer targetGeneration (received "${trimmed}").`,
      409
    );
  }
  return trimmed;
}

function assertSameTxSystemRestoreAuditInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly key: ConfigEntityKey;
    readonly restoreEffect: AutomaticRestoreConfigEffect;
    readonly systemActor: AutomaticRestoreSystemActor;
    readonly restoreRequestId: string;
    readonly initiatingDecisionId: string | null;
    readonly auditEventId: string;
  }
): void {
  const row = tx.get<{
    readonly audit_event_id: string;
    readonly workspace_id: string | null;
    readonly request_id: string | null;
    readonly actor_json: string | null;
    readonly action: string;
    readonly outcome: string;
    readonly permission_decision_id: string | null;
  }>(
    `SELECT audit_event_id, workspace_id, request_id, actor_json, action, outcome, permission_decision_id
     FROM audit_events WHERE audit_event_id = ?`,
    args.auditEventId
  );
  if (!row) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore publication requires a same-transaction system Audit row (${args.auditEventId}).`,
      409
    );
  }
  const expectedWorkspaceId = args.key.scopeKind === 'workspace' ? args.key.ownerId : null;
  if (row.workspace_id !== expectedWorkspaceId) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore Audit row ${args.auditEventId} workspace_id does not match target owner.`,
      409
    );
  }
  const expectedAuditRequestId = RequestIdSchema.safeParse(args.restoreRequestId).data ?? null;
  if (row.request_id !== expectedAuditRequestId) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore Audit row ${args.auditEventId} request_id does not match restoreRequestId.`,
      409
    );
  }
  if (row.outcome !== 'succeeded') {
    throw new OperationError(
      'recovery_required',
      `Automatic restore Audit row ${args.auditEventId} must record outcome="succeeded".`,
      409
    );
  }
  const allowedActions = AUTOMATIC_RESTORE_ALLOWED_ACTIONS[args.restoreEffect];
  if (!allowedActions.includes(row.action)) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore Audit row ${args.auditEventId} action "${row.action}" is not permitted for ${args.restoreEffect}.`,
      409
    );
  }
  let parsedActor: unknown = null;
  try {
    parsedActor = row.actor_json ? JSON.parse(row.actor_json) : null;
  } catch {
    parsedActor = null;
  }
  if (
    !parsedActor ||
    typeof parsedActor !== 'object' ||
    (parsedActor as { kind?: unknown }).kind !== 'system' ||
    (parsedActor as { id?: unknown }).id !== args.systemActor.id
  ) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore Audit row ${args.auditEventId} must name the system actor (${args.systemActor.id}).`,
      409
    );
  }
  if (row.permission_decision_id !== args.initiatingDecisionId) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore Audit row ${args.auditEventId} permission_decision_id does not match initiatingDecisionId.`,
      409
    );
  }
}

function assertSupplyDeactivationNarrowing(previousRaw: unknown, nextRaw: unknown): void {
  const prev = previousRaw as {
    readonly schemaVersion?: unknown;
    readonly scope?: unknown;
    readonly skills?: unknown;
    readonly plugins?: unknown;
    readonly lightApps?: unknown;
    readonly mcp?: {
      readonly entries?: unknown;
      readonly versions?: unknown;
      readonly disabledServerIds?: unknown;
      readonly bindings?: readonly Record<string, unknown>[];
    };
    readonly connectors?: {
      readonly versions?: unknown;
      readonly entries?: readonly Record<string, unknown>[];
    };
  };
  const next = nextRaw as typeof prev;

  if (
    prev.schemaVersion !== next.schemaVersion ||
    prev.scope !== next.scope ||
    !isDeepStrictEqual(prev.skills, next.skills) ||
    !isDeepStrictEqual(prev.plugins, next.plugins) ||
    !isDeepStrictEqual(prev.lightApps, next.lightApps)
  ) {
    throw new OperationError(
      'forbidden',
      'Automatic restore Supply deactivation may not modify skills, plugins, lightApps, scope, or schemaVersion.',
      403
    );
  }
  if (
    !prev.mcp ||
    !next.mcp ||
    !isDeepStrictEqual(prev.mcp.entries, next.mcp.entries) ||
    !isDeepStrictEqual(prev.mcp.versions, next.mcp.versions) ||
    !isDeepStrictEqual(prev.mcp.disabledServerIds, next.mcp.disabledServerIds)
  ) {
    throw new OperationError(
      'forbidden',
      'Automatic restore Supply deactivation may not modify MCP entries, versions, or disabledServerIds.',
      403
    );
  }

  let narrowedCount = 0;
  const prevBindings = prev.mcp.bindings ?? [];
  const nextBindings = next.mcp.bindings ?? [];
  if (prevBindings.length !== nextBindings.length) {
    throw new OperationError(
      'forbidden',
      'Automatic restore Supply deactivation may not add or remove MCP bindings.',
      403
    );
  }
  for (let i = 0; i < prevBindings.length; i += 1) {
    const pb = prevBindings[i]!;
    const nb = nextBindings[i]!;
    const hadActive = pb.enabled === true || pb.personActions !== undefined;
    if (!hadActive) {
      if (!isDeepStrictEqual(pb, nb)) {
        throw new OperationError(
          'forbidden',
          'Automatic restore Supply deactivation refused: already-disabled MCP binding may not be widened or modified.',
          403
        );
      }
      continue;
    }
    const { personActions: _pActions, ...pbRest } = pb;
    const expectedBinding = {
      ...pbRest,
      enabled: false,
      revision: Number(pb.revision) + 1,
    };
    if (
      nb.enabled !== false ||
      nb.personActions !== undefined ||
      !isDeepStrictEqual(expectedBinding, nb)
    ) {
      throw new OperationError(
        'forbidden',
        'Automatic restore Supply deactivation must only disable MCP bindings, clear personActions, and increment revision by 1.',
        403
      );
    }
    narrowedCount += 1;
  }

  if (prev.connectors === undefined || next.connectors === undefined) {
    if (!isDeepStrictEqual(prev.connectors, next.connectors)) {
      throw new OperationError(
        'forbidden',
        'Automatic restore Supply deactivation may not add or remove the connectors section.',
        403
      );
    }
  } else {
    if (!isDeepStrictEqual(prev.connectors.versions, next.connectors.versions)) {
      throw new OperationError(
        'forbidden',
        'Automatic restore Supply deactivation may not modify connector versions.',
        403
      );
    }
    const prevEntries = prev.connectors.entries ?? [];
    const nextEntries = next.connectors.entries ?? [];
    if (prevEntries.length !== nextEntries.length) {
      throw new OperationError(
        'forbidden',
        'Automatic restore Supply deactivation may not add or remove connector entries.',
        403
      );
    }
    for (let i = 0; i < prevEntries.length; i += 1) {
      const pe = prevEntries[i]!;
      const ne = nextEntries[i]!;
      const pBinding = pe.binding as Record<string, unknown> | undefined;
      const nBinding = ne.binding as Record<string, unknown> | undefined;
      if (!pBinding || pBinding.enabled !== true) {
        if (!isDeepStrictEqual(pe, ne)) {
          throw new OperationError(
            'forbidden',
            'Automatic restore Supply deactivation refused: inactive connector entry may not be widened or modified.',
            403
          );
        }
        continue;
      }
      const expectedEntry = {
        ...pe,
        binding: {
          ...pBinding,
          enabled: false,
          revision: Number(pBinding.revision) + 1,
        },
      };
      if (!nBinding || nBinding.enabled !== false || !isDeepStrictEqual(expectedEntry, ne)) {
        throw new OperationError(
          'forbidden',
          'Automatic restore Supply deactivation must only disable enabled connector bindings and increment revision by 1.',
          403
        );
      }
      narrowedCount += 1;
    }
  }

  if (narrowedCount === 0) {
    throw new OperationError(
      'invalid_request',
      'Automatic restore Supply deactivation must disable at least one active MCP/connector binding or clear MCP personActions.',
      400
    );
  }
}

/**
 * Publishes one mandatory restore-forced narrowing configuration revision
 * (`SUP-RESTORE-DECISION-VIA-AUDIT-1228`, decision logs 8999/9003).
 *
 * Strictly limited to the closed allowlist (`workspace-channel-refusal` on `workspace.settings/default`
 * and `supply-deactivation` on `supply.catalog/default`). ALWAYS stores `config_revisions.decision_id = NULL`
 * even when the initiating restore request carried a genuine Policy decision; any initiating decision
 * is linked ONLY through the bound same-transaction system Audit row (`audit_events.permission_decision_id`).
 * Requires a non-null predecessor and real owner generation, binds the system Audit and restore cause
 * in the same transaction, and refuses any widening, re-enablement, grant, no-op, or unrelated field
 * edit. Ordinary discretionary publications MUST continue using `publishConfigRevisionInTx`.
 */
export function publishAutomaticRestoreNarrowingInTx<TDoc>(
  tx: ConfigSqlHandle,
  descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>,
  args: {
    readonly key: ConfigEntityKey;
    readonly expectedReadSet: ConfigReadSet;
    readonly resolvedDependencies: readonly ConfigReadSetDependency[];
    readonly restoreEffect: AutomaticRestoreConfigEffect;
    readonly document: TDoc;
    readonly systemActor: AutomaticRestoreSystemActor;
    readonly restoreCause: string;
    readonly restoreRequestId: string;
    readonly initiatingDecisionId?: string | null | undefined;
    readonly auditEventId: string;
    readonly publishedAt: string;
    readonly targetGeneration: string;
    readonly requestKey: string;
    readonly inputHash: string;
    readonly verifyNarrowing: (previous: TDoc, next: TDoc) => void;
  }
): { readonly revision: ConfigStoredRevision<TDoc>; readonly replayed: boolean } {
  const key = ConfigEntityKeySchema.parse(args.key);
  requireConfigKindMeta(key.kind);
  assertAutomaticRestoreTargetAllowed(args.restoreEffect, key);

  if (args.systemActor.kind !== 'system' || args.systemActor.id.trim().length === 0) {
    throw new OperationError(
      'invalid_request',
      'Automatic restore publication requires a non-empty system actor.',
      400
    );
  }
  if (args.restoreCause.trim().length === 0 || args.restoreRequestId.trim().length === 0) {
    throw new OperationError(
      'invalid_request',
      'Automatic restore publication requires non-empty restoreCause and restoreRequestId.',
      400
    );
  }
  const initiatingDecisionId = args.initiatingDecisionId ?? null;
  if (initiatingDecisionId !== null) {
    const trimmedDecision = initiatingDecisionId.trim();
    if (trimmedDecision.length === 0 || trimmedDecision.startsWith('aud_')) {
      throw new OperationError(
        'invalid_request',
        'Automatic restore initiatingDecisionId must be null or a real Policy decision ID (never an Audit ID).',
        400
      );
    }
  }
  const targetGeneration = assertAutomaticRestoreTargetGeneration(key, args.targetGeneration);

  // Per-key request idempotency replay check BEFORE head comparison.
  const prior = findConfigRevisionByRequestKeyInTx(tx, descriptor, key, args.requestKey);
  if (prior) {
    if (prior.inputHash !== args.inputHash) {
      throw new OperationError(
        'idempotency_key_conflict',
        `Request key "${args.requestKey}" was already committed with different input.`,
        409
      );
    }
    return { revision: prior, replayed: true };
  }

  // Verify the same-transaction system Audit row BEFORE writing the configuration revision.
  assertSameTxSystemRestoreAuditInTx(tx, {
    key,
    restoreEffect: args.restoreEffect,
    systemActor: args.systemActor,
    restoreRequestId: args.restoreRequestId,
    initiatingDecisionId,
    auditEventId: args.auditEventId,
  });

  const currentHead = readConfigHeadInTx(tx, descriptor, key);
  if (!currentHead || currentHead.removed || currentHead.document === null) {
    throw new OperationError(
      'config_revision_conflict',
      `Automatic restore narrowing requires an active predecessor revision for ${key.kind}/${key.instanceId}.`,
      409
    );
  }
  checkConfigReadSet(args.expectedReadSet, {
    expectedRevision: currentHead.revisionId,
    targetGeneration: args.targetGeneration,
    dependencies: [...args.resolvedDependencies],
  });
  const documentDigest = descriptor.computeDocumentDigest(args.document);
  if (documentDigest === currentHead.documentDigest) {
    throw new OperationError(
      'invalid_request',
      `Automatic restore ${args.restoreEffect} must narrow ${key.kind}/${key.instanceId}; no-op revision refused.`,
      400
    );
  }

  const diff = descriptor.diff({
    key,
    base: currentHead.document,
    next: args.document,
    remove: false,
  });
  if (args.restoreEffect === 'workspace-channel-refusal') {
    if (diff.widening) {
      throw new OperationError(
        'forbidden',
        `Automatic restore ${args.restoreEffect} refused: widening or re-enabling requires a discretionary Policy decision.`,
        403
      );
    }
    const prev = currentHead.document as { readonly channels?: unknown } & Record<string, unknown>;
    const next = args.document as { readonly channels?: unknown } & Record<string, unknown>;
    if (prev.channels === 'off' || next.channels !== 'off') {
      throw new OperationError(
        'forbidden',
        'Automatic restore Channel refusal must transition channels to "off" from a non-refused state.',
        403
      );
    }
    if (!isDeepStrictEqual({ ...prev, channels: 'off' }, next)) {
      throw new OperationError(
        'forbidden',
        'Automatic restore Channel refusal may not modify any setting other than channels="off".',
        403
      );
    }
  } else if (args.restoreEffect === 'supply-deactivation') {
    assertSupplyDeactivationNarrowing(currentHead.document, args.document);
  }
  args.verifyNarrowing(currentHead.document, args.document);

  const revisionId = deriveConfigAutomaticRestoreRevisionId({
    key,
    restoreEffect: args.restoreEffect,
    targetGeneration,
    predecessorId: currentHead.revisionId,
    auditEventId: args.auditEventId,
    restoreRequestId: args.restoreRequestId,
    documentDigest,
  });

  const proposerCols = encodeProposer(args.systemActor);
  const extensions = extractDocumentExtensions(args.document);
  const extensionsJson = extensions ? canonicalJsonText(extensions) : null;
  tx.run(
    `INSERT INTO config_revisions (
       scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
       document_digest, document_version, schema_version, origin,
       proposer_kind, proposer_id, proposer_responsible_user_id, reason,
       decision_id, audit_event_id, published_at, target_generation,
       request_key, input_hash, approved_candidate_id, rollback_source_revision_id,
       removed, extensions_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'publication', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, 0, ?)`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    revisionId,
    currentHead.revisionId,
    documentDigest,
    descriptor.documentVersion,
    proposerCols.kind,
    proposerCols.id,
    proposerCols.responsibleUserId,
    args.restoreCause,
    args.auditEventId,
    args.publishedAt,
    targetGeneration,
    args.requestKey,
    args.inputHash,
    extensionsJson
  );

  descriptor.writeBodyInTx(tx, key, revisionId, args.document);

  const updated = tx.run(
    `UPDATE config_heads SET revision_id = ?
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ? AND revision_id = ?`,
    revisionId,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId,
    currentHead.revisionId
  );
  if (updated.changes !== 1) {
    throw new OperationError(
      'config_revision_conflict',
      `Concurrent head update detected for ${key.kind}/${key.instanceId}.`,
      409
    );
  }

  const persisted = readConfigHeadInTx(tx, descriptor, key);
  if (
    !persisted ||
    persisted.revisionId !== revisionId ||
    persisted.documentDigest !== documentDigest ||
    persisted.targetGeneration !== targetGeneration ||
    persisted.decisionId !== null ||
    persisted.auditEventId !== args.auditEventId
  ) {
    throw new OperationError(
      'recovery_required',
      `Automatic restore ${args.restoreEffect} failed post-publish readback verification.`,
      409
    );
  }

  return {
    revision: persisted,
    replayed: false,
  };
}

const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

/**
 * Records the exact standing configuration revisions pinned at Turn admission (S2 §4.8).
 *
 * Enforces exact replay and fails closed (`409 config_ref_conflict`) on any conflicting
 * `(revisionId, documentDigest)` either within the same call or against an already-recorded row,
 * never silently dropping conflicting evidence. Preserves empty applicable sets (`refs = []`).
 */
export function recordTurnConfigRefsInTx(
  tx: ConfigSqlHandle,
  turnId: string,
  refs: readonly {
    readonly key: ConfigEntityKey;
    readonly revisionId: string;
    readonly documentDigest: string;
  }[]
): void {
  if (refs.length === 0) return;

  const deduped = new Map<
    string,
    {
      readonly key: ConfigEntityKey;
      readonly revisionId: string;
      readonly documentDigest: string;
    }
  >();

  for (const ref of refs) {
    const validatedKey = ConfigEntityKeySchema.parse(ref.key);
    if (!ref.revisionId || !SHA256_DIGEST_RE.test(ref.documentDigest)) {
      throw new OperationError(
        'invalid_request',
        'Turn configuration reference requires non-empty revisionId and sha256 documentDigest.',
        400
      );
    }
    const compoundKey = `${validatedKey.scopeKind}:${validatedKey.ownerId}:${validatedKey.kind}:${validatedKey.instanceId}`;
    const duplicate = deduped.get(compoundKey);
    if (duplicate) {
      if (
        duplicate.revisionId !== ref.revisionId ||
        duplicate.documentDigest !== ref.documentDigest
      ) {
        throw new OperationError(
          'config_ref_conflict',
          `Conflicting Turn configuration references for ${compoundKey} in Turn ${turnId}.`,
          409
        );
      }
      continue;
    }
    deduped.set(compoundKey, {
      key: validatedKey,
      revisionId: ref.revisionId,
      documentDigest: ref.documentDigest,
    });
  }

  for (const [compoundKey, ref] of deduped.entries()) {
    const existing = tx.get<{ readonly revision_id: string; readonly document_digest: string }>(
      `SELECT revision_id, document_digest
       FROM turn_config_refs
       WHERE turn_id = ? AND scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?`,
      turnId,
      ref.key.scopeKind,
      ref.key.ownerId,
      ref.key.kind,
      ref.key.instanceId
    );
    if (existing) {
      if (
        existing.revision_id !== ref.revisionId ||
        existing.document_digest !== ref.documentDigest
      ) {
        throw new OperationError(
          'config_ref_conflict',
          `Conflicting Turn configuration reference for ${compoundKey} in Turn ${turnId}: existing (${existing.revision_id}, ${existing.document_digest}) differs from (${ref.revisionId}, ${ref.documentDigest}).`,
          409
        );
      }
      continue;
    }

    tx.run(
      `INSERT INTO turn_config_refs (
         turn_id, scope_kind, owner_id, kind, instance_id, revision_id, document_digest
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      turnId,
      ref.key.scopeKind,
      ref.key.ownerId,
      ref.key.kind,
      ref.key.instanceId,
      ref.revisionId,
      ref.documentDigest
    );
  }
}

/** Reads all pinned configuration references for one admitted Turn. */
export function readTurnConfigRefsInTx(
  tx: ConfigSqlHandle,
  turnId: string
): readonly {
  readonly key: ConfigEntityKey;
  readonly revisionId: string;
  readonly documentDigest: string;
}[] {
  const rows = tx.all<{
    scope_kind: ConfigScopeKind;
    owner_id: string;
    kind: ConfigKindId;
    instance_id: string;
    revision_id: string;
    document_digest: string;
  }>(
    `SELECT scope_kind, owner_id, kind, instance_id, revision_id, document_digest
     FROM turn_config_refs
     WHERE turn_id = ?
     ORDER BY scope_kind ASC, owner_id ASC, kind ASC, instance_id ASC`,
    turnId
  );
  return rows.map((row) => ({
    key: {
      scopeKind: row.scope_kind,
      ownerId: row.owner_id,
      kind: row.kind,
      instanceId: row.instance_id,
    },
    revisionId: row.revision_id,
    documentDigest: row.document_digest,
  }));
}
