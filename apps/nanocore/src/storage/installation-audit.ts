import type { ConfigScopeKind } from '@openkit/config-schema';
import { isEntityId } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { StorageReadTx, StorageScope, StorageWriteTx } from './core-write-operation-table.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import { upsertStorageServerSettingInTx } from './user-database.js';

/** Reserved Storage-only key in Core `server_settings` holding the current installation Audit ID. */
export const STORAGE_INSTALLATION_AUDIT_ID_KEY = 'storage.installation-audit-id';

const VALID_INSTALLATION_AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  'core.initialize',
  'policy.upgrade-convert',
  'backup.restore',
]);

/** Ordered non-reused generation binding across Core installation and relevant Workspaces. */
export interface RevisionGenerationContext {
  readonly installationAuditId: string;
  readonly workspaces: readonly {
    readonly workspaceId: string;
    readonly activeDbGeneration: number;
    readonly ownerUserId: string;
  }[];
  readonly generationDigest: string;
}

function installationProofRefusal(check: string, detail?: string): StorageOperationRefusalError {
  return new StorageOperationRefusalError('recovery_required', {
    owner: 'Workspace',
    check,
    stage: 'validate',
    ...(detail ? { detail } : {}),
  });
}

/**
 * Reads and verifies the current Core installation Audit ID from `server_settings` in the same
 * Core transaction view. Returns `null` only when the key is absent (uninitialized/pre-upgrade).
 * Fails closed with `recovery_required` when malformed, wrong version, or referencing a missing
 * or unsuccessful installation event. Never repairs by choosing the newest event by time.
 */
export function readInstallationAuditIdInTx(coreTx: StorageReadTx): string | null {
  const row = coreTx.get<{ readonly schemaVersion: number; readonly value: string }>(
    'SELECT schema_version AS schemaVersion, value FROM server_settings WHERE key = ?',
    STORAGE_INSTALLATION_AUDIT_ID_KEY
  );
  if (!row) return null;
  if (row.schemaVersion !== 1 || typeof row.value !== 'string' || !isEntityId('aud', row.value)) {
    throw installationProofRefusal('installation-audit-id-format');
  }
  const event = coreTx.get<{
    readonly audit_event_id: string;
    readonly action: string;
    readonly outcome: string;
    readonly workspace_id: string | null;
  }>(
    `SELECT audit_event_id, action, outcome, workspace_id
     FROM audit_events
     WHERE audit_event_id = ?`,
    row.value
  );
  if (
    !event ||
    event.workspace_id !== null ||
    event.outcome !== 'succeeded' ||
    !VALID_INSTALLATION_AUDIT_ACTIONS.has(event.action)
  ) {
    throw installationProofRefusal('installation-audit-event-missing');
  }
  return row.value;
}

/** Requires a valid Core installation Audit ID in the current Core view; fails closed if absent. */
export function requireInstallationAuditIdInTx(coreTx: StorageReadTx): string {
  const id = readInstallationAuditIdInTx(coreTx);
  if (id === null) {
    throw installationProofRefusal('installation-audit-id-missing');
  }
  return id;
}

/**
 * Records or replaces the Storage-only installation Audit ID in Core `server_settings`.
 * Plain typed `aud_...` TEXT (no JSON). Only exclusive initialization, conversion, or whole
 * restore may call this, alongside the referenced succeeded Audit event in the same transaction.
 */
export function writeInstallationAuditIdInTx(
  coreTx: StorageWriteTx,
  input: {
    readonly auditEventId: string;
    readonly now: string;
    readonly allowReplace?: boolean | undefined;
  }
): void {
  if (!isEntityId('aud', input.auditEventId)) {
    throw installationProofRefusal('installation-audit-id-write-format');
  }
  const event = coreTx.get<{
    readonly action: string;
    readonly outcome: string;
    readonly workspace_id: string | null;
  }>(
    `SELECT action, outcome, workspace_id
     FROM audit_events
     WHERE audit_event_id = ?`,
    input.auditEventId
  );
  if (
    !event ||
    event.workspace_id !== null ||
    event.outcome !== 'succeeded' ||
    !VALID_INSTALLATION_AUDIT_ACTIONS.has(event.action)
  ) {
    throw installationProofRefusal('installation-audit-event-write-missing');
  }
  const existing = coreTx.get<{ readonly value: string }>(
    'SELECT value FROM server_settings WHERE key = ?',
    STORAGE_INSTALLATION_AUDIT_ID_KEY
  );
  if (existing && !input.allowReplace) {
    if (existing.value === input.auditEventId) return;
    throw new StorageOperationRefusalError('conflict', {
      owner: 'Workspace',
      check: 'installation-audit-id-already-set',
      stage: 'apply',
    });
  }
  upsertStorageServerSettingInTx(
    coreTx,
    STORAGE_INSTALLATION_AUDIT_ID_KEY,
    input.auditEventId,
    input.now
  );
}

