import {
  type ActorRef,
  ActorRefSchema,
  type Item,
  type Thread,
  ThreadIdSchema,
  TurnIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import {
  defineOwnerStorageOperations,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { StoredCaptureCoverageV1Schema } from '../storage/retained-work-metadata-v1.js';
import { DEFAULT_THREAD_SEGMENTATION } from '../storage/thread-segmentation.js';
import { KNOWLEDGE_MANAGER_AGENT_ID, knowledgeWorkItemId } from './core-run-turns.js';
import { putItems } from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import { readTurnRow, type TurnMetadata } from './history-records.js';
import { createThread, createTurn, startTurn } from './history-turns.js';
import { refuse, visibleThread } from './thread-command-operations.js';

/*
 * The work of the Knowledge Manager. Each request has a Thread and a Turn of its own, apart from the
 * work that asks: what the Knowledge Manager reads and spends never mixes with that conversation.
 */

/** One request to the Knowledge Manager. The ids are new for each request. */
export interface StartKnowledgeWorkInput extends HistoryRequest {
  readonly threadId: string;
  readonly turnId: string;
  readonly contentRoot: string;
  readonly actor: ActorRef;
  readonly name: string;
  readonly request: string;
  /** The running work that asks, or null when a person asks directly. */
  readonly asking: { readonly threadId: string; readonly turnId?: string | undefined } | null;
  readonly captureCoverage: z.output<typeof StoredCaptureCoverageV1Schema>;
}

const inputOf = z.looseObject({
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  contentRoot: z.string().min(1),
  actor: ActorRefSchema,
  name: z.string().min(1),
  request: z.string().min(1),
  asking: z.object({ threadId: ThreadIdSchema, turnId: TurnIdSchema.optional() }).nullable(),
  captureCoverage: StoredCaptureCoverageV1Schema,
});

/** Who may read this work, and whether its question may carry words from outside. */
function inherited(
  tx: StorageReadTx,
  input: StartKnowledgeWorkInput
): Pick<Thread, 'visibility' | 'privateOwnerUserId'> & { readonly externallyInfluenced: boolean } {
  const { asking, caller, owner } = input;
  if (caller.kind !== 'user') return refuse('invalid_request', 'user');
  const asks = asking && visibleThread(tx, input, asking.threadId).thread;
  const turn = asking?.turnId ? readTurnRow(tx, owner, asking.turnId)?.turn : undefined;
  if (asking?.turnId && turn?.threadId !== asking.threadId) return refuse('not_found', 'turn');
  return {
    ...(asks?.visibility === 'workspace'
      ? { visibility: 'workspace' }
      : { visibility: 'private', privateOwnerUserId: caller.userId }),
    // What is not known about the asking Turn counts as influenced.
    externallyInfluenced: turn !== undefined && turn.externallyInfluenced !== false,
  };
}

export const knowledgeWorkOperations = defineOwnerStorageOperations('History', {
  /** Opens the Thread of one request and starts the Turn that does it. */
  start: {
    kind: 'write',
    op: 'history.knowledge-work.start',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item'],
    bindSubject: (input: StartKnowledgeWorkInput) => historyDbKey(input.owner),
    authorize: authorizeHistoryCaller,
    receipt: { mode: 'none' },
    validateInput: (payload: unknown): StartKnowledgeWorkInput => ({
      ...parseHistoryRequest(payload),
      ...inputOf.parse(payload),
    }),
    validateOutput: (value: unknown) => value as TurnMetadata,
    effects: (_ctx: StorageReadContext, { turnId }: StartKnowledgeWorkInput): LifecycleEffect[] => [
      { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Running'] },
      { object: 'Item', subjectKey: { id: knowledgeWorkItemId(turnId) }, endsIn: ['Complete'] },
    ],
    answer: {
      requested: (_ctx: StorageReadContext, { turnId }: StartKnowledgeWorkInput) => turnId,
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, { owner, turnId }: StartKnowledgeWorkInput) =>
        readTurnRow(tx, owner, turnId)?.turn ?? refuse('not_found', 'turn'),
    },
    handler: ({ tx, now, generation }: StorageWriteContext, input: StartKnowledgeWorkInput) => {
      const { owner, threadId, turnId, contentRoot, actor, name, request, captureCoverage } = input;
      const { externallyInfluenced, ...audience } = inherited(tx, input);
      const writer = { tx, now, owner, contentRoot, requestId: null, generation };
      const preview = request.slice(0, 120);
      const thread: Thread = {
        id: threadId,
        owner,
        name,
        preview,
        status: 'active',
        entryPath: 'knowledge-manager',
        threadSource: 'conversation',
        ...audience,
        segment: 0,
        segmentation: DEFAULT_THREAD_SEGMENTATION,
        createdAt: now,
        updatedAt: now,
      };
      createThread(writer, thread);
      createTurn(writer, visibleThread(tx, input, threadId), {
        turn: {
          id: turnId,
          owner,
          threadId,
          triggerActor: actor,
          triggerSource: { kind: 'system-input', summary: `${name}.` },
          agentId: KNOWLEDGE_MANAGER_AGENT_ID,
          agentProfileId: null,
          error: null,
          configVersion: null,
          externallyInfluenced,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview,
        start: false,
        captureCoverage,
      });
      // This Item goes first: it is what tells that Core runs this Turn.
      const item: Item = {
        id: knowledgeWorkItemId(turnId),
        owner,
        threadId,
        turnId,
        type: 'status',
        ingress: 'core',
        status: 'completed',
        level: 'info',
        title: name,
        summary: request,
        // The work that asked. It stays known also when this Turn fails at once.
        causationId: input.asking?.turnId ?? input.asking?.threadId ?? null,
        createdAt: now,
        completedAt: now,
      };
      putItems(writer, turnId, [item]);
      startTurn(writer, turnId);
    },
  },
});
