import { deriveEntityId } from '@openkit/protocol';
import {
  defineOwnerStorageOperations,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { createGateInTx, type GateRecord, gateCreationEffects, rowToGateRecord } from './gate.js';
import { selectGateRow } from './gate-records.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { createThread, createTurn, endTurn } from './history-turns.js';
import {
  parseCommand,
  refuse,
  type ThreadCommandRequest,
  text,
  visibleThread,
  writerOf,
} from './thread-command-operations.js';
import { DEFAULT_THREAD_SEGMENTATION } from './thread-segmentation.js';

/** Approval namespaces for external Action origins (disjoint from Light App slugs, which forbid `:`). */
export const ACTION_APPROVAL_NAMESPACES = {
  mcp: 'origin:mcp',
  connector: 'origin:connector',
} as const;

/** What the request of an Action names. One request key asks for one approval, whoever sends it. */
export interface ActionKey {
  readonly workspaceId: string;
  readonly appId: string;
  readonly requestId: string;
  /** Defaults to `'action.call'` so existing write approval IDs remain identical. */
  readonly operation?: 'action.call' | 'action.read' | undefined;
}

/** One exact Action that a person has to approve before Core runs it. */
export interface AskForActionInput extends ThreadCommandRequest {
  readonly userId: string;
  readonly appId: string;
  readonly operation?: 'action.call' | 'action.read' | undefined;
  readonly requesterKind?: 'person' | 'worker' | undefined;
  readonly workerTurnId?: string | null | undefined;
  readonly workerAgentId?: string | null | undefined;
  readonly title: string;
  readonly description: string;
  readonly serverId: string;
  readonly canonicalArgumentsJson: string;
  readonly argumentsDigest: string;
  readonly externallyInfluenced?: boolean | undefined;
  readonly intent: Readonly<Record<string, unknown>>;
}

/** The records of one approval. They follow from the key, so two equal calls cannot ask twice. */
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

/**
 * Turn-end disposition rule shared with History (`M3 -> M6`, Open rules 1 & 5):
 * - Unanswered Worker read approvals (`action.read`) ALWAYS end when the Turn ends because the
 *   recipient is gone.
 * - Pending Worker write approvals (`action.call`) survive normal Turn completion (`completed`)
 *   and end on Turn failure (`failed`) or cancellation (`cancelled`).
 */
export function shouldEndActionApprovalOnTurnEnd(input: {
  readonly operation: 'action.call' | 'action.read';
  readonly requesterKind: 'person' | 'worker';
  readonly turnOutcome: 'completed' | 'failed' | 'cancelled';
}): boolean {
  if (input.requesterKind !== 'worker') return false;
  if (input.operation === 'action.read') return true;
  return input.turnOutcome !== 'completed';
}

const idsOf = ({ owner: { workspaceId }, appId, requestId, operation }: AskForActionInput) =>
  actionApprovalIds({ workspaceId, appId, requestId, operation });

function requireApproval(tx: StorageReadTx, approvalId: string): GateRecord {
  const row = selectGateRow(tx, approvalId);
  return row ? rowToGateRecord(row) : refuse('not_found', 'action-approval');
}

const shared = {
  families: ['workspace'] as const,
  bindSubject: ({ owner }: HistoryRequest) => historyDbKey(owner),
};

export const actionApprovalOperations = defineOwnerStorageOperations('History', {
  /**
   * Asks a person to approve one Action. It opens a private Thread of that person, so that nobody
   * else reads the proposed values, and leaves there one finished Turn with the request.
   */
  ask: {
    ...shared,
    kind: 'write',
    op: 'history.action.ask',
    lifecycleObjects: ['Gate', 'Turn', 'Item'],
    effects: ({ tx }: StorageReadContext, input: AskForActionInput): LifecycleEffect[] => {
      const { approvalId, itemId, turnId } = idsOf(input);
      return selectGateRow(tx, approvalId)
        ? []
        : [
            { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] },
            ...gateCreationEffects({
              requestId: approvalId,
              requestItemId: itemId,
              blocking: false,
            }),
          ];
    },
    validateInput: (payload: unknown): AskForActionInput => {
      const request = parseCommand(payload);
      const userId = text(payload, 'userId');
      if (request.caller.kind !== 'user' || request.caller.userId !== userId)
        refuse('invalid_request', 'user');
      const {
        intent,
        externallyInfluenced,
        operation,
        requesterKind,
        workerTurnId,
        workerAgentId,
      } = payload as Partial<AskForActionInput>;
      if (typeof intent !== 'object') return refuse('invalid_request', 'intent');
      if (operation !== undefined && operation !== 'action.call' && operation !== 'action.read') {
        refuse('invalid_request', 'operation');
      }
      if (requesterKind !== undefined && requesterKind !== 'person' && requesterKind !== 'worker') {
        refuse('invalid_request', 'requesterKind');
      }
      return {
        ...request,
        userId,
        appId: text(payload, 'appId'),
        ...(operation !== undefined ? { operation } : {}),
        ...(requesterKind !== undefined ? { requesterKind } : {}),
        ...(workerTurnId !== undefined ? { workerTurnId } : {}),
        ...(workerAgentId !== undefined ? { workerAgentId } : {}),
        title: text(payload, 'title'),
        description: text(payload, 'description'),
        serverId: text(payload, 'serverId'),
        canonicalArgumentsJson: text(payload, 'canonicalArgumentsJson'),
        argumentsDigest: text(payload, 'argumentsDigest'),
        ...(externallyInfluenced === true ? { externallyInfluenced: true } : {}),
        intent,
      };
    },
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as GateRecord,
    answer: {
      requested: (_ctx: StorageReadContext, input: AskForActionInput) => idsOf(input).approvalId,
      key: (record: GateRecord) => record.requestId,
      project: (tx: StorageReadTx, input: AskForActionInput) =>
        requireApproval(tx, idsOf(input).approvalId),
    },
    // The approval itself is the record of the request: it holds the call and who asked for it.
    receipt: { mode: 'none' as const },
    handler: (ctx: StorageWriteContext, input: AskForActionInput): void => {
      const { approvalId, itemId, threadId, turnId } = idsOf(input);
      if (selectGateRow(ctx.tx, approvalId)) return;
      const { now } = ctx;
      const { owner, title, userId } = input;
      const writer = writerOf(ctx, input);
      createThread(writer, {
        id: threadId,
        owner,
        name: title,
        preview: title,
        status: 'active',
        entryPath: 'conversation',
        threadSource: 'conversation',
        visibility: 'private',
        privateOwnerUserId: userId,
        segment: 0,
        segmentation: DEFAULT_THREAD_SEGMENTATION,
        createdAt: now,
        updatedAt: now,
      });
      const { revision } = createTurn(writer, visibleThread(ctx.tx, input, threadId), {
        turn: {
          id: turnId,
          owner,
          threadId,
          triggerActor: input.actor,
          error: null,
          configVersion: null,
          externallyInfluenced:
            input.externallyInfluenced === true || input.ingress === 'remote-mcp',
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: title,
        start: true,
        captureCoverage: null,
      });
      const op = input.operation ?? 'action.call';
      createGateInTx(ctx, {
        requestId: approvalId,
        workspaceId: owner.workspaceId,
        threadId,
        raisingTurnId: turnId,
        requestItemId: itemId,
        kind: 'approval',
        requesterKind: input.requesterKind ?? 'person',
        ...(input.workerAgentId ? { agentId: input.workerAgentId } : {}),
        responsibleUserId: userId,
        expectedGeneration: ctx.generation ?? refuse('recovery_required', 'workspace-generation'),
        expectedTurnRevision: revision,
        blocking: false,
        approval: { kind: 'permission', title, description: input.description },
        call: {
          serverId: input.serverId,
          toolName: op,
          canonicalArgumentsJson: input.canonicalArgumentsJson,
          argumentsDigest: input.argumentsDigest,
        },
        governedIntent: input.intent,
      });
      endTurn(writer, turnId, { outcome: 'completed' });
    },
  },
  /** Finds the approval that one key asked for, whoever asked. Only Core reads it like this. */
  find: {
    ...shared,
    kind: 'read',
    op: 'history.action.find-approval',
    authorize: (_ctx: StorageReadContext, { caller }: HistoryRequest) =>
      caller.kind === 'core'
        ? { allowed: true as const, grant: caller }
        : { allowed: false as const, refusal: 'forbidden' as const },
    validateInput: (payload: unknown) => ({
      ...parseHistoryRequest(payload),
      approvalId: text(payload, 'approvalId'),
    }),
    validateOutput: (value: unknown) => value as GateRecord | null,
    handler: ({ tx }: StorageReadContext, input: { readonly approvalId: string }) => {
      const row = selectGateRow(tx, input.approvalId);
      return row ? rowToGateRecord(row) : null;
    },
  },
});
