import {
  type ActorRef,
  ActorRefSchema,
  type DelegatedBy,
  DelegatedBySchema,
  deriveEntityId,
  type Item,
  responsibleUserIdForActor,
  type Thread,
  ThreadIdSchema,
  TurnIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import { uuidv5 } from '../generative-kernel/uuid.js';
import type { ContentOwner } from '../storage/content-body.js';
import {
  defineOwnerStorageOperations,
  onlyReceiptTells,
  type ReceiptDescriptor,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import { StoredCaptureCoverageV1Schema } from '../storage/retained-work-metadata-v1.js';
import { isOpenToEveryMember } from '../storage/storage-caller.js';
import { DEFAULT_THREAD_SEGMENTATION } from '../storage/thread-segmentation.js';
import { KNOWLEDGE_MANAGER_AGENT_ID, knowledgeWorkItemId } from './core-run-turns.js';
import { readBody } from './history-events.js';
import { putItems } from './history-items.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  historyDbKey,
  parseHistoryRequest,
} from './history-operations.js';
import {
  decodeItemBody,
  readItemEntry,
  readThreadRow,
  readTurnRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import { createThread, createTurn, startTurn } from './history-turns.js';
import { refuse, visibleThread } from './thread-command-operations.js';

/*
 * The work of the Knowledge Manager, apart from the work that asks: what the Knowledge Manager reads
 * and spends never mixes with that conversation. Each question has a Thread and a Turn of its own.
 * All maintenance of one notebook has one Thread, which lets one run in at a time.
 */

/** One request to the Knowledge Manager. */
interface KnowledgeWorkRequest extends HistoryRequest {
  readonly contentRoot: string;
  readonly actor: ActorRef;
  readonly delegatedBy?: DelegatedBy | undefined;
  readonly name: string;
  readonly request: string;
  /** The running work that asks, or null when a person asks directly. */
  readonly asking: { readonly threadId: string; readonly turnId?: string | undefined } | null;
  readonly captureCoverage: z.output<typeof StoredCaptureCoverageV1Schema>;
  /** Set when an outside agent asks: its words count as influenced. */
  readonly ingress?: 'remote-mcp' | undefined;
  /** Set only by the daily pass. A person's request leaves this unset. */
  readonly trigger?: 'schedule' | 'request' | undefined;
}

/** One question. The ids are new for each request. */
export interface StartKnowledgeWorkInput extends KnowledgeWorkRequest {
  readonly threadId: string;
  readonly turnId: string;
  /** Whether the question is the message of the Turn that asks, so that its files belong to it too. */
  readonly givesFiles: boolean;
}

/** Who reads a Thread. */
type Audience = Pick<Thread, 'visibility' | 'privateOwnerUserId'>;

/** Whose notebook a maintenance command changes. */
const maintenanceCommands = {
  'knowledge.tell': 'workspace',
  'knowledge.maintain': 'workspace',
  'memory.tell': 'person',
  'memory.maintain': 'person',
  'knowledge.server.tell': 'server',
  'knowledge.server.maintain': 'server',
} as const;
export type MaintenanceCommand = keyof typeof maintenanceCommands;

/**
 * One request to maintain a notebook: that of the Workspace, the Memory of the person who asks, or
 * that of the server.
 *
 * The runs for a person have one private Thread in their personal Workspace, and those for the server
 * have one among its own Threads. The work that asks can be in another Workspace, so what must be
 * known of it comes with the request.
 */
export interface StartKnowledgeMaintenanceInput extends KnowledgeWorkRequest {
  readonly command: MaintenanceCommand;
  /** The work that asks for the maintenance of a notebook that is not of its own Workspace. */
  readonly askingElsewhere?:
    | { readonly id: string; readonly externallyInfluenced: boolean }
    | undefined;
  readonly requestId: string;
  /** Everything that was asked for. A repeat must ask for the same. */
  readonly conditions: Readonly<Record<string, unknown>>;
  /** The revision of the notebook that the request met. Its record tells it to every later repeat. */
  readonly notebookRevision: string;
}

/** The name of the maintenance Thread. It also finds the Thread of an earlier release. */
export const KNOWLEDGE_MAINTENANCE = 'Knowledge maintenance';
export const MEMORY_MAINTENANCE = 'Memory maintenance';
export const SERVER_KNOWLEDGE_MAINTENANCE = 'Server Knowledge maintenance';

/** The Turn of one maintenance request. */
export function maintenanceTurnId({
  owner,
  command,
  actor,
  requestId,
}: Pick<StartKnowledgeMaintenanceInput, 'owner' | 'command' | 'actor' | 'requestId'>): string {
  return deriveEntityId('tu', [command, historyDbKey(owner), actor.id, requestId]);
}

/** The request id of everything that one run stores. A run stores each kind of thing at most once. */
export const maintenanceEffectRequestId = (turnId: string): string =>
  uuidv5(JSON.stringify(['knowledge-maintenance', turnId]));

/** The Audit action that records the notebook which a maintenance request met. */
export const MAINTENANCE_ADMITTED = 'knowledge.maintenance.admit';

/**
 * What admission records when the daily setting started the run.
 * A person's request keeps the notebook's own name. The model later stores the same run as `schedule`.
 */
export const SCHEDULED_MAINTENANCE_SUMMARY = 'Knowledge Manager scheduled maintenance.';

/**
 * The one maintenance Thread of a notebook. The first request opens it.
 *
 * It holds the history of the maintenance, so nothing takes its place: while it is archived, or when
 * more than one fits, a person has to settle that first.
 */
function maintenanceThreadId(
  tx: StorageReadTx,
  owner: ContentOwner,
  { visibility, privateOwnerUserId: userId }: Audience
): string {
  const key = owner.kind === 'workspace' ? owner.workspaceId : 'server';
  const id = deriveEntityId(
    'th',
    userId ? ['memory-maintenance', key, userId] : ['knowledge-maintenance', key]
  );
  const threads = tx.all<{ readonly id: string; readonly status: string }>(
    `SELECT id, status FROM control_threads
     WHERE json_extract(record_json, '$.entryPath') = 'knowledge-manager'
       AND json_extract(record_json, '$.visibility') = ?
       AND json_extract(record_json, '$.privateOwnerUserId') IS ?
       AND (id = ? OR json_extract(record_json, '$.name') = ?)`,
    visibility,
    userId ?? null,
    id,
    userId
      ? MEMORY_MAINTENANCE
      : visibility === 'server'
        ? SERVER_KNOWLEDGE_MAINTENANCE
        : KNOWLEDGE_MAINTENANCE
  );
  const [thread] = threads;
  if (!thread) return id;
  return threads.length === 1 && thread.status === 'active'
    ? thread.id
    : refuse('recovery_required', 'maintenance-thread');
}

const requestOf = z.looseObject({
  contentRoot: z.string().min(1),
  actor: ActorRefSchema,
  delegatedBy: DelegatedBySchema.optional(),
  name: z.string().min(1),
  request: z.string().min(1),
  asking: z.object({ threadId: ThreadIdSchema, turnId: TurnIdSchema.optional() }).nullable(),
  captureCoverage: StoredCaptureCoverageV1Schema,
  ingress: z.literal('remote-mcp').optional(),
});
const inputOf = requestOf.extend({
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  givesFiles: z.boolean(),
});
const maintenanceOf = requestOf.extend({
  command: z.enum(
    Object.keys(maintenanceCommands) as [MaintenanceCommand, ...MaintenanceCommand[]]
  ),
  askingElsewhere: z
    .object({ id: z.string().min(1), externallyInfluenced: z.boolean() })
    .optional(),
  requestId: z.string().min(1),
  conditions: z.record(z.string(), z.unknown()),
  notebookRevision: z.string().min(1),
  trigger: z.enum(['schedule', 'request']).optional(),
});

/** Who may read this work, and whether its question may carry words from outside. */
function inherited(
  tx: StorageReadTx,
  input: KnowledgeWorkRequest
): Audience & { readonly externallyInfluenced: boolean } {
  const { asking, caller, owner } = input;
  if (caller.kind !== 'user') return refuse('invalid_request', 'user');
  const asks = asking && visibleThread(tx, input, asking.threadId).thread;
  const turn = asking?.turnId ? readTurnRow(tx, owner, asking.turnId)?.turn : undefined;
  if (asking?.turnId && turn?.threadId !== asking.threadId) return refuse('not_found', 'turn');
  return {
    // Some members may not read a restricted Thread, so they do not read this work either.
    ...(asks?.visibility === 'workspace' && isOpenToEveryMember(asks, caller)
      ? { visibility: 'workspace' }
      : { visibility: 'private', privateOwnerUserId: caller.userId }),
    // What is not known about the asking Turn counts as influenced.
    externallyInfluenced:
      input.ingress === 'remote-mcp' || (turn !== undefined && turn.externallyInfluenced !== false),
  };
}

/**
 * Who reads the runs for one notebook. A request is refused when it does not come from where the
 * notebook belongs, or when it would carry a private conversation to other readers.
 */
function maintenanceAudience(input: StartKnowledgeMaintenanceInput, asks: Audience): Audience {
  const { asking, caller, command, owner } = input;
  const whose = maintenanceCommands[command];
  if ((owner.kind === 'server') !== (whose === 'server')) return refuse('invalid_request', 'owner');
  // What a private conversation holds stays there, also when its own Agent passes it on.
  if (whose === 'workspace')
    return asking && asks.visibility === 'private'
      ? refuse('shared_conversation_required', 'asking-thread')
      : { visibility: 'workspace' };
  if (asking || caller.kind !== 'user') return refuse('invalid_request', 'asking-elsewhere');
  return whose === 'server'
    ? { visibility: 'server' }
    : { visibility: 'private', privateOwnerUserId: caller.userId };
}

const askingId = ({ asking }: KnowledgeWorkRequest) => asking?.turnId ?? asking?.threadId ?? null;

const startedWork = (turnId: string): LifecycleEffect[] => [
  { object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Running'] },
  { object: 'Item', subjectKey: { id: knowledgeWorkItemId(turnId) }, endsIn: ['Complete'] },
];

/** Starts the Turn of a request. It opens the Thread if there is none yet. */
function begin(
  { tx, now, generation }: StorageWriteContext,
  input: KnowledgeWorkRequest,
  place: {
    readonly threadId: string;
    readonly turnId: string;
    readonly audience: Audience;
    readonly externallyInfluenced: boolean;
    /** The work that asked. */
    readonly causationId: string | null;
    /** The Turn whose message, and so whose files, this work gets. */
    readonly givenBy?: TurnRow | null;
  }
): void {
  const { owner, contentRoot, actor, name, request, captureCoverage } = input;
  const { threadId, turnId, audience, externallyInfluenced, causationId, givenBy } = place;
  const writer = { tx, now, owner, contentRoot, requestId: null, generation };
  const preview = request.slice(0, 120);
  if (!readThreadRow(tx, owner, threadId))
    createThread(writer, {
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
    });
  createTurn(writer, visibleThread(tx, input, threadId), {
    turn: {
      id: turnId,
      owner,
      threadId,
      triggerActor: actor,
      ...(input.delegatedBy === undefined ? {} : { delegatedBy: input.delegatedBy }),
      triggerSource: {
        kind: 'system-input',
        summary: input.trigger === 'schedule' ? SCHEDULED_MAINTENANCE_SUMMARY : `${name}.`,
      },
      agentId: KNOWLEDGE_MANAGER_AGENT_ID,
      agentProfileId: null,
      error: null,
      configVersion: null,
      externallyInfluenced,
      ...(givenBy?.turn.fileInputs ? { fileInputs: givenBy.turn.fileInputs } : {}),
      startedAt: now,
      completedAt: null,
      durationMs: null,
    },
    preview,
    start: false,
    captureCoverage,
    // One Turn keeps the bytes, so the record always names that one.
    ...(givenBy?.turn.fileInputs
      ? {
          fileInputsTurn: givenBy.stored.fileInputsTurn ?? {
            threadId: givenBy.turn.threadId,
            id: givenBy.turn.id,
          },
        }
      : {}),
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
    // It stays known also when this Turn fails at once.
    causationId,
    createdAt: now,
    completedAt: now,
  };
  putItems(writer, turnId, [item]);
  startTurn(writer, turnId);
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
    effects: (_ctx: StorageReadContext, { turnId }: StartKnowledgeWorkInput) => startedWork(turnId),
    answer: {
      requested: (_ctx: StorageReadContext, { turnId }: StartKnowledgeWorkInput) => turnId,
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, { owner, turnId }: StartKnowledgeWorkInput) =>
        readTurnRow(tx, owner, turnId)?.turn ?? refuse('not_found', 'turn'),
    },
    handler: (ctx: StorageWriteContext, input: StartKnowledgeWorkInput) => {
      const { externallyInfluenced, ...audience } = inherited(ctx.tx, input);
      const { asking, givesFiles, owner } = input;
      begin(ctx, input, {
        ...input,
        audience,
        externallyInfluenced,
        causationId: askingId(input),
        givenBy: givesFiles && asking?.turnId ? readTurnRow(ctx.tx, owner, asking.turnId) : null,
      });
    },
  },
  /**
   * Starts one maintenance run in the maintenance Thread. A repeat finds the Turn of its request.
   * While a run is active the Thread is busy, and a request leaves nothing behind.
   */
  maintain: {
    kind: 'write',
    op: 'history.knowledge-work.maintain',
    families: ['workspace', 'core'],
    lifecycleObjects: ['Turn', 'Item'],
    bindSubject: (input: StartKnowledgeMaintenanceInput) => historyDbKey(input.owner),
    authorize: authorizeHistoryCaller,
    validateInput: (payload: unknown): StartKnowledgeMaintenanceInput => ({
      ...parseHistoryRequest(payload),
      ...maintenanceOf.parse(payload),
    }),
    validateOutput: (value: unknown) => value as TurnMetadata,
    effects: (_ctx: StorageReadContext, input: StartKnowledgeMaintenanceInput) =>
      startedWork(maintenanceTurnId(input)),
    answer: {
      requested: (_ctx: StorageReadContext, input: StartKnowledgeMaintenanceInput) =>
        maintenanceTurnId(input),
      key: (turn: TurnMetadata) => turn.id,
      project: (tx: StorageReadTx, input: StartKnowledgeMaintenanceInput) =>
        readTurnRow(tx, input.owner, maintenanceTurnId(input))?.turn ?? refuse('not_found', 'turn'),
    },
    receipt: {
      mode: 'required',
      commandName: 'knowledge.maintenance',
      keyFromInput: (input: StartKnowledgeMaintenanceInput): ReceiptDescriptor => ({
        requestId: input.requestId,
        scope: {
          actorId: input.actor.id,
          command: input.command,
          ...(input.owner.kind === 'workspace' ? { workspaceId: input.owner.workspaceId } : {}),
        },
        semanticInput: input.conditions,
        responseKind: 'turn',
        responseId: maintenanceTurnId(input),
      }),
      authorizeReplay: authorizeHistoryCaller,
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: StartKnowledgeMaintenanceInput,
        expired
      ) => {
        // The Turn shows the request, not each page and Source that it named.
        if (readTurnRow(tx, input.owner, maintenanceTurnId(input)))
          return expired ? 'key-used' : 'unknown';
        // Pre-update Worker calls derived the maintenance Turn ID from the asking Turn's
        // triggerActor instead of the Worker Agent. Match only the exact same Turn of the
        // same Worker with the same requestId so a person's own write or another Worker's
        // write under that requestId is never confused with it.
        if (!expired && input.actor.kind === 'agent' && input.asking?.turnId) {
          const askingTurn = readTurnRow(tx, input.owner, input.asking.turnId)?.turn;
          if (
            askingTurn &&
            askingTurn.threadId === input.asking.threadId &&
            askingTurn.agentId === input.actor.id
          ) {
            const priorTurnId = maintenanceTurnId({ ...input, actor: askingTurn.triggerActor });
            const priorTurn = readTurnRow(tx, input.owner, priorTurnId);
            const priorEntry = priorTurn
              ? readItemEntry(tx, input.owner, knowledgeWorkItemId(priorTurnId))
              : null;
            const priorItem = priorEntry
              ? 'value' in priorEntry.entry
                ? priorEntry.entry.value
                : decodeItemBody(
                    input.owner,
                    readBody(
                      { tx, owner: input.owner, contentRoot: input.contentRoot },
                      priorEntry.entry.file.content
                    ),
                    priorEntry.entry.file
                  )
              : null;
            if (priorItem?.causationId === input.asking.turnId) {
              return 'key-used';
            }
          }
        }
        return onlyReceiptTells(expired);
      },
    },
    handler: (ctx: StorageWriteContext, input: StartKnowledgeMaintenanceInput) => {
      const { externallyInfluenced, ...asks } = inherited(ctx.tx, input);
      const audience = maintenanceAudience(input, asks);
      const { owner } = input;
      const threadId = maintenanceThreadId(ctx.tx, owner, audience);
      const turnId = maintenanceTurnId(input);
      const auditActor: ActorRef =
        input.trigger === 'schedule'
          ? {
              kind: 'system',
              id: 'knowledge-manager',
              responsibleUserId: responsibleUserIdForActor(input.actor),
            }
          : input.actor;
      const auditDelegatedBy =
        input.trigger === 'schedule'
          ? resolveDelegatedBy({ kind: 'direct', actor: auditActor })
          : input.delegatedBy;
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: owner.kind === 'workspace' ? owner.workspaceId : null,
          threadId,
          turnId,
          requestId: maintenanceEffectRequestId(turnId),
          // A scheduled run records the schedule as its starter.
          actor: auditActor,
          ...(auditDelegatedBy === undefined ? {} : { delegatedBy: auditDelegatedBy }),
          action: MAINTENANCE_ADMITTED,
          resource: `knowledge-notebook:${input.notebookRevision}`,
          outcome: 'succeeded',
          summary:
            input.trigger === 'schedule'
              ? SCHEDULED_MAINTENANCE_SUMMARY
              : `${input.name} was requested.`,
          now: new Date(ctx.now),
        })
      );
      begin(ctx, input, {
        threadId,
        turnId,
        audience,
        externallyInfluenced:
          externallyInfluenced || input.askingElsewhere?.externallyInfluenced === true,
        causationId: askingId(input) ?? input.askingElsewhere?.id ?? null,
      });
    },
  },
});
