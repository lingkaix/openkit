import { isDeepStrictEqual } from 'node:util';
import {
  CONFIG_KIND_METADATA,
  type ConfigEntityKey,
  EMPTY_RESOURCE_CATALOG,
  type ResourceCatalogDocument,
  ResourceCatalogDocumentSchema,
  type SkillCandidateRecord,
  type SupplyCatalogConfigV2,
  SupplyCatalogConfigV2Schema,
  type WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import type { ResourceCatalogOwner } from '@openkit/config-schema/action-declaration';
import type { ActorRef } from '@openkit/protocol';
import { canonicalJsonText } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import {
  type ConfigKindDescriptor,
  type ConfigSqlHandle,
  collectExtensionWarnings,
  computeCanonicalDocumentDigest,
  formatCanonicalConfigExport,
} from '../config/config-spine-contract.js';
import {
  type AutomaticRestoreSystemActor,
  publishAutomaticRestoreNarrowingInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
  readConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import { projectEffectiveWorkspaceMcpCatalog } from './resource-catalog.js';

/** Read-only SQLite handle accepted by all Supply read/inspection helpers (compatible with `StorageReadTx`). */
export type ConfigReadSqlHandle = Pick<ConfigSqlHandle, 'get' | 'all'>;

/** Supply catalog relational DDL statements (C and W, S2 §4.7 & R1 #2/#3). */
export function supplyCatalogDdlStatements(scope: 'server' | 'workspace'): readonly string[] {
  const statements: string[] = [
    `CREATE TABLE IF NOT EXISTS supply_versions (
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
    )`,
    `CREATE TABLE IF NOT EXISTS supply_skill_inventory (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
      executable INTEGER NOT NULL CHECK (executable IN (0, 1)),
      size INTEGER NOT NULL CHECK (size >= 0),
      sha256 TEXT,
      PRIMARY KEY (entry_id, digest, ordinal)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_mcp_headers (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      header_name TEXT NOT NULL,
      header_value TEXT NOT NULL,
      PRIMARY KEY (entry_id, digest, ordinal),
      UNIQUE (entry_id, digest, header_name)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_mcp_stdio_items (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      item_kind TEXT NOT NULL CHECK (item_kind IN ('arg', 'env', 'env-slot')),
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (entry_id, digest, item_kind, ordinal)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_plugin_members (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      package_key TEXT NOT NULL,
      member_kind TEXT NOT NULL CHECK (member_kind IN ('skill', 'mcp')),
      catalog_id TEXT NOT NULL,
      version_digest TEXT NOT NULL,
      PRIMARY KEY (entry_id, digest, ordinal)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_entries (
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
    )`,
    `CREATE TABLE IF NOT EXISTS supply_revision_versions (
      revision_id TEXT NOT NULL,
      family TEXT NOT NULL CHECK (family IN ('skill', 'mcp', 'plugin', 'connector', 'light-app')),
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      PRIMARY KEY (revision_id, family, entry_id, digest),
      UNIQUE (revision_id, family, entry_id, ordinal)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_pins (
      revision_id TEXT NOT NULL,
      family TEXT NOT NULL CHECK (family IN ('skill', 'light-app')),
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      pin_audit_ref TEXT,
      PRIMARY KEY (revision_id, family, entry_id)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_disabled_shared_mcp (
      revision_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      server_id TEXT NOT NULL,
      PRIMARY KEY (revision_id, server_id),
      UNIQUE (revision_id, ordinal)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_mcp_bindings (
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
    )`,
    `CREATE TABLE IF NOT EXISTS supply_connector_bindings (
      revision_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      binding_revision INTEGER NOT NULL CHECK (binding_revision >= 0),
      connection_json TEXT NOT NULL,
      PRIMARY KEY (revision_id, entry_id)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_plugin_installations (
      revision_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      version_digest TEXT NOT NULL,
      selected_package_keys_json TEXT NOT NULL,
      member_overrides_json TEXT NOT NULL,
      PRIMARY KEY (revision_id, plugin_id)
    )`,
    `CREATE TABLE IF NOT EXISTS supply_payload_state (
      entry_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      content_state TEXT NOT NULL CHECK (content_state IN ('retained', 'purged')),
      purged_at TEXT,
      purge_audit_ref TEXT,
      schema_version INTEGER NOT NULL CHECK (schema_version = 1),
      extensions_json TEXT,
      PRIMARY KEY (entry_id, digest)
    )`,
  ];

  if (scope === 'workspace') {
    statements.push(
      `CREATE TABLE IF NOT EXISTS skill_candidates (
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
      )`,
      `CREATE INDEX IF NOT EXISTS skill_candidates_entry_disposition_idx
        ON skill_candidates(entry_id, disposition)`,
      `CREATE TABLE IF NOT EXISTS skill_candidate_evidence (
        candidate_id TEXT NOT NULL REFERENCES skill_candidates(id),
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        evidence_ref TEXT NOT NULL,
        PRIMARY KEY (candidate_id, ordinal)
      )`
    );
  }
  return statements;
}

/** Applies the Supply catalog relational DDL statements on a SQLite handle. */
export function ensureSupplyCatalogSchema(
  tx: ConfigSqlHandle,
  scope: 'server' | 'workspace'
): void {
  for (const stmt of supplyCatalogDdlStatements(scope)) {
    tx.run(stmt);
  }
}

/**
 * Computes the next owner-assigned MCP `binding_revision` (S2 §4.7, R1 #2).
 *
 * - Every MCP binding write increments even for equal values.
 * - Removal disables and increments.
 * - HTTP endpoint switch clears any existing `personActions` and increments if cleared.
 * - Caller-supplied `expectedBindingRevision` is a precondition only, NEVER the new occurrence.
 */
export function computeNextMcpBindingState(args: {
  readonly current: {
    readonly bindingRevision: number;
    readonly endpoint: string | null;
    readonly enabled: boolean;
    readonly personActions: unknown | undefined;
  } | null;
  readonly expectedBindingRevision?: number | undefined;
  readonly nextEndpoint: string | null;
  readonly nextEnabled: boolean;
  readonly nextPersonActions: unknown | undefined;
  readonly isRemoval?: boolean | undefined;
}): {
  readonly enabled: boolean;
  readonly bindingRevision: number;
  readonly personActions: unknown | undefined;
} {
  if (
    args.expectedBindingRevision !== undefined &&
    (args.current?.bindingRevision ?? 0) !== args.expectedBindingRevision
  ) {
    throw new OperationError(
      'binding_revision_conflict',
      `Stale MCP binding revision ${args.expectedBindingRevision}; current occurrence is ${args.current?.bindingRevision ?? 0}.`,
      409
    );
  }
  const prevRev = args.current?.bindingRevision ?? 0;
  if (args.isRemoval) {
    return {
      enabled: false,
      bindingRevision: prevRev + 1,
      personActions: undefined,
    };
  }
  const endpointSwitched =
    args.current !== null &&
    args.current.endpoint !== null &&
    args.nextEndpoint !== null &&
    args.current.endpoint !== args.nextEndpoint;
  const personActions = endpointSwitched ? undefined : args.nextPersonActions;
  return {
    enabled: args.nextEnabled,
    bindingRevision: prevRev + 1,
    personActions,
  };
}

/**
 * Computes the next owner-assigned Connector `binding_revision` (S2 §4.7, R1 #2).
 *
 * - First enable, re-enable, changed connection, or withdrawal of an enabled binding advances
 *   the occurrence by 1.
 * - A source-only selection change with the SAME enabled connection does NOT advance it.
 */
export function computeNextConnectorBindingRevision(args: {
  readonly current: {
    readonly enabled: boolean;
    readonly bindingRevision: number;
    readonly connection: unknown;
  } | null;
  readonly expectedBindingRevision?: number | undefined;
  readonly nextEnabled: boolean;
  readonly nextConnection: unknown;
}): number {
  const prevRev = args.current?.bindingRevision ?? 0;
  if (args.expectedBindingRevision !== undefined && prevRev !== args.expectedBindingRevision) {
    throw new OperationError(
      'binding_revision_conflict',
      `Stale Connector binding revision ${args.expectedBindingRevision}; current occurrence is ${prevRev}.`,
      409
    );
  }
  if (!args.current) {
    return args.nextEnabled ? 1 : 0;
  }
  const connectionChanged =
    canonicalJsonText(args.current.connection) !== canonicalJsonText(args.nextConnection);
  // First enable, re-enable, changed connection (while enabled or enabling), or withdrawal of enabled binding.
  if (!args.current.enabled && args.nextEnabled) return prevRev + 1;
  if (args.current.enabled && !args.nextEnabled) return prevRev + 1;
  if (args.current.enabled && args.nextEnabled && connectionChanged) return prevRev + 1;
  // Source-only change with same enabled connection (or staying disabled) preserves occurrence.
  return prevRev;
}

/**
 * Reconciles restored MCP and Connector bindings during Workspace/deployment restore (S2 §5.4, R1 #2).
 *
 * - Disables enabled connector and MCP bindings and advances each affected `binding_revision`.
 * - Removes MCP `personActions` EVEN ON AN ALREADY DISABLED BINDING; advances once if either changes.
 */
export function reconcileRestoredSupplyCatalog(doc: SupplyCatalogConfigV2): SupplyCatalogConfigV2 {
  const nextMcpBindings = doc.mcp.bindings.map((binding) => {
    const hadEnabled = binding.enabled;
    const hadPersonActions = binding.personActions !== undefined;
    if (!hadEnabled && !hadPersonActions) return binding;
    const { personActions: _removed, ...rest } = binding;
    return {
      ...rest,
      enabled: false,
      revision: binding.revision + 1,
    };
  });
  const nextConnectorEntries = doc.connectors.entries.map((entry) => {
    if (!entry.binding || !entry.binding.enabled) return entry;
    return {
      ...entry,
      binding: {
        ...entry.binding,
        enabled: false,
        revision: entry.binding.revision + 1,
      },
    };
  });
  return SupplyCatalogConfigV2Schema.parse({
    ...doc,
    mcp: { ...doc.mcp, bindings: nextMcpBindings },
    connectors: { ...doc.connectors, entries: nextConnectorEntries },
  });
}

/**
 * Verifies an admitted external Action (MCP or Connector) directly before dispatch (S2 §4.8, R1 #2).
 *
 * - Rejects any stale or forged `bindingRevision` (including disable -> re-enable with identical values).
 * - For a Connector, allows a source-only catalog update when the entry remains available, enabled,
 *   and keeps the exact `bindingRevision` and connection.
 */
export function verifyAdmittedSupplyActionBinding(args: {
  readonly currentCatalog: SupplyCatalogConfigV2;
  readonly kind: 'mcp' | 'connector';
  readonly entryId: string;
  readonly admittedVersionDigest: string;
  readonly admittedBindingRevision: number;
  readonly admittedConnectionDigest?: string | undefined;
}): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
  if (args.kind === 'mcp') {
    const entry = args.currentCatalog.mcp.entries.find((e) => e.id === args.entryId);
    if (!entry || entry.availability !== 'available') {
      return { valid: false, reason: 'mcp_entry_removed_or_missing' };
    }
    if (entry.currentVersionDigest !== args.admittedVersionDigest) {
      return { valid: false, reason: 'mcp_version_changed' };
    }
    const binding = args.currentCatalog.mcp.bindings.find((b) => b.entryId === args.entryId);
    if (!binding || !binding.enabled) {
      return { valid: false, reason: 'mcp_binding_disabled' };
    }
    if (binding.revision !== args.admittedBindingRevision) {
      return { valid: false, reason: 'mcp_binding_revision_mismatch' };
    }
    return { valid: true };
  }

  const entry = args.currentCatalog.connectors.entries.find((e) => e.id === args.entryId);
  if (!entry || entry.removed) {
    return { valid: false, reason: 'connector_entry_removed_or_missing' };
  }
  const versionExists = args.currentCatalog.connectors.versions.some(
    (v) => v.entryId === args.entryId && v.digest === args.admittedVersionDigest
  );
  if (!versionExists) {
    return { valid: false, reason: 'connector_version_missing' };
  }
  const binding = entry.binding;
  if (!binding || !binding.enabled) {
    return { valid: false, reason: 'connector_binding_disabled' };
  }
  if (binding.revision !== args.admittedBindingRevision) {
    return { valid: false, reason: 'connector_binding_revision_mismatch' };
  }
  if (
    args.admittedConnectionDigest &&
    policyDigest(binding.connection) !== args.admittedConnectionDigest
  ) {
    return { valid: false, reason: 'connector_connection_changed' };
  }
  return { valid: true };
}

/**
 * Computes a Supply Catalog rollback document applying historical selections onto current membership
 * (S2 §4.7, R1 #3):
 * - Retains later versions, newer entries, and local masks.
 * - Rejects revival of any removed ID or dropping of a local mask.
 * - Advances `binding_revision` from CURRENT predecessor (never restores an old occurrence).
 */
export function buildSupplyCatalogRollbackDocument(args: {
  readonly current: SupplyCatalogConfigV2;
  readonly historicalTarget: SupplyCatalogConfigV2;
}): SupplyCatalogConfigV2 {
  const histSkillById = new Map(args.historicalTarget.skills.entries.map((e) => [e.id, e]));
  const nextSkillEntries = args.current.skills.entries.map((curr) => {
    if (curr.availability === 'removed') {
      // Never revive a removed ID or drop its mask.
      return curr;
    }
    const hist = histSkillById.get(curr.id);
    if (!hist) return curr; // Retain newer entries added after historicalTarget.
    if (hist.availability === 'removed') {
      return { ...curr, availability: 'removed' as const, currentDigest: null };
    }
    return {
      ...curr,
      displayName: hist.displayName,
      description: hist.description,
      currentDigest: hist.currentDigest,
    };
  });

  const histMcpById = new Map(args.historicalTarget.mcp.entries.map((e) => [e.id, e]));
  const nextMcpEntries = args.current.mcp.entries.map((curr) => {
    if (curr.availability === 'removed') return curr;
    const hist = histMcpById.get(curr.id);
    if (!hist) return curr;
    if (hist.availability === 'removed') {
      return { ...curr, availability: 'removed' as const, currentVersionDigest: null };
    }
    return {
      ...curr,
      displayName: hist.displayName,
      currentVersionDigest: hist.currentVersionDigest,
    };
  });

  const currMcpBindingById = new Map(args.current.mcp.bindings.map((b) => [b.entryId, b]));
  const histMcpBindingById = new Map(args.historicalTarget.mcp.bindings.map((b) => [b.entryId, b]));
  const nextMcpBindings = args.current.mcp.bindings.map((curr) => {
    const entry = nextMcpEntries.find((e) => e.id === curr.entryId);
    if (entry?.availability === 'removed') return curr;
    const hist = histMcpBindingById.get(curr.entryId);
    if (!hist) return curr;
    // Always advance from CURRENT binding revision — rollback never restores an old occurrence!
    return {
      ...hist,
      revision: (currMcpBindingById.get(curr.entryId)?.revision ?? 0) + 1,
    };
  });

  // Retain all later versions and current local masks (`disabledServerIds` union preserves masks).
  const disabledUnion = [
    ...new Set([
      ...args.current.mcp.disabledServerIds,
      ...args.historicalTarget.mcp.disabledServerIds,
    ]),
  ];

  return SupplyCatalogConfigV2Schema.parse({
    ...args.current,
    skills: {
      ...args.current.skills,
      entries: nextSkillEntries,
      pins: args.historicalTarget.skills.pins.filter((p) =>
        nextSkillEntries.some((e) => e.id === p.entryId && e.availability === 'available')
      ),
    },
    mcp: {
      ...args.current.mcp,
      entries: nextMcpEntries,
      bindings: nextMcpBindings,
      disabledServerIds: disabledUnion,
    },
  });
}

// ---------------------------------------------------------------------------
// Operational Skill Candidates (W, outside standing revisions, R1 #3)
// ---------------------------------------------------------------------------

export interface SkillCandidateRow {
  readonly id: string;
  readonly entryId: string;
  readonly producer: {
    readonly kind: 'user' | 'agent' | 'system' | 'integration';
    readonly id: string;
  };
  readonly submitter: {
    readonly kind: 'user' | 'agent' | 'system' | 'integration';
    readonly id: string;
  } | null;
  readonly summary: string;
  readonly createdAt: string;
  readonly baseDigest: string | null;
  readonly candidateDigest: string;
  readonly disposition: 'proposed' | 'withdrawn' | 'rejected' | 'promoted';
  readonly decisionAuditRef: string | null;
  readonly decider: { readonly kind: string; readonly id: string } | null;
  readonly decidedAt: string | null;
  readonly evidenceRefs: readonly string[];
}

export function proposeSkillCandidateInTx(
  tx: ConfigSqlHandle,
  candidate: {
    readonly id: string;
    readonly entryId: string;
    readonly producer: {
      readonly kind: 'user' | 'agent' | 'system' | 'integration';
      readonly id: string;
    };
    readonly submitter: {
      readonly kind: 'user' | 'agent' | 'system' | 'integration';
      readonly id: string;
    } | null;
    readonly summary: string;
    readonly createdAt: string;
    readonly baseDigest: string | null;
    readonly candidateDigest: string;
    readonly evidenceRefs: readonly string[];
  }
): void {
  tx.run(
    `INSERT INTO skill_candidates (
       id, entry_id, producer_kind, producer_id, submitter_kind, submitter_id,
       summary, created_at, base_digest, candidate_digest,
       disposition, decision_audit_ref, decider_kind, decider_id, decided_at,
       schema_version, extensions_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', NULL, NULL, NULL, NULL, 1, NULL)`,
    candidate.id,
    candidate.entryId,
    candidate.producer.kind,
    candidate.producer.id,
    candidate.submitter?.kind ?? null,
    candidate.submitter?.id ?? null,
    candidate.summary,
    candidate.createdAt,
    candidate.baseDigest,
    candidate.candidateDigest
  );
  for (const [ordinal, ref] of candidate.evidenceRefs.entries()) {
    tx.run(
      `INSERT INTO skill_candidate_evidence (candidate_id, ordinal, evidence_ref) VALUES (?, ?, ?)`,
      candidate.id,
      ordinal,
      ref
    );
  }
}

export function readSkillCandidateInTx(
  tx: ConfigReadSqlHandle,
  candidateId: string
): SkillCandidateRow | null {
  const row = tx.get<Record<string, unknown>>(
    `SELECT * FROM skill_candidates WHERE id = ?`,
    candidateId
  );
  if (!row) return null;
  const evRows = tx.all<{ evidence_ref: string }>(
    `SELECT evidence_ref FROM skill_candidate_evidence WHERE candidate_id = ? ORDER BY ordinal ASC`,
    candidateId
  );
  return {
    id: String(row.id),
    entryId: String(row.entry_id),
    producer: {
      kind: row.producer_kind as SkillCandidateRow['producer']['kind'],
      id: String(row.producer_id),
    },
    submitter:
      row.submitter_kind && row.submitter_id
        ? {
            kind: row.submitter_kind as SkillCandidateRow['producer']['kind'],
            id: String(row.submitter_id),
          }
        : null,
    summary: String(row.summary),
    createdAt: String(row.created_at),
    baseDigest: row.base_digest === null ? null : String(row.base_digest),
    candidateDigest: String(row.candidate_digest),
    disposition: row.disposition as SkillCandidateRow['disposition'],
    decisionAuditRef: row.decision_audit_ref === null ? null : String(row.decision_audit_ref),
    decider:
      row.decider_kind && row.decider_id
        ? { kind: String(row.decider_kind), id: String(row.decider_id) }
        : null,
    decidedAt: row.decided_at === null ? null : String(row.decided_at),
    evidenceRefs: evRows.map((r) => r.evidence_ref),
  };
}

/**
 * Withdraws a proposed Skill candidate (R1 #3).
 * Only the actual submitter (NOT merely the Worker producer, and never a legacy null submitter)
 * with current write authority, or the configuration owner, may withdraw.
 */
export function withdrawSkillCandidateInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly candidateId: string;
    readonly actor: { readonly kind: string; readonly id: string };
    readonly hasWriteAuthority: boolean;
    readonly isConfigurationOwner: boolean;
    readonly decisionAuditRef: string;
    readonly decidedAt: string;
  }
): SkillCandidateRow {
  const candidate = readSkillCandidateInTx(tx, args.candidateId);
  if (!candidate) {
    throw new OperationError('not_found', `Skill candidate "${args.candidateId}" not found.`, 404);
  }
  if (candidate.disposition !== 'proposed') {
    throw new OperationError(
      'candidate_conflict',
      `Skill candidate "${args.candidateId}" is already ${candidate.disposition}.`,
      409
    );
  }
  const isSubmitter =
    candidate.submitter !== null &&
    candidate.submitter.kind === args.actor.kind &&
    candidate.submitter.id === args.actor.id;
  if (!args.isConfigurationOwner && !(isSubmitter && args.hasWriteAuthority)) {
    throw new OperationError(
      'forbidden',
      'Only the actual submitter with current write authority or the configuration owner may withdraw a Skill candidate.',
      403
    );
  }
  tx.run(
    `UPDATE skill_candidates
     SET disposition = 'withdrawn', decision_audit_ref = ?, decider_kind = ?, decider_id = ?, decided_at = ?
     WHERE id = ? AND disposition = 'proposed'`,
    args.decisionAuditRef,
    args.actor.kind,
    args.actor.id,
    args.decidedAt,
    args.candidateId
  );
  return readSkillCandidateInTx(tx, args.candidateId)!;
}

