import { isDeepStrictEqual } from 'node:util';
import type { Turn } from '@openkit/protocol';
import type { CoreDb } from '../storage/db.js';
import {
  cancelSchedulerAdmissionOffMain,
  listSchedulerAdmissionsForTurnOffMain,
} from '../storage/scheduler-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { listSchedulerExecutionAttemptsForTurn } from './execution-attempt-records.js';
import { TurnStartValidationError } from './orchestrator.js';
import { getTurnMetadata, workspaceHistory } from './work-history.js';

/** Minimal structural Turn reader accepted by unmigrated route callers during migration. */
export interface ConversationClaimStoreLike {
  getTurnById(turnId: string): Omit<Turn, 'items'>;
  getTurnLineage?(turn: Omit<Turn, 'items'>): { readonly launchId?: string | null } | null;
}

/**
 * Projects the selected-Worker conversation status Item from the durable Turn outcome.
 *
 * The conversation command receipt stays `accepted`; only the status Item and explanation
 * name a failed or interrupted Worker Turn. Summaries are fixed product-safe text and never
 * copy Turn.error, which may carry Worker, backend, or cleanup diagnostics.
 *
 * @param turn Durable Worker Turn after its unique terminal outcome.
 * @param agentId Selected Worker identity used by the successful continuation summary.
 * @returns Status Item fields and explanation for the live write and exact replay.
 */
export function conversationWorkerTurnPresentation(
  turn: Pick<Turn, 'status'>,
  agentId: string
): {
  readonly level: 'info' | 'warning';
  readonly title: string;
  readonly summary: string;
  readonly explanation: string;
} {
  if (turn.status === 'failed') {
    return {
      level: 'warning',
      title: 'Worker Turn failed',
      summary: 'Worker turn ended without success.',
      explanation: 'The selected Worker failed the conversation Turn.',
    };
  }
  if (turn.status === 'interrupted') {
    return {
      level: 'warning',
      title: 'Worker Turn interrupted',
      summary: 'Worker turn ended without success.',
      explanation: 'The selected Worker interrupted the conversation Turn.',
    };
  }
  return {
    level: turn.status === 'completed' ? 'info' : 'warning',
    title: 'Worker Turn accepted',
    summary: `Conversation continued with ${agentId}.`,
    explanation: 'The selected Worker accepted the conversation Turn.',
  };
}

/** Cancels only the original queued admission if it races an explicit interruption of its unbound claim. */
export async function reconcileInterruptedConversationWorkerClaim(
  coreDb: CoreDb,
  store: ConversationClaimStoreLike | null,
  turnId: string,
  requestId: string,
  workspaceId?: string
): Promise<void> {
  const turn = workspaceId
    ? await getTurnMetadata(workspaceHistory(coreDb.dataRoot, workspaceId, CORE_CALLER), turnId)
    : store
      ? store.getTurnById(turnId)
      : null;
  if (
    !turn ||
    turn.owner.kind !== 'workspace' ||
    turn.status !== 'interrupted' ||
    turn.error?.code !== 'turn_cancelled' ||
    (store?.getTurnLineage?.(turn)?.launchId ?? null)
  )
    return;
  const entries = await listSchedulerAdmissionsForTurnOffMain(coreDb.dataRoot, {
    workspaceId: turn.owner.workspaceId,
    threadId: turn.threadId,
    turnId: turn.id,
  });
  for (const entry of entries) {
    if (
      entry.requestId !== requestId ||
      !isDeepStrictEqual(entry.triggerActor, turn.triggerActor) ||
      entry.requestedAgentId !== turn.agentId
    )
      throw new TurnStartValidationError(
        'recovery_required',
        'The interrupted claim has conflicting admission evidence. Inspect this Turn.',
        409
      );
    if (entry.status !== 'queued' && entry.status !== 'denied') continue;
    if (
      listSchedulerExecutionAttemptsForTurn(coreDb, {
        workspaceId: turn.owner.workspaceId,
        threadId: turn.threadId,
        turnId,
      }).some((attempt) => attempt.phase !== 'closed')
    )
      throw new TurnStartValidationError(
        'recovery_required',
        'Worker admission raced interruption. Retry this interruption request to reconcile it.',
        409
      );
    await cancelSchedulerAdmissionOffMain(coreDb.dataRoot, {
      queueEntryId: entry.queueEntryId,
      workspaceId: turn.owner.workspaceId,
    });
  }
}
