import type { ThreadParticipant, ThreadTaskInput, TimelineItem } from '@openkit/app-api-schemas';
import { type Item, type Thread, ThreadIdSchema } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { readGoalThreadSummaryInTx } from '../goals/goal-task-state.js';
import { StructuredWorkerDelegationRequestSchema } from '../internal-agents/delegation.js';
import { contentMount } from '../storage/content-body.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
} from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { mayReadThreadRecord, type StorageCaller } from '../storage/storage-caller.js';
import { type ActorNameFacts, actorsOfRun, readActorNames } from './actor-names.js';
import { isReviewBackingArtifact } from './artifact-storage-operations.js';
import { currentArtifactVersion } from './artifact-version-records.js';

import { type GateRecord, gateForDisplay, OPEN_REQUESTS_PER_THREAD } from './gate.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  parseHistoryRequest,
} from './history-operations.js';
import {
  listTurnRowsBefore,
  readActiveTurnRow,
  readThreadRow,
  readTurnRow,
  type TurnMetadata,
} from './history-records.js';
import { mayReadThreadItem } from './reference-audience.js';
import { presentItem } from './thread-timeline-items.js';
import {
  END,
  readItemPlace,
  readPlacedItem,
  type TimelineReader,
  type TimelineShape,
  typesOf,
} from './thread-timeline-windows.js';
import { workerInputId } from './turn-command-operations.js';

/** Most settled requests, Artifacts, and Task inputs that one dashboard shows. */
const LIMITS = {
  settledRequests: 8,
  artifacts: 8,
  planBytes: 4608,
  taskInputs: 8,
} as const;

interface DashboardRequest extends HistoryRequest {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly threadId: string;
  readonly shape: TimelineShape;
  readonly actorNames: ActorNameFacts;
}

/** What History knows about a Thread now. Everything comes from one read transaction. */
export interface StoredDashboard {
  readonly thread: Thread;
  /** Who started the current run, and its Agent. */
  readonly participants: ThreadParticipant[];
  /** The run that is active, or the newest one. */
  readonly run: {
    readonly turn: TurnMetadata;
    readonly active: boolean;
    /** Whether the current Turn is an external Worker Turn (never an internal role). */
    readonly isWorkerTurn: boolean;
    /** The model of a run that Core runs itself. */
    readonly modelId: string | null;
    readonly lastEventAt: string | null;
    readonly step: {
      readonly itemId: string;
      readonly kind: Item['type'];
      readonly title: string | null;
      readonly startedAt: string;
    } | null;
  } | null;
  readonly latestPlan: TimelineItem | null;
  /** Outputs that the Thread named last, newest first. */
  readonly artifacts: readonly { readonly artifactId: string; readonly version: number }[];
  /** Only the runtime can prove that a Worker took these exact instructions. */
  readonly taskInputCandidates: readonly (ThreadTaskInput & {
    readonly turnId: string;
    readonly digest: string;
  })[];
  /** Every open request that this person may answer, and the newest settled ones of the current run. */
  readonly requests: readonly GateRecord[];
  /** The Threads of the Tasks when this Thread is the narrative of a Goal. */
  readonly goal: { readonly open: boolean; readonly taskThreadIds: readonly string[] } | null;
}

function parseRequest(payload: unknown): DashboardRequest {
  const { owner, caller } = parseHistoryRequest(payload);
  const { threadId, shape, actorNames } = payload as DashboardRequest;
  if (owner.kind !== 'workspace') throw new StorageOperationRefusalError('invalid_request');
  return { owner, caller, shape, actorNames, threadId: ThreadIdSchema.parse(threadId) };
}

export const threadDashboardOperations = defineOwnerStorageOperations('History', {
  read: {
    kind: 'read',
    op: 'history.thread.dashboard',
    families: ['workspace'] as const,
    readsCore: true,
    validateInput: parseRequest,
    bindSubject: ({ owner }: DashboardRequest) => `workspace:${owner.workspaceId}`,
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as StoredDashboard,
    handler: readDashboard,
  },
});

