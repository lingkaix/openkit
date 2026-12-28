import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import type { AssistantHandoff } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import type { Actor } from '../auth/identity.js';
import type { CoreServices } from '../composition/core-module.js';
import { createdGoalIds, goalOperations } from '../goals/goal-commands.js';
import { handoffIds } from '../history/assistant-handoff.js';
import type { ConfirmedHandoff, HandoffOutcome } from '../history/assistant-handoff-operations.js';
import {
  confirmedTaskProof,
  nextConfirmedHandoff,
  recordHandoffOutcome,
  startHandoffTask,
} from '../history/assistant-handoffs.js';
import {
  deliverWaitingOutcomes,
  onThreadSettled,
  type SettledThread,
} from '../history/gate-delivery.js';
import type { WorkerTurnFacts } from '../history/turn-command-operations.js';
import { getThread, getTurn, getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import type { NameNewThread } from '../llm/title-generation.js';
import { admitRequest } from '../operation-admission.js';
import {
  OperationError,
  projectOperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import type { TurnAdmission } from '../turns/turn-admission.js';

/** Refusals of a server that starts no work now. Nothing was stored, so the person can ask again. */
const NOT_NOW = ['scheduler_unavailable', 'agent_work_paused'];

/**
 * The work that the Assistant hands to a Task or a Goal.
 *
 * The Assistant proposes, a person confirms, and then the work starts here. The confirmation chooses
 * the work and gives no permission: everything is checked again when it starts.
 */
export function createAssistantHandoffs(
  services: CoreServices,
  turnAdmission: TurnAdmission,
  nameNewThread: NameNewThread
) {
  const { admission, dataRoot, invoke, shutdown } = services;

  /** Runs `use` when the person may start this work now, with what the admission decided for a Task. */
  const whenAdmitted = <T>(
    actor: Actor,
    handoff: AssistantHandoff,
    use: (caller: StorageCaller, facts: WorkerTurnFacts | null) => Promise<T>
  ): Promise<T> => {
    const { kind, targetWorkspaceId: workspaceId } = handoff;
    const { policyOperation, mutating } =
      OPERATION_DEFINITIONS[kind === 'task' ? 'task.start' : 'goal.create'];
    return admitRequest(admission, actor, { workspaceId, policyOperation, mutating }, (caller) =>
      use(
        caller,
        kind === 'task'
          ? turnAdmission.checkWorkerTurn('task.start', actor, workspaceId, handoff)
          : null
      )
    );
  };

  /** Starts confirmed work with the current authority of the person who confirmed it. */
  async function create(
    { workspaceId, threadId }: SettledThread,
    { handoff, requestId, responsibleUserId, decidedBy }: ConfirmedHandoff,
    actor: Actor
  ): Promise<void> {
    // An administrator can answer for somebody else, but has no authority of that person to pass on.
    if (decidedBy.userId !== responsibleUserId)
      throw new OperationError(
        'forbidden',
        'Only the person who talked to the Assistant can start this work.',
        403
      );
    const { policyOperation, mutating } = OPERATION_DEFINITIONS['conversation.submit'];
    const conversation = { workspaceId, threadId, policyOperation, mutating };
    await admitRequest(admission, actor, conversation, () => null);
    const { targetWorkspaceId } = handoff;
    if (handoff.kind === 'goal') {
      const { intent } = handoff;
      const { goalRequestId } = handoffIds(requestId);
      const goal = { workspaceId: targetWorkspaceId, intent, requestId: goalRequestId };
      await invoke('goal.create', goal, { kind: 'public', actor });
      return;
    }
    await whenAdmitted(actor, handoff, async (caller, facts) => {
      if (!facts) throw new Error('A Task has the facts of its Worker Turn.');
      const created = await startHandoffTask(
        workspaceHistory(dataRoot, targetWorkspaceId, caller),
        {
          requestId,
          actor: { kind: 'user', id: actor.userId },
          authentication: auditAuthenticationFromActor(actor),
          parentThreadId: targetWorkspaceId === workspaceId ? threadId : null,
          facts: { ...facts, text: handoff.input },
        }
      );
      // The create that won names the Thread once. A replayed write opened nothing.
      if (created)
        nameNewThread({
          workspaceId: targetWorkspaceId,
          threadId: handoffIds(requestId).taskThreadId,
          words: handoff.input,
          actor: { kind: 'user', id: actor.userId },
          requestActor: actor,
        });
    });
  }

  /**
   * Whether the work of this request exists, by the evidence of its owner: the Goal with the
   * confirmed intent for this person, or the Task Turn of this handoff with the confirmed words.
   *
   * @returns `gone` when the receiving Workspace was deleted, `other` when something else holds the
   * place of the work. Any other failure is thrown, also a Workspace that is frozen for a while: the
   * work can exist there.
   */
  async function proofOf(
    source: SettledThread,
    work: ConfirmedHandoff,
    actor: Actor
  ): Promise<'ours' | 'absent' | 'other' | 'gone'> {
    const { handoff, requestId } = work;
    const receiving = workspaceHistory(dataRoot, handoff.targetWorkspaceId, CORE_CALLER);
    const ids = handoffIds(requestId);
    const known = <T>(read: () => Promise<T>) =>
      read().catch((error: unknown) => {
        if (error instanceof StoreRecordNotFoundError) return null;
        if (projectOperationError(error)?.status === 404) return null;
        throw error;
      });
    try {
      await workspaceTarget(dataRoot, handoff.targetWorkspaceId, { access: 'read' });
    } catch (error) {
      if (projectOperationError(error)?.code === WORKSPACE_ACCESS_DENIED.code) return 'gone';
      throw error;
    }
    if (handoff.kind === 'goal') {
      const { goalId, threadId } = createdGoalIds(ids.goalRequestId);
      if (!(await known(() => getThread(receiving, threadId)))) return 'absent';
      const view = await known(() => readGoalAsCore(handoff.targetWorkspaceId, threadId, goalId));
      const goal = view?.goal;
      return goal &&
        goal.responsibleUserId === actor.userId &&
        goal.intentHistory[0]?.intent === handoff.intent
        ? 'ours'
        : 'other';
    }
    const turn = await known(() => getTurn(receiving, ids.taskTurnId));
    if (!turn) return 'absent';
    const thread = await known(() => getThread(receiving, ids.taskThreadId));
    const proof = confirmedTaskProof(
      work,
      source.workspaceId === handoff.targetWorkspaceId ? source.threadId : null,
      thread,
      turn
    );
    if (proof === 'unknown')
      throw new OperationError('recovery_required', 'The original Task cannot be verified.', 409);
    return proof;
  }

  /** Reads a Goal as Core, to compare it with the work that a person confirmed. */
  async function readGoalAsCore(workspaceId: string, threadId: string, goalId: string) {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
    return getCoreStorageClient(dataRoot).read(target, goalOperations.ops.read, {
      workspaceId,
      threadId,
      goalId,
      caller: CORE_CALLER,
    });
  }

  /**
   * Starts confirmed work, unless it started before.
   *
   * @returns What the conversation shows. An error means that nobody knows yet: the next event of the
   * Thread or a restart tries again, and finds what exists by then.
   */
  async function start(thread: SettledThread, work: ConfirmedHandoff): Promise<HandoffOutcome> {
    const { handoff, requestId } = work;
    const { targetWorkspaceId } = handoff;
    const actor = deciderOf(work);
    let found = await proofOf(thread, work, actor);
    let refusal: ReturnType<typeof projectOperationError>;
    if (found === 'absent') {
      try {
        await create(thread, work, actor);
      } catch (error) {
        refusal = projectOperationError(error);
        if (refusal?.code === 'recovery_required') throw error;
        if (!refusal || (refusal.status >= 500 && !NOT_NOW.includes(refusal.code))) throw error;
      }
      // Another start of the same request can have won, so what exists decides and not the reply.
      found = await proofOf(thread, work, actor);
    }
    if (found !== 'ours') {
      if (found === 'absent' && !refusal)
        throw new Error('Confirmed work was accepted, and its owner does not have it.');
      const summary = {
        // The work can have started before the Workspace was deleted, so this says what holds now.
        gone: 'The confirmed work does not run. The Workspace that it was for was deleted.',
        other: 'The confirmed work did not start. Other work holds its place.',
        absent: `The confirmed work did not start. ${refusal?.message}`,
      }[found];
      return { kind: 'refused', summary };
    }
    const { goalRequestId, taskThreadId, taskTurnId } = handoffIds(requestId);
    const goal = createdGoalIds(goalRequestId);
    const receivingThreadId = handoff.kind === 'task' ? taskThreadId : goal.threadId;
    const place =
      targetWorkspaceId === thread.workspaceId
        ? `Thread ${receivingThreadId}`
        : `Thread ${receivingThreadId} of the Workspace ${targetWorkspaceId}`;
    if (handoff.kind === 'goal')
      return {
        kind: 'started',
        causationId: goal.goalId,
        summary: `Confirmed Goal ${goal.goalId} works in ${place}.`,
      };
    const receiving = workspaceHistory(dataRoot, targetWorkspaceId, CORE_CALLER);
    const { status } = await getTurnMetadata(receiving, taskTurnId);
    // An earlier start could store the Turn and not hand it over. Execution knows any other one.
    if (status === 'pending')
      await turnAdmission.begin(
        { workspaceId: targetWorkspaceId, threadId: taskThreadId, turnId: taskTurnId },
        actor,
        { requestId, ...(handoff.modelId ? { modelId: handoff.modelId } : {}) }
      );
    return {
      kind: 'started',
      causationId: taskTurnId,
      summary: `Confirmed work directed to ${place}.`,
    };
  }

  /** Starts all confirmed work of an idle Thread, one after the other. */
  async function startAll(thread: SettledThread): Promise<void> {
    const { workspaceId, threadId } = thread;
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    while (!shutdown.aborted) {
      const work = await nextConfirmedHandoff(history, threadId);
      if (!work) return;
      const outcome = await start(thread, work);
      if (!(await recordHandoffOutcome(history, threadId, work.requestId, outcome))) return;
    }
  }

  /** The last work on each Thread. Two events at once must not reach two results for one request. */
  const running = new Map<string, Promise<void>>();
  function settled(thread: SettledThread): Promise<void> {
    const { workspaceId, threadId } = thread;
    const key = `${workspaceId}/${threadId}`;
    const work = (running.get(key) ?? Promise.resolve())
      .then(() => startAll(thread))
      .catch((error: unknown) => {
        if (!shutdown.aborted)
          logRedactedErrorCause('assistant_handoff_not_started', error, { workspaceId, threadId });
      })
      .finally(() => {
        if (running.get(key) === work) running.delete(key);
      });
    running.set(key, work);
    return work;
  }

  let stopListening = () => {};
  return {
    /** Checks whether this person may propose this work now, and returns its Workspace name. */
    admitProposal: async (
      actor: Actor,
      handoff: AssistantHandoff,
      signal: AbortSignal
    ): Promise<string> => {
      await whenAdmitted(actor, handoff, async () => {});
      const { targetWorkspaceId } = handoff;
      const receiving = await invoke(
        'workspace.read',
        { workspaceId: targetWorkspaceId },
        { kind: 'public', actor, delivery: 'model', signal }
      );
      return receiving.name;
    },
    /** Listens from now on, and starts what was confirmed before an earlier process stopped. */
    start: async (): Promise<void> => {
      stopListening = onThreadSettled(dataRoot, settled);
      for (const { dbKey } of await activeWorkspaceTargets(dataRoot))
        await deliverWaitingOutcomes(dataRoot, dbKey.slice('workspace:'.length));
    },
    stop: async (): Promise<void> => {
      stopListening();
      await Promise.all(running.values());
    },
  };
}

export type AssistantHandoffs = ReturnType<typeof createAssistantHandoffs>;

/** The person who confirmed, with the credential that they used then. It is checked again at each use. */
function deciderOf({ decidedBy }: ConfirmedHandoff): Actor {
  const { userId, kind, sessionId, tokenId, tokenScope, tokenWorkspaceIds, adminTokenId } =
    decidedBy as Partial<Actor> & { readonly userId: string };
  return {
    userId,
    kind: kind ?? 'session',
    ...(sessionId ? { sessionId } : {}),
    ...(tokenId ? { tokenId } : {}),
    ...(tokenScope ? { tokenScope } : {}),
    ...(tokenWorkspaceIds ? { tokenWorkspaceIds } : {}),
    ...(adminTokenId ? { adminTokenId } : {}),
  };
}
