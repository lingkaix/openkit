import type { SubmitConversationResponse } from '@openkit/app-api-schemas';
import {
  deriveEntityId,
  type Item,
  RetainedKnowledgeMaintenanceOutcomeSchema,
  type Turn,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { recoverWorkspaces } from '../bootstrap/workspace-recovery-walk.js';
import { QUICK_CHAT_AGENT_ID } from '../conversation/quick-chat-agent.js';
import { handoffIds, handoffRequestId } from '../history/assistant-handoff.js';
import type { ProposedHandoff } from '../history/assistant-handoff-operations.js';
import { askForHandoff } from '../history/assistant-handoffs.js';
import { conversationTurnId } from '../history/conversation-turn-operations.js';
import {
  type ConversationMessage,
  listUnfinishedCoreTurns,
  submitConversationTurn,
} from '../history/conversation-turns.js';
import {
  CORE_AGENT_NAMES,
  conversationAnswerId,
  conversationMessageId,
  KNOWLEDGE_MANAGER_AGENT_ID,
  SERVER_STOPPED,
} from '../history/core-run-turns.js';
import type { TurnMetadata } from '../history/history-records.js';
import {
  getTurn,
  getTurnMetadata,
  type HistoryScope,
  serverHistory,
  type WorkspaceHistoryScope,
  workspaceHistory,
} from '../history/work-history.js';
import { endTurn } from '../history/work-history-writes.js';
import { OperationError } from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { redactInternalAgentText } from './redaction.js';

/** One accepted message while its answer is made. */
export interface AssistantRun {
  readonly turn: TurnMetadata;
  /** History of the conversation, on the authority of the person who asked. */
  readonly history: HistoryScope;
  /** Aborts when the person stops the Turn, or when the server stops. */
  readonly signal: AbortSignal;
}

/** What a maintenance run of the Knowledge Manager did to a notebook. */
export type MaintenanceOutcome = NonNullable<
  Extract<Item, { type: 'status' }>['knowledgeMaintenanceResult']
>;

/** How a run ended: with the text of the answer, or with the reason why there is none. */
export type AssistantOutcome =
  | {
      readonly kind: 'answered';
      readonly text: string;
      /** What a maintenance run did to a notebook. Its text is the summary of that. */
      readonly maintenance?: MaintenanceOutcome;
      /** Work that the person has to confirm. The answer and this question are one write. */
      readonly proposal?: ProposedHandoff | null;
    }
  | {
      /** The message went to the owner of what it asks for, and had its effect there. */
      readonly kind: 'passed-on';
      readonly title: string;
      readonly text: string;
      /** What it led to there. */
      readonly causationId: string;
    }
  | {
      readonly kind: 'refused';
      readonly code: string;
      readonly explanation: string;
      /** No model could be asked. The same question can work later. */
      readonly isUnavailable?: boolean;
    };

/** What differs between the Assistants. */
export interface AssistantRole {
  /** Its name at the start of a sentence that a person reads. */
  readonly name: string;
  readonly answer: (run: AssistantRun) => Promise<AssistantOutcome>;
}

/** The stop of one run, and how its Turn ends then. */
interface Stop {
  readonly controller: AbortController;
  as: 'interrupted' | 'cancelled';
}

/**
 * How long a submission waits for a running Core-answered Turn before acknowledging it with 202.
 *
 * Set below `@modelcontextprotocol/client`'s `DEFAULT_REQUEST_TIMEOUT_MSEC` (60 000 ms) and common
 * 60-second proxy limits so callers receive the live Turn identity instead of a dropped connection.
 */
export const BOUNDED_TURN_WAIT_MS = 50_000;

/** Text Core returns on a 202 Accepted response while a Core-answered Turn continues to run. */
export const TURN_CONTINUES_EXPLANATION =
  'The work continues. The answer, or the reason why there is none, will appear in this conversation.';

/** Builds the 202 Accepted response for a Core-answered Turn that is still running. */
export function acceptedTurnResponse(
  turn: Turn,
  workspaceId: string,
  targetRef: string
): SubmitConversationResponse {
  return {
    outcome: 'accepted',
    explanation: TURN_CONTINUES_EXPLANATION,
    turn,
    item: assistantMessageItem(turn),
    handoff: null,
    originatingWorkspaceId: workspaceId,
    originatingThreadId: turn.threadId,
    receivingWorkspaceId: workspaceId,
    receivingThreadId: turn.threadId,
    targetRef,
    logicalModelId: turn.internalExecution?.logicalModelId ?? null,
  };
}

/** Whether a Turn has not yet reached a terminal state. */
export function isTurnRunning({ status }: TurnMetadata): boolean {
  return status === 'pending' || status === 'running';
}

/** The initiating person's message Item stored when a Core-answered Turn was admitted. */
export function assistantMessageItem(turn: Turn): Item {
  const item = turn.items.find((candidate) => candidate.id === conversationMessageId(turn.id));
  if (!item) throw new Error('An accepted Turn has the message that started it.');
  return item;
}

/** The Item that ended an Assistant Turn. A question to the person comes before the answer beside it. */
export function assistantResultItem(turn: Turn): Item | undefined {
  const itemOf = (id: string) => turn.items.find((item) => item.id === id);
  return (
    itemOf(handoffIds(handoffRequestId(turn.id)).requestItemId) ??
    itemOf(conversationAnswerId(turn.id)) ??
    itemOf(refusalItemId(turn.id))
  );
}

function refusalItemId(turnId: string): string {
  return deriveEntityId('it', ['assistant-refusal', turnId]);
}

export type AssistantTurns = ReturnType<typeof createAssistantTurns>;

/**
 * Runs the Turns whose Agent is Core itself.
 *
 * A Turn that was accepted here always ends here: with an answer, with a reason, or, when the
 * process stopped before that, as interrupted at the next start. The answer and the end of the Turn
 * are one write. The caller's connection does not matter: the run goes on without it.
 *
 * @param shutdown Aborts when the process starts to stop.
 */
export function createAssistantTurns(dataRoot: string, shutdown: AbortSignal) {
  const runs = new Map<string, { readonly stop: Stop; readonly ended: Promise<void> }>();

  type RecoverMaintenance = (turn: TurnMetadata) => Promise<MaintenanceOutcome | null>;
  let recoverMaintenance: RecoverMaintenance | undefined;

  /** Ends a Turn, unless something else did it first. */
  async function end(
    turn: TurnMetadata,
    name: string,
    outcome: AssistantOutcome,
    status: 'failed' | 'interrupted' | 'cancelled'
  ): Promise<void> {
    const history: HistoryScope = { dataRoot, owner: turn.owner, caller: CORE_CALLER };
    // Maintenance writes the notebook before it ends its Turn. A stop cannot undo that write.
    if (status !== 'failed' && turn.agentId === KNOWLEDGE_MANAGER_AGENT_ID && recoverMaintenance) {
      try {
        const current = turn.internalExecution?.knowledge
          ? turn
          : await getTurnMetadata(history, turn.id);
        if (current.internalExecution?.knowledge?.purpose === 'maintenance') {
          const maintenance = await recoverMaintenance(current);
          if (maintenance) outcome = { kind: 'answered', maintenance, text: maintenance.summary };
        }
      } catch (error) {
        logRedactedErrorCause('knowledge_maintenance_recovery_failed', error, { turnId: turn.id });
      }
    }
    const at = new Date().toISOString();
    const base = {
      owner: turn.owner,
      threadId: turn.threadId,
      turnId: turn.id,
      status: 'completed',
      createdAt: at,
      completedAt: at,
    } as const;
    /** Ends the Turn with a line that tells where the message went. */
    const passedOn = async ({
      title,
      text,
      causationId,
    }: Extract<AssistantOutcome, { kind: 'passed-on' }>): Promise<null> => {
      const line: Item = {
        ...base,
        id: conversationAnswerId(turn.id),
        type: 'status',
        ingress: 'core',
        level: 'info',
        title,
        summary: text,
        causationId,
      };
      await endTurn(history, turn.id, { outcome: 'completed', completedAt: at, items: [line] });
      return null;
    };
    /** Ends the Turn with an answer. A question that cannot be asked leaves no answer either. */
    const answered = async ({
      maintenance,
      proposal,
      text,
    }: Extract<AssistantOutcome, { kind: 'answered' }>): Promise<Extract<
      AssistantOutcome,
      { kind: 'refused' }
    > | null> => {
      const id = conversationAnswerId(turn.id);
      const storedMaintenance = maintenance
        ? RetainedKnowledgeMaintenanceOutcomeSchema.parse(maintenance)
        : undefined;
      const answer: Item = storedMaintenance
        ? {
            ...base,
            id,
            type: 'status',
            ingress: 'core',
            level: 'info',
            title: 'Knowledge maintenance completed',
            summary: storedMaintenance.summary,
            knowledgeMaintenanceResult: storedMaintenance,
          }
        : {
            ...base,
            id,
            type: 'assistant-message',
            ingress: 'provider',
            text: redactInternalAgentText(text),
          };
      const ending = { outcome: 'completed', completedAt: at, items: [answer] } as const;
      if (!proposal || turn.owner.kind !== 'workspace') {
        await endTurn(history, turn.id, ending);
        return null;
      }
      try {
        const conversation = workspaceHistory(dataRoot, turn.owner.workspaceId, CORE_CALLER);
        await askForHandoff(conversation, turn, ending, proposal);
        return null;
      } catch (error) {
        if (!(error instanceof StorageOperationRefusalError)) throw error;
        const { code, message } = error;
        const explanation = `${name} proposed work but could not ask for it. ${message}`;
        return { kind: 'refused', code, explanation };
      }
    };
    try {
      const refused =
        outcome.kind === 'answered'
          ? await answered(outcome)
          : outcome.kind === 'passed-on'
            ? await passedOn(outcome)
            : outcome;
      if (!refused) return;
      const { code, explanation } = refused;
      const refusal: Item = {
        ...base,
        id: refusalItemId(turn.id),
        type: 'status',
        ingress: 'core',
        level: 'warning',
        title: `${name} request did not complete`,
        summary: explanation,
      };
      await endTurn(history, turn.id, {
        outcome: status,
        completedAt: at,
        error: { code, message: explanation },
        items: [refusal],
      });
    } catch (error) {
      if (!isTurnRunning(await getTurnMetadata(history, turn.id))) return;
      throw error;
    }
  }

  async function run(role: AssistantRole, input: Omit<AssistantRun, 'signal'>, stop: Stop) {
    let outcome: AssistantOutcome;
    try {
      outcome = await role.answer({
        ...input,
        signal: AbortSignal.any([stop.controller.signal, shutdown]),
      });
    } catch (error) {
      logRedactedErrorCause('assistant_turn_failed', error);
      outcome = {
        kind: 'refused',
        code: 'internal_agent_failed',
        explanation: `${role.name} could not settle the current bounded run.`,
      };
    }
    const stopped = stop.controller.signal.aborted
      ? {
          code:
            stop.as === 'interrupted' && input.turn.agentId === QUICK_CHAT_AGENT_ID
              ? 'provider_call_aborted'
              : 'internal_agent_aborted',
          explanation:
            stop.as === 'cancelled'
              ? `${role.name} stopped because nobody waits for its answer any more.`
              : `${role.name} was explicitly interrupted.`,
        }
      : shutdown.aborted
        ? {
            code: SERVER_STOPPED,
            explanation: `${role.name} was interrupted because the server stopped.`,
          }
        : null;
    // A handoff has already taken effect. For a stopped maintenance run, end checks the notebook.
    await (stopped && outcome.kind !== 'passed-on'
      ? end(input.turn, role.name, { kind: 'refused', ...stopped }, stop.as)
      : end(input.turn, role.name, outcome, 'failed'));
  }

  /**
   * Runs a Turn that has started. The run goes on whether or not anybody waits for it.
   *
   * @returns When the run has ended. How it ended shows only in the stored Turn.
   */
  function start(turn: TurnMetadata, history: HistoryScope, role: AssistantRole): Promise<void> {
    const stop: Stop = { controller: new AbortController(), as: 'interrupted' };
    const ended = run(role, { turn, history }, stop)
      .catch((error) => logRedactedErrorCause('assistant_turn_not_ended', error))
      .finally(() => runs.delete(turn.id));
    runs.set(turn.id, { stop, ended });
    return ended;
  }

  /** Stops a Turn that runs here and waits for its end. Returns false for any other Turn. */
  async function stopRun(turnId: string, as: Stop['as']): Promise<boolean> {
    const live = runs.get(turnId);
    if (!live) return false;
    if (!live.stop.controller.signal.aborted) {
      live.stop.as = as;
      live.stop.controller.abort();
    }
    await live.ended;
    return true;
  }

  /**
   * Waits up to `BOUNDED_TURN_WAIT_MS` for a Turn running in this process to end.
   *
   * Returns `true` when no run of this Turn remains in this process (it ended or was never running
   * here), and `false` when it is still running after the wait. The run continues without the caller.
   */
  async function waitBounded(turnId: string): Promise<boolean> {
    const live = runs.get(turnId);
    if (!live) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const elapsed = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), BOUNDED_TURN_WAIT_MS);
      timer.unref();
    });
    try {
      return (await Promise.race([live.ended.then(() => 'ended' as const), elapsed])) === 'ended';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    bindMaintenanceRecovery: (recover: RecoverMaintenance) => {
      recoverMaintenance = recover;
    },
    start,
    /**
     * Accepts a message, waits up to `BOUNDED_TURN_WAIT_MS` for its answer, and returns the Turn as
     * the person sees it — terminal when it finished in time, or still running when the wait elapsed.
     *
     * A repeat of the same request waits for the same Turn and never asks a model again.
     *
     * @throws OperationError `recovery_required` when the Turn did not end and nothing runs it.
     */
    submit: async (
      history: WorkspaceHistoryScope,
      message: ConversationMessage,
      role: AssistantRole,
      /** Learns that the message is stored, while its answer is still to come. */
      stored?: () => void
    ): Promise<Turn> => {
      const { turn, replayed } = await submitConversationTurn(history, message);
      // Nothing may be awaited before this: a repeat gets its reply later and must find the run.
      if (!replayed) start(turn, history, role);
      stored?.();
      const turnId = conversationTurnId(message);
      // A failure to end the Turn shows in the stored Turn, which is read next.
      const settled = await waitBounded(turnId);
      let result = await getTurn(history, turnId);
      if (isTurnRunning(result)) {
        if (!settled && runs.has(turnId)) return result;
        // Re-read once if the run exited while `getTurn` was in flight, so a Turn that just ended
        // is never mistaken for an orphaned one.
        if (!settled) {
          result = await getTurn(history, turnId);
          if (!isTurnRunning(result)) return result;
        }
        throw new OperationError(
          'recovery_required',
          'The Turn of this message did not end. Inspect it before a new request.',
          409
        );
      }
      return result;
    },
    /** Waits up to `BOUNDED_TURN_WAIT_MS` for a Turn running in this process to end. */
    waitBounded,
    /** Waits for the end of a Turn that runs here. Returns at once for any other Turn. */
    ended: async (turnId: string): Promise<void> => runs.get(turnId)?.ended,
    /** Whether a Turn runs here and can be stopped. */
    runs: (turnId: string): boolean => runs.has(turnId),
    /** Stops a Turn because a person asked for it. */
    interrupt: (turnId: string): Promise<boolean> => stopRun(turnId, 'interrupted'),
    /** Stops a Turn because its caller has gone and nobody else can have its answer. */
    cancel: (turnId: string): Promise<boolean> => stopRun(turnId, 'cancelled'),
    /** Ends the Turns that an earlier process left. Their answers are lost; no model is asked again. */
    recover: async (): Promise<void> => {
      const endLeft = async (history: HistoryScope) => {
        const { turns, damaged } = await listUnfinishedCoreTurns(history);
        // A Turn that cannot be ended holds only its own Thread.
        for (const turn of turns)
          await end(
            turn,
            turn.agentId === null
              ? 'The Goal'
              : (CORE_AGENT_NAMES.get(turn.agentId ?? '') ?? 'Assistant'),
            {
              kind: 'refused',
              code: SERVER_STOPPED,
              explanation:
                turn.agentId === null
                  ? 'The server stopped while the Goal took this message. Read the Goal before you send it again: it can have the new intent already.'
                  : 'The server stopped before this request had its answer.',
            },
            'interrupted'
          ).catch((cause) =>
            logRedactedErrorCause('assistant_turn_not_ended', cause, {
              threadId: turn.threadId,
              turnId: turn.id,
            })
          );
        return damaged;
      };
      // The recovery of the Workers names each damaged Turn of a Workspace, whoever ran it.
      for (const place of await endLeft(serverHistory(dataRoot, CORE_CALLER)))
        console.error('turn_record_damaged', place);
      await recoverWorkspaces(
        dataRoot,
        'assistant-turn-recovery',
        undefined,
        async (workspaceId) => {
          await endLeft(workspaceHistory(dataRoot, workspaceId, CORE_CALLER));
        }
      );
    },
    /** Waits until every run has ended. `shutdown` has asked them to. */
    stop: async (): Promise<void> => {
      await Promise.allSettled([...runs.values()].map(({ ended }) => ended));
    },
  };
}