function readDashboard(ctx: StorageReadContext, request: DashboardRequest): StoredDashboard {
  const { tx } = ctx;
  const { owner, caller, threadId, shape, actorNames } = request;
  const row = readThreadRow(tx, owner, threadId);
  if (!row || !mayReadThreadRecord(row.thread, caller))
    throw new StorageOperationRefusalError('not_found');
  const history = {
    tx,
    owner,
    contentRoot: ctx.dataRoot ? contentMount(ctx.dataRoot, owner).root : null,
  };
  const place = { workspaceId: owner.workspaceId, threadId };
  const names = readActorNames(ctx, place, caller, actorNames);
  const reader: TimelineReader = {
    ...history,
    threadId,
    shape,
    mayRead: (item) => mayReadThreadItem(history, caller, item),
    canReadThread:
      caller.kind === 'core'
        ? () => true
        : (otherThreadId) => {
            const other = readThreadRow(tx, owner, otherThreadId)?.thread;
            return other !== undefined && mayReadThreadRecord(other, caller);
          },
    mayReadAudit: false,
    itemsOnTheirWay: { itemIds: [], asOf: new Date().toISOString() },
    placedItems: new Map(),
    names,
  };
  const activeRow = readActiveTurnRow(tx, owner, threadId);
  const work = readGoalThreadSummaryInTx(tx, owner.workspaceId, threadId, caller);
  const current = activeRow ?? listTurnRowsBefore(tx, owner, threadId, END, 1)[0];
  if (current) names.add(names.missing(actorsOfRun(current.turn)));
  return {
    thread: row.thread,
    participants: names.participants,
    run: current
      ? {
          turn: current.turn,
          active: activeRow !== null,
          isWorkerTurn:
            Boolean(current.turn.agentId) && current.stored.internalExecution === undefined,
          modelId:
            current.turn.logicalModelId ?? current.stored.internalExecution?.logicalModelId ?? null,
          lastEventAt: readLastEventAt(reader, current.turn.id),
          step: activeRow ? readCurrentStep(reader, current.turn.id) : null,
        }
      : null,
    latestPlan: readLatestPlan(reader),
    artifacts: readNewestOutputs(reader),
    taskInputCandidates: readTaskInputCandidates(reader),
    requests: readRequests(reader, caller, current?.turn.id ?? null),
    goal: work && { open: work.open, taskThreadIds: work.taskThreadIds },
  };
}

/** The newest step that is still open. */
function readCurrentStep(reader: TimelineReader, turnId: string) {
  const open = reader.tx.get<{ readonly id: string }>(
    `SELECT id FROM control_product_entries
     WHERE kind = 'item' AND turn_id = ? AND is_current = 1
       AND json_extract(read_metadata_json, '$.status') = 'in_progress'
       AND json_extract(identity_json, '$.type') IN (SELECT value FROM json_each(?))
     ORDER BY sequence DESC LIMIT 1`,
    turnId,
    JSON.stringify(typesOf(reader, 'step'))
  );
  if (!open) return null;
  const item = readPlacedItem(reader, open.id);
  if (!reader.mayRead(item)) return null;
  const { id: itemId, type: kind, createdAt: startedAt } = item;
  const title =
    item.type === 'command-execution'
      ? item.command
      : item.type === 'tool-call'
        ? item.tool
        : item.type === 'file-change'
          ? item.path
          : null;
  return { itemId, kind, title, startedAt };
}

function readLastEventAt({ tx }: TimelineReader, turnId: string): string | null {
  return (
    tx.get<{ readonly at: string | null }>(
      `SELECT json_extract(json_extract(content_json, '$.reference.body'), '$.timestamp') AS at
       FROM control_product_entries WHERE kind = 'event' AND turn_id = ?
       ORDER BY sequence DESC LIMIT 1`,
      turnId
    )?.at ?? null
  );
}