/** Rejects a proposed Skill candidate (requires current configuration authority, no catalog revision). */
export function rejectSkillCandidateInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly candidateId: string;
    readonly actor: { readonly kind: string; readonly id: string };
    readonly hasConfigurationAuthority: boolean;
    readonly decisionAuditRef: string;
    readonly decidedAt: string;
  }
): SkillCandidateRow {
  if (!args.hasConfigurationAuthority) {
    throw new OperationError(
      'forbidden',
      'Rejecting a Skill candidate requires current configuration authority.',
      403
    );
  }
  const candidate = readSkillCandidateInTx(tx, args.candidateId);
  if (!candidate) {
    throw new OperationError('not_found', `Skill candidate "${args.candidateId}" not found.`, 404);
  }
  if (candidate.disposition !== 'proposed') {
    throw new OperationError(
      'candidate_conflict',
      `Skill candidate "${args.candidateId}" is already ${candidate.disposition}.`,
      409
    );
  }
  tx.run(
    `UPDATE skill_candidates
     SET disposition = 'rejected', decision_audit_ref = ?, decider_kind = ?, decider_id = ?, decided_at = ?
     WHERE id = ? AND disposition = 'proposed'`,
    args.decisionAuditRef,
    args.actor.kind,
    args.actor.id,
    args.decidedAt,
    args.candidateId
  );
  return readSkillCandidateInTx(tx, args.candidateId)!;
}

