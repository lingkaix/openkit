import { recordServerAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor, resolveDelegatedBy } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { type OperationAdmissionOwner, workspaceAuthority } from '../operation-admission.js';
import { currentAccessTokenActor } from '../policy/operation-authorizer.js';

/** What the Audit keeps of one request to `/mcp`. It never holds an argument or a result. */
export interface RemoteMcpRequestRecord {
  readonly operationId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly outcome: 'succeeded' | 'denied' | 'failed';
  readonly errorCode?: string | undefined;
}

/**
 * Records one request to `/mcp` in the server Audit, before the client gets its answer.
 *
 * A refusal is a lost record. It says nothing about the request itself.
 *
 * The owner of an operation keeps its own Audit record too. This one tells which Token was used, and
 * for a Token of an integration both that integration and the responsible person.
 */
export async function recordRemoteMcpRequest(
  admission: OperationAdmissionOwner,
  actor: Actor,
  { operationId, requestId, outcome, errorCode }: RemoteMcpRequestRecord
): Promise<void> {
  const actorRef = await withWorkerWorkspaceMembership(
    admission,
    workspaceAuthority(admission, actor),
    () => currentAccessTokenActor(admission, actor)
  );
  const delegatedBy = resolveDelegatedBy({ kind: 'direct', actor: actorRef });
  await recordServerAuditEvent(admission.dataRoot, {
    action: 'remote-mcp.request',
    actor: actorRef,
    ...(delegatedBy === undefined ? {} : { delegatedBy }),
    authentication: auditAuthenticationFromActor(actor),
    resource: operationId ? `operation:${operationId}` : '/mcp',
    requestId: requestId ?? null,
    outcome,
    errorCode: errorCode ?? null,
    summary: `remote-mcp request using Token ${actor.tokenId}.`,
  });
}
