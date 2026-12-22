import {
  type CommitOutcome,
  type CoreObjectContract,
  type CoreObjectName,
  type CoreOwnerModuleId,
  getCoreObjectContract,
  getLifecycleEdgeContract,
  type LifecycleEdgeId,
  LifecycleGateError,
  type LifecycleVersionEvidence,
  type OriginalKeyReadback,
  type VerifiedLifecycleGate,
  verifyLifecycleGate,
  verifyObjectFactGate,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  asReadOnlyTx,
  assertStorageTxAlive,
  assertSynchronousValue,
  executeRunnerStatement,
  getStorageTxBinding,
  isActiveStorageWriteTx,
  isProtectedTableOnTx,
  markStorageTxAborted,
  noteGrownTurnStream,
  type RejectAsync,
  type StorageReadTx,
  type StorageWriteTx,
  type SyncValue,
} from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { StorageScope } from './core-write-operation-table.js';
import type { WorkspaceDb } from './db.js';
import { serverStoragePath } from './fs-layout.js';
import {
  type BoundLifecycleObject,
  type DeclarativeLifecycleBinding,
  type EdgeGuard,
  type LifecycleCreateDataMap,
  type LifecycleEvidenceMap,
  type LifecycleExpectedVersionMap,
  type LifecycleFactPatchMap,
  type LifecycleStoredRowMap,
  type LifecycleSubjectKeyMap,
  type LifecycleTransitionPatchMap,
  requireNonEmptyId,
  requirePlainJsonObject,
  ruleNotWritten,
} from './lifecycle-binding.js';
import {
  SANDBOX_BINDING,
  SANDBOX_PARTICIPANT_BINDING,
  VOLUME_BINDING,
} from './lifecycle-bindings-execution.js';
import {
  GATE_BINDING,
  ITEM_BINDING,
  resolveNextItemSequence,
  SELECT_STORED_ITEM_COLUMNS,
  type StoredControlEventRow,
  TURN_BINDING,
} from './lifecycle-bindings-history.js';
import { HOST_BINDING } from './lifecycle-bindings-hosts.js';
import { WORKSPACE_BINDING } from './lifecycle-bindings-workspace.js';

export { ControlStoreWorkerError, serverStoragePath, type WorkspaceDb };

/** Durable original-key commit record written atomically inside the deciding P03 transaction (S-1). */
export interface DurableOriginalCommitInput {
  readonly originalKey: string;
  readonly ownerModule: CoreOwnerModuleId;
  readonly objectName: string;
  readonly edgeId?: string | null;
  readonly requestId?: string | null;
  readonly committedState: string;
  readonly intent: Readonly<Record<string, unknown>>;
  readonly receiptDigest?: string;
  readonly committedAt: string;
}

export interface DurableOriginalCommitRecord {
  readonly originalKey: string;
  readonly ownerModule: string;
  readonly objectName: string;
  readonly edgeId: string | null;
  readonly requestId: string | null;
  readonly committedState: string;
  readonly intentJson: string;
  readonly receiptDigest: string;
  readonly committedAt: string;
}

/** Reads an exact key, or the greatest decimal-suffixed key in an inclusive common-prefix range. */
export function readDurableOriginalCommitByKey(
  sqlite: Database.Database,
  originalKey: string,
  throughKey = originalKey
): DurableOriginalCommitRecord | null {
  const row = sqlite
    .prepare(
      `SELECT original_key AS originalKey, owner_module AS ownerModule, object_name AS objectName,
                edge_id AS edgeId, request_id AS requestId, committed_state AS committedState,
                intent_json AS intentJson, receipt_digest AS receiptDigest, committed_at AS committedAt
         FROM lifecycle_original_commits WHERE original_key BETWEEN ? AND ?
         ORDER BY length(original_key) DESC, original_key DESC LIMIT 1`
    )
    .get(originalKey, throughKey) as DurableOriginalCommitRecord | undefined;
  return row ?? null;
}

/** Looks up the durable original commit record by request_id (replaces process-local maps, S-1). */
export function readDurableOriginalCommitByRequestId(
  sqlite: Database.Database,
  requestId: string
): DurableOriginalCommitRecord | null {
  const row = sqlite
    .prepare(
      `SELECT original_key AS originalKey, owner_module AS ownerModule, object_name AS objectName,
                edge_id AS edgeId, request_id AS requestId, committed_state AS committedState,
                intent_json AS intentJson, receipt_digest AS receiptDigest, committed_at AS committedAt
         FROM lifecycle_original_commits
         WHERE request_id = ?
         ORDER BY CASE
           WHEN original_key LIKE 'create-settle:%' OR original_key LIKE 'stop-complete:%' THEN 0
           WHEN edge_id IS NOT NULL THEN 1
           ELSE 2
         END ASC, committed_at DESC
         LIMIT 1`
    )
    .get(requestId) as DurableOriginalCommitRecord | undefined;
  return row ?? null;
}

/** Error raised when a P03 registered mutation reply was lost and original-key readback could not verify absence. */
export class LifecycleCommitUnknownError extends Error {
  public constructor(
    public readonly originalKey: string,
    public readonly reason: string
  ) {
    super(`Durable commit outcome for ${originalKey} is unknown (${reason}).`);
    this.name = 'LifecycleCommitUnknownError';
  }
}

export type SingleFileTransactionDecision<TEvidence, TResult> =
  | { readonly kind: 'idempotent'; readonly value: TResult }
  | { readonly kind: 'proceed'; readonly evidence: TEvidence };

/** Retains one read snapshot for all contributing owners without publishing a decision. */
export function readSingleFileSnapshot<T>(sqlite: Database.Database, read: () => T): T {
  if (sqlite.inTransaction) {
    return read();
  }
  return sqlite.transaction(read)();
}

export interface RegisteredCommitWithReadbackOptions<TCommitted, TEffectResult = void> {
  readonly originalKey: string;
  /** Posts the registered P03 Worker mutation. */
  readonly postRegisteredMutation: () => Promise<TCommitted>;
  /** Reads back by original key on an unknown post outcome (never classifying an unknown post as pre-commit failure). */
  readonly readBackByOriginalKey: (
    originalKey: string
  ) => Promise<OriginalKeyReadback<TCommitted>> | OriginalKeyReadback<TCommitted>;
  /** Optional custom predicate for unknown post errors; defaults to ControlStoreWorkerError with commit === 'unknown'. */
  readonly isUnknownCommitError?: (error: unknown) => boolean;
  /** Dispatches external side effects strictly after durable commit is acknowledged or recovered by readback. */
  readonly afterCommitEffect?: (
    committed: TCommitted,
    recoveredByReadback: boolean
  ) => Promise<TEffectResult>;
}