/**
 * Atomically promotes a proposed Skill candidate and publishes the new `supply.catalog` selection
 * revision in ONE Workspace transaction (S2 §4.7, R1 #3).
 *
 * Requires:
 * - Current configuration authority.
 * - Expected catalog head matches current head.
 * - Candidate is still `proposed`.
 * - Target Skill entry is `available` and `currentDigest === expectedBaseDigest === candidate.baseDigest` (including null).
 * - Candidate payload bytes are verified retained on disk.
 */
export function promoteSkillCandidateInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly workspaceId: string;
    readonly candidateId: string;
    readonly expectedCatalogRevisionId: string;
    readonly expectedBaseDigest: string | null;
    readonly candidatePayloadVerified: boolean;
    readonly actor: ActorRef;
    readonly hasConfigurationAuthority: boolean;
    readonly decisionId: string;
    readonly decisionAuditRef: string;
    readonly publishedAt: string;
    readonly targetGeneration: string;
    readonly requestKey: string;
  }
): { readonly candidate: SkillCandidateRow; readonly catalogRevisionId: string } {
  if (!args.hasConfigurationAuthority) {
    throw new OperationError(
      'forbidden',
      'Promoting a Skill candidate requires current configuration authority.',
      403
    );
  }
  if (!args.candidatePayloadVerified) {
    throw new OperationError(
      'missing_content_digest',
      'Candidate Skill payload bytes could not be verified.',
      409
    );
  }
  const candidate = readSkillCandidateInTx(tx, args.candidateId);
  if (!candidate) {
    throw new OperationError('not_found', `Skill candidate "${args.candidateId}" not found.`, 404);
  }
  if (candidate.disposition !== 'proposed') {
    throw new OperationError(
      'candidate_conflict',
      `Skill candidate "${args.candidateId}" is already ${candidate.disposition}.`,
      409
    );
  }
  const key: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: args.workspaceId,
    kind: 'supply.catalog',
    instanceId: 'default',
  };
  const head = readConfigHeadInTx(tx, supplyCatalogKindDescriptor, key);
  if (!head || !head.document || head.revisionId !== args.expectedCatalogRevisionId) {
    throw new OperationError(
      'config_revision_conflict',
      `Stale catalog revision ${args.expectedCatalogRevisionId}; current head is ${head?.revisionId ?? 'absent'}.`,
      409
    );
  }
  const entry = head.document.skills.entries.find((e) => e.id === candidate.entryId);
  if (!entry || entry.availability !== 'available') {
    throw new OperationError(
      'invalid_request',
      `Skill entry "${candidate.entryId}" is unavailable or removed.`,
      409
    );
  }
  if (
    entry.currentDigest !== args.expectedBaseDigest ||
    candidate.baseDigest !== args.expectedBaseDigest
  ) {
    throw new OperationError(
      'candidate_base_mismatch',
      `Stale candidate base: entry current digest (${entry.currentDigest}) does not match expected/candidate base (${args.expectedBaseDigest}/${candidate.baseDigest}).`,
      409
    );
  }
  const updatedDoc: SupplyCatalogConfigV2 = SupplyCatalogConfigV2Schema.parse({
    ...head.document,
    skills: {
      ...head.document.skills,
      entries: head.document.skills.entries.map((e) =>
        e.id === candidate.entryId ? { ...e, currentDigest: candidate.candidateDigest } : e
      ),
    },
  });
  const published = publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
    key,
    expectedRevisionId: args.expectedCatalogRevisionId,
    document: updatedDoc,
    proposer: args.actor,
    reason: `Promote Skill candidate ${candidate.id} for ${candidate.entryId}`,
    decisionId: args.decisionId,
    auditEventId: args.decisionAuditRef,
    publishedAt: args.publishedAt,
    targetGeneration: args.targetGeneration,
    requestKey: args.requestKey,
    inputHash: policyDigest([
      'openkit.supply.promote.v1',
      candidate.id,
      args.expectedCatalogRevisionId,
      args.expectedBaseDigest,
    ]),
  });
  tx.run(
    `UPDATE skill_candidates
     SET disposition = 'promoted', decision_audit_ref = ?, decider_kind = ?, decider_id = ?, decided_at = ?
     WHERE id = ? AND disposition = 'proposed'`,
    args.decisionAuditRef,
    args.actor.kind,
    args.actor.id,
    args.publishedAt,
    args.candidateId
  );
  return {
    candidate: readSkillCandidateInTx(tx, args.candidateId)!,
    catalogRevisionId: published.revision.revisionId,
  };
}

// ---------------------------------------------------------------------------
// Operational Skill Payload State (`retained | purged`, outside exports, R1 #3)
// ---------------------------------------------------------------------------

/** Records initial retained payload state (idempotent if already present). */
export function ensureSkillPayloadRetainedInTx(
  tx: ConfigSqlHandle,
  entryId: string,
  digest: string
): void {
  tx.run(
    `INSERT INTO supply_payload_state (entry_id, digest, content_state, purged_at, purge_audit_ref, schema_version, extensions_json)
     VALUES (?, ?, 'retained', NULL, NULL, 1, NULL)
     ON CONFLICT (entry_id, digest) DO UPDATE SET content_state = 'retained', purged_at = NULL, purge_audit_ref = NULL`,
    entryId,
    digest
  );
}

/**
 * Checks whether a Skill payload digest is eligible for purge (R1 #3).
 * Protects BOTH `base_digest` and `candidate_digest` of any `proposed` candidate, plus defaults,
 * pins, Plugin references, active use, retained evidence, backups, and legal holds.
 */
export function checkSkillPayloadPurgeEligibilityInTx(
  tx: ConfigReadSqlHandle,
  args: {
    readonly scope: 'server' | 'workspace';
    readonly catalog: SupplyCatalogConfigV2;
    readonly entryId: string;
    readonly digest: string;
    readonly activeUseOrEvidenceOrHoldBlocker?: string | null | undefined;
  }
): { readonly eligible: true } | { readonly eligible: false; readonly reason: string } {
  if (args.activeUseOrEvidenceOrHoldBlocker) {
    return { eligible: false, reason: args.activeUseOrEvidenceOrHoldBlocker };
  }
  const entry = args.catalog.skills.entries.find((e) => e.id === args.entryId);
  if (entry && entry.currentDigest === args.digest) {
    return { eligible: false, reason: 'referenced_by_default' };
  }
  if (
    args.catalog.skills.pins.some((p) => p.entryId === args.entryId && p.digest === args.digest)
  ) {
    return { eligible: false, reason: 'referenced_by_pin' };
  }
  for (const pv of args.catalog.plugins.versions) {
    if (
      pv.members.some(
        (m) => m.kind === 'skill' && m.catalogId === args.entryId && m.versionDigest === args.digest
      )
    ) {
      return { eligible: false, reason: 'referenced_by_plugin' };
    }
  }
  if (args.scope === 'workspace') {
    const proposedBlocker = tx.get<{ id: string }>(
      `SELECT id FROM skill_candidates
       WHERE entry_id = ? AND disposition = 'proposed'
         AND (candidate_digest = ? OR base_digest = ?)
       LIMIT 1`,
      args.entryId,
      args.digest,
      args.digest
    );
    if (proposedBlocker) {
      return { eligible: false, reason: `protected_by_proposed_candidate:${proposedBlocker.id}` };
    }
  }
  return { eligible: true };
}