/**
 * Computes the current non-reused generation binding for a review or publication: the Core
 * installation Audit ID plus deduplicated, owner-sorted Workspace active generations and owners.
 */
export function readRevisionGenerationContextInTx(
  coreTx: StorageReadTx,
  workspaceIds: readonly string[],
  predecessorWorkspaceIds: readonly string[] = []
): RevisionGenerationContext {
  const installationAuditId = requireInstallationAuditIdInTx(coreTx);
  const required = new Set(workspaceIds);
  const distinctSorted = [...new Set([...required, ...predecessorWorkspaceIds])].sort();
  const ended: {
    workspaceId: string;
    ownerUserId: string;
    status: string;
    lifecycleState: string;
    revision: number;
  }[] = [];
  const workspaces: {
    readonly workspaceId: string;
    readonly activeDbGeneration: number;
    readonly ownerUserId: string;
  }[] = [];
  for (const workspaceId of distinctSorted) {
    const row = coreTx.get<{
      readonly workspace_id: string;
      readonly owner_user_id: string;
      readonly active_db_generation: number | null;
      readonly lifecycle_state: string;
      readonly status: string;
      readonly revision: number;
    }>(
      `SELECT workspace_id, owner_user_id, active_db_generation, lifecycle_state, status, revision
       FROM workspace_registry
       WHERE workspace_id = ?`,
      workspaceId
    );
    // Only a positive terminal registry fact can replace a live, predecessor-only view.
    if (
      row &&
      !required.has(workspaceId) &&
      (row.status === 'retired' || (row.status === 'deleted' && row.lifecycle_state === 'deleted'))
    ) {
      ended.push({
        workspaceId,
        ownerUserId: row.owner_user_id,
        status: row.status,
        lifecycleState: row.lifecycle_state,
        revision: row.revision,
      });
      continue;
    }
    if (
      !row ||
      row.status === 'deleted' ||
      row.active_db_generation === null ||
      !Number.isSafeInteger(row.active_db_generation) ||
      row.active_db_generation < 1 ||
      row.lifecycle_state === 'deleted' ||
      row.status === 'retired'
    ) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Workspace',
        check: 'revision-generation-workspace-unavailable',
        stage: 'validate',
      });
    }
    workspaces.push({
      workspaceId: row.workspace_id,
      activeDbGeneration: row.active_db_generation,
      ownerUserId: row.owner_user_id,
    });
  }
  const generationDigest = policyDigest([
    'openkit.config-revision.generation.v1',
    installationAuditId,
    workspaces,
    ...(ended.length ? [ended] : []),
  ]);
  return {
    installationAuditId,
    workspaces,
    generationDigest,
  };
}

/** Checks the installation and, for a Workspace, its active generation in the same transaction. */
export function readTrustedGenerationDigestInTx(
  ctx: {
    readonly scope: StorageScope;
    readonly tx?: StorageReadTx | undefined;
    readonly readTx?: StorageReadTx | undefined;
    readonly coreTx?: StorageReadTx | undefined;
    readonly generation?: number | undefined;
  },
  scopeKind: ConfigScopeKind,
  ownerId: string
): string {
  const coreTx = ctx.scope === 'core' ? (ctx.readTx ?? ctx.tx) : ctx.coreTx;
  if (!coreTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Entry',
      check: 'config-core-tx-missing',
      stage: 'validate',
    });
  }
  const generation = readRevisionGenerationContextInTx(
    coreTx,
    scopeKind === 'workspace' ? [ownerId] : []
  );
  if (scopeKind === 'workspace') {
    const ws = generation.workspaces[0];
    if (!ws || ws.activeDbGeneration !== ctx.generation) {
      throw new StorageOperationRefusalError('conflict', {
        owner: 'Entry',
        check: 'config-workspace-generation-mismatch',
        stage: 'validate',
      });
    }
  }
  return generation.generationDigest;
}