/** Items of one type in the whole Thread, newest first. */
function newestItems({ tx, threadId }: TimelineReader, type: Item['type'], limit: number) {
  return tx
    .all<{ readonly id: string }>(
      `SELECT e.id AS id FROM control_product_entries e JOIN control_turns t ON t.id = e.turn_id
       WHERE t.thread_id = ? AND e.kind = 'item' AND e.revision = 1
         AND json_extract(e.identity_json, '$.type') = ?
       ORDER BY t.admission_order DESC, e.sequence DESC LIMIT ?`,
      threadId,
      type,
      limit
    )
    .map(({ id }) => id);
}

function readLatestPlan(reader: TimelineReader): TimelineItem | null {
  const [id] = newestItems(reader, 'plan', 1);
  if (!id) return null;
  return presentItem(
    reader,
    readPlacedItem(reader, id),
    LIMITS.planBytes,
    readItemPlace(reader, id)
  );
}

/** The newest authorized Coordinator requests, in presentation order. Never infer a Task from human JSON. */
function readTaskInputCandidates(reader: TimelineReader) {
  const inputs = [];
  for (const id of newestItems(reader, 'user-message', LIMITS.taskInputs).reverse()) {
    const item = readPlacedItem(reader, id);
    if (
      item.type !== 'user-message' ||
      item.threadId !== reader.threadId ||
      item.id !== workerInputId(item.turnId) ||
      item.actor.kind !== 'agent' ||
      !reader.mayRead(item)
    )
      continue;
    const turn = readTurnRow(reader.tx, reader.owner, item.turnId);
    if (turn?.turn.threadId !== reader.threadId || turn.turn.triggerSource?.kind !== 'handoff')
      continue;
    let request: unknown;
    try {
      request = JSON.parse(item.text);
    } catch {
      continue;
    }
    const parsed = StructuredWorkerDelegationRequestSchema.safeParse(request);
    if (!parsed.success) continue;
    inputs.push({
      itemId: item.id,
      turnId: item.turnId,
      digest: `sha256:${sha256Hex(item.text)}`,
      objective: parsed.data.objective,
    });
  }
  return inputs;
}

/** References to a version that is still the current one. The evidence of a Review is no output. */
function readNewestOutputs(reader: TimelineReader) {
  const outputs = new Map<string, number>();
  for (const id of newestItems(reader, 'artifact-reference', LIMITS.artifacts)) {
    const item = readPlacedItem(reader, id);
    if (item.type !== 'artifact-reference' || !reader.mayRead(item)) continue;
    const { artifactId, artifactVersion } = item;
    if (
      currentArtifactVersion(reader.tx, artifactId) === artifactVersion &&
      !isReviewBackingArtifact(reader.tx, artifactId)
    )
      outputs.set(artifactId, artifactVersion);
  }
  return [...outputs].map(([artifactId, version]) => ({ artifactId, version }));
}

/**
 * Every request that waits and that this person may decide, and after them the newest settled ones of
 * the current run. Nobody can grant what they cannot see, so no other limit takes a waiting one away.
 */
function readRequests(
  reader: TimelineReader,
  caller: StorageCaller,
  turnId: string | null
): GateRecord[] {
  if (caller.kind !== 'user') return [];
  const { tx, owner, threadId } = reader;
  const read = (which: string, limit: number, ...values: readonly (string | null)[]) =>
    tx
      .all<StoredGateRow>(
        `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
         WHERE workspace_id = ? AND thread_id = ? AND (responsible_user_id = ? OR ?) AND ${which}
         ORDER BY created_at DESC, request_id LIMIT ?`,
        owner.workspaceId,
        threadId,
        caller.userId,
        caller.isDeploymentAdministrator ? 1 : 0,
        ...values,
        limit
      )
      .map((row) => gateForDisplay(reader, row));
  return [
    ...read(`state = 'pending'`, OPEN_REQUESTS_PER_THREAD),
    ...read(`state <> 'pending' AND raising_turn_id = ?`, LIMITS.settledRequests, turnId),
  ];
}