export function isControlWorkerCommitUnknown(error: unknown): boolean {
  return error instanceof ControlStoreWorkerError && error.commit === 'unknown';
}

/**
 * Legacy readback helper kept only for not-yet-migrated cross-process Host callers.
 * Never called on the shared off-Main storage worker thread path (CR-STORAGE-INV-1222 #6).
 */
export async function executeRegisteredCommitWithReadback<TCommitted, TEffectResult = void>(
  options: RegisteredCommitWithReadbackOptions<TCommitted, TEffectResult>
): Promise<CommitOutcome<TCommitted, TEffectResult>> {
  const isUnknown = options.isUnknownCommitError ?? isControlWorkerCommitUnknown;
  let committed: TCommitted;
  let recoveredByReadback = false;

  try {
    committed = await options.postRegisteredMutation();
  } catch (postError) {
    if (!isUnknown(postError)) {
      throw postError;
    }
    let readback: OriginalKeyReadback<TCommitted>;
    try {
      readback = await options.readBackByOriginalKey(options.originalKey);
    } catch (readError) {
      return {
        status: 'held_unknown',
        originalKey: options.originalKey,
        reason: readError instanceof Error ? readError.message : 'original_key_readback_failed',
      };
    }
    if (readback.kind === 'committed') {
      committed = readback.value;
      recoveredByReadback = true;
    } else if (readback.kind === 'verified_absent') {
      return {
        status: 'not_committed',
        originalKey: options.originalKey,
      };
    } else if (readback.kind === 'read_failed') {
      return {
        status: 'held_unknown',
        originalKey: options.originalKey,
        reason: `read_failed:${readback.reason}`,
      };
    } else {
      return {
        status: 'held_unknown',
        originalKey: options.originalKey,
        reason: `unknown:${readback.holdExit}`,
      };
    }
  }

  if (options.afterCommitEffect) {
    const effectResult = await options.afterCommitEffect(committed, recoveredByReadback);
    return {
      status: 'committed',
      recoveredByReadback,
      committed,
      effectResult,
    };
  }

  return {
    status: 'committed',
    recoveredByReadback,
    committed,
  };
}

export interface HostLossTransactionEvent {
  readonly db: Database.Database;
  readonly targetId: string;
  readonly lostPhysicalEpoch: string | null;
  readonly observedAt: string;
  readonly survivingIncarnations?: readonly string[] | undefined;
}

type HostLossCommitHook = (event: HostLossTransactionEvent) => void;

const registeredHostLossHooks = new Map<CoreOwnerModuleId, HostLossCommitHook>();

/** Registers one owner's atomic Host-loss handler inside Database (P03); refuses silent overwrite. */
export function registerHostLossCommitHook(
  ownerModule: CoreOwnerModuleId,
  hook: HostLossCommitHook
): void {
  const existing = registeredHostLossHooks.get(ownerModule);
  if (existing && existing !== hook) {
    throw new Error(`Host-loss commit hook for owner ${ownerModule} is already registered.`);
  }
  registeredHostLossHooks.set(ownerModule, hook);
}

/** Dispatches atomic Host-loss notifications inside the active P03 single-file transaction. */
export function notifyHostLossInTransaction(event: HostLossTransactionEvent): void {
  for (const hook of registeredHostLossHooks.values()) {
    hook(event);
  }
}

/** Checks whether any `Turn` `T1` original commit references `launchId`. */
export function hasTurnT1OriginalCommitForLaunch(
  sqlite: Database.Database,
  launchId: string
): boolean {
  return Boolean(
    drizzle(sqlite).get(
      sql`SELECT 1 FROM lifecycle_original_commits WHERE edge_id='T1' AND object_name='Turn' AND json_extract(intent_json,'$.launch.launchId')=${launchId} LIMIT 1`
    )
  );
}

/** Reads active (`claimed` / `closing`) participant launches joined with their original join commit timestamp. */
export function readActiveParticipantLaunchesWithJoinCommit(
  sqlite: Database.Database,
  workspaceId: string,
  generation: number
) {
  return drizzle(sqlite).all<{
    id: string;
    agentId: string;
    threadId: string;
    turnId: string;
    runId: string;
    state: 'claimed' | 'closing';
    occupied: number;
    updatedAt: string;
    environmentPackageSnapshotId: string | null;
  }>(sql`SELECT p.launch_id AS id,p.agent_id AS agentId,p.thread_id AS threadId,p.turn_id AS turnId,
 p.run_occurrence_id AS runId,p.state,p.turn_occupied AS occupied,w.package_snapshot_id AS environmentPackageSnapshotId,
 coalesce(h.updated_at,w.updated_at,c.committed_at) AS updatedAt
 FROM participant_launches p LEFT JOIN worker_backend_sessions w ON w.attempt_id=p.run_occurrence_id AND w.launch_id=p.launch_id
 AND w.workspace_id=p.workspace_id AND w.thread_id=p.thread_id AND w.turn_id=p.turn_id
 LEFT JOIN harness_handles h ON h.harness_handle_id=p.harness_handle_id AND h.launch_id=p.launch_id
 LEFT JOIN lifecycle_original_commits c ON c.original_key='participant-join:'||p.original_launch_ref
 WHERE p.workspace_id=${workspaceId} AND p.db_generation=${generation} AND p.state IN ('claimed','closing')`);
}

/** Verifies a cleaned backend session anchor is covered by a disposed participant J2 and whole-stop S12/S13 commit. */
export function hasCleanedParticipantWholeStopProof(
  sqlite: Database.Database,
  anchor: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly attemptId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly sandboxBindingRef: string;
    readonly originPhysicalEpoch: string;
    readonly runtimeTargetId: string;
  }
): boolean {
  return !!drizzle(sqlite).get(sql`SELECT 1 FROM participant_launches p
 JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
 JOIN lifecycle_original_commits j ON j.original_key='participant-close:'||p.participant_id||':J2'
 JOIN lifecycle_original_commits c ON c.original_key=json_extract(j.intent_json,'$.wholeStopOriginalKey')
 WHERE p.workspace_id=${anchor.workspaceId} AND p.thread_id=${anchor.threadId}
   AND p.run_occurrence_id=${anchor.attemptId} AND p.turn_id=${anchor.turnId}
   AND p.launch_id=${anchor.launchId} AND p.state='disposed' AND p.turn_occupied=0
   AND s.sandbox_binding_ref=${anchor.sandboxBindingRef} AND s.origin_physical_epoch=${anchor.originPhysicalEpoch}
   AND s.runtime_target_id=${anchor.runtimeTargetId} AND s.lifecycle_state='stopped'
   AND j.committed_state='Disposed' AND json_extract(j.intent_json,'$.runOccurrenceId')=p.run_occurrence_id
   AND json_extract(j.intent_json,'$.sandboxRuntimeId')=p.sandbox_incarnation
   AND c.object_name='Sandbox' AND c.committed_state='Stopped' AND c.edge_id IN ('S12','S13')
   AND json_extract(c.intent_json,'$.sandboxRuntimeId')=s.sandbox_runtime_id
   AND json_extract(c.intent_json,'$.sandboxBindingRef')=s.sandbox_binding_ref
   AND json_extract(c.intent_json,'$.originPhysicalEpoch')=s.origin_physical_epoch`);
}

