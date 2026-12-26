import { deriveEntityId, type Item } from '@openkit/protocol';
import { isBuiltInToolServer } from '../runtime/built-in-tool-servers.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { readTurnRow } from './history-records.js';

/*
 * How a Thread shows that a Worker used a tool server of the team.
 *
 * The write that ends the call also stores this Item, so each call that ended has one and a repeat adds
 * none. A Tool of OpenKit shows what it made instead. A call that waits for a person is shown by its
 * request, and the approved call by the outcome of that request (`A-PRT-68`).
 */

/** The columns of a stored call that its Item comes from. */
interface EndingCall {
  readonly call_id: string;
  readonly workspace_id: string | null;
  readonly thread_id: string | null;
  readonly turn_id: string | null;
  readonly item_id: string | null;
  readonly family: string;
  readonly operation: string;
  readonly capability_id: string;
  readonly service_ref: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

/** What the readers of the Thread may see of a call. Without a reason, its error code is shown. */
export interface ShownCall {
  readonly arguments: Record<string, unknown> | null;
  readonly result: string | null;
  readonly error: string | null;
}

/** The Item of one call. Its ID follows from the call, so a call can never have two. */
export const serverCallItemId = (callId: string): string =>
  deriveEntityId('it', [callId, 'tool-call']);

/** The decision with which Policy let a call start or refused it. A later refusal has another ID. */
export const serverCallDecisionId = (callId: string): string =>
  deriveEntityId('pd', ['tool_call', callId]);

/**
 * The Item for a call that ends now, or null when its Thread shows the call in another way or its Turn
 * takes no Item any more.
 */
export function serverCallItem(
  tx: StorageReadTx,
  call: EndingCall | undefined,
  end: { readonly status: string; readonly errorCode?: string | null | undefined },
  shown: ShownCall | undefined,
  now: string
): Item | null {
  if (!call || call.completed_at || call.item_id !== null) return null;
  const { call_id: callId, workspace_id: workspaceId, thread_id: threadId, turn_id: turnId } = call;
  const { service_ref: server, capability_id: capabilityId } = call;
  if (call.family !== 'mcp' || call.operation !== 'tools/call') return null;
  if (!workspaceId || !threadId || !turnId || !server || isBuiltInToolServer(server)) return null;
  // A name that is no Tool of the server is not in the record.
  const tool = capabilityId.slice(`mcp.${server}.`.length);
  if (!tool) return null;
  const owner = { kind: 'workspace' as const, workspaceId };
  const turn = readTurnRow(tx, owner, turnId);
  if (turn?.state !== 'Running' && turn?.state !== 'Cancelling') return null;
  if (tx.get('SELECT 1 FROM pending_requests WHERE execution_call_id = ?', callId)) return null;
  const isDone = end.status === 'succeeded';
  return {
    id: serverCallItemId(callId),
    type: 'tool-call',
    ingress: 'tool',
    owner,
    threadId,
    turnId,
    status: isDone ? 'completed' : end.status === 'denied' ? 'declined' : 'failed',
    causationId: callId,
    createdAt: now,
    completedAt: now,
    server,
    tool,
    arguments: shown?.arguments ?? null,
    result: isDone ? (shown?.result ?? null) : null,
    error: isDone ? null : (shown?.error ?? end.errorCode ?? end.status),
    durationMs: call.started_at ? Math.max(0, Date.parse(now) - Date.parse(call.started_at)) : null,
  } as Item;
}
