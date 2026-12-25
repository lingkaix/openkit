import type { AuditEvent } from '@openkit/protocol';
import { allocateEntityId } from '@openkit/protocol';
import {
  type AuditEventInput,
  prepareAuditEvent,
  recordServerAuditEvent,
  recordUserAuditEvent,
  recordWorkspaceAuditEvent,
} from '../audit-events.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import type { CoreDb, UserScope, WorkspaceDb } from '../storage/db.js';
import type { VAULT_ADMIN_ACTIONS } from '../storage/vault-native-codecs.js';
import type { VaultBackendKind } from './vault-backend.js';

/** Input for recording one server-owned vault admin audit event. */
export interface RecordVaultAdminAuditEventInput {
  /** Server-scope database owner (only dataRoot is used on the off-Main path). */
  readonly coreDb: Pick<CoreDb, 'dataRoot'>;
  /** Stable audit event id for deterministic tests. */
  readonly auditEventId?: string;
  /** Actor that requested the admin operation. */
  readonly actor?: Actor;
  /** Stable admin action name. */
  readonly action: (typeof VAULT_ADMIN_ACTIONS)[number];
  /** Event outcome. */
  readonly outcome: 'succeeded' | 'failed' | 'denied' | 'unknown';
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
 * Records one durable server-scope vault admin audit event off Main through Entry's `audit.record`.
 */
export async function recordVaultAdminAuditEvent(
  input: RecordVaultAdminAuditEventInput
): Promise<void> {
  const auditEventId = input.auditEventId ?? allocateEntityId('aud');
  const severity = input.severity ?? (input.outcome === 'succeeded' ? 'info' : 'warning');
  const now = input.now ?? new Date();
  const actor =
    input.actor?.kind === 'token' && input.actor.tokenId
      ? {
          kind: 'integration' as const,
          id: input.actor.tokenId,
          responsibleUserId: input.actor.userId,
        }
      : input.actor
        ? { kind: 'user' as const, id: input.actor.userId }
        : null;
  const delegatedBy = actor ? resolveDelegatedBy({ kind: 'direct', actor }) : undefined;
  await recordServerAuditEvent(input.coreDb.dataRoot, {
    actor,
    ...(delegatedBy === undefined ? {} : { delegatedBy }),
    ...(input.actor ? { authentication: auditAuthenticationFromActor(input.actor) } : {}),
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
}

/** Prepares the original Core Audit fact for a standalone or enclosing Vault transaction. */
export function prepareVaultAdminAudit(input: Omit<RecordVaultAdminAuditEventInput, 'coreDb'>) {
  const auditEventId = input.auditEventId ?? allocateEntityId('aud');
  const severity = input.severity ?? (input.outcome === 'succeeded' ? 'info' : 'warning');
  const now = input.now ?? new Date();
  const actor =
    input.actor?.kind === 'token' && input.actor.tokenId
      ? {
          kind: 'integration' as const,
          id: input.actor.tokenId,
          responsibleUserId: input.actor.userId,
        }
      : input.actor
        ? { kind: 'user' as const, id: input.actor.userId }
        : null;
  const delegatedBy = actor ? resolveDelegatedBy({ kind: 'direct', actor }) : undefined;
  const audit = prepareAuditEvent({
    actor,
    ...(delegatedBy === undefined ? {} : { delegatedBy }),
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

/** Records a standalone Vault audit event off Main through Entry's shared `audit.record` owner. */
export async function recordVaultAuditEvent(
  input:
    | (AuditEventInput & { readonly coreDb: Pick<CoreDb, 'dataRoot'> })
    | (AuditEventInput & {
        readonly workspaceDb: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>;
        readonly workspaceId: string;
      })
    | (Omit<AuditEventInput, 'workspaceId'> & { readonly userDb: UserScope })
): Promise<AuditEvent> {
  if ('userDb' in input) {
    const { userDb, ...rest } = input;
    return recordUserAuditEvent(userDb.dataRoot, userDb.userId, rest);
  }
  if ('workspaceDb' in input) {
    const { workspaceDb, workspaceId, ...rest } = input;
    return recordWorkspaceAuditEvent(workspaceDb.dataRoot, { ...rest, workspaceId });
  }
  const { coreDb, ...rest } = input;
  return recordServerAuditEvent(coreDb.dataRoot, rest);
}