/** Reads `Execution`/`SandboxParticipant` Claimed `participant-run:<runId>:*` original commits (limit 2). */
export function readParticipantRunOriginalCommits(
  sqlite: Database.Database,
  runId: string
): Array<{ originalKey: string; intentJson: string }> {
  return drizzle(sqlite).all<{ originalKey: string; intentJson: string }>(sql`
    SELECT original_key AS originalKey, intent_json AS intentJson FROM lifecycle_original_commits
    WHERE request_id=${runId} AND owner_module='Execution'
      AND object_name='SandboxParticipant' AND committed_state='Claimed'
      AND original_key GLOB ${`participant-run:${runId}:*`} LIMIT 2`);
}

/** Drizzle SQL subquery checking whether a run end is covered by its own BIND reservation before T1. */
export function releasedPreT1BindSubquerySql(runId: string | SQL): SQL {
  return sql`SELECT 1 AS released FROM lifecycle_original_commits e
    JOIN lifecycle_original_commits r ON r.original_key=json_extract(e.intent_json,'$.cover')
    WHERE e.request_id=${runId} AND e.owner_module='Execution'
      AND e.object_name='SandboxParticipant' AND e.committed_state='Released'
      AND e.original_key='participant-run-end:' || e.request_id || ':' || json_extract(r.intent_json,'$.participantId')
      AND r.request_id=e.request_id AND r.owner_module='Execution'
      AND r.object_name='SandboxParticipant' AND r.committed_state='Claimed'
      AND r.original_key='participant-run:' || e.request_id || ':' || json_extract(r.intent_json,'$.operationId')
      AND json_extract(r.intent_json,'$.kind')='bind'`;
}

/** Reads participant IDs on `harnessInstanceId` closed via J2 under `coverOriginalKey`. */
export function readParticipantIdsClosedByCoverKey(
  sqlite: Database.Database,
  harnessInstanceId: string,
  coverOriginalKey: string
): Array<{ id: string }> {
  return drizzle(sqlite).all<{ id: string }>(sql`
    SELECT p.participant_id AS id FROM sandbox_participants p
    JOIN lifecycle_original_commits c ON c.original_key = 'participant-close:' || p.participant_id || ':J2'
    WHERE p.harness_instance_id = ${harnessInstanceId} AND p.task_id IS NOT NULL
      AND json_extract(c.intent_json, '$.coverRef.originalKey') = ${coverOriginalKey}
  `);
}

/** Reads `History`/`Turn` `T1` Running original commits for `(turnId, runId)` (limit 2). */
export function readTurnT1RunningOriginalCommits(
  sqlite: Database.Database,
  turnId: string,
  runId: string
): Array<{ key: string; intent: string }> {
  return drizzle(sqlite).all<{
    key: string;
    intent: string;
  }>(sql`SELECT original_key AS key, intent_json AS intent
    FROM lifecycle_original_commits WHERE request_id=${turnId} AND edge_id='T1'
    AND owner_module='History' AND object_name='Turn' AND committed_state='Running'
    AND json_extract(intent_json,'$.runOccurrenceId')=${runId} LIMIT 2`);
}

/** Checks whether `turnId` has a terminal `T2`/`T3` commit without a matching `T1` admission commit. */
export function hasTurnSettledWithoutAdmitCommit(
  sqlite: Database.Database,
  turnId: string,
  reservedRevision?: number
): boolean {
  return Boolean(
    drizzle(sqlite).get(sql`SELECT 1 FROM lifecycle_original_commits
      WHERE request_id = ${turnId} AND owner_module = 'History' AND object_name = 'Turn'
        AND edge_id IN ('T2', 'T3') AND NOT EXISTS (
          SELECT 1 FROM lifecycle_original_commits WHERE request_id = ${turnId} AND owner_module = 'History'
            AND object_name = 'Turn' AND edge_id = 'T1'
            AND (${reservedRevision ?? null} IS NULL OR original_key = ${`turn-admit:${turnId}:${reservedRevision}`}))`)
  );
}

// ---------------------------------------------------------------------------
// Exclusive lifecycle & object-fact runner (CR-LIFECYCLE-ENF-1222 Cut 3)
// ---------------------------------------------------------------------------
//
// Owners supply ONLY a bound subject key, expected version, synchronous read-only
// `decide` predicate, and typed data. This runner owns every write to protected
// lifecycle tables (`pending_requests`, `control_turns`, `control_product_entries`)
// and `lifecycle_original_commits`, generating fixed `UPDATE OR ABORT` or plain
// `INSERT OR ABORT` statements from declarative per-object bindings and verifying
// the stored post-trigger state by indexed read before certifying success.

const LIFECYCLE_OBJECT_BINDINGS: Readonly<{
  readonly [K in BoundLifecycleObject]: DeclarativeLifecycleBinding<K>;
}> = Object.freeze({
  Gate: GATE_BINDING,
  Turn: TURN_BINDING,
  Item: ITEM_BINDING,
  Host: HOST_BINDING,
  Volume: VOLUME_BINDING,
  Sandbox: SANDBOX_BINDING,
  SandboxParticipant: SANDBOX_PARTICIPANT_BINDING,
  Workspace: WORKSPACE_BINDING,
});

/**
 * Internal Database helper: reports whether a stateful lifecycle object has a registered
 * declarative storage binding (`core-write-operation-table.ts` refuses registration otherwise).
 */
export function hasLifecycleObjectBinding(object: CoreObjectName): object is BoundLifecycleObject {
  return Object.hasOwn(LIFECYCLE_OBJECT_BINDINGS, object);
}

function getBindingOrThrow(
  object: CoreObjectName,
  edgeId?: LifecycleEdgeId
): DeclarativeLifecycleBinding<BoundLifecycleObject> {
  if (!hasLifecycleObjectBinding(object)) {
    const contract = getCoreObjectContract(object);
    throw new LifecycleGateError(
      contract.ownerModule,
      object,
      'object_mismatch',
      `Lifecycle object ${object} has no registered declarative storage binding.`,
      edgeId
    );
  }
  return LIFECYCLE_OBJECT_BINDINGS[object] as DeclarativeLifecycleBinding<BoundLifecycleObject>;
}