/** Marks a Skill payload as `purged` ONLY after proved authorized file deletion (R1 #3). */
export function markSkillPayloadPurgedInTx(
  tx: ConfigSqlHandle,
  args: {
    readonly entryId: string;
    readonly digest: string;
    readonly purgedAt: string;
    readonly purgeAuditRef: string;
  }
): void {
  tx.run(
    `INSERT INTO supply_payload_state (entry_id, digest, content_state, purged_at, purge_audit_ref, schema_version, extensions_json)
     VALUES (?, ?, 'purged', ?, ?, 1, NULL)
     ON CONFLICT (entry_id, digest) DO UPDATE SET content_state = 'purged', purged_at = excluded.purged_at, purge_audit_ref = excluded.purge_audit_ref`,
    args.entryId,
    args.digest,
    args.purgedAt,
    args.purgeAuditRef
  );
}

/**
 * Inspects a Skill payload's operational state vs verified on-disk bytes (R1 #3).
 * Never infers `purged` from missing or damaged bytes!
 */
export function inspectSkillPayloadStateInTx(
  tx: ConfigReadSqlHandle,
  args: {
    readonly entryId: string;
    readonly digest: string;
    readonly bytesPresentAndVerified: boolean;
  }
): 'available' | 'purged' | 'integrity-failure' {
  const row = tx.get<{ content_state: 'retained' | 'purged' }>(
    `SELECT content_state FROM supply_payload_state WHERE entry_id = ? AND digest = ?`,
    args.entryId,
    args.digest
  );
  if (row?.content_state === 'purged') {
    return 'purged';
  }
  return args.bytesPresentAndVerified ? 'available' : 'integrity-failure';
}

// ---------------------------------------------------------------------------
// supply.catalog ConfigKindDescriptor (C & W, v2, authority-bearing, R1 #2/#3)
// ---------------------------------------------------------------------------

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonicalizes set-keyed arrays whose relational tables (`supply_pins`, `supply_mcp_bindings`,
 * `supply_plugin_installations`) are ordered by primary key (`entry_id` / `plugin_id`) on readback,
 * guaranteeing exact digest parity across `writeBodyInTx` -> `readBodyInTx`.
 */
function canonicalizeSupplyCatalogV2(doc: SupplyCatalogConfigV2): SupplyCatalogConfigV2 {
  return {
    ...doc,
    skills: {
      ...doc.skills,
      pins: [...doc.skills.pins].sort((a, b) => compareCodeUnit(a.entryId, b.entryId)),
    },
    mcp: {
      ...doc.mcp,
      bindings: [...doc.mcp.bindings].sort((a, b) => compareCodeUnit(a.entryId, b.entryId)),
    },
    plugins: {
      ...doc.plugins,
      installations: [...doc.plugins.installations].sort((a, b) =>
        compareCodeUnit(a.pluginId, b.pluginId)
      ),
    },
    lightApps: {
      ...doc.lightApps,
      pins: [...doc.lightApps.pins].sort((a, b) => compareCodeUnit(a.entryId, b.entryId)),
    },
  };
}

export const supplyCatalogKindDescriptor: ConfigKindDescriptor<
  'supply.catalog',
  SupplyCatalogConfigV2
