import {
  DisableUserResponseSchema,
  type RetireQuarantinedWorkspaceRequest,
  type WorkspaceRetirementResponse,
  WorkspaceRetirementResponseSchema,
} from '@openkit/protocol/retained';
import type { z } from 'zod';
import { auditEventFromRow, recordServerAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity-port.js';
import {
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  isTerminalWorkspaceDeletionRequest,
  listWorkspaceDeletionRequests,
} from '../workspace-deletion-request.js';
import {
  getWorkspaceRegistryLifecycleFact,
  retireQuarantinedWorkspaceRegistry,
} from '../workspace-sharing.js';
import { commandRequestExpiresAt, commandRequestKey } from './command-request-records.js';
import {
  assertControlProductWriter,
  type ControlReceiptWriters,
} from './control-product-writer.js';
import { commandInputHash } from './control-store-input.js';
import type { CoreDb } from './db.js';

/** Stable Core scope selector shared by every Stage 5 lifecycle receipt. */
export const CORE_RECEIPT_OWNER = { coreId: 'server' } as const;

/** Input for one immutable Core lifecycle audit record. */
interface LifecycleAuditInput {
  /** Stable lifecycle action. */
  readonly action: string;
  /** Authenticated user actor. */
  readonly actorId: string;
  /** Exact request id. */
  readonly requestId: string;
  /** Redacted resource identity. */
  readonly resource: string;
  /** Positive resulting authority revision when applicable. */
  readonly resourceRevision?: number;
  /** Affected user when different from the actor. */
  readonly subjectId?: string;
  /** Redacted result summary. */
  readonly summary: string;
  /** Affected Workspace when applicable. */
  readonly workspaceId?: string;
}

/** Creates the existing uniform family denial for caller admission and native publication. */
export function accessDenied(): OperationError {
  return new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );
}

/** Returns the uniform missing-receipt recovery failure. */
export function recoveryRequired(): OperationError {
  return new OperationError(
    'recovery_required',
    'The command outcome cannot be proven from its current durable owners.',
    409
  );
}

/** Rechecks current administrator authority without consulting Workspace content. */
export function requireRetirementAdministrator(coreDb: CoreDb, actor: Actor): void {
  try {
    requireAdministratorOperation(coreDb, actor, 'deployment.recover');
  } catch (error) {
    if (!(error instanceof DeploymentAdminRequiredError)) throw error;
    throw new OperationError(
      'deployment_admin_required',
      'Current deployment administrator authority is required.',
      403,
      { cause: error }
    );
  }
}

/** Repeats only current native Core registry facts; process-local quarantine stays with actual posting. */
export function requireRetirableRegistryVersion(
  coreDb: CoreDb,
  request: RetireQuarantinedWorkspaceRequest
): void {
  const registry = getWorkspaceRegistryLifecycleFact(coreDb, request.workspaceId);
  if (!registry || registry.status !== 'active') throw recoveryRequired();
  if (registry.registryRevision !== request.expectedRegistryRevision) {
    throw new OperationError('revision_conflict', 'Workspace registry revision changed.', 409);
  }
}

/** A deletion descriptor remains a separate owner even after the target has drained. */
export function requireNoRetirementDeletion(
  coreDb: CoreDb,
  request: RetireQuarantinedWorkspaceRequest
): void {
  if (
    listWorkspaceDeletionRequests(coreDb.dataRoot, request.workspaceId).some(
      (record) => !isTerminalWorkspaceDeletionRequest(record)
    )
  ) {
    throw new OperationError(
      'workspace_deletion_in_progress',
      'Another deletion request owns this Workspace.',
      409
    );
  }
}