/**
 * One lifecycle subject that a registered write must change, decided before its handler runs.
 *
 * The operation derives it from the admitted request and from current rows in the same transaction.
 * The runner then refuses every other subject, and the write commits only when each declared subject
 * is stored in one of its end states.
 */
export type LifecycleEffect = {
  [TObject in BoundLifecycleObject]: {
    readonly object: TObject;
    readonly subjectKey: LifecycleSubjectKeyMap[TObject];
    readonly endsIn: readonly string[];
    /** Version that the request was decided on. The first write to the subject must name it. */
    readonly expectedVersion?: LifecycleExpectedVersionMap[TObject] | undefined;
    /** The subject may also stay as it is, for example when the request repeats an earlier one. */
    readonly optional?: boolean | undefined;
  };
}[BoundLifecycleObject];

interface TrackedEffect {
  readonly effect: LifecycleEffect;
  readonly subjectId: string;
  /** State after the last runner write to this subject, or null before the first one. */
  writtenState: string | null;
}

const trackedEffects = new WeakMap<StorageWriteTx, Map<string, TrackedEffect>>();

/** Fixes the lifecycle subjects of one registered write. Called once, before its handler. */
export function declareLifecycleEffects(
  tx: StorageWriteTx,
  effects: readonly LifecycleEffect[]
): void {
  if (trackedEffects.has(tx)) throw new ControlStoreWorkerError('integrity', 'not-committed');
  const tracked = new Map<string, TrackedEffect>();
  for (const effect of effects) {
    const subjectId = getBindingOrThrow(effect.object).subjectIdOf(effect.subjectKey as never);
    const id = `${effect.object}\n${subjectId}`;
    if (tracked.has(id)) throw new ControlStoreWorkerError('integrity', 'not-committed');
    tracked.set(id, { effect, subjectId, writtenState: null });
  }
  trackedEffects.set(tx, tracked);
}

