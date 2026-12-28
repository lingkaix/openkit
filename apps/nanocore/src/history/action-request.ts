import { deriveEntityId } from '@openkit/protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';

/** The request of the operation that one call runs. The number inside the name of a call is a UUID. */
export const requestOfCall = (callId: string): string => callId.slice(callId.indexOf('_') + 1);

/** These are retained Gate addresses, not independent external request scopes. */
export const ACTION_APPROVAL_NAMESPACES = {
  mcp: 'origin:mcp',
  connector: 'origin:connector',
} as const;

export interface ActionKey {
  readonly workspaceId: string;
  readonly appId: string;
  readonly requestId: string;
  readonly operation?: 'action.call' | 'action.read' | undefined;
}

/** The address stays stable for every previously captured call. */
export function actionApprovalIds({
  workspaceId,
  appId,
  requestId,
  operation = 'action.call',
}: ActionKey) {
  const name = [operation, workspaceId, appId, requestId];
  const turnId = deriveEntityId('tu', name);
  return {
    threadId: deriveEntityId('th', name),
    turnId,
    itemId: deriveEntityId('it', name),
    approvalId: turnId.replace('tu_', 'ap_'),
  };
}

export function otherExternalApprovalId(key: ActionKey) {
  const { mcp, connector } = ACTION_APPROVAL_NAMESPACES;
  if (key.appId !== mcp && key.appId !== connector) return null;
  const appId = key.appId === mcp ? connector : mcp;
  return actionApprovalIds({ ...key, appId }).approvalId;
}

/** Both the Gate and the receipt writer check the same Workspace transaction before taking the key. */
export function externalWriteOwner(tx: StorageReadTx, workspaceId: string, requestId: string) {
  const ids = Object.values(ACTION_APPROVAL_NAMESPACES).map(
    (appId) => actionApprovalIds({ workspaceId, requestId, appId }).approvalId
  );
  const gates = tx.all<{ request_id: string; claim: string | null; resolution: string | null }>(
    'SELECT request_id, claim, resolution FROM pending_requests WHERE request_id IN (?, ?)',
    ...ids
  );
  const call = tx.get<{ status: string }>(
    `SELECT status FROM capability_calls WHERE workspace_id = ? AND request_id = ? AND family = 'mcp' AND operation = 'action.call'`,
    workspaceId,
    requestId
  );
  return { gates, call };
}
