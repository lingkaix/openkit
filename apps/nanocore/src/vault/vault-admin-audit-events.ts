import { isDeepStrictEqual } from 'node:util';
import type { AuditEvent } from '@openkit/protocol';
import { allocateEntityId } from '@openkit/protocol';
import {
  auditEventFromRow,
  prepareAuditEvent,
  type RecordServerAuditEventInput,
  type RecordWorkspaceAuditEventInput,
} from '../audit-events.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import type { UserScope } from '../storage/user-memory-records.js';
import type { VAULT_ADMIN_ACTIONS } from '../storage/vault-native-codecs.js';
import type { VaultBackendKind } from './vault-backend.js';

/** Correlates the existing successful revoke Audit with the exact completed Vault receipt. */
export function vaultBindingRevocationResource(receiptId: string): string {
  return `vault-injection-receipt:${receiptId}`;
}

/** Reads successful completion of the same authorized request for the same receipt. */
export function hasCompletedVaultBindingRevocation(
  coreDb: CoreDb,
  input: {
    readonly workspaceId: string;
    readonly requestId: string;
    readonly receiptId: string;
    readonly actor: AuditEvent['actor'];
  }
): boolean {
  const rows = coreDb.sqlite
    .prepare(`SELECT * FROM audit_events
      WHERE workspace_id=? AND request_id=? AND action='vault.binding-revoke'
        AND outcome='succeeded' AND resource=?`)
    .iterate(input.workspaceId, input.requestId, vaultBindingRevocationResource(input.receiptId));
  for (const row of rows) {
    if (isDeepStrictEqual(auditEventFromRow(row).actor, input.actor)) return true;
  }
  return false;
}

/** Input for recording one server-owned vault admin audit event. */
export interface RecordVaultAdminAuditEventInput {
  /** Server-scope database that owns the event. */
  readonly coreDb: CoreDb;
  /** Stable audit event id for deterministic tests. */
  readonly auditEventId?: string;
  /** Actor that requested the admin operation. */
  readonly actor?: Actor;
  /** Stable admin action name. */
  readonly action: (typeof VAULT_ADMIN_ACTIONS)[number];
  /** Event outcome. */
  readonly outcome: 'succeeded' | 'failed' | 'denied';
  /** Event severity. */
  readonly severity?: 'info' | 'warning' | 'error';
  /** Redacted event summary. */
  readonly summary: string;
  /** Stable error code when applicable. */
  readonly errorCode?: string | null;
  /** Backend kind administered by the action. */
  readonly backendKind: VaultBackendKind;
  /** Exact affected Workspace when the administrative effect is Workspace-scoped. */
  readonly workspaceId?: string;
  /** Grant created by the administrative effect, when applicable. */
  readonly vaultGrantId?: string;
  /** Exact redacted source resource, including a replaced grant when applicable. */
  readonly resource?: string;
  /** Exact initiating non-secret request identity when the mutation consumes a request. */
  readonly requestId?: string;
  /** Event creation time. */
  readonly now?: Date;
}

/**
 * Records one durable server-scope vault admin audit event.
 *
 * @param input Vault admin audit event input.
 */
export async function recordVaultAdminAuditEvent(
  input: RecordVaultAdminAuditEventInput
): Promise<void> {
  await getControlStoreWorkerClient().vault(
    input.coreDb,
    'audit-insert',
    prepareVaultAdminAudit(input).audit
  );
}

/** Prepares the original Core Audit fact for a standalone or enclosing Vault transaction. */
export function prepareVaultAdminAudit(input: Omit<RecordVaultAdminAuditEventInput, 'coreDb'>) {
  const auditEventId = input.auditEventId ?? allocateEntityId('aud');
  const severity = input.severity ?? (input.outcome === 'succeeded' ? 'info' : 'warning');
  const now = input.now ?? new Date();
  const audit = prepareAuditEvent({
    actor:
      input.actor?.kind === 'token' && input.actor.tokenId
        ? { kind: 'integration', id: input.actor.tokenId, responsibleUserId: input.actor.userId }
        : input.actor
          ? { kind: 'user', id: input.actor.userId }
          : null,
    authentication: input.actor ? auditAuthenticationFromActor(input.actor) : undefined,
    kernelEvidence: { kind: 'vault.admin', backendKind: input.backendKind },
    action: input.action,
    auditEventId,
    category: 'system',
    errorCode: input.errorCode ?? null,
    now,
    outcome: input.outcome,
    resource: input.resource ?? `vault:${input.backendKind}`,
    workspaceId: input.workspaceId ?? null,
    vaultGrantId: input.vaultGrantId ?? null,
    requestId: input.requestId ?? null,
    severity,
    summary: input.summary,
  });
  return { audit };
}

/** Prepares the original Vault event on Main, then awaits its actual Core, Workspace or User evidence owner. */
export async function recordVaultAuditEvent(
  input:
    | RecordServerAuditEventInput
    | RecordWorkspaceAuditEventInput
    | (Omit<RecordServerAuditEventInput, 'coreDb' | 'workspaceId'> & { userDb: UserScope })
): Promise<AuditEvent> {
  if ('userDb' in input) {
    const event = prepareAuditEvent({ ...input, workspaceId: null });
    await getControlStoreWorkerClient().userCapability(input.userDb, {
      kind: 'user-audit',
      userId: input.userDb.userId,
      event: { ...event, workspaceId: null },
    });
    return event;
  }
  const db = 'coreDb' in input ? input.coreDb : input.workspaceDb;
  const event = prepareAuditEvent({ ...input, workspaceId: input.workspaceId ?? null });
  return getControlStoreWorkerClient().vault(db, 'audit-insert', event);
}