/** Refuses success unless each declared subject is stored in one of its end states. */
export function assertLifecycleEffects(tx: StorageWriteTx): void {
  const readTx = asReadOnlyTx(tx);
  for (const { effect, writtenState } of trackedEffects.get(tx)?.values() ?? []) {
    const binding = getBindingOrThrow(effect.object);
    const row = binding.loadCurrent(readTx, effect.subjectKey as never);
    const state = row ? binding.decodeState(row) : null;
    const settled =
      writtenState === null
        ? effect.optional === true && (state === null || effect.endsIn.includes(state))
        : // Later writes may change rows that the state derives from, so compare the stored result.
          state === writtenState && effect.endsIn.includes(state);
    if (!settled) {
      markStorageTxAborted(tx);
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
  }
}

/**
 * Resolves the declared effect that a runner write belongs to, or null outside registered writes.
 *
 * A write to another subject, or on another version than the request named, is a fault in Core and
 * not in the request.
 */
function requireDeclaredEffect(
  tx: StorageWriteTx,
  object: BoundLifecycleObject,
  subjectId: string,
  expectedVersion: unknown
): TrackedEffect | null {
  const effects = trackedEffects.get(tx);
  if (!effects) return null;
  const tracked = effects.get(`${object}\n${subjectId}`);
  if (
    !tracked ||
    (tracked.writtenState === null &&
      tracked.effect.expectedVersion !== undefined &&
      tracked.effect.expectedVersion !== expectedVersion)
  ) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
  return tracked;
}

/** Refuses a bound object on a database that does not hold it. */
function assertObjectScope(
  contract: CoreObjectContract,
  scope: StorageScope,
  edgeId?: LifecycleEdgeId
): void {
  if (!hasLifecycleObjectBinding(contract.name)) return;
  const { scopes } = LIFECYCLE_OBJECT_BINDINGS[contract.name];
  if (!scopes.includes(scope)) {
    throw new LifecycleGateError(
      contract.ownerModule,
      contract.name,
      'owner_mismatch',
      `Object ${contract.name} is stored in ${scopes.join(' or ')}, not ${scope}.`,
      edgeId
    );
  }
}

function assertTxBindingAllowsObject(
  tx: StorageWriteTx,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  edgeId?: LifecycleEdgeId
): void {
  const binding = getStorageTxBinding(tx);
  const contract = getCoreObjectContract(object);
  if (!binding) return;
  if (binding.ownerModule !== ownerModule) {
    throw new LifecycleGateError(
      contract.ownerModule,
      object,
      'owner_mismatch',
      `Registered operation owner ${binding.ownerModule} cannot invoke lifecycle transition as ${ownerModule}.`,
      edgeId
    );
  }
  if (!binding.allowedObjects || !binding.allowedObjects.includes(object)) {
    throw new LifecycleGateError(
      contract.ownerModule,
      object,
      'object_mismatch',
      `Registered operation does not declare lifecycle object ${object}.`,
      edgeId
    );
  }
  assertObjectScope(contract, binding.scope, edgeId);
}

function requireProtectedTable(
  tx: StorageWriteTx,
  table: string,
  contract: CoreObjectContract,
  edgeId?: LifecycleEdgeId
): void {
  if (!isProtectedTableOnTx(tx, table)) {
    throw new LifecycleGateError(
      contract.ownerModule,
      contract.name,
      'object_mismatch',
      `Protected lifecycle table "${table}" for ${contract.name} is absent or unguarded on this database.`,
      edgeId
    );
  }
}

function writeLifecycleOriginalCommitInTx(
  tx: StorageWriteTx,
  input: DurableOriginalCommitInput
): void {
  const readTx = asReadOnlyTx(tx);
  const present =
    readTx.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lifecycle_original_commits'`
    ) !== undefined;
  if (!present || !isProtectedTableOnTx(tx, 'lifecycle_original_commits')) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
  const intentJson = JSON.stringify(input.intent);
  const receiptDigest = input.receiptDigest ?? sha256CanonicalJson(input.intent);
  const result = executeRunnerStatement(
    tx,
    [{ table: 'lifecycle_original_commits', action: 'INSERT' }],
    `INSERT OR ABORT INTO lifecycle_original_commits (
       original_key, owner_module, object_name, edge_id, request_id,
       committed_state, intent_json, receipt_digest, committed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.originalKey,
      input.ownerModule,
      input.objectName,
      input.edgeId ?? null,
      input.requestId ?? null,
      input.committedState,
      intentJson,
      receiptDigest,
      input.committedAt,
    ]
  );
  if (result.changes !== 1) {
    throw new ControlStoreWorkerError('constraint', 'not-committed');
  }
}

function buildVersionEvidence(
  versionKind: 'revision' | 'generation',
  expected: number | string,
  actual: number | string
): LifecycleVersionEvidence {
  if (versionKind === 'revision') {
    return {
      kind: 'revision',
      expected: expected as number,
      actual: actual as number,
    };
  }
  return {
    kind: 'generation',
    expected: expected as string,
    actual: actual as string,
  };
}

/**
 * Declarative transition request executed exclusively by `runLifecycleTransition`.
 *
 * The owner NEVER supplies `currentState`, `nextState`, `actual` version, raw SQL, or a mutation
 * callback: the runner loads and decodes the current stored row, derives `nextState` from
 * `docs/core/lifecycle-contract.json`, runs synchronous read-only `decide`, executes ONE fixed
 * runner-generated `UPDATE OR ABORT` / `INSERT OR ABORT`, and verifies the stored result.
 */
export interface LifecycleTransitionSpec<
  TObject extends BoundLifecycleObject = BoundLifecycleObject,
  TAuditResult = void,
> {
  readonly object: TObject;
  readonly ownerModule: CoreOwnerModuleId;
  readonly edgeId: LifecycleEdgeId;
  readonly subjectKey: LifecycleSubjectKeyMap[TObject];
  readonly expectedVersion: LifecycleExpectedVersionMap[TObject];
  readonly originalKey: string;
  readonly requestId?: string | null | undefined;
  /** What the edge's guard needs from outside this database. */
  readonly evidence?: LifecycleEvidenceMap[TObject] | undefined;
  readonly decide: RejectAsync<
    (
      tx: StorageReadTx,
      current: LifecycleStoredRowMap[TObject]
    ) => SyncValue<{
      readonly authorized: boolean;
      readonly patch: LifecycleTransitionPatchMap[TObject];
    }>
  >;
  readonly intent?:
    | RejectAsync<
        (
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => SyncValue<Readonly<Record<string, unknown>>>
      >
    | undefined;
  readonly audit?:
    | RejectAsync<
        (
          tx: StorageWriteTx,
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => SyncValue<TAuditResult>
      >
    | undefined;
  readonly committedAt?: string | undefined;
  /** Explicit opt-out ONLY for objects whose contract does not own an original commit. */
  readonly recordOriginalCommit?: boolean | undefined;
}

/**
 * Declarative creation, same-state fact, or stateless-object write executed by `runObjectFactWrite`.
 */
export type ObjectFactWriteSpec<
  TObject extends BoundLifecycleObject = BoundLifecycleObject,
  TStatelessOutput = unknown,
  TAuditResult = void,
> =
  | {
      readonly kind: 'create';
      readonly object: TObject;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectKey: LifecycleSubjectKeyMap[TObject];
      readonly initialState: string;
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly decide: RejectAsync<
        (tx: StorageReadTx) => SyncValue<{
          readonly authorized: boolean;
          readonly data: LifecycleCreateDataMap[TObject];
        }>
      >;
      readonly intent?:
        | RejectAsync<
            (
              created: LifecycleStoredRowMap[TObject]
            ) => SyncValue<Readonly<Record<string, unknown>>>
          >
        | undefined;
      readonly audit?:
        | RejectAsync<
            (tx: StorageWriteTx, created: LifecycleStoredRowMap[TObject]) => SyncValue<TAuditResult>
          >
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    }
  | {
      readonly kind: 'fact';
      readonly object: TObject;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectKey: LifecycleSubjectKeyMap[TObject];
      readonly expectedVersion: LifecycleExpectedVersionMap[TObject];
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly decide: RejectAsync<
        (
          tx: StorageReadTx,
          current: LifecycleStoredRowMap[TObject]
        ) => SyncValue<{
          readonly authorized: boolean;
          readonly patch: LifecycleFactPatchMap[TObject];
        }>
      >;
      readonly intent?:
        | RejectAsync<
            (
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => SyncValue<Readonly<Record<string, unknown>>>
          >
        | undefined;
      readonly audit?:
        | RejectAsync<
            (
              tx: StorageWriteTx,
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => SyncValue<TAuditResult>
          >
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    }
  | {
      readonly kind: 'stateless';
      readonly object: CoreObjectName;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectId: string;
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly committedState: string;
      readonly load: RejectAsync<
        (tx: StorageReadTx) => SyncValue<{
          readonly versionEvidence: LifecycleVersionEvidence;
          readonly liveAuthority: boolean;
        }>
      >;
      readonly apply: RejectAsync<
        (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TStatelessOutput>
      >;
      readonly intent?:
        | RejectAsync<(output: TStatelessOutput) => SyncValue<Readonly<Record<string, unknown>>>>
        | undefined;
      readonly audit?:
        | RejectAsync<(tx: StorageWriteTx, output: TStatelessOutput) => SyncValue<TAuditResult>>
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    };

/**
 * Single exclusive lifecycle transition runner (CR-LIFECYCLE-ENF-1222 Cut 3).
 *
 * Loads the actual stored subject row privately, decodes state & version, derives target state
 * from `docs/core/lifecycle-contract.json`, runs synchronous read-only `decide`, executes ONE
 * runner-generated `UPDATE OR ABORT` or plain `INSERT OR ABORT`, verifies the stored result by
 * indexed read after trigger effects, records `lifecycle_original_commits`, and runs `audit`
 * with zero protected write permits open.
 */
export function runLifecycleTransition<TObject extends BoundLifecycleObject, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: LifecycleTransitionSpec<TObject, TAuditResult>
): {
  readonly gate: VerifiedLifecycleGate;
  readonly before: LifecycleStoredRowMap[TObject];
  readonly after: LifecycleStoredRowMap[TObject];
} {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    const contract = getCoreObjectContract(spec.object);
    const binding = getBindingOrThrow(
      spec.object,
      spec.edgeId
    ) as unknown as DeclarativeLifecycleBinding<TObject>;
    const subjectId = binding.subjectIdOf(spec.subjectKey);
    assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object, spec.edgeId);
    requireProtectedTable(tx, binding.table, contract, spec.edgeId);
    const tracked = requireDeclaredEffect(tx, spec.object, subjectId, spec.expectedVersion);

    const edge = getLifecycleEdgeContract(spec.edgeId);
    if (!edge) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Unknown lifecycle edge ${spec.edgeId}.`,
        spec.edgeId
      );
    }
    if (edge.object !== spec.object) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'object_mismatch',
        `Lifecycle edge ${spec.edgeId} belongs to ${edge.object}, not ${spec.object}.`,
        spec.edgeId
      );
    }
    const nextState = edge.to;

    const readTx = asReadOnlyTx(tx);
    const current = binding.loadCurrent(readTx, spec.subjectKey, spec.edgeId);
    if (!current) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle subject ${spec.object}(${subjectId}) does not exist.`,
        spec.edgeId
      );
    }
    const currentState = binding.decodeState(current, spec.edgeId);
    const actualVersion = binding.decodeVersion(current);

    const decision = (
      spec.decide as (
        tx: StorageReadTx,
        row: LifecycleStoredRowMap[TObject]
      ) => {
        readonly authorized: boolean;
        readonly patch: LifecycleTransitionPatchMap[TObject];
      }
    )(readTx, current);
    assertSynchronousValue(decision);
    if (!decision || typeof decision !== 'object' || typeof decision.authorized !== 'boolean') {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'authority_denied',
        'Lifecycle transition decide() must synchronously return { authorized: boolean, patch }.',
        spec.edgeId
      );
    }
    assertSynchronousValue(decision.patch);

    const gate = verifyLifecycleGate({
      ownerModule: spec.ownerModule,
      object: spec.object,
      edgeId: spec.edgeId,
      originalKey: spec.originalKey,
      currentState,
      nextState,
      versionEvidence: buildVersionEvidence(
        binding.versionKind,
        spec.expectedVersion,
        actualVersion
      ),
      liveAuthority: decision.authorized,
    });

    // `decide` says who may act and what to store. Whether the edge may be taken is the binding's rule,
    // so a caller cannot leave it out.
    const guards = binding.guards as Readonly<
      Partial<Record<LifecycleEdgeId, EdgeGuard<BoundLifecycleObject>>>
    >;
    const unmet = (guards[spec.edgeId] ?? ruleNotWritten)({
      tx: readTx,
      current,
      patch: decision.patch,
      evidence: spec.evidence,
      at: spec.committedAt ?? new Date().toISOString(),
    });
    if (unmet !== null) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle edge ${spec.edgeId} requires ${unmet}.`,
        spec.edgeId
      );
    }

    const built = binding.buildTransitionStatement(
      readTx,
      spec.subjectKey,
      current,
      currentState,
      nextState,
      decision.patch,
      spec.edgeId
    );
    const runResult = executeRunnerStatement(tx, built.permits, built.sql, built.params);
    if (runResult.changes !== 1) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle transition ${spec.edgeId} did not affect exactly one bound subject row.`,
        spec.edgeId
      );
    }

    const after = binding.verifyAfterTransition(
      readTx,
      spec.subjectKey,
      current,
      nextState,
      decision.patch,
      spec.edgeId
    );
    if (tracked) tracked.writtenState = nextState;

    if (spec.recordOriginalCommit !== false) {
      const intent = spec.intent
        ? (
            spec.intent as (
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => Readonly<Record<string, unknown>>
          )(current, after)
        : {
            object: spec.object,
            subjectId,
            edgeId: spec.edgeId,
            nextState,
          };
      assertSynchronousValue(intent);
      writeLifecycleOriginalCommitInTx(tx, {
        originalKey: spec.originalKey,
        ownerModule: spec.ownerModule,
        objectName: spec.object,
        edgeId: spec.edgeId,
        requestId: spec.requestId ?? null,
        committedState: nextState,
        intent,
        committedAt: spec.committedAt ?? new Date().toISOString(),
      });
    }

    if (spec.audit) {
      const auditResult: unknown = (
        spec.audit as (
          tx: StorageWriteTx,
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => unknown
      )(tx, current, after);
      assertSynchronousValue(auditResult);
    }

    assertStorageTxAlive(tx);
    return { gate, before: current, after };
  } catch (error) {
    markStorageTxAborted(tx);
    if (error instanceof Error && error.message.startsWith('LIFECYCLE_BARRIER:')) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        'Lifecycle barrier rejected an unauthorized protected table mutation.',
        spec.edgeId,
        { cause: error }
      );
    }
    throw error;
  }
}

/**
 * Single exclusive creation, same-state fact, and stateless object-fact runner
 * (CR-LIFECYCLE-ENF-1222 Cut 3).
 *
 * Stateful creations and same-state facts execute exclusively through the object's declarative
 * binding (`INSERT OR ABORT` / keyed conditional `UPDATE OR ABORT`) and verify post-write state;
 * stateless objects run only on ordinary non-protected tables under the connection barrier.
 */
export function runObjectFactWrite<TObject extends BoundLifecycleObject, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: Extract<ObjectFactWriteSpec<TObject, never, TAuditResult>, { readonly kind: 'create' }>
): { readonly contract: CoreObjectContract; readonly record: LifecycleStoredRowMap[TObject] };
export function runObjectFactWrite<TObject extends BoundLifecycleObject, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: Extract<ObjectFactWriteSpec<TObject, never, TAuditResult>, { readonly kind: 'fact' }>
): {
  readonly contract: CoreObjectContract;
  readonly before: LifecycleStoredRowMap[TObject];
  readonly after: LifecycleStoredRowMap[TObject];
};
export function runObjectFactWrite<TStatelessOutput, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: Extract<
    ObjectFactWriteSpec<BoundLifecycleObject, TStatelessOutput, TAuditResult>,
    { readonly kind: 'stateless' }
  >
): { readonly contract: CoreObjectContract; readonly output: SyncValue<TStatelessOutput> };
export function runObjectFactWrite<
  TObject extends BoundLifecycleObject,
  TStatelessOutput = unknown,
  TAuditResult = void,
>(
  tx: StorageWriteTx,
  spec: ObjectFactWriteSpec<TObject, TStatelessOutput, TAuditResult>
):
  | { readonly contract: CoreObjectContract; readonly record: LifecycleStoredRowMap[TObject] }
  | {
      readonly contract: CoreObjectContract;
      readonly before: LifecycleStoredRowMap[TObject];
      readonly after: LifecycleStoredRowMap[TObject];
    }
  | { readonly contract: CoreObjectContract; readonly output: SyncValue<TStatelessOutput> } {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    const readTx = asReadOnlyTx(tx);

    if (spec.kind === 'stateless') {
      const contract = getCoreObjectContract(spec.object);
      if (contract.states.length > 0) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'object_mismatch',
          `Stateful lifecycle object ${spec.object} cannot use stateless fact writes.`
        );
      }
      requireNonEmptyId(spec.subjectId, spec.ownerModule, spec.object, 'subjectId');
      assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object);

      const loaded = (
        spec.load as (tx: StorageReadTx) => {
          readonly versionEvidence: LifecycleVersionEvidence;
          readonly liveAuthority: boolean;
        }
      )(readTx);
      assertSynchronousValue(loaded);

      const verified = verifyObjectFactGate({
        ownerModule: spec.ownerModule,
        object: spec.object,
        originalKey: spec.originalKey,
        versionEvidence: loaded.versionEvidence,
        liveAuthority: loaded.liveAuthority,
      });

      const output = (
        spec.apply as (
          tx: StorageWriteTx,
          contract: CoreObjectContract
        ) => SyncValue<TStatelessOutput>
      )(tx, verified);
      assertSynchronousValue(output);

      if (spec.recordOriginalCommit !== false) {
        const intent = spec.intent
          ? (spec.intent as (out: TStatelessOutput) => Readonly<Record<string, unknown>>)(
              output as TStatelessOutput
            )
          : {
              object: spec.object,
              subjectId: spec.subjectId,
              state: spec.committedState,
            };
        assertSynchronousValue(intent);
        writeLifecycleOriginalCommitInTx(tx, {
          originalKey: spec.originalKey,
          ownerModule: spec.ownerModule,
          objectName: spec.object,
          edgeId: null,
          requestId: spec.requestId ?? null,
          committedState: spec.committedState,
          intent,
          committedAt: spec.committedAt ?? new Date().toISOString(),
        });
      }

      if (spec.audit) {
        const auditResult: unknown = (
          spec.audit as (tx: StorageWriteTx, out: TStatelessOutput) => unknown
        )(tx, output as TStatelessOutput);
        assertSynchronousValue(auditResult);
      }

      assertStorageTxAlive(tx);
      return { contract: verified, output };
    }

    const contract = getCoreObjectContract(spec.object);
    const binding = getBindingOrThrow(
      spec.object
    ) as unknown as DeclarativeLifecycleBinding<TObject>;
    const subjectId = binding.subjectIdOf(spec.subjectKey);
    assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object);
    requireProtectedTable(tx, binding.table, contract);
    const tracked = requireDeclaredEffect(
      tx,
      spec.object,
      subjectId,
      spec.kind === 'create' ? undefined : spec.expectedVersion
    );

    if (spec.kind === 'create') {
      if (!binding.initialStates.includes(spec.initialState)) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'state_mismatch',
          `Object ${spec.object} cannot be created directly in state ${spec.initialState}.`
        );
      }
      const existingRowPresent = binding.hasPriorRecord(readTx, spec.subjectKey);
      const decision = (
        spec.decide as (tx: StorageReadTx) => {
          readonly authorized: boolean;
          readonly data: LifecycleCreateDataMap[TObject];
        }
      )(readTx);
      assertSynchronousValue(decision);
      if (!decision || typeof decision !== 'object' || typeof decision.authorized !== 'boolean') {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'authority_denied',
          'Object creation decide() must synchronously return { authorized: boolean, data }.'
        );
      }
      assertSynchronousValue(decision.data);

      const verified = verifyObjectFactGate({
        ownerModule: spec.ownerModule,
        object: spec.object,
        originalKey: spec.originalKey,
        versionEvidence: { kind: 'initial', existingRowPresent },
        liveAuthority: decision.authorized,
      });

      const built = binding.buildCreateStatement(
        readTx,
        spec.subjectKey,
        spec.initialState,
        decision.data
      );
      const runResult = executeRunnerStatement(tx, built.permits, built.sql, built.params);
      if (runResult.changes !== 1) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'state_mismatch',
          `Object creation for ${spec.object} did not insert its bound subject row.`
        );
      }

      const created = binding.verifyCreated(
        readTx,
        spec.subjectKey,
        spec.initialState,
        decision.data
      );
      if (tracked) tracked.writtenState = spec.initialState;

      if (spec.recordOriginalCommit !== false) {
        const intent = spec.intent
          ? (
              spec.intent as (
                row: LifecycleStoredRowMap[TObject]
              ) => Readonly<Record<string, unknown>>
            )(created)
          : {
              object: spec.object,
              subjectId,
              state: spec.initialState,
            };
        assertSynchronousValue(intent);
        writeLifecycleOriginalCommitInTx(tx, {
          originalKey: spec.originalKey,
          ownerModule: spec.ownerModule,
          objectName: spec.object,
          edgeId: null,
          requestId: spec.requestId ?? null,
          committedState: spec.initialState,
          intent,
          committedAt: spec.committedAt ?? new Date().toISOString(),
        });
      }

      if (spec.audit) {
        const auditResult: unknown = (
          spec.audit as (tx: StorageWriteTx, row: LifecycleStoredRowMap[TObject]) => unknown
        )(tx, created);
        assertSynchronousValue(auditResult);
      }

      assertStorageTxAlive(tx);
      return { contract: verified, record: created };
    }

    // `kind: 'fact'` — same-state non-edge mutation on an existing bound stateful object.
    const current = binding.loadCurrent(readTx, spec.subjectKey);
    if (!current) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Object ${spec.object}(${subjectId}) does not exist.`
      );
    }
    const currentState = binding.decodeState(current);
    const actualVersion = binding.decodeVersion(current);

    const decision = (
      spec.decide as (
        tx: StorageReadTx,
        row: LifecycleStoredRowMap[TObject]
      ) => {
        readonly authorized: boolean;
        readonly patch: LifecycleFactPatchMap[TObject];
      }
    )(readTx, current);
    assertSynchronousValue(decision);
    if (!decision || typeof decision !== 'object' || typeof decision.authorized !== 'boolean') {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'authority_denied',
        'Object fact write decide() must synchronously return { authorized: boolean, patch }.'
      );
    }
    assertSynchronousValue(decision.patch);

    const verified = verifyObjectFactGate({
      ownerModule: spec.ownerModule,
      object: spec.object,
      originalKey: spec.originalKey,
      versionEvidence: buildVersionEvidence(
        binding.versionKind,
        spec.expectedVersion,
        actualVersion
      ),
      liveAuthority: decision.authorized,
    });

    const built = binding.buildFactStatement(
      readTx,
      spec.subjectKey,
      current,
      currentState,
      decision.patch
    );
    const runResult = executeRunnerStatement(tx, built.permits, built.sql, built.params);
    if (runResult.changes !== 1) {
      throw new LifecycleGateError(
        contract.ownerModule,
        spec.object,
        'state_mismatch',
        `Fact write on ${spec.object} did not affect its bound subject row.`
      );
    }

    const after = binding.verifyAfterFact(
      readTx,
      spec.subjectKey,
      current,
      currentState,
      decision.patch
    );
    if (tracked) tracked.writtenState = currentState;

    if (spec.recordOriginalCommit !== false) {
      const intent = spec.intent
        ? (
            spec.intent as (
              before: LifecycleStoredRowMap[TObject],
              after: LifecycleStoredRowMap[TObject]
            ) => Readonly<Record<string, unknown>>
          )(current, after)
        : {
            object: spec.object,
            subjectId,
            state: currentState,
          };
      assertSynchronousValue(intent);
      writeLifecycleOriginalCommitInTx(tx, {
        originalKey: spec.originalKey,
        ownerModule: spec.ownerModule,
        objectName: spec.object,
        edgeId: null,
        requestId: spec.requestId ?? null,
        committedState: currentState,
        intent,
        committedAt: spec.committedAt ?? new Date().toISOString(),
      });
    }

    if (spec.audit) {
      const auditResult: unknown = (
        spec.audit as (
          tx: StorageWriteTx,
          before: LifecycleStoredRowMap[TObject],
          after: LifecycleStoredRowMap[TObject]
        ) => unknown
      )(tx, current, after);
      assertSynchronousValue(auditResult);
    }

    assertStorageTxAlive(tx);
    return { contract: verified, before: current, after };
  } catch (error) {
    markStorageTxAborted(tx);
    if (error instanceof Error && error.message.startsWith('LIFECYCLE_BARRIER:')) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        'Lifecycle barrier rejected an unauthorized protected table mutation.',
        undefined,
        { cause: error }
      );
    }
    throw error;
  }
}

