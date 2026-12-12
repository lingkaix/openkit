import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, link, open, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import {
  ItemDeltaEventSchema,
  ItemSchema,
  LIFECYCLE_EDGE_CONTRACTS,
  PROTOCOL_VERSION,
  readRetainedV1,
  responsibleUserIdForActor,
  SseEventEnvelopeSchema,
  type Thread,
  UserIdSchema,
  verifyLifecycleGate,
  WorkOwnerSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import type { StorageContent } from '@openkit/storage';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { assertItemDeltaSequence, ItemDeltaProtocolError } from '../lib/item-delta-validation.js';
import type { CommandRequestResponse } from '../lib/store.js';
import {
  createExecutionStepJournalReader,
  settleExecutionJournalStep,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalSettlement } from '../runtime/execution-step-journal.js';
import { advanceGoalForThread } from '../runtime/goal-native.js';
import { PendingRequestCommandError } from '../runtime/pending-request-error.js';
import type {
  ControlPendingCommandInput,
  PreparedControlPendingCommand,
} from '../runtime/pending-requests.js';
import { applyControlPendingCommand } from '../runtime/pending-requests.js';
import {
  contextInfluenceWasCleared,
  contextIsExternallyInfluenced,
  receivedItemInfluences,
} from '../security/context-influence.js';
import { prepareControlPendingCommands } from './control-store-pending.js';
import {
  applyArtifactVersionCommit,
  assertControlProductOwner,
  assertControlProductWriter,
  CONTROL_PRODUCT_LIMITS,
  type ControlProductContentMount,
  type ControlProductEntry,
  ControlProductEntrySchema,
  type ControlProductKind,
  type ControlProductMutation,
  type ControlProductOwner,
  ControlProductPreconditionError,
  decode,
  inlineControlContentBytes,
  readProduct,
  tables,
} from './control-store-product-records.js';
import {
  type ControlItemAppend,
  type ControlPublicationInput,
  ControlPublicationInputSchema,
  type ControlTerminalTransition,
  ControlTerminalTransitionSchema,
  controlProductMetadataJson,
} from './control-store-publication-codecs.js';
import { prepareControlReadMetadata } from './control-store-read-metadata.js';
import type { CoreDb, UserDb, WorkspaceDb } from './db.js';
import { userDbPath } from './fs-layout.js';
import {
  NATIVE_THREAD_LOGIN_FEATURE,
  NativeThreadLoginSchema,
  nextNativeThreadLogin,
} from './native-thread-login.js';
import { StoredServerEventV1Schema } from './retained-server-work-v1.js';
import {
  StoredEventV1Schema,
  StoredTurnSnapshotV1Schema,
  THREAD_REQUIRED_FEATURES,
} from './retained-work-events-v1.js';
import {
  StoredItemPayloadV1Schema,
  StoredItemV1Schema,
  StoredTaskSteerDispositionV1Schema,
} from './retained-work-items-v1.js';
import { StoredTurnV1Schema } from './retained-work-metadata-v1.js';
import { assertServerTurnEventLineage } from './server-turn-event-lineage.js';
import { serverWorkUnavailable } from './server-work-command.js';
import { threadSegmentHistory, threadSegmentUsage } from './thread-segmentation.js';
import type { WorkLifecycleOwner, WorkTurnLifecycleEdgeId } from './work-lifecycle-native.js';
import {
  claimWorkspaceAgentTurn,
  initialWorkspaceAgentScope,
  taskAgentAdmission,
  type WorkspaceAgentAdmission,
} from './workspace-agent-native.js';
import {
  assertImmutableItemAttribution,
  assertTurnEventPayloadLineage,
  preserveDescriptiveRecord,
  writeWorkspaceProductRevision,
} from './workspace-file-records.js';
import { admitWorkspaceTask } from './workspace-task-native.js';

export { assertControlProductWriter } from './control-store-product-records.js';
export type {
  ControlItemAppend,
  ControlPublicationInput,
  ControlTerminalTransition,
} from './control-store-publication-codecs.js';

/** Publishes a skipped service Turn born terminal inside its original admission transaction. */
export function insertSkippedControlTurn(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  record: Record<string, unknown>
): void {
  assertControlProductWriter(sqlite);
  const turn = decode('turn', record, owner);
  if (turn.status !== 'completed' || turn.agentSessionId != null)
    throw new ControlProductPreconditionError();
  sqlite
    .prepare(
      'INSERT INTO control_turns (id,schema_version,revision,record_json,thread_id,agent_session_id,status) VALUES (?,1,1,?,?,NULL,?)'
    )
    .run(turn.id, JSON.stringify(record), turn.threadId, turn.status);
}

/** Projects the Vault owner's proved affinity change onto the current exact Workspace Thread revision. */
export function writeControlThreadLoginProjection(
  db: WorkspaceDb,
  input: {
    threadId: string;
    revision: number;
    expectedReferenceId: string | null;
    referenceId: string | null;
    now: string;
    /** Reference of the verified direct predecessor, when activating a replacement. */
    continuedReferenceId?: string;
  }
): boolean {
  assertControlProductWriter(db.sqlite);
  const owner = { kind: 'workspace' as const, workspaceId: db.workspaceId };
  const raw = db.sqlite
    .prepare('SELECT record_json FROM control_threads WHERE id=? AND revision=?')
    .get(input.threadId, input.revision) as { record_json: string } | undefined;
  if (!raw) return false;
  const record = JSON.parse(raw.record_json);
  const previous =
    record.login === undefined ? undefined : NativeThreadLoginSchema.parse(record.login);
  if ((previous?.referenceId ?? null) !== input.expectedReferenceId) return false;
  if (input.referenceId === input.expectedReferenceId) return true;
  const replacement = {
    ...record,
    login: nextNativeThreadLogin(
      previous,
      input.referenceId,
      input.now,
      input.continuedReferenceId
    ),
    requiredFeatures: [...THREAD_REQUIRED_FEATURES, NATIVE_THREAD_LOGIN_FEATURE],
  };
  decode('thread', replacement, owner);
  return (
    db.sqlite
      .prepare(
        'UPDATE control_threads SET revision=revision+1,record_json=? WHERE id=? AND revision=?'
      )
      .run(JSON.stringify(replacement), input.threadId, input.revision).changes === 1
  );
}

/** Remaps existing private Thread owners once on the authorized private MOVE candidate. */
export function remapControlThreadOwners(
  db: WorkspaceDb,
  pairs: ReadonlyMap<string, string>
): void {
  assertControlProductWriter(db.sqlite);
  const threads = db.sqlite
    .prepare(
      "SELECT id,revision,json_extract(record_json,'$.privateOwnerUserId') AS owner FROM control_threads"
    )
    .all() as { id: string; revision: number; owner: string | null }[];
  const update = db.sqlite.prepare(
    "UPDATE control_threads SET revision=revision+1,record_json=json_set(record_json,'$.privateOwnerUserId',?) WHERE id=? AND revision=? AND json_extract(record_json,'$.privateOwnerUserId')=?"
  );
  for (const thread of threads) {
    const target = thread.owner ? pairs.get(thread.owner) : undefined;
    if (target && update.run(target, thread.id, thread.revision, thread.owner).changes !== 1)
      throw new ControlProductPreconditionError();
  }
}

/** One shared publication stays live until every admitted preparation or queued reference releases it. */
export interface ControlContentPublication {
  readonly result: Promise<{ bytes: Buffer; changedDirectory: boolean }>;
  references: number;
  directorySynchronized: boolean;
}
/** Native-local preparation obligations; shared publications live only until their selected batch or refusal. */
export interface ControlContentPreparation {
  readonly db: ProductEntryDb | undefined;
  readonly directories: Set<string>;
  readonly publications: Map<string, ControlContentPublication>;
  readonly published: Set<string>;
  /**
   * A grouped Pending decision's new canonical names, linked only after its last definite local
   * refusal and before its COMMIT; absent for every ordinary batch.
   */
  readonly deferred?: { readonly temporary: string; readonly path: string }[];
  /** Private body names of one grouped plan resolve only inside its own staging directory. */
  readonly privateRoot?: string;
  /** Item entries an earlier group of the same grouped decision writes before this one decides. */
  readonly planned?: ReadonlyMap<string, PreparedControlEntry>;
  /** Rows an earlier group of the same grouped decision freezes, by delivery Turn. */
  readonly frozen?: ReadonlyMap<string, ReadonlySet<string>>;
}
/** Native prepared bytes never cross an awaited callback or require file I/O inside SQL. */
export interface PreparedControlEntry {
  readonly input: ControlProductEntry;
  readonly id: string;
  readonly identityJson: string;
  readonly readMetadataJson: string;
  /** Original verified instruction resolved in this native preparation, never supplied by the sender. */
  readonly previousItem?: z.infer<typeof StoredItemV1Schema>;
  /** Bounded event dependencies checked against the completed native graph, without retaining payloads or file I/O in SQL. */
  readonly referencedItemIds?: readonly string[];
}

// Prepared values are native-local capabilities, not trusted descriptors supplied over transport.
const preparedPayloads = new WeakMap<PreparedControlEntry, unknown>();
// Exact publication equality also preserves descriptive fields omitted by the known-core decoder.
const preparedOriginals = new WeakMap<PreparedControlEntry, unknown>();

/** Reads only an actual native-prepared payload so dependent SQL owners can validate its exact tuple before writing. */
export function readPreparedControlEntry(entry: PreparedControlEntry): unknown {
  if (isMainThread || !preparedPayloads.has(entry)) throw new ControlProductPreconditionError();
  return preparedPayloads.get(entry);
}
/** Only absent decided fields can be filled after sealing; identity and populated outcomes never change. */
const terminalFillableFields = new Set([
  'error',
  'completedAt',
  'durationMs',
  'agentId',
  'agentProfileId',
  'agentSessionId',
  'triggerSource',
  'configVersion',
]);

/** Preserves immutable identity and keeps terminal admission private to the complete SQL owner. */
function checkReplacement(
  kind: ControlProductKind,
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
  terminalTurnId?: string
): void {
  if (
    kind === 'turn' &&
    after.id !== terminalTurnId &&
    after.status !== 'pending' &&
    after.status !== 'running'
  )
    throw new ControlProductPreconditionError();
  if (!before) return;
  if ((kind === 'turn' || kind === 'agent-session') && contextInfluenceWasCleared(before, after))
    throw new ControlProductPreconditionError();
  if (
    kind === 'turn' &&
    before.id !== terminalTurnId &&
    !['pending', 'running'].includes(String(before.status))
  )
    throw new ControlProductPreconditionError();
  if (
    kind === 'agent-session' &&
    (before.status === 'closed' || before.status === 'failed') &&
    after.status !== before.status
  )
    throw new ControlProductPreconditionError();
  const fixed =
    kind === 'workspace'
      ? ['id', 'createdAt']
      : kind === 'thread'
        ? [
            'id',
            'owner',
            'createdAt',
            'entryPath',
            'visibility',
            'privateOwnerUserId',
            'parentThreadId',
            'threadSource',
          ]
        : kind === 'turn'
          ? ['id', 'owner', 'threadId', 'triggerActor']
          : ['id', 'workspaceId', 'agentId', 'createdAt'];
  if (
    kind === 'thread' &&
    (!isDeepStrictEqual(before.segmentation, after.segmentation) ||
      !isDeepStrictEqual(before.segment, after.segment)) &&
    !(
      before.segmentation === undefined &&
      (before.segment === undefined || before.segment === 0) &&
      after.segment === 0 &&
      after.segmentation !== undefined
    )
  )
    throw new ControlProductPreconditionError();
  if (fixed.some((key) => !isDeepStrictEqual(before[key], after[key])))
    throw new ControlProductPreconditionError();
  if (
    (kind === 'turn' || kind === 'agent-session') &&
    before.threadId !== null &&
    before.threadId !== undefined &&
    before.threadId !== after.threadId
  )
    throw new ControlProductPreconditionError();
  if (
    kind === 'turn' &&
    before.agentSessionId != null &&
    before.agentSessionId !== after.agentSessionId
  )
    throw new ControlProductPreconditionError();
  if (
    kind === 'agent-session' &&
    before.retainedStorage != null &&
    !isDeepStrictEqual(before.retainedStorage, after.retainedStorage)
  )
    throw new ControlProductPreconditionError();
}

/** Supplied only by the admitting Workspace owner, never by a generic product packet. */
type InitialWorkspaceAgentScope = WorkspaceAgentAdmission;
type WorkspaceAgentRequest = {
  readonly kind: 'chat' | 'task';
  readonly turnId: string;
  readonly key: string;
};

/** Applies metadata in foreign-key order inside the worker's existing savepoint, without committing or publishing. */
export function applyControlProducts(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  mutations: readonly ControlProductMutation[],
  entries: readonly PreparedControlEntry[],
  workOwner?: WorkLifecycleOwner,
  initialAgentScope?: InitialWorkspaceAgentScope,
  agentRequest?: WorkspaceAgentRequest
): void {
  applyProducts(
    sqlite,
    owner,
    mutations,
    entries,
    undefined,
    workOwner,
    initialAgentScope,
    agentRequest
  );
}

/** Publishes the native Server Knowledge admission's verified busy skip without an execution. */
export function applyServerBusyKnowledgeSkip(
  sqlite: Database.Database,
  products: readonly ControlProductMutation[],
  turnId: string
): void {
  assertControlProductWriter(sqlite);
  const owner = { kind: 'server' } as const;
  if (readProduct(sqlite, owner, 'turn', turnId)) throw new ControlProductPreconditionError();
  applyProducts(sqlite, owner, products, [], turnId);
}

/** Derives restrictive context changes in the same transaction, using only the existing product writer. */
function withReceivedInfluence(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  mutations: readonly ControlProductMutation[],
  entries: readonly PreparedControlEntry[]
): ControlProductMutation[] {
  const planned = new Map<string, ControlProductMutation>();
  const observed = new Map<string, ControlProductMutation>();
  for (const mutation of mutations) {
    const record = decode(mutation.kind, mutation.record, owner);
    const key = `${mutation.kind}:${record.id}`;
    if (planned.has(key)) throw new ControlProductPreconditionError();
    planned.set(key, mutation);
  }
  const load = (kind: 'turn' | 'agent-session', id: string): ControlProductMutation => {
    const key = `${kind}:${id}`;
    const cached = planned.get(key) ?? observed.get(key);
    if (cached) return cached;
    const head = readProduct(sqlite, owner, kind, id);
    if (!head) throw new ControlProductPreconditionError();
    const mutation = {
      kind,
      expectedRevision: head.revision,
      record: writeRetainedV1(head.record),
    };
    observed.set(key, mutation);
    return mutation;
  };
  const restrict = (kind: 'turn' | 'agent-session', id: string): void => {
    const mutation = load(kind, id);
    // Unknown is already influenced. Do not backfill historical context records.
    if (mutation.record.externallyInfluenced !== false) return;
    planned.set(`${kind}:${id}`, {
      ...mutation,
      record: writeRetainedV1({ ...mutation.record, externallyInfluenced: true }),
    });
  };
  for (const entry of entries) {
    if (entry.input.kind !== 'item') continue;
    // Native owners may resequence a prepared entry by cloning its descriptor. These
    // bounded projections still come from the sealed original; the clone is not a WeakMap key.
    const item = {
      ...JSON.parse(entry.identityJson),
      ...JSON.parse(entry.readMetadataJson),
    };
    const turn = StoredTurnV1Schema.parse(load('turn', item.turnId).record);
    if (receivedItemInfluences(item, turn.triggerActor)) restrict('turn', turn.id);
  }
  // A sessionless Turn is its own context. Bound Turns inherit the actual session,
  // and received influence restricts that same session before the Item ACK.
  for (const mutation of [...planned.values()].filter((value) => value.kind === 'turn')) {
    const turn = StoredTurnV1Schema.parse(mutation.record);
    if (turn.agentSessionId == null) continue;
    const session = load('agent-session', turn.agentSessionId);
    if (contextIsExternallyInfluenced(session.record)) restrict('turn', turn.id);
    if (contextIsExternallyInfluenced(load('turn', turn.id).record))
      restrict('agent-session', turn.agentSessionId);
  }
  return [...planned.values()];
}

/** Both archive forms may change only the original Thread's archive status and clock. */
export function assertArchiveMutation(
  db: WorkspaceDb,
  archive: ControlProductMutation,
  closeoutAt: string
): void {
  assertRetainedMutation(db, archive, { status: 'archived', updatedAt: closeoutAt });
}

/** Ensures an operation replaces only its owned product fields, preserving retained annotations. */
export function assertRetainedMutation(
  db: WorkspaceDb,
  mutation: ControlProductMutation,
  patch: Readonly<Record<string, unknown>>
): void {
  const row = db.sqlite
    .prepare(`SELECT record_json FROM ${tables[mutation.kind]} WHERE id=?`)
    .get(mutation.record.id as string) as { record_json: string } | undefined;
  if (!row) throw new ControlProductPreconditionError();
  const raw: unknown = JSON.parse(row.record_json);
  const original = decode(mutation.kind, raw, { kind: 'workspace', workspaceId: db.workspaceId });
  const expected = preserveDescriptiveRecord(raw, original, {
    ...original,
    ...patch,
  });
  if (!isDeepStrictEqual(mutation.record, expected)) throw new ControlProductPreconditionError();
}

/** Shared SQL mechanics; only the complete terminal owner supplies its exact terminal identity. */
function applyProducts(
  sqlite: Database.Database,
  owner: ControlProductOwner,
  mutations: readonly ControlProductMutation[],
  entries: readonly PreparedControlEntry[],
  terminalTurnId?: string,
  workOwner?: WorkLifecycleOwner,
  initialAgentScope?: InitialWorkspaceAgentScope,
  agentRequest?: WorkspaceAgentRequest
): void {
  assertControlProductWriter(sqlite);
  if (
    initialAgentScope &&
    (owner.kind !== 'workspace' ||
      !mutations.some(
        (mutation) =>
          mutation.kind === 'thread' &&
          mutation.expectedRevision === 0 &&
          mutation.record.id === initialAgentScope.threadId
      ))
  )
    throw new ControlProductPreconditionError();
  // Decide exclusion before incidental Thread CAS writes. Two prepared admissions
  // must still return thread_busy when the first commits during their preparation.
  const admittedThreads = new Set<string>();
  for (const input of mutations) {
    if (input.kind !== 'turn' || input.expectedRevision !== 0) continue;
    const record = decode('turn', input.record, owner);
    // Born-terminal observations (for example a skipped automation) claim no execution.
    if (!['pending', 'running'].includes(String(record.status))) continue;
    if (
      admittedThreads.has(String(record.threadId)) ||
      sqlite
        .prepare(
          `WITH RECURSIVE segments(id) AS (
            SELECT ? UNION SELECT child.id FROM control_threads child JOIN segments
            ON json_extract(child.record_json,'$.parentThreadId')=segments.id
            WHERE json_extract(child.record_json,'$.segment')>0
          ) SELECT 1 FROM control_turns WHERE thread_id IN (SELECT id FROM segments)
            AND id<>? AND status IN ('pending','running') LIMIT 1`
        )
        .get(record.threadId as string, record.id as string)
    )
      throw new PendingRequestCommandError(
        'thread_busy',
        'Thread already has a nonterminal Turn. Wait for it to finish or interrupt it before submitting again.',
        409
      );
    admittedThreads.add(String(record.threadId));
  }
  mutations = withReceivedInfluence(sqlite, owner, mutations, entries);
  if (owner.kind === 'workspace' && !mutations.some((input) => input.kind === 'workspace')) {
    const createdThreads = mutations
      .filter((input) => input.kind === 'thread')
      .map((input) => decode('thread', input.record, owner))
      .filter((record) => !readProduct(sqlite, owner, 'thread', record.id as string));
    if (createdThreads.length > 0) {
      const workspace = readProduct(sqlite, owner, 'workspace', owner.workspaceId);
      if (!workspace) throw new ControlProductPreconditionError();
      // Independent Thread admissions derive their incidental parent touch inside the deciding transaction.
      const updatedAt = createdThreads.reduce(
        (latest, thread) => (String(thread.createdAt) > latest ? String(thread.createdAt) : latest),
        String(workspace.record.updatedAt)
      );
      mutations = [
        {
          kind: 'workspace',
          expectedRevision: workspace.revision,
          record: writeRetainedV1({ ...workspace.record, updatedAt }),
        },
        ...mutations,
      ];
    }
  }
  const terminalBefore = terminalTurnId
    ? readProduct(sqlite, owner, 'turn', terminalTurnId)
    : undefined;
  const terminalWasSealed =
    terminalBefore !== undefined &&
    !['pending', 'running'].includes(String(terminalBefore.record.status));
  let finalizeTurn: (() => void) | undefined;
  const seen = new Set<string>();
  for (const kind of ['workspace', 'thread', 'agent-session', 'turn'] as const) {
    for (const input of mutations.filter((value) => value.kind === kind)) {
      const record = decode(kind, input.record, owner);
      const id = record.id as string;
      const key = `${kind}:${id}`;
      if (seen.has(key)) throw new ControlProductPreconditionError();
      seen.add(key);
      const previous = readProduct(sqlite, owner, kind, id);
      const terminalReplay =
        kind === 'turn' &&
        id === terminalTurnId &&
        previous &&
        !['pending', 'running'].includes(String(previous.record.status));
      if ((previous?.revision ?? 0) !== input.expectedRevision && !terminalReplay)
        throw new ControlProductPreconditionError();
      if (
        kind === 'turn' &&
        (Object.hasOwn(input.record, 'observationCounter') ||
          Object.hasOwn(input.record, 'observationCutoff'))
      )
        throw new ControlProductPreconditionError();
      if (terminalReplay) {
        const candidate = { ...record };
        if (previous.record.requiredFeatures !== undefined)
          candidate.requiredFeatures = previous.record.requiredFeatures;
        // An exact replay can fill missing references without advancing metadata or the Goal marker.
        if (isDeepStrictEqual(previous.record, candidate)) continue;
        if (
          input.expectedRevision !== previous.revision ||
          Object.keys({ ...previous.record, ...candidate }).some(
            (field) =>
              !isDeepStrictEqual(previous.record[field], candidate[field]) &&
              !(terminalFillableFields.has(field) && previous.record[field] == null)
          )
        )
          throw new ControlProductPreconditionError();
      }
      // Once a segment successor is committed, an old addressed Thread cannot admit new execution.
      if (
        kind === 'turn' &&
        !previous &&
        ['pending', 'running'].includes(String(record.status)) &&
        sqlite
          .prepare(
            "SELECT 1 FROM control_threads WHERE json_extract(record_json,'$.parentThreadId')=? AND json_extract(record_json,'$.segment')>0 LIMIT 1"
          )
          .get(record.threadId as string)
      )
        throw new ControlProductPreconditionError();
      if (
        kind === 'thread' &&
        !previous &&
        owner.kind === 'workspace' &&
        record.visibility === 'private' &&
        record.entryPath === 'conversation' &&
        !(typeof record.segment === 'number' && record.segment > 0) &&
        sqlite
          .prepare(
            "SELECT 1 FROM control_threads WHERE json_extract(record_json,'$.visibility')='private' AND json_extract(record_json,'$.entryPath')='conversation' AND json_extract(record_json,'$.privateOwnerUserId')=? LIMIT 1"
          )
          .get(record.privateOwnerUserId as string)
      )
        throw new ControlProductPreconditionError();
      if (
        kind === 'thread' &&
        previous &&
        previous.record.segmentation === undefined &&
        record.segmentation !== undefined &&
        (record.segment !== 0 ||
          previous.record.status !== 'active' ||
          previous.record.entryPath !== 'conversation' ||
          previous.record.threadSource === 'worker' ||
          sqlite
            .prepare(
              "SELECT 1 FROM control_turns WHERE thread_id=? AND status IN ('pending','running') LIMIT 1"
            )
            .get(id))
      )
        throw new ControlProductPreconditionError();
      if (
        kind === 'thread' &&
        !previous &&
        typeof record.segment === 'number' &&
        record.segment > 0
      ) {
        const parent =
          typeof record.parentThreadId === 'string'
            ? readProduct(sqlite, owner, 'thread', record.parentThreadId)
            : undefined;
        if (
          !parent ||
          parent.record.status !== 'active' ||
          !parent.record.segmentation ||
          typeof parent.record.segment !== 'number' ||
          parent.record.entryPath !== 'conversation' ||
          parent.record.threadSource === 'worker' ||
          record.segment !== parent.record.segment + 1 ||
          !isDeepStrictEqual(parent.record.segmentation, record.segmentation) ||
          ['visibility', 'privateOwnerUserId', 'entryPath', 'threadSource'].some(
            (field) => !isDeepStrictEqual(parent.record[field], record[field])
          ) ||
          sqlite
            .prepare(
              "SELECT 1 FROM control_turns WHERE thread_id=? AND status IN ('pending','running') LIMIT 1"
            )
            .get(parent?.record.id as string) ||
          sqlite
            .prepare(
              "SELECT 1 FROM control_threads WHERE json_extract(record_json,'$.parentThreadId')=? AND json_extract(record_json,'$.segment')=? AND id<>? LIMIT 1"
            )
            .get(parent?.record.id as string, record.segment, id)
        )
          throw new ControlProductPreconditionError();
        const cap = parent.record.segmentation as { maxObservationLines: number; maxBytes: number };
        const usage = threadSegmentUsage(sqlite, parent.record.id as string);
        if (usage.lines <= cap.maxObservationLines && usage.bytes <= cap.maxBytes)
          throw new ControlProductPreconditionError();
      }
      if (
        kind === 'thread' &&
        Object.hasOwn(input.record, 'login') &&
        (previous?.record.login === undefined ||
          !isDeepStrictEqual(input.record.login, previous.record.login))
      )
        throw new ControlProductPreconditionError();
      checkReplacement(kind, previous?.record, record, terminalTurnId);
      const retained = previous
        ? (sqlite.prepare(`SELECT record_json FROM ${tables[kind]} WHERE id=?`).get(id) as {
            record_json: string;
          })
        : undefined;
      // Preserve the same descriptive extensions as the retired file owner, inside the deciding native transaction.
      const stored = retained
        ? (JSON.parse(retained.record_json) as Record<string, unknown>)
        : undefined;
      const replacement = preserveDescriptiveRecord(
        stored,
        previous?.record,
        input.record
      ) as Record<string, unknown>;
      if (
        (input.agentAdmission || input.taskAgentScope) &&
        (kind !== 'turn' || previous || owner.kind !== 'workspace')
      )
        throw new ControlProductPreconditionError();
      if (kind === 'turn') {
        if (previous?.record.requiredFeatures !== undefined)
          replacement.requiredFeatures = previous.record.requiredFeatures;
        // Only the admitting History transaction may bind the Turn to an Agent.
        if (stored?.agentScope === undefined) delete replacement.agentScope;
        else replacement.agentScope = stored.agentScope;
        // T1 owns the run occurrence. Product and terminal metadata carry that fact forward.
        if (stored?.runOccurrenceId === undefined) delete replacement.runOccurrenceId;
        else replacement.runOccurrenceId = stored.runOccurrenceId;
      }
      if (kind === 'thread') {
        // Only the History binding owner writes Thread.threadBinding.
        if (stored?.threadBinding === undefined) delete replacement.threadBinding;
        else replacement.threadBinding = stored.threadBinding;
        if (previous?.record.login !== undefined) replacement.login = previous.record.login;
        replacement.requiredFeatures = [
          ...THREAD_REQUIRED_FEATURES,
          ...(previous?.record.login === undefined ? [] : [NATIVE_THREAD_LOGIN_FEATURE]),
        ];
      }
      decode(kind, replacement, owner);
      if (kind === 'workspace') {
        writeWorkspaceProductRevision(sqlite, id, input.expectedRevision, replacement);
        continue;
      }
      const columns: Record<string, string | number | null> = {
        id,
        schema_version: 1,
        revision: input.expectedRevision + 1,
        record_json: JSON.stringify(replacement),
      };
      if (kind === 'thread') {
        columns.workspace_id = owner.kind === 'workspace' ? owner.workspaceId : null;
        columns.status = record.status as string;
        if (initialAgentScope?.threadId === id) {
          if (previous || owner.kind !== 'workspace') throw new ControlProductPreconditionError();
          const { key, fact } = initialWorkspaceAgentScope(
            sqlite,
            owner.workspaceId,
            initialAgentScope,
            'Active'
          );
          columns.agent_scopes_json = JSON.stringify({ [key]: fact });
        }
      }
      if (kind === 'agent-session') {
        columns.workspace_id = record.workspaceId as string;
        columns.thread_id = record.threadId as string | null;
        columns.status = record.status as string;
        if (previous) {
          // r16: resolve frozen Agent transitions (A1-A4) directly from LIFECYCLE_EDGE_CONTRACTS (no local remap or health derivation).
          const toAgentState = (
            rec: Record<string, unknown>
          ): 'Active' | 'Stopping' | 'Stopped' => {
            if (rec.lifecycleState === 'Stopping') return 'Stopping';
            const status = rec.status;
            return status === 'closed' || status === 'failed' || status === 'interrupted'
              ? 'Stopped'
              : 'Active';
          };
          const prevAgent = toAgentState(previous.record);
          const nextAgent = toAgentState(record);
          if (prevAgent !== nextAgent) {
            const agentEdge = LIFECYCLE_EDGE_CONTRACTS.find(
              (edge) => edge.object === 'Agent' && edge.from === prevAgent && edge.to === nextAgent
            );
            if (!agentEdge) throw new ControlProductPreconditionError();
            verifyLifecycleGate({
              ownerModule: 'History',
              object: 'Agent',
              edgeId: agentEdge.id,
              originalKey: id,
              currentState: agentEdge.from,
              nextState: agentEdge.to,
              versionEvidence: {
                kind: 'revision',
                expected: input.expectedRevision,
                actual: previous.revision,
              },
              liveAuthority: true,
            });
          }
        }
      }
      if (kind === 'turn') {
        const threadId = record.threadId as string;
        const status = record.status as string;
        const agentSessionId = (record.agentSessionId as string | null) ?? null;
        columns.thread_id = threadId;
        columns.agent_session_id = agentSessionId;
        if (!previous) {
          columns.status = status;
          if (input.requestedTurnState !== undefined) throw new ControlProductPreconditionError();
          delete replacement.lifecycleState;
          if (owner.kind === 'workspace') {
            const request = agentRequest?.turnId === id ? agentRequest : undefined;
            const requestKey = request?.kind === 'task' ? request.key : undefined;
            let chatAdmission: WorkspaceAgentAdmission | undefined;
            if (
              request?.kind === 'chat' &&
              status === 'pending' &&
              typeof record.agentId === 'string'
            ) {
              const readThread = (threadId: string) => {
                const thread = readProduct(sqlite, owner, 'thread', threadId);
                if (!thread) throw new ControlProductPreconditionError();
                return thread.record as unknown as Thread;
              };
              const [mainThread] = threadSegmentHistory(readThread, readThread(threadId));
              chatAdmission = {
                threadId: mainThread!.id,
                scopeKind: 'chat',
                scopeRef: mainThread!.id,
                originalKey: request.key,
              };
            }
            const admission =
              input.agentAdmission ??
              chatAdmission ??
              (requestKey || input.taskAgentScope
                ? taskAgentAdmission(
                    sqlite,
                    owner.workspaceId,
                    threadId,
                    requestKey,
                    input.taskAgentScope === 'verified-goal' ? true : undefined
                  )
                : undefined) ??
              (status === 'pending' && input.taskAgentScope === 'linked-if-admitted'
                ? taskAgentAdmission(sqlite, owner.workspaceId, threadId, id)
                : undefined);
            if (admission) {
              if (status !== 'pending' && status !== 'running')
                throw new ControlProductPreconditionError();
              const agent = claimWorkspaceAgentTurn(sqlite, owner.workspaceId, admission, id);
              replacement.agentScope = agent;
              if (admission.scopeKind === 'task')
                admitWorkspaceTask(sqlite, owner.workspaceId, admission, agent.scopeKey);
            }
          }
        } else if (input.requestedTurnState !== undefined || status !== previous.record.status) {
          if (!workOwner || (!input.requestedTurnState && id !== terminalTurnId))
            throw new ControlProductPreconditionError();
          const from = workOwner.readTurnFrozenState(String(previous.record.status), stored!);
          const to = input.requestedTurnState ?? workOwner.readTurnFrozenState(status, {});
          const publicStatus = status === 'interrupted' ? 'interrupted' : undefined;
          if (workOwner.toTurnDbStatus(to, publicStatus) !== status)
            throw new ControlProductPreconditionError();
          if (from !== to) {
            const edge = workOwner.selectWorkTurnEdge(from, to);
            if (!edge) throw new ControlProductPreconditionError();
            const transition = {
              threadId,
              turnId: id,
              expectedTurnRevision: input.expectedRevision,
              agentSessionId,
              recordOverride: replacement,
              liveAuthority: true,
              timestamp: String(record.completedAt ?? record.startedAt ?? new Date().toISOString()),
            };
            if (edge.id === 'T1') {
              const thread = readProduct(sqlite, owner, 'thread', threadId);
              if (!thread) throw new ControlProductPreconditionError();
              const binding = (thread.record.threadBinding ?? null) as {
                readonly harnessKind?: string;
                readonly sessionRef?: string | null;
              } | null;
              workOwner.admitTurn(sqlite, {
                ...transition,
                expectedThreadRevision: thread.revision,
                harnessKind: binding?.harnessKind ?? 'default',
                sessionRef: binding?.sessionRef ?? null,
                skipThreadRevisionBump: binding === null,
              });
            } else {
              const applyEdge = () =>
                workOwner.transitionTurn(sqlite, {
                  ...transition,
                  edgeId: edge.id as WorkTurnLifecycleEdgeId,
                  ...(publicStatus ? { publicStatus } : {}),
                });
              if (id === terminalTurnId) finalizeTurn = applyEdge;
              else applyEdge();
            }
            continue;
          }
        }
        if (stored?.lifecycleState === undefined) delete replacement.lifecycleState;
        else replacement.lifecycleState = stored.lifecycleState;
        columns.record_json = JSON.stringify(replacement);
      }
      if (previous) {
        const names = Object.keys(columns).filter((name) => name !== 'id');
        const assignments = names.map((name) => `${name}=?`).join(', ');
        const update =
          kind === 'thread'
            ? `UPDATE control_threads SET ${assignments} WHERE id=? AND revision=?`
            : kind === 'turn'
              ? `UPDATE control_turns SET ${assignments} WHERE id=? AND revision=?`
              : `UPDATE control_agent_sessions SET ${assignments} WHERE id=? AND revision=?`;
        const result = sqlite
          .prepare(update)
          .run(...names.map((name) => columns[name]!), id, input.expectedRevision);
        if (result.changes !== 1) throw new ControlProductPreconditionError();
      } else {
        const names = Object.keys(columns);
        const fields = names.join(', ');
        const values = names.map(() => '?').join(', ');
        const insert =
          kind === 'thread'
            ? `INSERT INTO control_threads (${fields}) VALUES (${values})`
            : kind === 'turn'
              ? `INSERT INTO control_turns (${fields}) VALUES (${values})`
              : `INSERT INTO control_agent_sessions (${fields}) VALUES (${values})`;
        sqlite.prepare(insert).run(...Object.values(columns));
      }
    }
  }
  for (const entry of entries) {
    const input = entry.input;
    const turn = readProduct(sqlite, owner, 'turn', input.turnId);
    if (
      !turn ||
      JSON.parse(entry.identityJson).threadId !== turn.record.threadId ||
      (input.turnId !== terminalTurnId &&
        !['pending', 'running'].includes(String(turn.record.status)))
    )
      throw new ControlProductPreconditionError();
    if (input.turnId === terminalTurnId) {
      const replay = sqlite
        .prepare(
          'SELECT id,revision,content_json,identity_json FROM control_product_entries WHERE kind=? AND turn_id=? AND sequence=?'
        )
        .get(input.kind, input.turnId, input.sequence) as
        | { id: string; revision: number; content_json: string; identity_json: string }
        | undefined;
      if (replay) {
        if (
          replay.id !== entry.id ||
          replay.revision !== input.expectedRevision + 1 ||
          replay.identity_json !== entry.identityJson ||
          !isDeepStrictEqual(JSON.parse(replay.content_json), input.content)
        )
          throw new ControlProductPreconditionError();
        continue;
      }
    }
    if (
      input.turnId === terminalTurnId &&
      terminalWasSealed &&
      sqlite
        .prepare('SELECT 1 FROM control_product_entries WHERE kind=? AND id=?')
        .get(input.kind, entry.id)
    )
      throw new ControlProductPreconditionError();
    appendProductEntry(sqlite, entry, workOwner);
  }
  // I1/I2 must settle before the terminal Turn edge in the same deciding transaction.
  finalizeTurn?.();
  // Validate the completed graph after all metadata replacements, not a stale pre-queue main read.
  for (const input of mutations) {
    const record = decode(input.kind, input.record, owner);
    if (input.kind === 'turn') {
      const thread = readProduct(sqlite, owner, 'thread', record.threadId as string);
      if (
        !thread ||
        (input.expectedRevision === 0 &&
          (record.id !== terminalTurnId || !terminalWasSealed) &&
          thread.record.status !== 'active')
      )
        throw new ControlProductPreconditionError();
      if (record.agentSessionId != null) {
        const session = readProduct(
          sqlite,
          owner,
          'agent-session',
          record.agentSessionId as string
        );
        if (!turnHeadSessionAdmits(session?.record, record, record.id === terminalTurnId))
          throw new ControlProductPreconditionError();
      }
    }
    if (
      input.kind === 'agent-session' &&
      (record.status === 'closed' || record.status === 'failed') &&
      sqlite
        .prepare(
          "SELECT 1 FROM control_turns WHERE agent_session_id=? AND status IN ('pending','running')"
        )
        .get(record.id)
    )
      throw new ControlProductPreconditionError();
  }
  // Cross-kind input order is not authority: all referenced Items must exist in the completed local tuple.
  for (const entry of entries) {
    const ids = entry.referencedItemIds ?? [];
    // A bounded snapshot can name many Items; one set predicate avoids one statement per Item.
    if (
      ids.length > 0 &&
      sqlite
        .prepare(
          "SELECT 1 FROM json_each(?) AS wanted WHERE NOT EXISTS (SELECT 1 FROM control_product_entries WHERE kind='item' AND turn_id=? AND id=wanted.value) LIMIT 1"
        )
        .get(JSON.stringify(ids), entry.input.turnId)
    )
      throw new ControlProductPreconditionError();
  }
}

/** Appends an already-admitted immutable reference with the original identity, revision and sequence CAS. */
export function appendProductEntry(
  sqlite: Database.Database,
  entry: PreparedControlEntry,
  workOwner?: WorkLifecycleOwner
): void {
  assertControlProductWriter(sqlite);
  const input = entry.input;
  if (input.artifactCommit) {
    if (input.kind !== 'item' || input.expectedRevision !== 0)
      throw new ControlProductPreconditionError();
    applyArtifactVersionCommit(
      sqlite,
      input.artifactCommit,
      StoredItemV1Schema.parse(readPreparedControlEntry(entry)),
      input.retainedArtifactImport
    );
  }
  const last = sqlite
    .prepare(
      'SELECT max(sequence) AS sequence FROM control_product_entries WHERE kind=? AND turn_id=?'
    )
    .get(input.kind, input.turnId) as { sequence: number | null };
  const previous = sqlite
    .prepare(
      'SELECT revision,identity_json,read_metadata_json FROM control_product_entries WHERE kind=? AND id=? ORDER BY revision DESC LIMIT 1'
    )
    .get(input.kind, entry.id) as
    | { revision: number; identity_json: string; read_metadata_json: string | null }
    | undefined;
  if (
    input.sequence !== (last.sequence ?? 0) + 1 ||
    input.expectedRevision !== (previous?.revision ?? 0) ||
    (previous && previous.identity_json !== entry.identityJson)
  )
    throw new ControlProductPreconditionError();
  const append = () =>
    sqlite
      .prepare(
        'INSERT INTO control_product_entries (kind,turn_id,sequence,id,revision,schema_version,content_json,identity_json,read_metadata_json) VALUES (?,?,?,?,?,1,?,?,?)'
      )
      .run(
        input.kind,
        input.turnId,
        input.sequence,
        entry.id,
        input.expectedRevision + 1,
        JSON.stringify(input.content),
        entry.identityJson,
        entry.readMetadataJson
      );
  if (input.kind === 'item' && previous) {
    const before: unknown = JSON.parse(previous.read_metadata_json ?? '{}').status;
    const after: unknown = JSON.parse(entry.readMetadataJson).status;
    if (before !== after && (after === 'completed' || after === 'declined' || after === 'failed')) {
      if (!workOwner) throw new ControlProductPreconditionError();
      if (workOwner.isOpenWorkItemStatus(before)) {
        const item = StoredItemV1Schema.parse(readPreparedControlEntry(entry));
        if (item.status !== after) throw new ControlProductPreconditionError();
        workOwner.settleItem(
          sqlite,
          {
            turnId: input.turnId,
            itemId: item.id,
            outcome: item.status,
            contentDigest: input.content.reference.contentDigest,
            timestamp: item.completedAt ?? item.createdAt,
          },
          append
        );
        return;
      }
    }
  }
  append();
}

/** Verifies and synchronizes actual immutable bytes BEFORE SQL; no boolean durability claim is accepted. */
export async function prepareControlEntries(
  owner: ControlProductOwner,
  contentMount: ControlProductContentMount | undefined,
  entries: readonly ControlProductEntry[],
  newDirectories?: ControlContentPreparation,
  db?: ProductEntryDb,
  products: readonly ControlProductMutation[] = []
): Promise<PreparedControlEntry[]> {
  if (db?.scope === 'core') throw serverWorkUnavailable();
  const prepared = await prepareEntries(
    owner,
    contentMount,
    entries,
    undefined,
    undefined,
    newDirectories,
    db,
    products
  );
  // New-write dependency preparation is separate from verification of retained history.
  // In particular, reading a completed instruction must not recursively prepare its prior revision.
  for (const entry of prepared) {
    if (entry.input.kind !== 'item') continue;
    const raw = preparedOriginals.get(entry);
    if (!raw || typeof raw !== 'object' || !('steerDisposition' in raw)) continue;
    StoredTaskSteerDispositionV1Schema.parse(raw.steerDisposition);
    const item = StoredItemV1Schema.parse(readPreparedControlEntry(entry));
    if (item.type !== 'user-message' || !item.steerDisposition || db?.scope !== 'workspace')
      continue;
    const head = readProduct(db.sqlite, owner, 'turn', item.turnId);
    const prior = readControlItemHead(db, item);
    if (
      !head ||
      !prior ||
      prior.turn_id !== item.turnId ||
      prior.revision !== entry.input.expectedRevision
    )
      throw new ControlProductPreconditionError();
    const [previous] = await readControlItemHistory(
      db,
      contentMount,
      StoredTurnV1Schema.parse(head.record),
      [prior],
      false
    );
    if (!previous) throw new ControlProductPreconditionError();
    Object.assign(entry, { previousItem: StoredItemV1Schema.parse(writeRetainedV1(previous)) });
  }
  return prepared;
}

type ProductEntryDb = CoreDb | WorkspaceDb | { scope: 'server-work'; sqlite: Database.Database };

/** Reads exact committed dependencies without repeating their first-publication sync; SQL must still recheck their descriptors. */
export async function prepareRetainedControlEntries(
  db: ProductEntryDb,
  mount: ControlProductContentMount | undefined,
  entries: readonly ControlProductEntry[],
  terminal?: Record<string, unknown>,
  sealedTurn?: Record<string, unknown>
): Promise<PreparedControlEntry[]> {
  if (isMainThread || db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  if (db.scope === 'core') throw serverWorkUnavailable();
  const owner: ControlProductOwner =
    db.scope === 'workspace'
      ? { kind: 'workspace', workspaceId: db.workspaceId }
      : { kind: 'server' };
  const rows = entries.map((entry) => {
    const row = db.sqlite
      .prepare(
        'SELECT id,schema_version,content_json FROM control_product_entries WHERE kind=? AND turn_id=? AND sequence=? AND revision=?'
      )
      .get(entry.kind, entry.turnId, entry.sequence, entry.expectedRevision + 1) as
      | { id: string; schema_version: number; content_json: string }
      | undefined;
    if (
      !row ||
      row.schema_version !== 1 ||
      !isDeepStrictEqual(
        ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
        entry.content
      )
    )
      throw new ControlProductPreconditionError();
    return row;
  });
  const prepared = await prepareEntries(owner, mount, entries, terminal, sealedTurn, null);
  if (prepared.some((entry, index) => entry.id !== rows[index]!.id))
    throw new ControlProductPreconditionError();
  return prepared;
}

/** Verifies one actual inode before either first publication or SQL-proved reuse. */
export async function readControlContentFile(
  file: FileHandle,
  content: StorageContent
): Promise<Buffer> {
  const metadata = await file.stat();
  if (!metadata.isFile() || metadata.size !== content.byteLength)
    throw new ControlProductPreconditionError();
  const bytes = Buffer.alloc(content.byteLength);
  let offset = 0;
  while (offset < bytes.length) {
    const read = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!read.bytesRead) throw new ControlProductPreconditionError();
    offset += read.bytesRead;
  }
  if (
    (await file.stat()).size !== content.byteLength ||
    `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== content.reference.contentDigest
  )
    throw new ControlProductPreconditionError();
  return bytes;
}

/** An existing canonical name is reusable only when this database proves its completed descriptor. */
async function hasCommittedControlContent(
  db: Pick<CoreDb, 'sqlite'> | undefined,
  entry: ControlProductEntry,
  bytes: Buffer
): Promise<boolean> {
  if (!db) return false;
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const id =
    entry.kind === 'item'
      ? readRetainedV1(value, () => StoredItemV1Schema.parse(value)).id
      : `${entry.turnId}:${entry.sequence}`;
  // Close each bounded indexed read before yielding; new canonical names never scan history.
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = db.sqlite
      .prepare(
        'SELECT revision,schema_version,content_json FROM control_product_entries WHERE kind=? AND id=? AND revision<=? ORDER BY revision DESC LIMIT ?'
      )
      .all(entry.kind, id, before, CONTROL_PRODUCT_LIMITS.pageRows) as {
      revision: number;
      schema_version: number;
      content_json: string;
    }[];
    for (const row of rows) {
      if (row.schema_version !== 1) throw new ControlProductPreconditionError();
      if (
        isDeepStrictEqual(
          ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
          entry.content
        )
      )
        return true;
    }
    if (rows.length < CONTROL_PRODUCT_LIMITS.pageRows) return false;
    before = rows.at(-1)!.revision - 1;
    await new Promise<void>((done) => setImmediate(done));
  }
}

/** Consumes only the digest-bound private basename; no Main flag can declare a completed barrier. */
async function preparePrivateControlContent(
  path: string,
  root: string,
  content: StorageContent,
  entry: ControlProductEntry,
  preparation: ControlContentPreparation
): Promise<Buffer> {
  const name = entry.publication!.temporary;
  if (!name.startsWith(`.${content.reference.contentDigest.slice('sha256:'.length)}.`))
    throw new ControlProductPreconditionError();
  const temporary = join(root, name);
  const retained = preparation.db?.sqlite
    .prepare(
      'SELECT schema_version,content_json FROM control_product_entries WHERE kind=? AND turn_id=? AND sequence=? AND revision=?'
    )
    .get(entry.kind, entry.turnId, entry.sequence, entry.expectedRevision + 1) as
    | { schema_version: number; content_json: string }
    | undefined;
  if (
    retained &&
    retained.schema_version === 1 &&
    isDeepStrictEqual(
      ControlProductEntrySchema.shape.content.parse(JSON.parse(retained.content_json)),
      content
    )
  ) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = await readControlContentFile(file, content);
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      return bytes;
    } finally {
      await file.close();
    }
  }
  const staged = await open(temporary, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await readControlContentFile(staged, content);
    let publication = preparation.publications.get(path);
    if (!publication) {
      const result = (async () => {
        let winner: FileHandle | undefined;
        try {
          winner = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (winner) {
          try {
            const bytes = await readControlContentFile(winner, content);
            if (await hasCommittedControlContent(preparation.db, entry, bytes))
              return { bytes, changedDirectory: false };
            await winner.sync();
            return { bytes, changedDirectory: true };
          } finally {
            await winner.close();
          }
        }
        // This owner alone publishes a new inode. Equal in-flight digests join this promise.
        await staged.sync();
        if (preparation.deferred) preparation.deferred.push({ temporary, path });
        else await link(temporary, path);
        return { bytes: await readControlContentFile(staged, content), changedDirectory: true };
      })();
      publication = { result, references: 0, directorySynchronized: false };
      preparation.publications.set(path, publication);
    }
    if (!preparation.published.has(path)) {
      preparation.published.add(path);
      publication.references += 1;
    }
    const result = await publication.result;
    if (result.changedDirectory && !publication.directorySynchronized)
      preparation.directories.add(dirname(path));
    // A deferred name keeps its private body until the grouped decision links it.
    if (!preparation.deferred?.some((deferred) => deferred.temporary === temporary))
      await unlink(temporary);
    return result.bytes;
  } finally {
    await staged.close();
  }
}

/** Verifies scoped bytes; only native SQL-proved dependencies omit sync, and Worker cohorts may defer parent sync until their batch. */
async function synchronizeControlContent(
  owner: ControlProductOwner,
  contentMount: ControlProductContentMount | undefined,
  content: ControlProductEntry['content'],
  newDirectories?: ControlContentPreparation | null,
  entry?: ControlProductEntry
): Promise<Buffer> {
  if (
    isMainThread ||
    !contentMount ||
    content.byteLength > CONTROL_PRODUCT_LIMITS.immutableBodyBytes
  )
    throw new ControlProductPreconditionError();
  const inline = inlineControlContentBytes(owner, content);
  if (inline) {
    if (entry?.publication) throw new ControlProductPreconditionError();
    return inline;
  }
  const reference = content.reference;
  if ('representation' in reference) throw new ControlProductPreconditionError();
  const fileContent = { ...content, reference };
  assertControlProductOwner(owner, reference.locator.ownerScope);
  if (
    reference.range !== null ||
    reference.availability !== 'available' ||
    reference.knowledgeBaseId !== contentMount.knowledgeBaseId ||
    reference.locator.mount !== contentMount.mount
  )
    throw new ControlProductPreconditionError();
  const root = await realpath(contentMount.root);
  const path = resolve(root, reference.locator.path);
  const rel = relative(root, path);
  if (rel.startsWith('..') || isAbsolute(rel) || (await realpath(dirname(path))) !== dirname(path))
    throw new ControlProductPreconditionError();
  if (entry?.publication && newDirectories !== null) {
    if (
      !newDirectories ||
      reference.locator.path !== `sha256/${reference.contentDigest.slice('sha256:'.length)}`
    )
      throw new ControlProductPreconditionError();
    return preparePrivateControlContent(
      path,
      newDirectories.privateRoot ?? root,
      fileContent,
      entry,
      newDirectories
    );
  }
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    bytes = await readControlContentFile(fd, fileContent);
    if (newDirectories !== null) await fd.sync();
  } finally {
    await fd.close();
  }
  if (newDirectories === null) return bytes;
  if (newDirectories) {
    newDirectories.directories.add(dirname(path));
    return bytes;
  }
  const directory = await open(
    dirname(path),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return bytes;
}

/** Holds Server-worker publication directories until their exact bytes are synchronized. */
export function prepareServerProductContent(db: Pick<CoreDb, 'sqlite'>): ControlContentPreparation {
  return {
    db: { scope: 'server-work', sqlite: db.sqlite },
    directories: new Set(),
    publications: new Map(),
    published: new Set(),
  };
}

/** Completes the exact file directory barrier before Server work can stage or publish rows. */
export async function syncServerProductDirectories(
  preparation: ControlContentPreparation
): Promise<void> {
  for (const path of preparation.directories) {
    const directory = await open(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

/** Reads and synchronizes immutable content before SQL; the terminal identity is private to complete preparation. */
async function prepareEntries(
  owner: ControlProductOwner,
  contentMount: ControlProductContentMount | undefined,
  entries: readonly ControlProductEntry[],
  terminal?: Record<string, unknown>,
  sealedTurn?: Record<string, unknown>,
  newDirectories?: ControlContentPreparation | null,
  retainedDb?: ProductEntryDb,
  products: readonly ControlProductMutation[] = []
): Promise<PreparedControlEntry[]> {
  if (isMainThread) throw new ControlProductPreconditionError();
  if (
    entries.reduce((sum, entry) => sum + entry.content.byteLength, 0) >
    CONTROL_PRODUCT_LIMITS.bodyPreparationBytes
  )
    throw new ControlProductPreconditionError();
  const result: PreparedControlEntry[] = [];
  const freshEvents = new Set<PreparedControlEntry>();
  const prepare = async (input: ControlProductEntry): Promise<PreparedControlEntry> => {
    if (
      sealedTurn &&
      retainedDb &&
      retainedDb.sqlite
        .prepare(
          'SELECT 1 FROM control_product_entries WHERE kind=? AND turn_id=? AND sequence=? AND revision=?'
        )
        .get(input.kind, input.turnId, input.sequence, input.expectedRevision + 1)
    )
      return (
        await prepareRetainedControlEntries(retainedDb, contentMount, [input], terminal, sealedTurn)
      )[0]!;
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        await synchronizeControlContent(owner, contentMount, input.content, newDirectories, input)
      )
    );
    if (input.kind === 'item') {
      const item = readRetainedV1(value, () => StoredItemV1Schema.parse(value));
      assertControlProductOwner(owner, item.owner);
      if (item.turnId !== input.turnId) throw new ControlProductPreconditionError();
      const identity = {
        id: item.id,
        type: item.type,
        owner: item.owner,
        threadId: item.threadId,
        turnId: item.turnId,
        ...(item.ingress === undefined ? {} : { ingress: item.ingress }),
        actor: 'actor' in item ? item.actor : null,
        responsibleUserId: 'responsibleUserId' in item ? item.responsibleUserId : null,
        causationId: item.causationId ?? null,
      };
      const prepared = {
        input,
        id: item.id,
        identityJson: JSON.stringify(identity),
        readMetadataJson: prepareControlReadMetadata('item', value),
      };
      preparedPayloads.set(prepared, item);
      preparedOriginals.set(prepared, value);
      return prepared;
    }
    // Fresh agent deltas receive the protocol refusal before strict retained decoding.
    // Historical reads keep their existing decoder and never publish a new diagnostic.
    if (
      newDirectories !== null &&
      value &&
      typeof value === 'object' &&
      'data' in value &&
      value.data &&
      typeof value.data === 'object' &&
      'type' in value.data &&
      value.data.type === 'item-delta' &&
      !ItemDeltaEventSchema.safeParse(value.data).success
    )
      throw new ItemDeltaProtocolError(input.turnId);
    const event = readRetainedV1(value, () =>
      owner.kind === 'server'
        ? StoredServerEventV1Schema.parse(value)
        : StoredEventV1Schema.parse(value)
    );
    if (
      event.turnId !== input.turnId ||
      event.sequence !== input.sequence ||
      event.event !== event.data.type.replaceAll('-', '.') ||
      (owner.kind === 'workspace' &&
        (!('workspaceId' in event) || event.workspaceId !== owner.workspaceId))
    )
      throw new ControlProductPreconditionError();
    if (input.expectedRevision !== 0 || !event.threadId)
      throw new ControlProductPreconditionError();
    const data = event.data;
    const terminalEvent =
      data.type === 'turn-completed' ||
      ('turn' in data && data.turn.status !== 'pending' && data.turn.status !== 'running') ||
      (data.type === 'turn-started' && data.status !== 'pending' && data.status !== 'running');
    if (terminalEvent && !terminalEventMatchesTerminal(data, input.turnId, terminal, sealedTurn))
      throw new ControlProductPreconditionError();
    const referencedItemIds = new Set<string>();
    if ('item' in data) referencedItemIds.add(data.item.id);
    if ('itemId' in data) referencedItemIds.add(data.itemId);
    if ('turn' in data)
      for (const item of data.turn.items) {
        assertControlProductOwner(owner, item.owner);
        if (item.threadId !== event.threadId || item.turnId !== input.turnId)
          throw new ControlProductPreconditionError();
        referencedItemIds.add(item.id);
      }
    // Reuse the existing pure predicates on retained identity fields, not current wire parsers.
    // This envelope projection checks nested lineage only; actual Turn/Item existence is checked in SQL.
    if (owner.kind === 'server') {
      assertServerTurnEventLineage(
        event as Parameters<typeof assertServerTurnEventLineage>[0],
        {
          id: input.turnId,
          threadId: event.threadId,
          owner,
          items: [...referencedItemIds].map((id) => ({ id })),
        } as unknown as Parameters<typeof assertServerTurnEventLineage>[1]
      );
    } else {
      assertTurnEventPayloadLineage(
        event as Parameters<typeof assertTurnEventPayloadLineage>[0],
        owner.workspaceId,
        event.threadId,
        input.turnId,
        referencedItemIds
      );
    }
    const prepared = {
      input,
      id: `${input.turnId}:${event.sequence}`,
      identityJson: JSON.stringify({ threadId: event.threadId, turnId: input.turnId }),
      readMetadataJson: prepareControlReadMetadata('event', value),
      referencedItemIds: [...referencedItemIds],
    };
    if (newDirectories !== null) freshEvents.add(prepared);
    preparedPayloads.set(prepared, event);
    preparedOriginals.set(prepared, value);
    return prepared;
  };
  for (let offset = 0; offset < entries.length; offset += 4) {
    const cohort = await Promise.allSettled(entries.slice(offset, offset + 4).map(prepare));
    const failure = cohort.find((entry) => entry.status === 'rejected');
    if (failure) throw failure.reason;
    for (const entry of cohort) if (entry.status === 'fulfilled') result.push(entry.value);
  }
  if (newDirectories?.db) {
    const preceding: { data: unknown }[] = [];
    for (const entry of result) {
      if (entry.input.kind !== 'event' || !freshEvents.has(entry)) continue;
      const event = readPreparedControlEntry(entry) as {
        turnId: string;
        sequence: number;
        data: unknown;
      };
      try {
        await assertControlItemDelta(
          newDirectories.db,
          contentMount,
          event,
          result,
          preceding,
          terminal ??
            products.find((input) => input.kind === 'turn' && input.record.id === event.turnId)
              ?.record
        );
      } catch (error) {
        if (error instanceof ItemDeltaProtocolError) throw new ItemDeltaProtocolError(event.turnId);
        throw error;
      }
      preceding.push(event);
    }
  }
  return result;
}

/** Reconstructs correlation only from verified retained events and actual Item bytes, never a retained cursor. */
async function assertControlItemDelta(
  db: ProductEntryDb,
  mount: ControlProductContentMount | undefined,
  event: { turnId: string; sequence: number; data: unknown },
  entries: readonly PreparedControlEntry[] = [],
  preceding: readonly { data: unknown }[] = [],
  proposedTurn?: Record<string, unknown>
): Promise<void> {
  const data = event.data;
  if (!data || typeof data !== 'object' || !('type' in data) || data.type !== 'item-delta') return;
  const owner: ControlProductOwner =
    db.scope === 'workspace'
      ? { kind: 'workspace', workspaceId: db.workspaceId }
      : { kind: 'server' };
  const retained = readProduct(db.sqlite, owner, 'turn', event.turnId);
  const turn = retained?.record ?? (proposedTurn && decode('turn', proposedTurn, owner));
  if (!turn || turn.id !== event.turnId) throw new ItemDeltaProtocolError(event.turnId);
  const itemId = 'itemId' in data ? data.itemId : undefined;
  let item = entries.find(
    (entry) =>
      entry.input.kind === 'item' && entry.input.turnId === event.turnId && entry.id === itemId
  );
  if (!item && typeof itemId === 'string') {
    const row = db.sqlite
      .prepare(
        "SELECT turn_id,sequence,revision,content_json FROM control_product_entries WHERE kind='item' AND id=? ORDER BY revision DESC LIMIT 1"
      )
      .get(itemId) as
      | { turn_id: string; sequence: number; revision: number; content_json: string }
      | undefined;
    if (row && row.turn_id === event.turnId)
      [item] = await prepareRetainedControlEntries(db, mount, [
        {
          kind: 'item',
          turnId: row.turn_id,
          sequence: row.sequence,
          expectedRevision: row.revision - 1,
          content: ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
        },
      ]);
  }
  const actualItem = item ? ItemSchema.parse(readPreparedControlEntry(item)) : undefined;
  // Ordinary streamed text needs the actual Item matrix, but no correlation census.
  if (
    !('deltaKind' in data) ||
    !['indexed-text-delta', 'request-resolved'].includes(String(data.deltaKind))
  ) {
    assertItemDeltaSequence(data, actualItem, []);
    return;
  }
  const history: { data: unknown }[] = [];
  let sequence = 0;
  for (;;) {
    const rows = db.sqlite
      .prepare(
        "SELECT sequence,content_json FROM control_product_entries WHERE kind='event' AND turn_id=? AND sequence>? AND sequence<? ORDER BY sequence LIMIT ?"
      )
      .all(event.turnId, sequence, event.sequence, CONTROL_PRODUCT_LIMITS.pageRows) as {
      sequence: number;
      content_json: string;
    }[];
    if (!rows.length) break;
    for (const row of rows) {
      if (row.sequence !== sequence + 1) throw new ControlProductPreconditionError();
      sequence = row.sequence;
      const [entry] = await prepareRetainedControlEntries(
        db,
        mount,
        [
          {
            kind: 'event',
            turnId: event.turnId,
            sequence,
            expectedRevision: 0,
            content: ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
          },
        ],
        turn,
        turn
      );
      if (!entry) throw new ControlProductPreconditionError();
      const recorded = readPreparedControlEntry(entry) as z.infer<typeof SseEventEnvelopeSchema>;
      if (recorded.data.type !== 'item-delta' || recorded.data.itemId !== itemId) continue;
      const delta = recorded.data;
      const identity = {
        type: delta.type,
        itemId: delta.itemId,
        itemType: delta.itemType,
        deltaKind: delta.deltaKind,
      };
      if (delta.deltaKind === 'part-started')
        history.push({ data: { ...identity, partId: delta.partId } });
      if (delta.deltaKind === 'request-started')
        history.push({ data: { ...identity, requestRefId: delta.requestRefId } });
      if (delta.deltaKind === 'request-resolved')
        history.push({
          data: { ...identity, requestRefId: delta.requestRefId, status: delta.status },
        });
    }
  }
  assertItemDeltaSequence(data, actualItem, [...history, ...preceding]);
}

/** Carries an existing Store validation refusal, never a native SQL or filesystem diagnostic. */
export class ControlItemAppendError extends Error {}

/** Shares original Item identity, human attribution and post-terminal rules between native and in-memory Stores. */
export function checkControlItemAppend(
  item: z.infer<typeof ItemSchema>,
  turn: Pick<
    z.infer<typeof StoredTurnV1Schema>,
    'id' | 'status' | 'threadId' | 'triggerActor' | 'owner'
  >,
  previous: z.infer<typeof ItemSchema> | undefined,
  stored: readonly z.infer<typeof ItemSchema>[],
  category?: ControlItemAppend['category']
): boolean {
  if (
    !isDeepStrictEqual(item.owner, turn.owner) ||
    item.threadId !== turn.threadId ||
    item.turnId !== turn.id
  )
    throw new ControlItemAppendError(`Item has invalid turn lineage: ${item.id}`);
  const sealed = !['pending', 'running'].includes(turn.status);
  if (
    item.type === 'user-input-request' &&
    item.responsibleUserId !== responsibleUserIdForActor(turn.triggerActor)
  )
    throw new ControlItemAppendError(`User-input request has invalid responsible user: ${item.id}`);
  if (item.type === 'user-input-response') {
    const request = stored.find(
      (value) =>
        value.type === 'user-input-request' && value.userInputRequestId === item.userInputRequestId
    );
    if (request?.type === 'user-input-request' && request.responsibleUserId !== item.actor.id)
      throw new ControlItemAppendError(
        `User-input response has invalid responsible user: ${item.id}`
      );
  }
  if (sealed && previous && isDeepStrictEqual(previous, item)) return true;
  if (
    sealed &&
    (previous ||
      !(
        category === 'already-decided-publication' ||
        (category === 'display-projection-refresh' && item.type === 'status')
      ))
  )
    throw new ControlItemAppendError(
      previous
        ? `Turn ${item.turnId} is terminal and the publication conflicts with the already-decided record.`
        : `Turn ${item.turnId} is terminal and does not admit this write.`
    );
  if (previous) {
    if (
      !isDeepStrictEqual(previous.owner, item.owner) ||
      previous.threadId !== item.threadId ||
      previous.turnId !== item.turnId ||
      previous.type !== item.type ||
      previous.createdAt !== item.createdAt
    )
      throw new ControlItemAppendError(`Item immutable identity cannot change: ${item.id}`);
    try {
      assertImmutableItemAttribution(previous, item);
    } catch {
      throw new ControlItemAppendError(`Item attribution cannot change: ${item.id}.`);
    }
  }
  return false;
}

/** Verifies the existing Item revision log before a sealed replay can use its history. */
async function readControlItemHistory(
  db: WorkspaceDb,
  mount: ControlProductContentMount | undefined,
  turn: z.infer<typeof StoredTurnV1Schema>,
  rows: {
    id: string;
    turn_id: string;
    sequence: number;
    revision: number;
    schema_version: number;
    content_json: string;
  }[],
  fullHistory: boolean
) {
  const owner: ControlProductOwner = { kind: 'workspace', workspaceId: db.workspaceId };
  const items = new Map<string, z.infer<typeof ItemSchema>>();
  const revisions = new Map<string, number>();
  let previousSequence = 0;
  for (const row of rows) {
    if (row.schema_version !== 1 || (fullHistory && row.sequence !== previousSequence + 1))
      throw new ControlProductPreconditionError();
    previousSequence = row.sequence;
    const [entry] = await prepareRetainedControlEntries(db, mount, [
      {
        kind: 'item',
        turnId: row.turn_id,
        sequence: row.sequence,
        expectedRevision: row.revision - 1,
        content: ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
      },
    ]);
    if (!entry) throw new ControlProductPreconditionError();
    const { schemaVersion: _version, ...raw } = preparedOriginals.get(entry) as Record<
      string,
      unknown
    >;
    if (
      raw.requiredFeatures !== undefined &&
      (!Array.isArray(raw.requiredFeatures) || raw.requiredFeatures.length > 0)
    )
      throw new ControlProductPreconditionError();
    const parsed = StoredItemPayloadV1Schema.parse(raw);
    if (
      parsed.turnId !== turn.id ||
      parsed.threadId !== turn.threadId ||
      parsed.id !== row.id ||
      entry.id !== row.id ||
      (fullHistory && row.revision !== (revisions.get(row.id) ?? 0) + 1) ||
      !isDeepStrictEqual(parsed.owner, owner)
    )
      throw new ControlProductPreconditionError();
    const preceding = items.get(row.id);
    if (preceding && (preceding.type !== parsed.type || preceding.createdAt !== parsed.createdAt))
      throw new ControlProductPreconditionError();
    if (preceding) assertImmutableItemAttribution(preceding, parsed);
    if (
      fullHistory &&
      parsed.type === 'user-input-request' &&
      parsed.responsibleUserId !== responsibleUserIdForActor(turn.triggerActor)
    )
      throw new ControlProductPreconditionError();
    if (fullHistory && parsed.type === 'user-input-response') {
      const request = [...items.values()].find(
        (value) =>
          value.type === 'user-input-request' &&
          value.userInputRequestId === parsed.userInputRequestId
      );
      if (request?.type === 'user-input-request' && request.responsibleUserId !== parsed.actor.id)
        throw new ControlProductPreconditionError();
    }
    items.set(row.id, preserveDescriptiveRecord(raw, parsed, parsed) as z.infer<typeof ItemSchema>);
    revisions.set(row.id, row.revision);
  }
  return [...items.values()];
}

/** Selects the addressed retained head for both Item revision and event dependency validation. */
function readControlItemHead(db: WorkspaceDb, item: { id: string }) {
  return db.sqlite
    .prepare(
      "SELECT id,turn_id,sequence,revision,schema_version,content_json FROM control_product_entries WHERE kind='item' AND id=? ORDER BY revision DESC LIMIT 1"
    )
    .get(item.id) as Parameters<typeof readControlItemHistory>[3][number] | undefined;
}

/** Resolves current native heads and original Item bytes before preparation, without a Main read round trip. */
export async function prepareControlItemAppend(
  db: WorkspaceDb,
  input: ControlItemAppend,
  mount: ControlProductContentMount | undefined
) {
  if (isMainThread || db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  const item = ItemSchema.parse(input.item);
  const owner: ControlProductOwner = { kind: 'workspace', workspaceId: db.workspaceId };
  assertControlProductOwner(owner, item.owner);
  const head = readProduct(db.sqlite, owner, 'turn', item.turnId);
  if (!head) throw new ControlProductPreconditionError();
  const turn = StoredTurnV1Schema.parse(head.record);
  const sealed = !['pending', 'running'].includes(String(head.record.status));
  const prior = readControlItemHead(db, item);
  if (prior && prior.turn_id !== item.turnId)
    throw new ControlItemAppendError(`Item already exists: ${item.id}`);
  const rows =
    item.type === 'user-input-response' || (sealed && prior)
      ? (db.sqlite
          .prepare(
            "SELECT id,turn_id,sequence,revision,schema_version,content_json FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
          )
          .all(item.turnId) as NonNullable<typeof prior>[])
      : prior
        ? [prior]
        : [];
  const stored = await readControlItemHistory(
    db,
    mount,
    turn,
    rows,
    item.type === 'user-input-response' || (sealed && prior !== undefined)
  );
  const previous = stored.find((value) => value.id === item.id);
  if (checkControlItemAppend(item, turn, previous, stored, input.category))
    return {
      item: previous!,
      previous,
      head,
      sequence: 0,
      revision: prior!.revision,
      replay: true,
    };
  const sequence =
    (
      db.sqlite
        .prepare(
          "SELECT max(sequence) AS sequence FROM control_product_entries WHERE kind='item' AND turn_id=?"
        )
        .get(item.turnId) as { sequence: number | null }
    ).sequence ?? 0;
  return {
    item: previous
      ? (preserveDescriptiveRecord(
          previous,
          StoredItemPayloadV1Schema.parse(previous),
          item
        ) as z.infer<typeof ItemSchema>)
      : item,
    previous,
    head,
    sequence: sequence + 1,
    revision: prior?.revision ?? 0,
    replay: false,
  };
}
/** Complete event intent; native preparation owns its sequence and retained dependencies. */
export const ControlEventAppendSchema = z
  .object({
    turnId: z.string().min(1),
    event: SseEventEnvelopeSchema.omit({ protocolVersion: true, sequence: true, timestamp: true }),
    timestamp: SseEventEnvelopeSchema.shape.timestamp,
    category: ControlPublicationInputSchema.shape.category.optional(),
  })
  .strict();
export type ControlEventAppend = z.infer<typeof ControlEventAppendSchema>;
/** Acknowledged event envelope, including its native allocated sequence. */
export type ControlEventAppendResult = z.infer<typeof SseEventEnvelopeSchema>;
type EventTurn = Pick<
  z.infer<typeof StoredTurnV1Schema>,
  'id' | 'owner' | 'threadId' | 'status' | 'error'
>;

/**
 * Returns whether an event payload is the sealed Turn's missing terminal publication.
 *
 * @param turn Sealed Turn.
 * @param event Candidate event input.
 * @returns True when the event publishes that Turn's sealed outcome, not merely names it.
 */
export function eventAgreesWithSealedTurnOutcome(
  turn: EventTurn,
  event: Pick<ControlEventAppend['event'], 'data'>
): boolean {
  const data = event.data as {
    type?: unknown;
    stopReason?: unknown;
    turn?: {
      id?: unknown;
      owner?: unknown;
      threadId?: unknown;
      status?: unknown;
      error?: unknown;
    };
  };
  if (data.type !== 'turn-completed' && data.type !== 'turn-updated') {
    return false;
  }
  const carried = data.turn;
  if (!carried || typeof carried !== 'object') {
    return false;
  }
  const owner = WorkOwnerSchema.safeParse(carried.owner);
  if (
    !owner.success ||
    !isDeepStrictEqual(owner.data, turn.owner) ||
    carried.id !== turn.id ||
    carried.threadId !== turn.threadId ||
    carried.status !== turn.status
  ) {
    return false;
  }
  if (
    carried.error !== undefined &&
    !isDeepStrictEqual(carried.error ?? null, turn.error ?? null)
  ) {
    return false;
  }
  if (data.stopReason !== undefined && !terminalStopReasonMatches(data.stopReason, turn.status)) {
    return false;
  }
  return true;
}

/**
 * Returns whether an event payload names this Turn but disagrees with its decided outcome.
 *
 * @param turn Sealed Turn.
 * @param event Candidate event input.
 * @returns True when the event identifies this Turn and contradicts its sealed status, error, or stopReason.
 */
export function eventConflictsWithSealedTurnOutcome(
  turn: EventTurn,
  event: Pick<ControlEventAppend['event'], 'data'>
): boolean {
  const data = event.data as {
    stopReason?: unknown;
    turn?: { id?: unknown; status?: unknown; error?: unknown };
  };
  const carried = data.turn;
  if (!carried || typeof carried !== 'object' || carried.id !== turn.id) {
    return false;
  }
  if (carried.status !== undefined && carried.status !== turn.status) {
    return true;
  }
  if (
    carried.error !== undefined &&
    !isDeepStrictEqual(carried.error ?? null, turn.error ?? null)
  ) {
    return true;
  }
  if (data.stopReason !== undefined && !terminalStopReasonMatches(data.stopReason, turn.status)) {
    return true;
  }
  return false;
}

/** Resolves event replay, current lineage and sequence from the owning database before SQL. */
export async function prepareControlEventAppend(
  db: WorkspaceDb,
  input: ControlEventAppend,
  mount: ControlProductContentMount | undefined
) {
  if (isMainThread || db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  const owner: ControlProductOwner = { kind: 'workspace', workspaceId: db.workspaceId };
  const head = readProduct(db.sqlite, owner, 'turn', input.turnId);
  if (!head) throw new ControlProductPreconditionError();
  const turn = StoredTurnV1Schema.parse(head.record);
  const sealed = !['pending', 'running'].includes(turn.status);
  const census = db.sqlite
    .prepare(
      "SELECT count(*) AS count,max(sequence) AS sequence FROM control_product_entries WHERE kind='event' AND turn_id=?"
    )
    .get(input.turnId) as { count: number; sequence: number | null };
  if (sealed) {
    const items = await readControlItemHistory(
      db,
      mount,
      turn,
      db.sqlite
        .prepare(
          "SELECT id,turn_id,sequence,revision,schema_version,content_json FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
        )
        .all(input.turnId) as Parameters<typeof readControlItemHistory>[3],
      true
    );
    const itemIds = new Set(items.map((item) => item.id));
    let replay: z.infer<typeof SseEventEnvelopeSchema> | undefined;
    let sequence = 0;
    while (sequence < (census.sequence ?? 0)) {
      const rows = db.sqlite
        .prepare(
          "SELECT sequence,revision,schema_version,content_json FROM control_product_entries WHERE kind='event' AND turn_id=? AND sequence>? ORDER BY sequence LIMIT ?"
        )
        .all(input.turnId, sequence, CONTROL_PRODUCT_LIMITS.pageRows) as {
        sequence: number;
        revision: number;
        schema_version: number;
        content_json: string;
      }[];
      if (!rows.length) throw new ControlProductPreconditionError();
      for (const row of rows) {
        if (row.sequence !== sequence + 1 || row.revision !== 1 || row.schema_version !== 1)
          throw new ControlProductPreconditionError();
        sequence = row.sequence;
        const [entry] = await prepareRetainedControlEntries(
          db,
          mount,
          [
            {
              kind: 'event',
              turnId: input.turnId,
              sequence,
              expectedRevision: 0,
              content: ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
            },
          ],
          turn,
          turn
        );
        if (!entry) throw new ControlProductPreconditionError();
        const { schemaVersion: _version, ...raw } = preparedOriginals.get(entry) as Record<
          string,
          unknown
        >;
        const recorded = StoredEventV1Schema.parse({ schemaVersion: 1, ...raw });
        if (recorded.threadId !== turn.threadId) throw new ControlProductPreconditionError();
        const { schemaVersion: _recordVersion, ...event } = recorded;
        assertTurnEventPayloadLineage(event, db.workspaceId, turn.threadId, turn.id, itemIds);
        if (
          event.event === input.event.event &&
          event.workspaceId === input.event.workspaceId &&
          event.threadId === input.event.threadId &&
          event.turnId === input.event.turnId &&
          event.requestId === input.event.requestId &&
          isDeepStrictEqual(event.data, input.event.data)
        )
          replay = preserveDescriptiveRecord(raw, event, event) as z.infer<
            typeof SseEventEnvelopeSchema
          >;
      }
    }
    if (census.count !== sequence) throw new ControlProductPreconditionError();
    if (replay) return { event: replay, head, replay: true };
    if (eventConflictsWithSealedTurnOutcome(turn, input.event))
      throw new ControlItemAppendError(
        `Turn ${turn.id} is terminal and the publication conflicts with the already-decided record.`
      );
    if (
      input.category !== 'already-decided-publication' &&
      !eventAgreesWithSealedTurnOutcome(turn, input.event)
    )
      throw new ControlItemAppendError(
        `Turn ${turn.id} is terminal and does not admit this write.`
      );
  }
  const event = SseEventEnvelopeSchema.parse({
    ...input.event,
    protocolVersion: PROTOCOL_VERSION,
    sequence: (census.sequence ?? 0) + 1,
    timestamp: input.timestamp,
  });
  if (
    event.workspaceId !== db.workspaceId ||
    event.threadId !== turn.threadId ||
    event.turnId !== turn.id
  )
    throw new ControlItemAppendError(
      `Turn event ${event.event} has invalid lineage for ${input.turnId}.`
    );
  const addressedItem =
    'item' in event.data
      ? event.data.item
      : 'itemId' in event.data
        ? { id: event.data.itemId }
        : undefined;
  if (!sealed && addressedItem) {
    const prior = readControlItemHead(db, addressedItem);
    // Contract Evolution: an ID witness cannot replace validation of required retained semantics.
    if (prior) await readControlItemHistory(db, mount, turn, [prior], false);
  }
  const ids = db.sqlite
    .prepare("SELECT DISTINCT id FROM control_product_entries WHERE kind='item' AND turn_id=?")
    .all(input.turnId) as { id: string }[];
  assertTurnEventPayloadLineage(
    event,
    db.workspaceId,
    turn.threadId,
    turn.id,
    new Set(ids.map((row) => row.id))
  );
  return { event, head, replay: false };
}
/** Native-local proof; immutable preparation cannot be supplied over the wire. */
export interface PreparedControlPublication {
  readonly turnId: string;
}
const publicationPreparations = new WeakMap<
  PreparedControlPublication,
  {
    sqlite: Database.Database;
    input: ControlPublicationInput;
    owner: ControlProductOwner;
    entries: PreparedControlEntry[];
    dependencies: { entry: PreparedControlEntry; revision: number; contentJson: string }[];
    eventCensus: { count: number; sequence: number | null };
    hasCompletion: boolean;
  }
>();

/** Verifies entry bytes and retained Item dependencies before the deciding savepoint. */
export async function prepareControlPublication(
  db: CoreDb | WorkspaceDb,
  value: ControlPublicationInput,
  mount: ControlProductContentMount | undefined,
  newDirectories?: ControlContentPreparation
): Promise<PreparedControlPublication> {
  if (isMainThread || db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  const input = ControlPublicationInputSchema.parse(value);
  const owner: ControlProductOwner =
    db.scope === 'core' ? { kind: 'server' } : { kind: 'workspace', workspaceId: db.workspaceId };
  terminalOwner(db, owner);
  const turn = readProduct(db.sqlite, owner, 'turn', input.turnId);
  if (
    !turn ||
    turn.revision !== input.expectedRevision ||
    ['pending', 'running'].includes(String(turn.record.status))
  )
    throw new ControlProductPreconditionError();
  const entries = await prepareEntries(
    owner,
    mount,
    input.entries,
    turn.record,
    turn.record,
    newDirectories,
    db
  );
  if (entries.some((entry) => entry.input.turnId !== input.turnId))
    throw new ControlProductPreconditionError();
  const ids = new Set(
    entries.filter((entry) => entry.input.kind === 'item').map((entry) => entry.id)
  );
  for (const entry of entries) for (const id of entry.referencedItemIds ?? []) ids.add(id);
  const hasSnapshot = entries.some(
    (entry) =>
      entry.input.kind === 'event' &&
      'turn' in (preparedPayloads.get(entry) as { data: Record<string, unknown> }).data
  );
  if (hasSnapshot) {
    const rows = db.sqlite
      .prepare("SELECT DISTINCT id FROM control_product_entries WHERE kind='item' AND turn_id=?")
      .all(input.turnId) as { id: string }[];
    for (const row of rows) ids.add(row.id);
  }
  const dependencies: { entry: PreparedControlEntry; revision: number; contentJson: string }[] = [];
  for (const id of ids) {
    const row = db.sqlite
      .prepare(
        "SELECT turn_id,sequence,revision,schema_version,content_json FROM control_product_entries WHERE kind='item' AND id=? ORDER BY revision DESC LIMIT 1"
      )
      .get(id) as
      | {
          turn_id: string;
          sequence: number;
          revision: number;
          schema_version: number;
          content_json: string;
        }
      | undefined;
    if (!row) continue;
    if (row.turn_id !== input.turnId || row.schema_version !== 1 || row.revision < 1)
      throw new ControlProductPreconditionError();
    const [entry] = await prepareRetainedControlEntries(
      db,
      mount,
      [
        {
          kind: 'item',
          turnId: row.turn_id,
          sequence: row.sequence,
          expectedRevision: row.revision - 1,
          content: ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
        },
      ],
      turn.record,
      turn.record
    );
    if (!entry || entry.id !== id) throw new ControlProductPreconditionError();
    dependencies.push({ entry, revision: row.revision, contentJson: row.content_json });
  }
  const eventCensus = db.sqlite
    .prepare(
      "SELECT count(*) AS count,max(sequence) AS sequence FROM control_product_entries WHERE kind='event' AND turn_id=?"
    )
    .get(input.turnId) as { count: number; sequence: number | null };
  let hasCompletion = false;
  if (
    entries.some(
      (entry) =>
        entry.input.kind === 'event' &&
        (preparedPayloads.get(entry) as { data: { type: string } }).data.type === 'turn-completed'
    )
  ) {
    // End each bounded read before I/O; SQL rechecks this finite immutable sequence census.
    let sequence = 0;
    while (!hasCompletion && sequence < (eventCensus.sequence ?? 0)) {
      const rows = db.sqlite
        .prepare(
          "SELECT sequence,schema_version,content_json FROM control_product_entries WHERE kind='event' AND turn_id=? AND sequence>? AND sequence<=? ORDER BY sequence LIMIT ?"
        )
        .all(input.turnId, sequence, eventCensus.sequence, CONTROL_PRODUCT_LIMITS.entries) as {
        sequence: number;
        schema_version: number;
        content_json: string;
      }[];
      if (!rows.length) break;
      for (const row of rows) {
        sequence = row.sequence;
        if (row.schema_version !== 1) throw new ControlProductPreconditionError();
        // This bounded completed SQL read proves the descriptor's earlier durable publication.
        const bytes = await synchronizeControlContent(
          owner,
          mount,
          ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
          null
        );
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const event = readRetainedV1(value, () =>
          owner.kind === 'server'
            ? StoredServerEventV1Schema.parse(value)
            : StoredEventV1Schema.parse(value)
        );
        if (event.data.type === 'turn-completed') {
          hasCompletion = true;
          break;
        }
      }
    }
  }
  const token = Object.freeze({ turnId: input.turnId });
  publicationPreparations.set(token, {
    sqlite: db.sqlite,
    input: structuredClone(input),
    owner,
    entries,
    dependencies,
    eventCensus,
    hasCompletion,
  });
  return token;
}

/** Removes only the retained envelope marker when comparing a public Item projection. */
function publicationItemPayload(entry: PreparedControlEntry): Record<string, unknown> {
  const original = preparedOriginals.get(entry) as Record<string, unknown> | undefined;
  if (!original) throw new ControlProductPreconditionError();
  const { schemaVersion: _schemaVersion, ...payload } = original;
  return payload;
}

/** Applies only admitted references against the actual sealed Turn, without reopening or changing its decided tuple. */
export function applyControlPublication(
  db: CoreDb | WorkspaceDb,
  value: ControlPublicationInput,
  prepared: PreparedControlPublication,
  workOwner?: WorkLifecycleOwner
): void {
  assertControlProductWriter(db.sqlite);
  const input = ControlPublicationInputSchema.parse(value);
  const proof = publicationPreparations.get(prepared);
  if (!proof || proof.sqlite !== db.sqlite || !isDeepStrictEqual(proof.input, input))
    throw new ControlProductPreconditionError();
  terminalOwner(db, proof.owner);
  const turn = readProduct(db.sqlite, proof.owner, 'turn', input.turnId);
  if (
    !turn ||
    turn.revision !== input.expectedRevision ||
    ['pending', 'running'].includes(String(turn.record.status))
  )
    throw new ControlProductPreconditionError();
  const census = db.sqlite
    .prepare(
      "SELECT count(*) AS count,max(sequence) AS sequence FROM control_product_entries WHERE kind='event' AND turn_id=?"
    )
    .get(input.turnId);
  if (!isDeepStrictEqual(census, proof.eventCensus)) throw new ControlProductPreconditionError();
  const items = new Map<string, PreparedControlEntry>();
  for (const dependency of proof.dependencies) {
    const row = db.sqlite
      .prepare(
        "SELECT revision,content_json FROM control_product_entries WHERE kind='item' AND id=? ORDER BY revision DESC LIMIT 1"
      )
      .get(dependency.entry.id) as { revision: number; content_json: string } | undefined;
    if (!row || row.revision !== dependency.revision || row.content_json !== dependency.contentJson)
      throw new ControlProductPreconditionError();
    items.set(dependency.entry.id, dependency.entry);
  }
  const writes: PreparedControlEntry[] = [];
  const seen = new Set<string>();
  for (const entry of proof.entries) {
    if (entry.input.kind !== 'item') continue;
    if (JSON.parse(entry.identityJson).threadId !== turn.record.threadId)
      throw new ControlProductPreconditionError();
    if (seen.has(entry.id)) throw new ControlProductPreconditionError();
    seen.add(entry.id);
    const before = items.get(entry.id);
    const next = publicationItemPayload(entry);
    if (input.category === 'display-projection-refresh' && next.type !== 'status')
      throw new ControlProductPreconditionError();
    if (before) {
      const exactReplay =
        entry.input.sequence === before.input.sequence &&
        entry.input.expectedRevision === before.input.expectedRevision &&
        isDeepStrictEqual(entry.input.content, before.input.content);
      if (input.category === 'already-decided-publication') {
        if (!exactReplay || !isDeepStrictEqual(publicationItemPayload(before), next))
          throw new ControlProductPreconditionError();
        continue;
      }
      const previous = publicationItemPayload(before);
      if (
        previous.type !== 'status' ||
        Object.keys({ ...previous, ...next }).some(
          (field) =>
            !['level', 'title', 'summary'].includes(field) &&
            !isDeepStrictEqual(previous[field], next[field])
        )
      )
        throw new ControlProductPreconditionError();
      if (exactReplay) continue;
      if (entry.input.expectedRevision !== before.input.expectedRevision + 1)
        throw new ControlProductPreconditionError();
      if (isDeepStrictEqual(previous, next)) continue;
    } else if (entry.input.expectedRevision !== 0) throw new ControlProductPreconditionError();
    items.set(entry.id, entry);
    writes.push(entry);
  }
  const existingIds = (
    db.sqlite
      .prepare(
        "SELECT id,min(sequence) AS sequence FROM control_product_entries WHERE kind='item' AND turn_id=? GROUP BY id ORDER BY sequence"
      )
      .all(input.turnId) as { id: string; sequence: number }[]
  ).map((row) => row.id);
  const orderedIds = [
    ...existingIds,
    ...writes
      .filter((entry) => !existingIds.includes(entry.id))
      .sort((a, b) => a.input.sequence - b.input.sequence)
      .map((entry) => entry.id),
  ];
  let newCompletion = false;
  const sessionProjections = new Map<string, ReturnType<typeof readProduct>>();
  for (const entry of proof.entries) {
    if (entry.input.kind !== 'event') continue;
    if (input.category !== 'already-decided-publication')
      throw new ControlProductPreconditionError();
    const recorded = db.sqlite
      .prepare(
        "SELECT id,revision,content_json,identity_json FROM control_product_entries WHERE kind='event' AND turn_id=? AND sequence=?"
      )
      .get(input.turnId, entry.input.sequence) as
      | { id: string; revision: number; content_json: string; identity_json: string }
      | undefined;
    if (recorded) {
      if (
        recorded.id !== entry.id ||
        recorded.revision !== entry.input.expectedRevision + 1 ||
        recorded.identity_json !== entry.identityJson ||
        !isDeepStrictEqual(JSON.parse(recorded.content_json), entry.input.content)
      )
        throw new ControlProductPreconditionError();
      continue;
    }
    const event = preparedOriginals.get(entry) as { data: Record<string, unknown> };
    const data = event.data;
    if (
      (data.type === 'item-created' || data.type === 'item-completed') &&
      data.item &&
      typeof data.item === 'object'
    ) {
      const item = data.item as Record<string, unknown>;
      const actual = items.get(String(item.id));
      if (
        !actual ||
        !isDeepStrictEqual(item, publicationItemPayload(actual)) ||
        (data.type === 'item-completed' && data.itemId !== item.id)
      )
        throw new ControlProductPreconditionError();
    } else if (
      (data.type === 'turn-completed' || data.type === 'turn-updated') &&
      data.turn &&
      typeof data.turn === 'object'
    ) {
      const snapshot = data.turn as Record<string, unknown> & { items: Record<string, unknown>[] };
      if (
        !isDeepStrictEqual(
          StoredTurnSnapshotV1Schema.parse({ ...snapshot, items: [] }),
          StoredTurnSnapshotV1Schema.parse({ ...turn.record, items: [] })
        ) ||
        !isDeepStrictEqual(
          snapshot.items.map((item) => item.id),
          orderedIds
        ) ||
        snapshot.items.some(
          (item) =>
            !items.has(String(item.id)) ||
            !isDeepStrictEqual(item, publicationItemPayload(items.get(String(item.id))!))
        )
      )
        throw new ControlProductPreconditionError();
      if (data.type === 'turn-completed') {
        if (proof.hasCompletion || newCompletion) throw new ControlProductPreconditionError();
        newCompletion = true;
      }
    } else if (
      data.type === 'agent-session-updated' &&
      data.agentSession &&
      typeof data.agentSession === 'object'
    ) {
      const snapshot = data.agentSession as Record<string, unknown>;
      const session = readProduct(db.sqlite, proof.owner, 'agent-session', String(snapshot.id));
      if (
        proof.owner.kind !== 'workspace' ||
        !session ||
        session.record.workspaceId !== proof.owner.workspaceId ||
        session.record.threadId !== turn.record.threadId ||
        !isDeepStrictEqual(
          StoredEventV1Schema.parse({
            ...(preparedPayloads.get(entry) as object),
            data: { ...data, agentSession: session.record },
          }).data,
          data
        )
      )
        throw new ControlProductPreconditionError();
      sessionProjections.set(String(snapshot.id), session);
    } else throw new ControlProductPreconditionError();
    writes.push(entry);
  }
  if (input.category !== 'display-projection-refresh')
    applyProducts(db.sqlite, proof.owner, [], writes, input.turnId, workOwner);
  else for (const entry of writes) appendProductEntry(db.sqlite, entry, workOwner);
  // Session notifications publish the actual same-Thread native projection and cannot move it through a trigger.
  for (const [id, session] of sessionProjections)
    if (!isDeepStrictEqual(readProduct(db.sqlite, proof.owner, 'agent-session', id), session))
      throw new ControlProductPreconditionError();
  // The decided tuple must still name the verified bytes after every local SQL effect.
  const written = new Set(
    writes.filter((entry) => entry.input.kind === 'item').map((entry) => entry.id)
  );
  for (const entry of [
    ...proof.dependencies
      .filter((dependency) => !written.has(dependency.entry.id))
      .map((dependency) => dependency.entry),
    ...writes,
  ]) {
    const row = db.sqlite
      .prepare(
        'SELECT revision,content_json FROM control_product_entries WHERE kind=? AND id=? ORDER BY revision DESC LIMIT 1'
      )
      .get(entry.input.kind, entry.id) as { revision: number; content_json: string } | undefined;
    if (
      !row ||
      row.revision !== entry.input.expectedRevision + 1 ||
      !isDeepStrictEqual(JSON.parse(row.content_json), entry.input.content)
    )
      throw new ControlProductPreconditionError();
  }
}

/** Native-local preparation token. It cannot be serialized or substituted with a transport descriptor. */
export interface PreparedControlTerminal {
  readonly turnId: string;
}
/** Bounded materialized facts; the caller must not publish them until its outer FULL COMMIT succeeds. */
export interface ControlTerminalResult {
  readonly turnId: string;
  readonly revision: number;
  readonly replayed: boolean;
  readonly reap: { readonly id: string; readonly sequence: number } | null;
  readonly response: CommandRequestResponse | null;
  readonly execution: {
    readonly executionId: string;
    readonly revision: number;
    readonly phase: 'closing' | 'closed';
  } | null;
}

// Load the existing domain owners during preparation to avoid their Store/admission import cycle.
// No import or asynchronous work occurs in the deciding body.
let terminalOwners:
  | {
      store: typeof import('./command-request-records.js');
      requests: typeof import('./command-request-records.js');
      audit: typeof import('../audit-events.js');
      task: typeof import('../runtime/task-terminal-fact.js');
      evidence: typeof import('../runtime/runtime-evidence.js');
      observations: typeof import('./work-observations.js');
    }
  | undefined;

/**
 * Loads the terminal writer's domain owners once, outside every SQL transaction. A Boot proof reads
 * through these same owners, so it runs the writer's own checks across their Store import cycle.
 *
 * @returns The owners that `applyControlTerminal` calls in its deciding body.
 */
export async function loadControlTerminalOwners(): Promise<NonNullable<typeof terminalOwners>> {
  if (!terminalOwners) {
    const [store, requests, audit, task, evidence, observations] = await Promise.all([
      import('./command-request-records.js'),
      import('./command-request-records.js'),
      import('../audit-events.js'),
      import('../runtime/task-terminal-fact.js'),
      import('../runtime/runtime-evidence.js'),
      import('./work-observations.js'),
    ]);
    terminalOwners = { store, requests, audit, task, evidence, observations };
  }
  return terminalOwners;
}

/** The verified entries one prepared terminal writes; a later group of a grouped decision reads them. */
export function preparedControlTerminalEntries(
  prepared: PreparedControlTerminal
): readonly PreparedControlEntry[] {
  const preparation = terminalPreparations.get(prepared);
  if (!preparation) throw new ControlProductPreconditionError();
  return preparation.entries;
}

/** The verified entries one prepared publication writes; a later group of a grouped decision reads them. */
export function preparedControlPublicationEntries(
  prepared: PreparedControlPublication
): readonly PreparedControlEntry[] {
  const preparation = publicationPreparations.get(prepared);
  if (!preparation) throw new ControlProductPreconditionError();
  return preparation.entries;
}

const terminalPreparations = new WeakMap<
  PreparedControlTerminal,
  {
    sqlite: Database.Database;
    input: ControlTerminalTransition;
    entries: PreparedControlEntry[];
    pending: PreparedControlPendingCommand | undefined;
    dependencies: { entry: PreparedControlEntry; contentJson: string; revision: number }[];
    evidenceBundles: { id: string; rowJson: string }[];
    executionSnapshot: { rootJson: string; terminalJson: string; cleanupJson: string } | null;
  }
>();

/** A sealed snapshot remains immutable when an absent field is later filled in canonical metadata. */
function terminalSnapshotFieldMatches(
  field: string,
  actual: unknown,
  expected: unknown,
  sealedTurn: Record<string, unknown> | undefined
): boolean {
  return (
    isDeepStrictEqual(actual, expected) ||
    (sealedTurn !== undefined && terminalFillableFields.has(field) && actual == null)
  );
}

/**
 * The Session rule of a Turn head mutation: a Turn that names an AgentSession needs that Session
 * in the Turn's own Thread, and open unless this mutation seals the Turn's terminal.
 *
 * @param session Retained AgentSession record the Turn names, if any.
 * @param turn Turn head record being written.
 * @param sealing Whether this mutation seals that Turn's terminal.
 */
export function turnHeadSessionAdmits(
  session: { readonly threadId?: unknown; readonly status?: unknown } | undefined,
  turn: { readonly threadId?: unknown },
  sealing: boolean
): boolean {
  return (
    session !== undefined &&
    session.threadId === turn.threadId &&
    (sealing || (session.status !== 'closed' && session.status !== 'failed'))
  );
}

/**
 * The terminal tuple's snapshot proof: its completion snapshot names exactly the terminal record.
 * A sealed record may still fill only its fillable fields that the snapshot leaves empty.
 *
 * @param snapshot Turn carried by the completion event.
 * @param record Terminal Turn record of the same tuple.
 * @param sealedTurn The retained record when the Turn was already sealed.
 */
export function terminalSnapshotMatchesRecord(
  snapshot: Record<string, unknown>,
  record: Record<string, unknown>,
  sealedTurn: Record<string, unknown> | undefined
): boolean {
  // Transcript snapshots deliberately omit capture declarations; use that family's existing projection.
  const snapshotMetadata = StoredTurnSnapshotV1Schema.parse({ ...snapshot, items: [] });
  const terminalMetadata = StoredTurnSnapshotV1Schema.parse({ ...record, items: [] });
  return Object.keys({ ...snapshotMetadata, ...terminalMetadata }).every((field) =>
    terminalSnapshotFieldMatches(
      field,
      snapshotMetadata[field as keyof typeof snapshotMetadata],
      terminalMetadata[field as keyof typeof terminalMetadata],
      sealedTurn
    )
  );
}

/**
 * The terminal tuple's Item proof: the completion snapshot carries the public Item payload.
 * The retained row's private disposition stays a CAS dependency, not part of this comparison.
 */
export function terminalSnapshotItemMatches(payload: unknown, snapshotItem: unknown): boolean {
  return isDeepStrictEqual(
    StoredItemPayloadV1Schema.parse(payload),
    StoredItemPayloadV1Schema.parse(snapshotItem)
  );
}

/**
 * The terminal tuple's completion-envelope rule: a terminal event names its tuple's terminal Turn
 * and carries that Turn's status, error and completion time, and a completion's stop reason maps
 * to that status. A sealed record may still fill a fillable field that the event leaves empty.
 *
 * @param data Decoded payload of one terminal event.
 * @param turnId Turn that the event entry is addressed to.
 * @param terminal Terminal Turn record of the same tuple, absent when the post carries none.
 * @param sealedTurn The retained record when the Turn was already sealed.
 */
export function terminalEventMatchesTerminal(
  data: object & { readonly type: string },
  turnId: string,
  terminal: Record<string, unknown> | undefined,
  sealedTurn: Record<string, unknown> | undefined
): boolean {
  if (!terminal || terminal.id !== turnId || !('turn' in data)) return false;
  const turn = data.turn as { status?: unknown; error?: unknown; completedAt?: unknown };
  return (
    turn.status === terminal.status &&
    terminalSnapshotFieldMatches('error', turn.error, terminal.error, sealedTurn) &&
    terminalSnapshotFieldMatches(
      'completedAt',
      turn.completedAt,
      terminal.completedAt,
      sealedTurn
    ) &&
    (data.type !== 'turn-completed' ||
      terminalStopReasonMatches((data as { stopReason?: unknown }).stopReason, terminal.status))
  );
}

/** Keeps the existing sealed outcome mapping, including bounded successful stopping conditions. */
function terminalStopReasonMatches(reason: unknown, status: unknown): boolean {
  if (status === 'completed')
    return ['completed', 'length', 'budget_exhausted'].includes(String(reason));
  if (status === 'failed') return reason === 'error';
  return (status === 'cancelled' || status === 'interrupted') && reason === 'aborted';
}

/** Checks the existing User physical binding without introducing a retained product owner. */
export function nativeUserDatabasePath(db: UserDb): string {
  if (db.scope !== 'user' || !UserIdSchema.safeParse(db.userId).success)
    throw new ControlProductPreconditionError();
  const path = userDbPath(db.dataRoot, db.userId);
  if (resolve(db.sqlite.name) !== path) throw new ControlProductPreconditionError();
  return path;
}

/** Resolves the physical SQL owner from the supplied same-connection domain handle. */
function terminalOwner(db: CoreDb | WorkspaceDb, owner: ControlProductOwner): void {
  if (db.scope === 'core') throw serverWorkUnavailable();
  assertControlProductOwner({ kind: 'workspace', workspaceId: db.workspaceId }, owner);
  // Drizzle exposes the bound client. A sibling ORM must never join this tuple by implication.
  if (!('$client' in db.db) || db.db.$client !== db.sqlite)
    throw new ControlProductPreconditionError();
}

/** Verifies one terminal snapshot and every immutable Item dependency for either work owner. */
async function prepareTerminalEntries(
  db: ProductEntryDb,
  owner: ControlProductOwner,
  turn: Record<string, unknown>,
  descriptors: readonly ControlProductEntry[],
  contentMount: ControlProductContentMount | undefined,
  newDirectories?: ControlContentPreparation
) {
  const before = readProduct(db.sqlite, owner, 'turn', String(turn.id));
  const sealedTurn =
    before && !['pending', 'running'].includes(String(before.record.status))
      ? before.record
      : undefined;
  const entries = await prepareEntries(
    owner,
    contentMount,
    descriptors,
    turn,
    sealedTurn,
    newDirectories,
    db
  );
  if (entries.some((entry) => entry.input.turnId !== turn.id))
    throw new ControlProductPreconditionError();
  const terminalEvents = entries.filter((entry) => {
    const event = preparedPayloads.get(entry) as { data?: { type?: string } };
    return event.data?.type === 'turn-completed';
  });
  if (terminalEvents.length !== 1) throw new ControlProductPreconditionError();
  const snapshot = (
    preparedPayloads.get(terminalEvents[0]!) as {
      data: { turn: { items: Record<string, unknown>[] } };
    }
  ).data.turn;
  if (
    !terminalSnapshotMatchesRecord(snapshot, turn, sealedTurn) ||
    terminalEvents[0]!.input.sequence !==
      Math.max(
        ...entries
          .filter((entry) => entry.input.kind === 'event')
          .map((entry) => entry.input.sequence)
      )
  )
    throw new ControlProductPreconditionError();
  const supplied = new Map(
    entries.filter((entry) => entry.input.kind === 'item').map((entry) => [entry.id, entry])
  );
  const dependencies: { entry: PreparedControlEntry; contentJson: string; revision: number }[] = [];
  if (sealedTurn) {
    const retained = db.sqlite
      .prepare(
        "SELECT schema_version,sequence,revision,content_json FROM control_product_entries WHERE kind='event' AND turn_id=? ORDER BY sequence"
      )
      .all(turn.id) as {
      schema_version: number;
      sequence: number;
      revision: number;
      content_json: string;
    }[];
    const original = terminalEvents[0]!;
    let hasCompletion = false;
    for (const row of retained) {
      if (row.schema_version !== 1) throw new ControlProductPreconditionError();
      const [entry] = await prepareRetainedControlEntries(
        db,
        contentMount,
        [
          {
            kind: 'event',
            turnId: String(turn.id),
            sequence: row.sequence,
            expectedRevision: row.revision - 1,
            content: ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
          },
        ],
        turn,
        sealedTurn
      );
      if (!entry) throw new ControlProductPreconditionError();
      if (
        (preparedPayloads.get(entry) as { data: { type: string } }).data.type === 'turn-completed'
      ) {
        if (
          hasCompletion ||
          row.sequence !== original.input.sequence ||
          !isDeepStrictEqual(JSON.parse(row.content_json), original.input.content)
        )
          throw new ControlProductPreconditionError();
        hasCompletion = true;
      }
      dependencies.push({ entry, contentJson: row.content_json, revision: row.revision });
    }
    // Retained partial terminal metadata can lack its event. Fill only the exact next original completion.
    if (!hasCompletion && original.input.sequence !== (retained.at(-1)?.sequence ?? 0) + 1)
      throw new ControlProductPreconditionError();
  }
  const ids = new Set<string>();
  for (const item of snapshot.items) {
    const id = (item as { id: string }).id;
    if (ids.has(id)) throw new ControlProductPreconditionError();
    ids.add(id);
    let prepared = supplied.get(id);
    // An Item an earlier group of the same grouped decision writes is this terminal's dependency on
    // that group's exact entry; the deciding body reads the row the earlier group produced.
    const planned = prepared ? undefined : newDirectories?.planned?.get(id);
    if (planned) {
      if (planned.input.turnId !== turn.id) throw new ControlProductPreconditionError();
      prepared = planned;
      dependencies.push({
        entry: planned,
        contentJson: JSON.stringify(planned.input.content),
        revision: planned.input.expectedRevision + 1,
      });
    }
    if (!prepared) {
      const row = db.sqlite
        .prepare(
          "SELECT sequence,revision,content_json FROM control_product_entries WHERE kind='item' AND turn_id=? AND id=? ORDER BY revision DESC LIMIT 1"
        )
        .get(turn.id, id) as
        | { sequence: number; revision: number; content_json: string }
        | undefined;
      if (!row) throw new ControlProductPreconditionError();
      const [entry] = await prepareRetainedControlEntries(
        db,
        contentMount,
        [
          {
            kind: 'item',
            turnId: String(turn.id),
            sequence: row.sequence,
            expectedRevision: row.revision - 1,
            content: ControlProductEntrySchema.shape.content.parse(JSON.parse(row.content_json)),
          },
        ],
        turn
      );
      prepared = entry!;
      dependencies.push({ entry: prepared, contentJson: row.content_json, revision: row.revision });
    }
    if (!terminalSnapshotItemMatches(preparedPayloads.get(prepared), item))
      throw new ControlProductPreconditionError();
  }
  if ([...supplied.keys()].some((id) => !ids.has(id))) throw new ControlProductPreconditionError();
  return { entries, dependencies };
}

type ServerTerminalPreparation = Awaited<ReturnType<typeof prepareTerminalEntries>>;

/** Synchronizes only the admitted Server terminal tuple on its existing worker connection. */
export async function prepareServerTerminalProducts(
  sqlite: Database.Database,
  mutation: ControlProductMutation,
  entries: readonly ControlProductEntry[],
  contentMount: ControlProductContentMount
): Promise<ServerTerminalPreparation> {
  if (
    sqlite.inTransaction ||
    mutation.kind !== 'turn' ||
    entries.length >= CONTROL_PRODUCT_LIMITS.entries
  )
    throw new ControlProductPreconditionError();
  const owner = { kind: 'server' } as const;
  const turn = decode('turn', mutation.record, owner);
  const preparation = prepareServerProductContent({ sqlite });
  const prepared = await prepareTerminalEntries(
    { scope: 'server-work', sqlite },
    owner,
    turn,
    entries,
    contentMount,
    preparation
  );
  await syncServerProductDirectories(preparation);
  return prepared;
}

/** Applies verified terminal products without touching any Core-owned journal or receipt. */
export function applyServerTerminalProducts(
  sqlite: Database.Database,
  mutation: ControlProductMutation,
  preparation: ServerTerminalPreparation,
  workOwner?: WorkLifecycleOwner
): void {
  assertControlProductWriter(sqlite);
  const owner = { kind: 'server' } as const;
  const turn = decode('turn', mutation.record, owner);
  const previous = readProduct(sqlite, owner, 'turn', String(turn.id));
  if (!previous || previous.revision !== mutation.expectedRevision)
    throw new ControlProductPreconditionError();
  for (const field of ['startedAt', 'captureCoverage', 'fileInputs', 'internalExecution']) {
    if (
      previous.record[field] !== undefined &&
      previous.record[field] !== null &&
      !isDeepStrictEqual(previous.record[field], turn[field])
    )
      throw new ControlProductPreconditionError();
  }
  assertTerminalEntryDependencies(sqlite, String(turn.id), preparation.dependencies);
  applyProducts(sqlite, owner, [mutation], preparation.entries, String(turn.id), workOwner);
  assertTerminalItemCoverage(sqlite, String(turn.id), preparation.entries);
}

/** Synchronizes actual immutable terminal bodies and captures dependencies outside SQL, never on Main. */
export async function prepareControlTerminal(
  db: CoreDb | WorkspaceDb,
  value: ControlTerminalTransition,
  contentMount: ControlProductContentMount | undefined,
  newDirectories?: ControlContentPreparation,
  carried: readonly ControlProductEntry[] = [],
  carriedCloseout?: Extract<ControlPendingCommandInput, { action: 'closeout' }>
): Promise<PreparedControlTerminal> {
  if (isMainThread || db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  await loadControlTerminalOwners();
  if (db.sqlite.inTransaction) throw new ControlProductPreconditionError();
  const packet = ControlTerminalTransitionSchema.parse(value);
  terminalOwner(db, packet.owner);
  const turn = decode('turn', packet.turn.record, packet.owner);
  if (
    ['pending', 'running'].includes(String(turn.status)) ||
    !turn.completedAt ||
    packet.products.some((product) => product.kind === 'turn') ||
    packet.products.length + packet.entries.length + 1 > CONTROL_PRODUCT_LIMITS.entries ||
    Buffer.byteLength(controlProductMetadataJson(packet)) > CONTROL_PRODUCT_LIMITS.metadataBytes
  )
    throw new ControlProductPreconditionError();
  // The grouped reader checked each census frame before assembling this one native command.
  const input = carriedCloseout ? { ...packet, pending: [carriedCloseout] } : packet;
  for (const content of input.evidenceContent)
    await synchronizeControlContent(input.owner, contentMount, content, newDirectories);
  // A grouped decision carries a terminal's earlier entries in their own bounded groups; this
  // packet keeps its ordinary bound and the one terminal decision covers every entry.
  const { entries, dependencies } = await prepareTerminalEntries(
    db,
    input.owner,
    turn,
    [...carried, ...input.entries],
    contentMount,
    newDirectories
  );
  const bundleIds = [...new Set(input.evidence.flatMap((record) => record.evidenceBundleIds))];
  if (bundleIds.length > CONTROL_PRODUCT_LIMITS.entries)
    throw new ControlProductPreconditionError();
  const evidenceBundles = bundleIds.map((id) => {
    const row = db.sqlite
      .prepare('SELECT * FROM evidence_bundles WHERE evidence_bundle_id=?')
      .get(id) as Record<string, unknown> | undefined;
    if (
      !row ||
      row.schema_version !== 1 ||
      input.owner.kind !== 'workspace' ||
      row.workspace_id !== input.owner.workspaceId ||
      row.thread_id !== turn.threadId ||
      row.turn_id !== turn.id ||
      row.agent_session_id !== (turn.agentSessionId ?? null) ||
      z
        .array(z.string())
        .parse(JSON.parse(String(row.required_features_json)))
        .some(
          (feature) =>
            ![
              'runtime.evidence.v1',
              'worker.runtime-provenance.v1',
              'openkit.work-observations.v1',
            ].includes(feature)
        )
    )
      throw new ControlProductPreconditionError();
    const rowJson = JSON.stringify(row);
    if (Buffer.byteLength(rowJson) > CONTROL_PRODUCT_LIMITS.metadataBytes)
      throw new ControlProductPreconditionError();
    return { id, rowJson };
  });
  let executionSnapshot: { rootJson: string; terminalJson: string; cleanupJson: string } | null =
    null;
  if (input.execution) {
    const ref = { owner: input.owner, executionId: input.execution.executionId };
    const reader = createExecutionStepJournalReader(db, input.owner);
    const snapshot = readTerminalExecutionSnapshot(db.sqlite, input.execution);
    // Decode through the existing journal owner outside SQL, then recheck its exact bytes in the deciding body.
    await Promise.all([
      reader.readExecution(ref),
      reader.readInvocation({ execution: ref, stepId: input.execution.terminalStepId }),
      reader.readInvocation({ execution: ref, stepId: input.execution.cleanupStepId }),
    ]);
    if (
      db.sqlite.inTransaction ||
      !isDeepStrictEqual(snapshot, readTerminalExecutionSnapshot(db.sqlite, input.execution))
    )
      throw new ControlProductPreconditionError();
    executionSnapshot = snapshot;
  }
  const token = Object.freeze({ turnId: String(turn.id) });
  terminalPreparations.set(token, {
    sqlite: db.sqlite,
    input: structuredClone(input),
    entries,
    pending:
      db.scope === 'workspace' && input.pending?.length
        ? await prepareControlPendingCommands(
            db,
            input.pending,
            contentMount,
            [...carried, ...input.entries],
            entries,
            newDirectories
          )
        : undefined,
    dependencies,
    evidenceBundles,
    executionSnapshot,
  });
  return token;
}

/** Checks and retains the original receipt; an earlier admission receipt does not skip terminal publication. */
function applyTerminalReceipt(
  db: CoreDb | WorkspaceDb,
  input: ControlTerminalTransition,
  command = input.command
): CommandRequestResponse | null {
  if (!command) return null;
  const { receipt, audit } = command;
  if (!terminalOwners) throw new ControlProductPreconditionError();
  const { commandRequestKey } = terminalOwners.store;
  const {
    mapCommandRequestRow,
    normalizeCommandRequestResponse,
    recordControlCommandRequestRecordInDb,
  } = terminalOwners.requests;
  const { recordServerAuditEvent, recordWorkspaceAuditEvent } = terminalOwners.audit;
  const owner = input.owner;
  if (
    receipt.scope.userId !== undefined ||
    receipt.scope.appId !== undefined ||
    (owner.kind === 'server'
      ? receipt.scope.coreId !== 'server' || receipt.scope.workspaceId !== undefined
      : receipt.scope.workspaceId !== owner.workspaceId || receipt.scope.coreId !== undefined) ||
    receipt.key !== commandRequestKey(receipt.command, receipt.requestId, receipt.scope) ||
    receipt.expiresAt <= receipt.createdAt ||
    audit.action !== receipt.command ||
    audit.requestId !== receipt.requestId ||
    audit.outcome !== 'succeeded' ||
    audit.workspaceId !== (owner.kind === 'server' ? null : owner.workspaceId) ||
    audit.threadId !== input.turn.record.threadId ||
    audit.turnId !== input.turn.record.id
  )
    throw new ControlProductPreconditionError();
  const response = normalizeCommandRequestResponse(
    receipt.command,
    receipt.response as CommandRequestResponse
  );
  // This owner admits Turn-producing commands, never a receipt for an unrelated product.
  if (response.kind !== 'turn' || response.id !== input.turn.record.id)
    throw new ControlProductPreconditionError();
  const row = db.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion,request_key AS key,command_name AS command,request_id AS requestId,scope_json AS scopeJson,input_hash AS inputHash,response_kind AS responseKind,response_id AS responseId,response_json AS responseJson,created_at AS createdAt,expires_at AS expiresAt FROM idempotency_requests WHERE request_key=?'
    )
    .get(receipt.key) as Parameters<typeof mapCommandRequestRow>[0] | undefined;
  if (row) {
    const prior = mapCommandRequestRow(row);
    if (
      prior.command !== receipt.command ||
      prior.requestId !== receipt.requestId ||
      prior.inputHash !== receipt.inputHash ||
      !isDeepStrictEqual(prior.scope, receipt.scope) ||
      !isDeepStrictEqual(prior.response, response)
    )
      throw new ControlProductPreconditionError();
    const localAudit = db.sqlite
      .prepare(
        'SELECT schema_version FROM audit_events WHERE action=? AND request_id=? AND workspace_id IS ? AND thread_id=? AND turn_id=? AND outcome=? LIMIT 1'
      )
      .get(
        receipt.command,
        receipt.requestId,
        audit.workspaceId,
        audit.threadId,
        audit.turnId,
        'succeeded'
      ) as { schema_version: number } | undefined;
    if (localAudit?.schema_version !== 1) throw new ControlProductPreconditionError();
    return prior.response;
  }
  // The existing native receipt owner also owns its disjoint operation/scope maintenance partition.
  recordControlCommandRequestRecordInDb(db, { ...receipt, response });
  const {
    id,
    createdAt,
    occurredAt,
    workspaceId: _workspaceId,
    protocolVersion,
    authentication,
    notebookAdmission,
    policyInvocation,
    policyWriteOutcome,
    ...facts
  } = audit;
  const event = {
    ...facts,
    auditEventId: id,
    now: new Date(createdAt),
    occurredAt: new Date(occurredAt),
    ...(protocolVersion === undefined ? {} : { protocolVersion }),
    ...(authentication === undefined ? {} : { authentication }),
    ...(notebookAdmission === undefined ? {} : { notebookAdmission }),
    ...(policyInvocation === undefined ? {} : { policyInvocation }),
    ...(policyWriteOutcome === undefined ? {} : { policyWriteOutcome }),
  };
  if (db.scope === 'core') recordServerAuditEvent({ ...event, coreDb: db });
  else recordWorkspaceAuditEvent({ ...event, workspaceDb: db, workspaceId: db.workspaceId });
  return response;
}

/** Captures exact local journal descriptors for a recheck after asynchronous preparation and inside SQL. */
function readTerminalExecutionSnapshot(
  sqlite: Database.Database,
  execution: NonNullable<ControlTerminalTransition['execution']>
) {
  const root = sqlite
    .prepare('SELECT * FROM control_executions WHERE id=?')
    .get(execution.executionId);
  const terminal = sqlite
    .prepare('SELECT * FROM control_execution_steps WHERE execution_id=? AND step_id=?')
    .get(execution.executionId, execution.terminalStepId);
  const cleanup = sqlite
    .prepare('SELECT * FROM control_execution_steps WHERE execution_id=? AND step_id=?')
    .get(execution.executionId, execution.cleanupStepId);
  if (!root || !terminal || !cleanup) throw new ControlProductPreconditionError();
  return {
    rootJson: JSON.stringify(root),
    terminalJson: JSON.stringify(terminal),
    cleanupJson: JSON.stringify(cleanup),
  };
}

/** Ends only the actual terminal-publication step and preserves the already-admitted cleanup intent and exclusion. */
function applyTerminalExecution(
  db: CoreDb | WorkspaceDb,
  input: ControlTerminalTransition
): ControlTerminalResult['execution'] {
  const execution = input.execution;
  const turn = input.turn.record;
  const tableExists = db.sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control_executions'")
    .get();
  const roots = tableExists
    ? (db.sqlite.prepare('SELECT * FROM control_executions WHERE work_id=?').all(turn.id) as {
        id: string;
        schema_version: number;
        owner_json: string;
        definition_version: string;
        phase: string;
        revision: number;
        exclusion_refs_json: string;
        terminal_cause: string | null;
      }[])
    : [];
  if (!execution) {
    if (roots.length || turn.agentSessionId != null) throw new ControlProductPreconditionError();
    return null;
  }
  const root = roots.find((row) => row.id === execution.executionId);
  if (
    !root ||
    roots.length !== 1 ||
    root.schema_version !== 1 ||
    !Number.isSafeInteger(root.revision) ||
    root.revision < 1 ||
    db.scope !== 'workspace' ||
    root.definition_version !== 'workspace-worker-turn/v1' ||
    (!['failed', 'cancelled', 'interrupted'].includes(String(turn.status)) &&
      !input.evidence.length) ||
    !isDeepStrictEqual(JSON.parse(root.owner_json), input.owner)
  )
    throw new ControlProductPreconditionError();
  const step = db.sqlite
    .prepare(
      'SELECT schema_version,state,control_json,span_json FROM control_execution_steps WHERE execution_id=? AND step_id=?'
    )
    .get(root.id, execution.terminalStepId) as
    | { schema_version: number; state: string; control_json: string; span_json: string }
    | undefined;
  const cleanup = db.sqlite
    .prepare(
      'SELECT schema_version,state,control_json FROM control_execution_steps WHERE execution_id=? AND step_id=?'
    )
    .get(root.id, execution.cleanupStepId) as
    | { schema_version: number; state: string; control_json: string }
    | undefined;
  if (
    !step ||
    step.schema_version !== 1 ||
    JSON.parse(step.control_json).kind !== 'terminal-publication' ||
    !cleanup ||
    cleanup.schema_version !== 1 ||
    !['intent', 'completed', 'failed', 'unknown', 'cancelled'].includes(cleanup.state) ||
    !['inspect-cleanup', 'fence', 'release'].includes(JSON.parse(cleanup.control_json).kind)
  )
    throw new ControlProductPreconditionError();
  const outputRefs = input.entries.map((entry) => entry.content.reference.contentDigest);
  if ((root.phase === 'closing' || root.phase === 'closed') && step.state === 'completed') {
    if (!isDeepStrictEqual(JSON.parse(step.control_json).outputRefs, outputRefs))
      throw new ControlProductPreconditionError();
    return { executionId: root.id, revision: root.revision, phase: root.phase };
  }
  // PRE may have proved that a materialized preparation owns only a local release intent.
  const releaseControl = JSON.parse(cleanup.control_json);
  const terminalControl = JSON.parse(step.control_json);
  const cancelledPreparation =
    cleanup.state === 'cancelled' &&
    turn.status === 'failed' &&
    releaseControl.kind === 'release' &&
    releaseControl.operationId === null &&
    releaseControl.attemptId === terminalControl.attemptId &&
    isDeepStrictEqual(releaseControl.inputRefs, terminalControl.inputRefs) &&
    isDeepStrictEqual(releaseControl.outputRefs, []) &&
    isDeepStrictEqual(releaseControl.physicalFenceRefs, []) &&
    db.sqlite
      .prepare(`SELECT 1 FROM control_execution_steps
      WHERE execution_id=? AND state='completed'
        AND json_extract(control_json,'$.attemptId')=?
        AND json_extract(invocation_json,'$.carriage.operation')='worker.materialize' LIMIT 1`)
      .get(root.id, releaseControl.attemptId) !== undefined;
  if (cleanup.state !== 'intent' && !cancelledPreparation)
    throw new ControlProductPreconditionError();
  const canClose =
    cancelledPreparation &&
    !db.sqlite
      .prepare(`SELECT 1 FROM control_execution_steps
      WHERE execution_id=? AND step_id<>? AND state IN ('intent','unknown') LIMIT 1`)
      .get(root.id, execution.terminalStepId);
  const exclusionRefs = z
    .array(z.string().min(1))
    .min(1)
    .parse(JSON.parse(root.exclusion_refs_json));
  const nextPhase = canClose ? 'closed' : 'closing';
  const span = JSON.parse(step.span_json) as ExecutionJournalSettlement['span'];
  // Native decoding validates this retained span; no diagnostic field supplies control authority.
  const settled: ExecutionJournalSettlement = {
    ref: {
      execution: { owner: input.owner, executionId: root.id },
      stepId: execution.terminalStepId,
    },
    expectedExecutionRevision: execution.expectedRevision,
    state: 'completed',
    outputRefs,
    span: {
      ...span,
      status: { code: 'OK' },
      // Publication ends now; the product's earlier completion time is not this local step's clock.
      endTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
    },
    nextPhase,
    terminalCause: root.terminal_cause ?? String(turn.status),
    exclusionRefs: canClose ? [] : exclusionRefs,
  };
  // Workspace qualification requires the owner-qualified journal primitive and Workspace0012, not a cast or alternate SQL writer.
  settleExecutionJournalStep(db, settled);
  const after = db.sqlite
    .prepare('SELECT revision FROM control_executions WHERE id=?')
    .get(root.id) as { revision: number };
  return { executionId: root.id, revision: after.revision, phase: nextPhase };
}

function assertTerminalEntryDependencies(
  sqlite: Database.Database,
  turnId: string,
  dependencies: ServerTerminalPreparation['dependencies']
): void {
  for (const dependency of dependencies) {
    const row = sqlite
      .prepare(
        'SELECT revision,content_json FROM control_product_entries WHERE kind=? AND turn_id=? AND id=? ORDER BY revision DESC LIMIT 1'
      )
      .get(dependency.entry.input.kind, turnId, dependency.entry.id) as
      | { revision: number; content_json: string }
      | undefined;
    if (!row || row.revision !== dependency.revision || row.content_json !== dependency.contentJson)
      throw new ControlProductPreconditionError();
  }
}

function assertTerminalItemCoverage(
  sqlite: Database.Database,
  turnId: string,
  entries: readonly PreparedControlEntry[],
  requireItemOrder = false
): void {
  const terminalEvent = entries.find(
    (entry) =>
      (preparedPayloads.get(entry) as { data?: { type?: string } }).data?.type === 'turn-completed'
  )!;
  if (requireItemOrder) {
    // Item revisions keep the position of their first entry in the resulting Turn history.
    const order = sqlite
      .prepare(
        "SELECT id FROM control_product_entries WHERE kind='item' AND turn_id=? GROUP BY id ORDER BY min(sequence)"
      )
      .pluck()
      .all(turnId);
    const completion = preparedPayloads.get(terminalEvent) as {
      data: { turn: { items: { id: string }[] } };
    };
    if (
      !isDeepStrictEqual(
        completion.data.turn.items.map(({ id }) => id),
        order
      )
    )
      throw new ControlProductPreconditionError();
    return;
  }
  if (
    sqlite
      .prepare(
        "SELECT 1 FROM control_product_entries WHERE kind='item' AND turn_id=? AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 1"
      )
      .get(turnId, JSON.stringify(terminalEvent.referencedItemIds ?? []))
  )
    throw new ControlProductPreconditionError();
}

/**
 * The Turn a Workspace terminal hands to the Task owner: the decoded terminal record without
 * Items. A Boot walk derives the same Turn to prove the Task fact before its first terminal.
 */
export function controlTerminalTaskTurn(turn: Record<string, unknown>) {
  return { ...StoredTurnV1Schema.parse(turn), items: [] };
}

/** Applies the complete terminal tuple in its caller's active savepoint. It never commits, publishes or acknowledges. */
export function applyControlTerminal(
  db: CoreDb | WorkspaceDb,
  value: ControlTerminalTransition,
  prepared: PreparedControlTerminal,
  requireItemOrder = false,
  workOwner?: WorkLifecycleOwner
): ControlTerminalResult {
  assertControlProductWriter(db.sqlite);
  const input = ControlTerminalTransitionSchema.parse(value);
  terminalOwner(db, input.owner);
  const preparation = terminalPreparations.get(prepared);
  if (
    !preparation ||
    preparation.sqlite !== db.sqlite ||
    !isDeepStrictEqual(input, preparation.input)
  )
    throw new ControlProductPreconditionError();
  if (
    input.execution &&
    (!preparation.executionSnapshot ||
      !isDeepStrictEqual(
        preparation.executionSnapshot,
        readTerminalExecutionSnapshot(db.sqlite, input.execution)
      ))
  )
    throw new ControlProductPreconditionError();
  const turn = decode('turn', input.turn.record, input.owner);
  const previous = readProduct(db.sqlite, input.owner, 'turn', String(turn.id));
  // Manual Artifact publication creates an already-completed Core-local Turn only on an idle Thread.
  // Check the actual native rows in this transaction; a Main preflight cannot exclude a competing admission.
  if (
    !previous &&
    preparation.entries.some(
      (entry) =>
        entry.input.kind === 'item' &&
        (preparedPayloads.get(entry) as { type?: string }).type === 'artifact-reference'
    ) &&
    db.sqlite
      .prepare("SELECT 1 FROM control_turns WHERE thread_id=? AND status IN ('pending','running')")
      .get(turn.threadId)
  )
    throw new ControlProductPreconditionError();
  if (previous) {
    for (const field of ['startedAt', 'captureCoverage', 'fileInputs', 'internalExecution']) {
      if (
        previous.record[field] !== undefined &&
        previous.record[field] !== null &&
        !isDeepStrictEqual(previous.record[field], turn[field])
      )
        throw new ControlProductPreconditionError();
    }
  } else if (!turn.captureCoverage) throw new ControlProductPreconditionError();
  assertTerminalEntryDependencies(db.sqlite, String(turn.id), preparation.dependencies);
  for (const bundle of preparation.evidenceBundles) {
    if (
      JSON.stringify(
        db.sqlite
          .prepare('SELECT * FROM evidence_bundles WHERE evidence_bundle_id=?')
          .get(bundle.id)
      ) !== bundle.rowJson
    )
      throw new ControlProductPreconditionError();
  }
  // A decided replay must not rewind companion projections changed by later ordinary commands.
  // Pending archive publishes this exact Core-local closeout before archiving its Thread.
  const closeout = input.pending?.length === 1 ? input.pending[0] : undefined;
  const archives = input.products.filter(
    (product) =>
      !previous &&
      turn.status === 'completed' &&
      turn.agentId == null &&
      turn.agentSessionId == null &&
      input.owner.kind === 'workspace' &&
      closeout?.action === 'closeout' &&
      closeout.workspaceId === input.owner.workspaceId &&
      closeout.threadId === turn.threadId &&
      closeout.closeoutTurnId === turn.id &&
      product.kind === 'thread' &&
      product.record.id === turn.threadId &&
      product.record.status === 'archived'
  );
  if (
    archives.length &&
    input.products.filter(
      (product) => product.kind === 'thread' && product.record.id === turn.threadId
    ).length !== 1
  )
    throw new ControlProductPreconditionError();
  applyProducts(
    db.sqlite,
    input.owner,
    previous && !['pending', 'running'].includes(String(previous.record.status))
      ? [input.turn]
      : [...input.products.filter((product) => !archives.includes(product)), input.turn],
    preparation.entries,
    String(turn.id),
    workOwner
  );
  assertTerminalItemCoverage(db.sqlite, String(turn.id), preparation.entries, requireItemOrder);
  if (!terminalOwners) throw new ControlProductPreconditionError();
  for (const record of input.evidence) {
    if (
      input.owner.kind !== 'workspace' ||
      record.workspaceId !== input.owner.workspaceId ||
      record.threadId !== turn.threadId ||
      record.turnId !== turn.id ||
      record.agentSessionId !== (turn.agentSessionId ?? null) ||
      record.requiredFeatures.some(
        (feature) => !['runtime.evidence.v1', 'worker.runtime-provenance.v1'].includes(feature)
      )
    )
      throw new ControlProductPreconditionError();
  }
  terminalOwners.evidence.importWorkspaceRuntimeEvidence(db, input.evidence);
  const reap = terminalOwners.observations.applyControlTurnReap(db.sqlite, input.owner, {
    threadId: String(turn.threadId),
    turnId: String(turn.id),
    ...input.reap,
  });
  if (input.pending?.length) {
    if (db.scope !== 'workspace') throw new ControlProductPreconditionError();
    for (const command of input.pending)
      applyControlPendingCommand(
        db,
        command,
        preparation.pending ?? { entries: [], dependencies: [] }
      );
  }
  if (archives.length) applyControlProducts(db.sqlite, input.owner, archives, []);
  if (
    input.interruptCommand &&
    (!['interrupted', 'cancelled'].includes(String(turn.status)) ||
      input.interruptCommand.receipt.scope.threadId !== turn.threadId ||
      input.interruptCommand.receipt.scope.turnId !== turn.id ||
      (input.command && input.command.receipt.command !== 'conversation.submit'))
  )
    throw new ControlProductPreconditionError();
  if (input.artifactReceipt) {
    const receipt = input.artifactReceipt;
    const commits = preparation.entries.flatMap(({ input }) =>
      input.artifactCommit ? [input.artifactCommit] : []
    );
    const commit = commits[0];
    if (
      db.scope !== 'workspace' ||
      commits.length !== 1 ||
      !commit ||
      (receipt.command !== 'artifact.version-commit' &&
        receipt.command !== 'artifact.version-file-commit') ||
      receipt.key !==
        terminalOwners.store.commandRequestKey(receipt.command, receipt.requestId, receipt.scope) ||
      receipt.key !== commit.commandKey ||
      receipt.inputHash !== commit.inputHash ||
      receipt.scope.workspaceId !== db.workspaceId ||
      receipt.scope.threadId !== turn.threadId ||
      receipt.scope.artifactId !== commit.artifactId ||
      receipt.response.id !== commit.artifactId ||
      commit.turnId !== turn.id
    )
      throw new ControlProductPreconditionError();
    const prior = terminalOwners.requests.getCommandRequestRecordFromDb(
      db,
      receipt.key,
      receipt.createdAt
    );
    if (!prior) terminalOwners.requests.writeCommandRequestRecordInDb(db, receipt);
    else if (prior.inputHash !== receipt.inputHash || prior.response.id !== commit.artifactId)
      throw new ControlProductPreconditionError();
  }
  const response = applyTerminalReceipt(db, input);
  // Both original receipts and Audits share the outer terminal transaction, including refusal.
  const interruptResponse = applyTerminalReceipt(db, input, input.interruptCommand ?? null);
  const execution = applyTerminalExecution(db, input);
  if (db.scope === 'workspace') {
    const event = preparation.entries
      .map(
        (entry) =>
          preparedPayloads.get(entry) as {
            data?: { type?: string; stopReason?: import('@openkit/protocol').StopReason };
          }
      )
      .find(({ data }) => data?.type === 'turn-completed');
    terminalOwners.task.recordTaskTerminalFact(
      db,
      controlTerminalTaskTurn(turn),
      execution ? event?.data?.stopReason : undefined
    );
  }
  if (
    db.scope === 'workspace' &&
    ['completed', 'failed', 'interrupted', 'cancelled'].includes(String(turn.status))
  )
    advanceGoalForThread(db.sqlite, String(turn.threadId), 'stop-barrier');
  const current = readProduct(db.sqlite, input.owner, 'turn', String(turn.id));
  if (!current) throw new ControlProductPreconditionError();
  return {
    turnId: String(turn.id),
    revision: current.revision,
    replayed:
      previous !== undefined && !['pending', 'running'].includes(String(previous.record.status)),
    reap: reap ? { id: reap.id, sequence: reap.seq } : null,
    response: response ?? interruptResponse,
    execution,
  };
}