> = {
  kind: 'supply.catalog',
  ownerModule: 'Supply',
  ...CONFIG_KIND_METADATA['supply.catalog'],
  parseDocument(raw, key) {
    const parsed = SupplyCatalogConfigV2Schema.safeParse(raw);
    if (!parsed.success) {
      throw new OperationError(
        'invalid_request',
        parsed.error.issues[0]?.message ?? 'Invalid supply.catalog document.',
        400
      );
    }
    const expectedScope = key.scopeKind === 'server' ? 'server' : 'workspace';
    if (parsed.data.scope !== expectedScope) {
      throw new OperationError(
        'invalid_request',
        `supply.catalog scope "${parsed.data.scope}" must match key scope "${expectedScope}".`,
        400
      );
    }
    const warnings = collectExtensionWarnings(parsed.data.extensions, 'authority');
    return { document: canonicalizeSupplyCatalogV2(parsed.data), warnings };
  },
  formatExportText: (doc) => formatCanonicalConfigExport(canonicalizeSupplyCatalogV2(doc)),
  computeDocumentDigest: (doc) =>
    computeCanonicalDocumentDigest('supply.catalog', 2, canonicalizeSupplyCatalogV2(doc)),
  diff({ base, next }) {
    const changedPaths: string[] = [];
    for (const section of ['skills', 'mcp', 'plugins', 'connectors', 'lightApps'] as const) {
      if (
        canonicalJsonText(base?.[section] ?? null) !== canonicalJsonText(next?.[section] ?? null)
      ) {
        changedPaths.push(section);
      }
    }
    return {
      changedPaths,
      horizons: changedPaths.map((fieldPath) => ({
        fieldPath,
        horizon: fieldPath === 'mcp' || fieldPath === 'connectors' ? 'immediate' : 'turn-admission',
      })),
      widening:
        changedPaths.includes('mcp') ||
        changedPaths.includes('connectors') ||
        changedPaths.includes('plugins'),
      nonLockoutOk: true,
      unavailableDependents: [],
      warnings: [],
    };
  },
  writeBodyInTx(tx, _key, revisionId, doc) {
    // 1. Skills: immutable first-origin versions + revision membership + entries + pins.
    for (const [ord, v] of doc.skills.versions.entries()) {
      // Preserve FIRST origin on exact reimport (INSERT OR IGNORE).
      tx.run(
        `INSERT OR IGNORE INTO supply_versions (
           family, entry_id, digest, format, created_at,
           producer_kind, producer_id, publisher_label, publisher_version,
           base_digest, parent_digest, source_locator, source_commit, source_subpath,
           uploaded_source_id, plugin_version_digest, plugin_member_key,
           mcp_transport_kind, mcp_endpoint, mcp_command, mcp_cwd, mcp_package_root_digest,
           definition_json, schema_version, extensions_json
         ) VALUES ('skill', ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL)`,
        v.entryId,
        v.digest,
        v.digestFormat,
        v.createdAt,
        v.producer.kind,
        v.producer.id,
        v.publisherVersion,
        v.provenance.baseDigest,
        v.provenance.sourceLocator ?? null,
        v.provenance.sourceCommit,
        v.provenance.sourceSubpath,
        v.provenance.uploadedSourceId,
        v.provenance.pluginVersionDigest,
        v.provenance.pluginMemberKey
      );
      for (const [iOrd, inv] of v.inventory.entries()) {
        tx.run(
          `INSERT OR IGNORE INTO supply_skill_inventory (
             entry_id, digest, ordinal, path, kind, executable, size, sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          v.entryId,
          v.digest,
          iOrd,
          inv.path,
          inv.kind,
          inv.executable ? 1 : 0,
          inv.size,
          inv.sha256
        );
      }
      tx.run(
        `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
         VALUES (?, 'skill', ?, ?, ?)`,
        revisionId,
        v.entryId,
        v.digest,
        ord
      );
    }
    for (const [ord, e] of doc.skills.entries.entries()) {
      tx.run(
        `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, display_name, description, selected_digest)
         VALUES (?, 'skill', ?, ?, ?, ?, ?, ?)`,
        revisionId,
        e.id,
        ord,
        e.availability,
        e.displayName,
        e.description,
        e.currentDigest
      );
    }
    for (const p of doc.skills.pins) {
      tx.run(
        `INSERT INTO supply_pins (revision_id, family, entry_id, digest, pin_audit_ref)
         VALUES (?, 'skill', ?, ?, ?)`,
        revisionId,
        p.entryId,
        p.digest,
        p.pinAuditRef ?? null
      );
    }

    // 2. MCP: immutable HTTP-only versions + revision membership + entries + bindings.
    for (const [ord, v] of doc.mcp.versions.entries()) {
      const decl = v.declaration;
      tx.run(
        `INSERT OR IGNORE INTO supply_versions (
           family, entry_id, digest, format, created_at,
           producer_kind, producer_id, publisher_label, publisher_version,
           base_digest, parent_digest, source_locator, source_commit, source_subpath,
           uploaded_source_id, plugin_version_digest, plugin_member_key,
           mcp_transport_kind, mcp_endpoint, mcp_command, mcp_cwd, mcp_package_root_digest,
           definition_json, schema_version, extensions_json
         ) VALUES ('mcp', ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 1, NULL)`,
        v.entryId,
        v.digest,
        v.digestFormat,
        v.createdAt,
        v.publisherLabel,
        v.provenance.sourceCommit,
        v.provenance.uploadedSourceId,
        v.pluginVersionDigest,
        v.provenance.pluginMemberKey,
        decl.kind,
        decl.endpoint,
        v.packageRootDigest
      );
      const headerEntries = Object.entries(decl.headers).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      );
      for (const [hOrd, [hName, hVal]] of headerEntries.entries()) {
        tx.run(
          `INSERT OR IGNORE INTO supply_mcp_headers (entry_id, digest, ordinal, header_name, header_value)
           VALUES (?, ?, ?, ?, ?)`,
          v.entryId,
          v.digest,
          hOrd,
          hName,
          hVal
        );
      }
      tx.run(
        `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
         VALUES (?, 'mcp', ?, ?, ?)`,
        revisionId,
        v.entryId,
        v.digest,
        ord
      );
    }
    for (const [ord, e] of doc.mcp.entries.entries()) {
      tx.run(
        `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, display_name, description, selected_digest)
         VALUES (?, 'mcp', ?, ?, ?, ?, NULL, ?)`,
        revisionId,
        e.id,
        ord,
        e.availability,
        e.displayName,
        e.currentVersionDigest
      );
    }
    for (const b of doc.mcp.bindings) {
      tx.run(
        `INSERT INTO supply_mcp_bindings (
           revision_id, entry_id, enabled, timeout_ms, schema_policy, pinned_schema_snapshot_id,
           package_data_key, binding_revision, allowed_tools_json, credential_bindings_json, person_actions_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        revisionId,
        b.entryId,
        b.enabled ? 1 : 0,
        b.timeoutMs,
        b.schemaPolicy,
        b.pinnedSchemaSnapshotId,
        b.packageDataKey,
        b.revision,
        canonicalJsonText(b.allowedTools),
        canonicalJsonText(b.credentialBindings),
        b.personActions ? canonicalJsonText(b.personActions) : null
      );
    }
    for (const [ord, serverId] of doc.mcp.disabledServerIds.entries()) {
      tx.run(
        `INSERT INTO supply_disabled_shared_mcp (revision_id, ordinal, server_id) VALUES (?, ?, ?)`,
        revisionId,
        ord,
        serverId
      );
    }

    // 3. Plugins
    for (const [ord, v] of doc.plugins.versions.entries()) {
      tx.run(
        `INSERT OR IGNORE INTO supply_versions (
           family, entry_id, digest, format, created_at,
           producer_kind, producer_id, publisher_label, publisher_version,
           base_digest, parent_digest, source_locator, source_commit, source_subpath,
           uploaded_source_id, plugin_version_digest, plugin_member_key,
           mcp_transport_kind, mcp_endpoint, mcp_command, mcp_cwd, mcp_package_root_digest,
           definition_json, schema_version, extensions_json
         ) VALUES ('plugin', ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, NULL, ?, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, NULL)`,
        v.entryId,
        v.digest,
        v.digestFormat,
        v.createdAt,
        v.publisherLabel,
        v.provenance.sourceCommit,
        v.provenance.uploadedSourceId
      );
      for (const [mOrd, m] of v.members.entries()) {
        tx.run(
          `INSERT OR IGNORE INTO supply_plugin_members (entry_id, digest, ordinal, package_key, member_kind, catalog_id, version_digest)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          v.entryId,
          v.digest,
          mOrd,
          m.packageKey,
          m.kind,
          m.catalogId,
          m.versionDigest
        );
      }
      tx.run(
        `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
         VALUES (?, 'plugin', ?, ?, ?)`,
        revisionId,
        v.entryId,
        v.digest,
        ord
      );
    }
    for (const [ord, e] of doc.plugins.entries.entries()) {
      tx.run(
        `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, display_name, description, selected_digest)
         VALUES (?, 'plugin', ?, ?, ?, ?, ?, NULL)`,
        revisionId,
        e.id,
        ord,
        e.availability,
        e.displayName,
        e.description
      );
    }
    for (const inst of doc.plugins.installations) {
      tx.run(
        `INSERT INTO supply_plugin_installations (revision_id, plugin_id, version_digest, selected_package_keys_json, member_overrides_json)
         VALUES (?, ?, ?, ?, ?)`,
        revisionId,
        inst.pluginId,
        inst.versionDigest,
        canonicalJsonText(inst.selectedPackageKeys),
        canonicalJsonText(inst.memberOverrides)
      );
    }

    // 4. Connectors
    for (const [ord, v] of doc.connectors.versions.entries()) {
      tx.run(
        `INSERT OR IGNORE INTO supply_versions (
           family, entry_id, digest, format, created_at,
           producer_kind, producer_id, publisher_label, publisher_version,
           base_digest, parent_digest, source_locator, source_commit, source_subpath,
           uploaded_source_id, plugin_version_digest, plugin_member_key,
           mcp_transport_kind, mcp_endpoint, mcp_command, mcp_cwd, mcp_package_root_digest,
           definition_json, schema_version, extensions_json
         ) VALUES ('connector', ?, ?, 'openkit-connector-v1', ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, 1, NULL)`,
        v.entryId,
        v.digest,
        v.createdAt,
        canonicalJsonText(v)
      );
      tx.run(
        `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
         VALUES (?, 'connector', ?, ?, ?)`,
        revisionId,
        v.entryId,
        v.digest,
        ord
      );
    }
    for (const [ord, e] of doc.connectors.entries.entries()) {
      tx.run(
        `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, display_name, description, selected_digest)
         VALUES (?, 'connector', ?, ?, ?, ?, NULL, ?)`,
        revisionId,
        e.id,
        ord,
        e.removed ? 'removed' : 'available',
        e.id,
        e.currentDigest
      );
      if (e.binding) {
        tx.run(
          `INSERT INTO supply_connector_bindings (revision_id, entry_id, enabled, binding_revision, connection_json)
           VALUES (?, ?, ?, ?, ?)`,
          revisionId,
          e.id,
          e.binding.enabled ? 1 : 0,
          e.binding.revision,
          canonicalJsonText(e.binding.connection)
        );
      }
    }

    // 5. Light Apps
    for (const [ord, v] of doc.lightApps.versions.entries()) {
      tx.run(
        `INSERT OR IGNORE INTO supply_versions (
           family, entry_id, digest, format, created_at,
           producer_kind, producer_id, publisher_label, publisher_version,
           base_digest, parent_digest, source_locator, source_commit, source_subpath,
           uploaded_source_id, plugin_version_digest, plugin_member_key,
           mcp_transport_kind, mcp_endpoint, mcp_command, mcp_cwd, mcp_package_root_digest,
           definition_json, schema_version, extensions_json
         ) VALUES ('light-app', ?, ?, 'openkit-light-app-v1', ?, ?, ?, NULL, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, 1, NULL)`,
        v.entryId,
        v.digest,
        v.createdAt,
        v.producer.kind,
        v.producer.id,
        v.parentDigest,
        v.definitionJson
      );
      tx.run(
        `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
         VALUES (?, 'light-app', ?, ?, ?)`,
        revisionId,
        v.entryId,
        v.digest,
        ord
      );
    }
    for (const [ord, e] of doc.lightApps.entries.entries()) {
      tx.run(
        `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, display_name, description, selected_digest)
         VALUES (?, 'light-app', ?, ?, ?, ?, NULL, ?)`,
        revisionId,
        e.id,
        ord,
        e.availability,
        e.displayName,
        e.currentDigest
      );
    }
    for (const p of doc.lightApps.pins) {
      tx.run(
        `INSERT INTO supply_pins (revision_id, family, entry_id, digest, pin_audit_ref)
         VALUES (?, 'light-app', ?, ?, NULL)`,
        revisionId,
        p.entryId,
        p.digest
      );
    }
  },
  readBodyInTx(tx, key, revisionId) {
    const scope = key.scopeKind === 'server' ? 'server' : 'workspace';
    const entries = tx.all<Record<string, unknown>>(
      `SELECT * FROM supply_entries WHERE revision_id = ? ORDER BY family ASC, ordinal ASC`,
      revisionId
    );
    // Read ONLY versions belonging to this exact revision via supply_revision_versions (R1 #3)!
    const revVersions = tx.all<Record<string, unknown>>(
      `SELECT rv.family, rv.entry_id, rv.digest, rv.ordinal, sv.*
       FROM supply_revision_versions rv
       JOIN supply_versions sv
         ON sv.family = rv.family AND sv.entry_id = rv.entry_id AND sv.digest = rv.digest
       WHERE rv.revision_id = ?
       ORDER BY rv.family ASC, rv.ordinal ASC`,
      revisionId
    );
    const pins = tx.all<{
      family: string;
      entry_id: string;
      digest: string;
      pin_audit_ref: string | null;
    }>(
      `SELECT family, entry_id, digest, pin_audit_ref FROM supply_pins WHERE revision_id = ? ORDER BY family ASC, entry_id ASC`,
      revisionId
    );
    const disabledRows = tx.all<{ server_id: string }>(
      `SELECT server_id FROM supply_disabled_shared_mcp WHERE revision_id = ? ORDER BY ordinal ASC`,
      revisionId
    );
    const mcpBindingRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM supply_mcp_bindings WHERE revision_id = ? ORDER BY entry_id ASC`,
      revisionId
    );
    const connectorBindingRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM supply_connector_bindings WHERE revision_id = ? ORDER BY entry_id ASC`,
      revisionId
    );
    const connectorBindingByEntry = new Map(
      connectorBindingRows.map((r) => [String(r.entry_id), r])
    );
    const pluginInstRows = tx.all<Record<string, unknown>>(
      `SELECT * FROM supply_plugin_installations WHERE revision_id = ? ORDER BY plugin_id ASC`,
      revisionId
    );

    const skillVersions = revVersions
      .filter((v) => v.family === 'skill')
      .map((v) => {
        const invRows = tx.all<Record<string, unknown>>(
          `SELECT * FROM supply_skill_inventory WHERE entry_id = ? AND digest = ? ORDER BY ordinal ASC`,
          v.entry_id,
          v.digest
        );
        return {
          createdAt: v.created_at,
          digest: v.digest,
          digestFormat: v.format,
          entryId: v.entry_id,
          inventory: invRows.map((i) => ({
            executable: i.executable === 1,
            kind: i.kind,
            path: i.path,
            sha256: i.sha256,
            size: i.size,
          })),
          producer: { kind: v.producer_kind, id: v.producer_id },
          provenance: {
            baseDigest: v.base_digest,
            pluginMemberKey: v.plugin_member_key,
            pluginVersionDigest: v.plugin_version_digest,
            sourceCommit: v.source_commit,
            ...(v.source_locator !== null ? { sourceLocator: v.source_locator } : {}),
            sourceSubpath: v.source_subpath,
            uploadedSourceId: v.uploaded_source_id,
          },
          publisherVersion: v.publisher_version,
        };
      });

    const mcpVersions = revVersions
      .filter((v) => v.family === 'mcp')
      .map((v) => {
        let declaration: Record<string, unknown>;
        if (v.mcp_transport_kind === 'http') {
          const headerRows = tx.all<{ header_name: string; header_value: string }>(
            `SELECT header_name, header_value FROM supply_mcp_headers WHERE entry_id = ? AND digest = ? ORDER BY ordinal ASC`,
            v.entry_id,
            v.digest
          );
          const headers: Record<string, string> = {};
          for (const h of headerRows) headers[h.header_name] = h.header_value;
          declaration = { kind: 'http', endpoint: v.mcp_endpoint, headers };
        } else {
          const stdioRows = tx.all<{ item_kind: string; name: string; value: string }>(
            `SELECT item_kind, name, value FROM supply_mcp_stdio_items WHERE entry_id = ? AND digest = ? ORDER BY item_kind ASC, ordinal ASC`,
            v.entry_id,
            v.digest
          );
          const args: string[] = [];
          const environment: Record<string, string> = {};
          const environmentSlots: Record<string, { credentialSlot: string }> = {};
          for (const item of stdioRows) {
            if (item.item_kind === 'arg') args.push(item.value);
            else if (item.item_kind === 'env') environment[item.name] = item.value;
            else if (item.item_kind === 'env-slot')
              environmentSlots[item.name] = { credentialSlot: item.value };
          }
          declaration = {
            kind: 'stdio',
            command: v.mcp_command,
            args,
            cwd: v.mcp_cwd,
            environment,
            environmentSlots,
          };
        }
        return {
          createdAt: v.created_at,
          declaration,
          digest: v.digest,
          digestFormat: v.format,
          entryId: v.entry_id,
          packageRootDigest: v.mcp_package_root_digest,
          pluginVersionDigest: v.plugin_version_digest,
          provenance: {
            pluginMemberKey: v.plugin_member_key,
            sourceCommit: v.source_commit,
            uploadedSourceId: v.uploaded_source_id,
          },
          publisherLabel: v.publisher_label,
        };
      });

    const pluginVersions = revVersions
      .filter((v) => v.family === 'plugin')
      .map((v) => {
        const mRows = tx.all<Record<string, unknown>>(
          `SELECT * FROM supply_plugin_members WHERE entry_id = ? AND digest = ? ORDER BY ordinal ASC`,
          v.entry_id,
          v.digest
        );
        return {
          createdAt: v.created_at,
          digest: v.digest,
          digestFormat: v.format,
          entryId: v.entry_id,
          members: mRows.map((m) => ({
            catalogId: m.catalog_id,
            kind: m.member_kind,
            packageKey: m.package_key,
            versionDigest: m.version_digest,
          })),
          provenance: {
            sourceCommit: v.source_commit,
            uploadedSourceId: v.uploaded_source_id,
          },
          publisherLabel: v.publisher_label,
        };
      });

    const connectorVersions = revVersions
      .filter((v) => v.family === 'connector')
      .map((v) => JSON.parse(String(v.definition_json)));

    const lightAppVersions = revVersions
      .filter((v) => v.family === 'light-app')
      .map((v) => ({
        createdAt: v.created_at,
        definitionJson: v.definition_json,
        digest: v.digest,
        entryId: v.entry_id,
        parentDigest: v.parent_digest,
        producer: { kind: v.producer_kind, id: v.producer_id },
      }));

    return SupplyCatalogConfigV2Schema.parse({
      schemaVersion: 2,
      scope,
      skills: {
        entries: entries
          .filter((e) => e.family === 'skill')
          .map((e) => ({
            availability: e.availability,
            currentDigest: e.selected_digest,
            description: e.description,
            displayName: e.display_name,
            id: e.entry_id,
          })),
        versions: skillVersions,
        pins: pins
          .filter((p) => p.family === 'skill')
          .map((p) => ({
            digest: p.digest,
            entryId: p.entry_id,
            ...(p.pin_audit_ref ? { pinAuditRef: p.pin_audit_ref } : {}),
          })),
      },
      mcp: {
        entries: entries
          .filter((e) => e.family === 'mcp')
          .map((e) => ({
            availability: e.availability,
            currentVersionDigest: e.selected_digest,
            displayName: e.display_name,
            id: e.entry_id,
          })),
        versions: mcpVersions,
        bindings: mcpBindingRows.map((b) => ({
          allowedTools: JSON.parse(String(b.allowed_tools_json)),
          credentialBindings: JSON.parse(String(b.credential_bindings_json)),
          enabled: b.enabled === 1,
          entryId: b.entry_id,
          packageDataKey: b.package_data_key,
          ...(b.person_actions_json
            ? { personActions: JSON.parse(String(b.person_actions_json)) }
            : {}),
          pinnedSchemaSnapshotId: b.pinned_schema_snapshot_id,
          revision: b.binding_revision,
          schemaPolicy: b.schema_policy,
          timeoutMs: b.timeout_ms,
        })),
        disabledServerIds: disabledRows.map((d) => d.server_id),
      },
      plugins: {
        entries: entries
          .filter((e) => e.family === 'plugin')
          .map((e) => ({
            availability: e.availability,
            description: e.description,
            displayName: e.display_name,
            id: e.entry_id,
          })),
        versions: pluginVersions,
        installations: pluginInstRows.map((inst) => ({
          pluginId: inst.plugin_id,
          versionDigest: inst.version_digest,
          selectedPackageKeys: JSON.parse(String(inst.selected_package_keys_json)),
          memberOverrides: JSON.parse(String(inst.member_overrides_json)),
        })),
      },
      connectors: {
        entries: entries
          .filter((e) => e.family === 'connector')
          .map((e) => {
            const b = connectorBindingByEntry.get(String(e.entry_id));
            return {
              id: e.entry_id,
              removed: e.availability === 'removed',
              currentDigest: e.selected_digest,
              binding: b
                ? {
                    enabled: b.enabled === 1,
                    revision: b.binding_revision,
                    connection: JSON.parse(String(b.connection_json)),
                  }
                : null,
            };
          }),
        versions: connectorVersions,
      },
      lightApps: {
        entries: entries
          .filter((e) => e.family === 'light-app')
          .map((e) => ({
            availability: e.availability,
            currentDigest: e.selected_digest,
            displayName: e.display_name,
            id: e.entry_id,
          })),
        versions: lightAppVersions,
        pins: pins
          .filter((p) => p.family === 'light-app')
          .map((p) => ({ digest: p.digest, entryId: p.entry_id })),
      },
    });
  },
};

export { readConfigRevisionInTx };

// ---------------------------------------------------------------------------
// Live SQLite Supply Catalog Projection, Publication & Stopped Conversion
// ---------------------------------------------------------------------------

/** Returns the canonical `ConfigEntityKey` for `supply.catalog/default` at Server or Workspace scope. */
export function supplyCatalogConfigKey(owner: ResourceCatalogOwner): ConfigEntityKey {
  return owner.kind === 'server'
    ? { scopeKind: 'server', ownerId: 'server', kind: 'supply.catalog', instanceId: 'default' }
    : {
        scopeKind: 'workspace',
        ownerId: owner.workspaceId,
        kind: 'supply.catalog',
        instanceId: 'default',
      };
}

/** Tables that hold Supply body or operational rows and cannot be populated when `supply.catalog/default` has no head. */
const SUPPLY_REQUIRED_TABLES_COMMON = [
  'supply_versions',
  'supply_entries',
  'supply_revision_versions',
  'supply_pins',
  'supply_disabled_shared_mcp',
  'supply_mcp_bindings',
  'supply_connector_bindings',
  'supply_plugin_installations',
  'supply_payload_state',
] as const;

function hasSqliteTable(tx: ConfigReadSqlHandle, tableName: string): boolean {
  const row = tx.get<{ readonly name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    tableName
  );
  return row !== undefined;
}

function assertSupplyDatabaseOwnershipInTx(
  tx: ConfigReadSqlHandle,
  owner: ResourceCatalogOwner,
  key: ConfigEntityKey
): void {
  if (owner.kind === 'workspace' && hasSqliteTable(tx, 'control_workspaces')) {
    const workspaces = tx.all<{ readonly id: string }>(`SELECT id FROM control_workspaces`);
    if (workspaces.length !== 1 || workspaces[0]!.id !== owner.workspaceId) {
      throw new OperationError(
        'recovery_required',
        `Workspace database ownership mismatch for supply.catalog (${owner.workspaceId}).`,
        409
      );
    }
  }
  for (const table of ['config_heads', 'config_revisions'] as const) {
    const foreignScopeRow = tx.get<{ readonly scope_kind: string; readonly owner_id: string }>(
      `SELECT scope_kind, owner_id FROM ${table}
       WHERE scope_kind != ? OR owner_id != ?
       LIMIT 1`,
      key.scopeKind,
      key.ownerId
    );
    if (foreignScopeRow) {
      throw new OperationError(
        'recovery_required',
        `Database ownership mismatch in ${table} for supply.catalog: expected ${key.scopeKind}/${key.ownerId}, found ${foreignScopeRow.scope_kind}/${foreignScopeRow.owner_id}.`,
        409
      );
    }
    const unexpectedInstanceRow = tx.get<{ readonly instance_id: string }>(
      `SELECT instance_id FROM ${table}
       WHERE kind = 'supply.catalog' AND instance_id != 'default'
       LIMIT 1`
    );
    if (unexpectedInstanceRow) {
      throw new OperationError(
        'recovery_required',
        `Unexpected supply.catalog instance "${unexpectedInstanceRow.instance_id}" in ${table}.`,
        409
      );
    }
  }
}

/** Reads the current `supply.catalog/default` head, verified digest, and monotonic revision count inside a transaction. */
export function readSupplyCatalogHeadStateInTx(
  tx: ConfigReadSqlHandle,
  owner: ResourceCatalogOwner
): {
  readonly key: ConfigEntityKey;
  readonly revisionId: string | null;
  readonly documentDigest: string | null;
  readonly revisionCount: number;
  readonly document: SupplyCatalogConfigV2 | null;
} {
  const key = supplyCatalogConfigKey(owner);
  assertSupplyDatabaseOwnershipInTx(tx, owner, key);
  const head = readConfigHeadInTx(tx as ConfigSqlHandle, supplyCatalogKindDescriptor, key);
  const countRow = tx.get<{ readonly count: number }>(
    `SELECT COUNT(*) AS count
     FROM config_revisions
     WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?`,
    key.scopeKind,
    key.ownerId,
    key.kind,
    key.instanceId
  );
  const revisionCount = Number(countRow?.count ?? 0);
  if (head !== null) {
    if (head.removed || head.document === null) {
      throw new OperationError(
        'recovery_required',
        'supply.catalog/default head cannot be removed or empty.',
        409
      );
    }
    if (revisionCount === 0) {
      throw new OperationError(
        'recovery_required',
        'supply.catalog/default head has no matching revision row.',
        409
      );
    }
    return {
      key,
      revisionId: head.revisionId,
      documentDigest: head.documentDigest,
      revisionCount,
      document: head.document,
    };
  }
  if (revisionCount > 0) {
    throw new OperationError(
      'recovery_required',
      `supply.catalog/default has ${revisionCount} revisions without a head.`,
      409
    );
  }
  const tablesToCheck: readonly string[] =
    owner.kind === 'workspace'
      ? [...SUPPLY_REQUIRED_TABLES_COMMON, 'skill_candidates']
      : SUPPLY_REQUIRED_TABLES_COMMON;
  for (const table of tablesToCheck) {
    const orphan = tx.get<{ readonly found: number }>(`SELECT 1 AS found FROM ${table} LIMIT 1`);
    if (orphan) {
      throw new OperationError(
        'recovery_required',
        `${table} contains Supply rows without a supply.catalog/default head.`,
        409
      );
    }
  }
  return {
    key,
    revisionId: null,
    documentDigest: null,
    revisionCount: 0,
    document: null,
  };
}

/** Effective MCP entry identity tuple consumed by `RuntimeConfigSnapshot` (`S2 §4.8`). */
export interface CommittedSupplyMcpEntryIdentity {
  readonly availability: 'available' | 'removed';
  readonly currentVersionDigest: string | null;
  readonly bindingRevision: number | null;
}

/** Pure committed MCP projection for `RuntimeConfigManager.publishCommittedConfigRevision` (keeps operational Skill facts separate). */
export interface CommittedSupplyMcpSnapshot {
  readonly scope: 'server' | 'workspace';
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly catalog: WorkspaceMcpServerCatalog;
  readonly entryIdentities: ReadonlyMap<string, CommittedSupplyMcpEntryIdentity>;
}

/**
 * Pure projection of a verified committed `supply.catalog/default` revision into the effective
 * MCP server catalog and entry identity map (`S2 §4.8`). Verifies the revision identity and
 * recomputed document digest, reuses the SQL owner's parser and `projectEffectiveWorkspaceMcpCatalog`,
 * and keeps operational Skill candidate and payload availability facts completely separate.
 */
export function projectCommittedSupplyMcpSnapshot(input: {
  readonly key: ConfigEntityKey;
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly document: unknown;
}): CommittedSupplyMcpSnapshot {
  if (input.key.kind !== 'supply.catalog' || input.key.instanceId !== 'default') {
    throw new OperationError(
      'invalid_request',
      `Expected supply.catalog/default key for committed Supply projection, got ${input.key.kind}/${input.key.instanceId}.`,
      400
    );
  }
  const revisionId = typeof input.revisionId === 'string' ? input.revisionId.trim() : '';
  const documentDigest =
    typeof input.documentDigest === 'string' ? input.documentDigest.trim() : '';
  if (!revisionId || !documentDigest) {
    throw new OperationError(
      'recovery_required',
      'Committed Supply projection requires a verified revisionId and documentDigest.',
      409
    );
  }
  const parsed = supplyCatalogKindDescriptor.parseDocument(input.document, input.key).document;
  const recomputedDigest = supplyCatalogKindDescriptor.computeDocumentDigest(parsed);
  if (recomputedDigest !== documentDigest) {
    throw new OperationError(
      'recovery_required',
      `Committed Supply revision ${revisionId} failed digest verification.`,
      409
    );
  }
  const catalog = projectEffectiveWorkspaceMcpCatalog({
    ...EMPTY_RESOURCE_CATALOG,
    scope: parsed.scope,
    mcp: parsed.mcp,
  });
  const bindingRevisions = new Map(
    parsed.mcp.bindings.map((binding) => [binding.entryId, binding.revision])
  );
  const entryIdentities = new Map<string, CommittedSupplyMcpEntryIdentity>(
    parsed.mcp.entries.map((entry) => [
      entry.id,
      {
        availability: entry.availability,
        currentVersionDigest: entry.currentVersionDigest,
        bindingRevision: bindingRevisions.get(entry.id) ?? null,
      },
    ])
  );
  return {
    scope: parsed.scope,
    revisionId,
    documentDigest: recomputedDigest,
    catalog,
    entryIdentities,
  };
}

/** Lists all operational Skill candidates in deterministic creation order from Workspace SQLite. */
export function listSkillCandidatesInTx(tx: ConfigReadSqlHandle): SkillCandidateRecord[] {
  const rows = tx.all<Record<string, unknown>>(
    `SELECT * FROM skill_candidates ORDER BY created_at ASC, id ASC`
  );
  return rows.map((row) => {
    const id = String(row.id);
    const evRows = tx.all<{ readonly evidence_ref: string }>(
      `SELECT evidence_ref FROM skill_candidate_evidence WHERE candidate_id = ? ORDER BY ordinal ASC`,
      id
    );
    const decision =
      row.decider_kind && row.decider_id && row.decision_audit_ref && row.decided_at
        ? {
            actor: {
              kind: row.decider_kind as SkillCandidateRecord['producer']['kind'],
              id: String(row.decider_id),
            },
            auditRef: String(row.decision_audit_ref),
            decidedAt: String(row.decided_at),
          }
        : null;
    return {
      baseDigest: row.base_digest === null ? null : String(row.base_digest),
      candidateDigest: String(row.candidate_digest),
      createdAt: String(row.created_at),
      decision,
      disposition: row.disposition as SkillCandidateRecord['disposition'],
      entryId: String(row.entry_id),
      evidenceRefs: evRows.map((ev) => ev.evidence_ref),
      id,
      producer: {
        kind: row.producer_kind as SkillCandidateRecord['producer']['kind'],
        id: String(row.producer_id),
      },
      submitter:
        row.submitter_kind && row.submitter_id
          ? {
              kind: row.submitter_kind as SkillCandidateRecord['producer']['kind'],
              id: String(row.submitter_id),
            }
          : null,
      summary: String(row.summary),
    };
  });
}

/** Lists operational Skill payload states (`retained | purged`) keyed by `${entryId}\0${digest}`. */
export function listSkillPayloadStatesInTx(
  tx: ConfigReadSqlHandle
): ReadonlyMap<string, 'retained' | 'purged'> {
  const rows = tx.all<{
    readonly entry_id: string;
    readonly digest: string;
    readonly content_state: 'retained' | 'purged';
  }>(`SELECT entry_id, digest, content_state FROM supply_payload_state`);
  const map = new Map<string, 'retained' | 'purged'>();
  for (const row of rows) {
    map.set(`${row.entry_id}\0${row.digest}`, row.content_state);
  }
  return map;
}

/**
 * Converts a legacy or runtime `ResourceCatalogDocument` into a standing `SupplyCatalogConfigV2`
 * body (strips operational `skills.candidates` and `skills.versions[].contentState`).
 */
export function convertLegacyCatalogDocumentToSupplyV2(
  legacy: ResourceCatalogDocument
): SupplyCatalogConfigV2 {
  return canonicalizeSupplyCatalogV2(
    SupplyCatalogConfigV2Schema.parse({
      schemaVersion: 2,
      scope: legacy.scope,
      skills: {
        entries: legacy.skills.entries.map((entry) =>
          entry.availability === 'removed' ? { ...entry, currentDigest: null } : entry
        ),
        versions: legacy.skills.versions.map(
          ({ contentState: _contentState, ...version }) => version
        ),
        pins: legacy.skills.pins,
      },
      mcp: {
        ...legacy.mcp,
        entries: legacy.mcp.entries.map((entry) =>
          entry.availability === 'removed' ? { ...entry, currentVersionDigest: null } : entry
        ),
      },
      plugins: legacy.plugins,
      connectors: legacy.connectors ?? { entries: [], versions: [] },
      lightApps: legacy.lightApps,
    })
  );
}

/**
 * Reads the effective `ResourceCatalogDocument` directly from C/W SQLite (`supply.catalog/default`
 * plus operational `supply_payload_state` and Workspace `skill_candidates`). Never reads `catalog.json`.
 */
export function readSupplyCatalogDocumentInTx(
  tx: ConfigReadSqlHandle,
  owner: ResourceCatalogOwner
): ResourceCatalogDocument {
  const state = readSupplyCatalogHeadStateInTx(tx, owner);
  const candidates = owner.kind === 'workspace' ? listSkillCandidatesInTx(tx) : [];
  if (!state.document) {
    return ResourceCatalogDocumentSchema.parse({
      ...EMPTY_RESOURCE_CATALOG,
      scope: owner.kind,
      revision: state.revisionCount,
      skills: {
        ...EMPTY_RESOURCE_CATALOG.skills,
        candidates,
      },
    });
  }
  const payloadStates = listSkillPayloadStatesInTx(tx);
  const doc = state.document;
  const hasConnectors = doc.connectors.entries.length > 0 || doc.connectors.versions.length > 0;
  return ResourceCatalogDocumentSchema.parse({
    schemaVersion: 1,
    scope: owner.kind,
    revision: state.revisionCount,
    skills: {
      entries: doc.skills.entries,
      versions: doc.skills.versions.map((v) => ({
        ...v,
        contentState: payloadStates.get(`${v.entryId}\0${v.digest}`) ?? 'retained',
      })),
      pins: doc.skills.pins,
      candidates,
    },
    mcp: doc.mcp,
    plugins: doc.plugins,
    ...(hasConnectors ? { connectors: doc.connectors } : {}),
    lightApps: doc.lightApps,
  });
}

/**
 * Publishes one standing `supply.catalog/default` revision inside the caller's SQLite transaction.
 * Operational `supply_payload_state` defaults to `'retained'` via `INSERT OR IGNORE` so unrelated
 * edits never overwrite an already-purged Skill payload; pass `retainedSkillDigests` on explicit
 * Skill import/reimport after verifying materialized disk bytes.
 */
export function publishSupplyCatalogDocumentInTx(
  tx: ConfigSqlHandle,
  input: {
    readonly owner: ResourceCatalogOwner;
    readonly expectedRevision: number;
    readonly document: ResourceCatalogDocument;
    readonly proposer: ActorRef;
    readonly reason: string;
    readonly decisionId: string;
    readonly auditEventId: string;
    readonly publishedAt: string;
    readonly targetGeneration: string;
    readonly requestKey: string;
    readonly inputHash: string;
    readonly retainedSkillDigests?: readonly {
      readonly entryId: string;
      readonly digest: string;
    }[];
  }
): {
  readonly catalog: ResourceCatalogDocument;
  readonly revisionId: string;
  readonly revision: number;
} {
  const current = readSupplyCatalogHeadStateInTx(tx, input.owner);
  if (current.revisionCount !== input.expectedRevision) {
    throw new OperationError(
      'config_revision_conflict',
      `Stale supply.catalog revision ${input.expectedRevision}; current revision is ${current.revisionCount}.`,
      409
    );
  }
  const standingDoc = convertLegacyCatalogDocumentToSupplyV2(input.document);
  const published = publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
    key: current.key,
    expectedRevisionId: current.revisionId,
    document: standingDoc,
    proposer: input.proposer,
    reason: input.reason,
    decisionId: input.decisionId,
    auditEventId: input.auditEventId,
    publishedAt: input.publishedAt,
    targetGeneration: input.targetGeneration,
    requestKey: input.requestKey,
    inputHash: input.inputHash,
  });
  for (const version of standingDoc.skills.versions) {
    tx.run(
      `INSERT OR IGNORE INTO supply_payload_state (
         entry_id, digest, content_state, purged_at, purge_audit_ref, schema_version, extensions_json
       ) VALUES (?, ?, 'retained', NULL, NULL, 1, NULL)`,
      version.entryId,
      version.digest
    );
  }
  for (const retained of input.retainedSkillDigests ?? []) {
    ensureSkillPayloadRetainedInTx(tx, retained.entryId, retained.digest);
  }
  const catalog = readSupplyCatalogDocumentInTx(tx, input.owner);
  return {
    catalog,
    revisionId: published.revision.revisionId,
    revision: catalog.revision,
  };
}

/**
 * Publishes one mandatory restore-time Supply deactivation narrowing revision in SQLite
 * (`SUP-RESTORE-DECISION-VIA-AUDIT-1228`, decision logs 8999/9003, S2 §5.4).
 *
 * Always stores `config_revisions.decision_id = NULL`, verifies the same-transaction system Audit
 * row written beforehand (including any genuine initiating restore decision reached only via that
 * Audit's `permission_decision_id`), and proves exact deactivation-only narrowing against
 * `reconcileRestoredSupplyCatalog(previous)`.
 */
export function publishAutomaticRestoreSupplyDeactivationInTx(
  tx: ConfigSqlHandle,
  input: {
    readonly owner: ResourceCatalogOwner;
    readonly expectedRevision: number;
    readonly document: ResourceCatalogDocument;
    readonly systemActor: AutomaticRestoreSystemActor;
    readonly restoreCause: string;
    readonly restoreRequestId: string;
    readonly initiatingDecisionId?: string | null | undefined;
    readonly auditEventId: string;
    readonly publishedAt: string;
    readonly targetGeneration: string;
    readonly requestKey: string;
    readonly inputHash: string;
  }
): {
  readonly catalog: ResourceCatalogDocument;
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly revision: number;
  readonly replayed: boolean;
} {
  const current = readSupplyCatalogHeadStateInTx(tx, input.owner);
  if (current.revisionCount !== input.expectedRevision) {
    throw new OperationError(
      'config_revision_conflict',
      `Stale supply.catalog revision ${input.expectedRevision}; current revision is ${current.revisionCount}.`,
      409
    );
  }
  if (current.revisionId === null || current.document === null) {
    throw new OperationError(
      'config_revision_conflict',
      `Automatic restore Supply deactivation requires an active predecessor head for ${input.owner.kind}.`,
      409
    );
  }
  const standingDoc = convertLegacyCatalogDocumentToSupplyV2(input.document);
  const published = publishAutomaticRestoreNarrowingInTx(tx, supplyCatalogKindDescriptor, {
    key: current.key,
    restoreEffect: 'supply-deactivation',
    expectedRevisionId: current.revisionId,
    document: standingDoc,
    systemActor: input.systemActor,
    restoreCause: input.restoreCause,
    restoreRequestId: input.restoreRequestId,
    initiatingDecisionId: input.initiatingDecisionId ?? null,
    auditEventId: input.auditEventId,
    publishedAt: input.publishedAt,
    targetGeneration: input.targetGeneration,
    requestKey: input.requestKey,
    inputHash: input.inputHash,
    verifyNarrowing: (previous, next) => {
      const expected = reconcileRestoredSupplyCatalog(previous);
      if (isDeepStrictEqual(previous, expected)) {
        throw new OperationError(
          'invalid_request',
          'Automatic restore Supply deactivation requires at least one enabled target or open personActions.',
          400
        );
      }
      if (!isDeepStrictEqual(expected, next)) {
        throw new OperationError(
          'forbidden',
          'Automatic restore Supply deactivation may only disable enabled targets and clear MCP personActions.',
          403
        );
      }
    },
  });
  const catalog = readSupplyCatalogDocumentInTx(tx, input.owner);
  return {
    catalog,
    revisionId: published.revision.revisionId,
    documentDigest: published.revision.documentDigest,
    revision: catalog.revision,
    replayed: published.replayed,
  };
}

/**
 * Imports one legacy Skill candidate during stopped a1 conversion (`a1-root-converter.ts`).
 * Preserves exact disposition (`proposed | withdrawn | rejected | promoted`), terminal decision
 * lineage, evidence order, and nullable `submitter` without reopening terminal candidates or
 * inferring withdrawal rights.
 */
export function importLegacySkillCandidateInTx(
  tx: ConfigSqlHandle,
  candidate: SkillCandidateRow
): void {
  const isTerminal = candidate.disposition !== 'proposed';
  if (isTerminal && (!candidate.decider || !candidate.decisionAuditRef || !candidate.decidedAt)) {
    throw new OperationError(
      'invalid_request',
      `Terminal legacy Skill candidate "${candidate.id}" (${candidate.disposition}) must carry decider, decisionAuditRef, and decidedAt.`,
      400
    );
  }
  tx.run(
    `INSERT INTO skill_candidates (
       id, entry_id, producer_kind, producer_id, submitter_kind, submitter_id,
       summary, created_at, base_digest, candidate_digest,
       disposition, decision_audit_ref, decider_kind, decider_id, decided_at,
       schema_version, extensions_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)`,
    candidate.id,
    candidate.entryId,
    candidate.producer.kind,
    candidate.producer.id,
    candidate.submitter?.kind ?? null,
    candidate.submitter?.id ?? null,
    candidate.summary,
    candidate.createdAt,
    candidate.baseDigest,
    candidate.candidateDigest,
    candidate.disposition,
    candidate.decisionAuditRef,
    candidate.decider?.kind ?? null,
    candidate.decider?.id ?? null,
    candidate.decidedAt
  );
  for (const [ordinal, ref] of candidate.evidenceRefs.entries()) {
    tx.run(
      `INSERT INTO skill_candidate_evidence (candidate_id, ordinal, evidence_ref) VALUES (?, ?, ?)`,
      candidate.id,
      ordinal,
      ref
    );
  }
}

/**
 * Imports one explicit Skill payload state (`retained | purged`) during stopped a1 conversion
 * (`a1-root-converter.ts`). Never infers `purged` from missing files.
 */
export function importLegacySkillPayloadStateInTx(
  tx: ConfigSqlHandle,
  input: {
    readonly entryId: string;
    readonly digest: string;
    readonly contentState: 'retained' | 'purged';
    readonly purgedAt?: string | null | undefined;
    readonly purgeAuditRef?: string | null | undefined;
  }
): void {
  tx.run(
    `INSERT INTO supply_payload_state (
       entry_id, digest, content_state, purged_at, purge_audit_ref, schema_version, extensions_json
     ) VALUES (?, ?, ?, ?, ?, 1, NULL)
     ON CONFLICT (entry_id, digest) DO UPDATE SET
       content_state = excluded.content_state,
       purged_at = excluded.purged_at,
       purge_audit_ref = excluded.purge_audit_ref`,
    input.entryId,
    input.digest,
    input.contentState,
    input.contentState === 'purged' ? (input.purgedAt ?? null) : null,
    input.contentState === 'purged' ? (input.purgeAuditRef ?? null) : null
  );
}