/** Fails closed when a request-owned lifecycle effect exists without its Core receipt. */
export function requireNoLifecycleAudit(
  coreDb: CoreDb,
  input: {
    readonly action: string;
    readonly actorId: string;
    readonly requestId: string;
    readonly resource?: string;
    readonly workspaceId?: string;
  }
): void {
  const predicates = ['request_id = ?', 'action = ?', "outcome = 'succeeded'"];
  const values: string[] = [input.requestId, input.action];
  if (input.resource) {
    predicates.push('resource = ?');
    values.push(input.resource);
  }
  if (input.workspaceId) {
    predicates.push('workspace_id = ?');
    values.push(input.workspaceId);
  }
  const rows = coreDb.sqlite
    .prepare(`SELECT * FROM audit_events WHERE ${predicates.join(' AND ')}`)
    .all(...values);
  const found = rows
    .map(auditEventFromRow)
    .some(({ actor }) => actor?.kind === 'user' && actor.id === input.actorId);
  if (found) {
    throw new OperationError(
      'recovery_required',
      'The command effect exists without its matching receipt.',
      409
    );
  }
}

/** Records one successful Core-owned lifecycle mutation. */
export function recordLifecycleAudit(coreDb: CoreDb, input: LifecycleAuditInput): void {
  recordServerAuditEvent({
    action: input.action,
    actor: { id: input.actorId, kind: 'user' },
    category: 'command',
    coreDb,
    outcome: 'succeeded',
    requestId: input.requestId,
    resource: input.resource,
    ...(input.resourceRevision ? { resourceRevision: input.resourceRevision } : {}),
    ...(input.subjectId && input.subjectId !== input.actorId
      ? { subject: { id: input.subjectId, kind: 'user' as const } }
      : {}),
    summary: input.summary,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
  });
}

/** Reads one disabled-user projection for central receipt replay. */
export function requireDisabledUser(
  coreDb: CoreDb,
  userId: string
): z.infer<typeof DisableUserResponseSchema>['user'] {
  const row = coreDb.sqlite
    .prepare('SELECT id AS userId, status, disabled_at AS disabledAt FROM users WHERE id = ?')
    .get(userId) as
    | { readonly disabledAt: string | null; readonly status: string; readonly userId: string }
    | undefined;
  if (!row || row.status !== 'disabled' || !row.disabledAt) {
    throw recoveryRequired();
  }
  return DisableUserResponseSchema.parse({
    user: { disabledAt: row.disabledAt, status: 'disabled', userId: row.userId },
  }).user;
}

/** Applies the original whole retirement tuple after actual-post quarantine and target closure admission. */
export function applyControlWorkspaceRetirement(
  coreDb: CoreDb,
  actor: Actor,
  request: RetireQuarantinedWorkspaceRequest,
  receiptWriters: Pick<ControlReceiptWriters, 'recordControlCommandRequestRecordInDb'>
): WorkspaceRetirementResponse {
  assertControlProductWriter(coreDb.sqlite);
  requireRetirementAdministrator(coreDb, actor);
  requireRetirableRegistryVersion(coreDb, request);
  requireNoRetirementDeletion(coreDb, request);
  requireNoLifecycleAudit(coreDb, {
    action: 'workspace.retire-quarantined',
    actorId: actor.userId,
    requestId: request.requestId,
    workspaceId: request.workspaceId,
  });
  const registry = retireQuarantinedWorkspaceRegistry({
    coreDb,
    workspaceId: request.workspaceId,
    expectedRegistryRevision: request.expectedRegistryRevision,
  });
  const result = WorkspaceRetirementResponseSchema.parse({
    retirement: { ...registry, dataRetained: true, storageReclaimed: false },
  });
  recordLifecycleAudit(coreDb, {
    action: 'workspace.retire-quarantined',
    actorId: actor.userId,
    requestId: request.requestId,
    resource: `workspace:${request.workspaceId}`,
    resourceRevision: registry.registryRevision,
    subjectId: registry.ownerUserId,
    workspaceId: request.workspaceId,
    summary: 'Quarantined Workspace retired. Data retained; no storage reclaimed.',
  });
  const scope = { ...CORE_RECEIPT_OWNER, actorId: actor.userId };
  const createdAt = new Date().toISOString();
  receiptWriters.recordControlCommandRequestRecordInDb(coreDb, {
    key: commandRequestKey('workspace.retire-quarantined', request.requestId, scope),
    command: 'workspace.retire-quarantined',
    requestId: request.requestId,
    scope,
    inputHash: commandInputHash(request),
    response: { kind: 'workspace', id: request.workspaceId },
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  });
  return result;
}