/** Input for appending one immutable co-resident `kind = 'event'` row in `control_product_entries`. */
export interface AppendControlProductEventInput {
  readonly turnId: string;
  readonly eventId: string;
  readonly sequence?: number | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata?: Readonly<Record<string, unknown>> | null | undefined;
}

/**
 * Exclusive runner append primitive for co-resident `kind = 'event'` rows in the protected mixed
 * table `control_product_entries` (CR-LIFECYCLE-ENF-1222). Enforces append-only `INSERT OR ABORT`
 * discipline and never permits writing or reclassifying `kind = 'item'` rows.
 */
export function appendControlProductEvent(
  tx: StorageWriteTx,
  input: AppendControlProductEventInput
): StoredControlEventRow {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    assertHistoryRecordWriter(tx, 'Item');
    if (!isProtectedTableOnTx(tx, 'control_product_entries')) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    const turnId = requireNonEmptyId(input.turnId, 'History', 'Item', 'turnId');
    const eventId = requireNonEmptyId(input.eventId, 'History', 'Item', 'eventId');
    const contentObj = requirePlainJsonObject(input.content, 'History', 'Item', 'event content');
    const identityObj = requirePlainJsonObject(input.identity, 'History', 'Item', 'event identity');
    const readMetadataJson =
      input.readMetadata === undefined || input.readMetadata === null
        ? null
        : JSON.stringify(
            requirePlainJsonObject(input.readMetadata, 'History', 'Item', 'event readMetadata')
          );

    const readTx = asReadOnlyTx(tx);
    const existing = readTx.get(
      `SELECT 1 FROM control_product_entries WHERE kind = 'event' AND id = ? LIMIT 1`,
      eventId
    );
    if (existing !== undefined) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Control product event ${eventId} already exists.`
      );
    }
    const sequence = resolveNextItemSequence(readTx, 'event', turnId, input.sequence, 'Item');
    const result = executeRunnerStatement(
      tx,
      [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      `INSERT OR ABORT INTO control_product_entries (
         kind, turn_id, sequence, id, revision, schema_version,
         content_json, identity_json, read_metadata_json
       ) VALUES ('event', ?, ?, ?, 1, 1, ?, ?, ?)`,
      [
        turnId,
        sequence,
        eventId,
        JSON.stringify(contentObj),
        JSON.stringify(identityObj),
        readMetadataJson,
      ]
    );
    if (result.changes !== 1) {
      throw new ControlStoreWorkerError('constraint', 'not-committed');
    }
    const created = readTx.get<StoredControlEventRow>(
      `SELECT ${SELECT_STORED_ITEM_COLUMNS}
       FROM control_product_entries
       WHERE kind = 'event' AND id = ? AND revision = 1 AND is_current = 1`,
      eventId
    );
    if (!created || created.kind !== 'event' || created.turn_id !== turnId) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    noteGrownTurnStream(tx, turnId);
    assertStorageTxAlive(tx);
    return created;
  } catch (error) {
    markStorageTxAborted(tx);
    throw error;
  }
}

/** Threads and Turn events have no lifecycle edge; only a History operation on their database writes them. */
function assertHistoryRecordWriter(tx: StorageWriteTx, object: 'Item' | 'Thread'): void {
  const binding = getStorageTxBinding(tx);
  if (
    binding &&
    (binding.ownerModule !== 'History' ||
      (binding.scope !== 'workspace' && binding.scope !== 'core'))
  ) {
    throw new LifecycleGateError(
      'History',
      object,
      'owner_mismatch',
      'Only a History operation may write Threads and Turn events.'
    );
  }
}

/** New record of one Thread. Revision 0 creates it. */
export interface WriteThreadRecordInput {
  readonly threadId: string;
  readonly expectedRevision: number;
  readonly record: Readonly<Record<string, unknown>>;
}

/**
 * Creates or replaces the record of one Thread, and returns its new revision.
 *
 * The Agent and Task states in the same row belong to their own lifecycle objects, so this write
 * never touches them.
 */
export function writeThreadRecord(tx: StorageWriteTx, input: WriteThreadRecordInput): number {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    assertHistoryRecordWriter(tx, 'Thread');
    if (!isProtectedTableOnTx(tx, 'control_threads')) {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    const threadId = requireNonEmptyId(input.threadId, 'History', 'Thread', 'threadId');
    const record = requirePlainJsonObject(input.record, 'History', 'Thread', 'record');
    const owner = record.owner as { kind?: unknown; workspaceId?: unknown } | undefined;
    const workspaceId = owner?.kind === 'workspace' ? owner.workspaceId : null;
    if (record.id !== threadId || (owner?.kind !== 'workspace' && owner?.kind !== 'server')) {
      throw new LifecycleGateError(
        'History',
        'Thread',
        'object_mismatch',
        'Thread record disagrees with its identity.'
      );
    }
    const json = JSON.stringify(record);
    const revision = input.expectedRevision + 1;
    const result =
      input.expectedRevision === 0
        ? executeRunnerStatement(
            tx,
            [{ table: 'control_threads', action: 'INSERT' }],
            `INSERT OR ABORT INTO control_threads
               (id, workspace_id, status, schema_version, revision, record_json)
             VALUES (?, ?, ?, 1, 1, ?)`,
            [threadId, workspaceId as string | null, record.status as string, json]
          )
        : executeRunnerStatement(
            tx,
            [{ table: 'control_threads', action: 'UPDATE' }],
            `UPDATE OR ABORT control_threads SET status = ?, revision = ?, record_json = ?
             WHERE id = ? AND workspace_id IS ? AND revision = ?`,
            [
              record.status as string,
              revision,
              json,
              threadId,
              workspaceId as string | null,
              input.expectedRevision,
            ]
          );
    if (result.changes !== 1) {
      throw new LifecycleGateError(
        'History',
        'Thread',
        'revision_conflict',
        'Thread changed since it was read.'
      );
    }
    assertStorageTxAlive(tx);
    return revision;
  } catch (error) {
    markStorageTxAborted(tx);
    throw error;
  }
}
