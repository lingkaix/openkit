import {
  type CommitOutcome,
  type CoreObjectContract,
  type CoreObjectName,
  type CoreOwnerModuleId,
  getCoreObjectContract,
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
  enterLifecycleGuard,
  exitLifecycleGuard,
  getStorageTxBinding,
  getStorageTxMutationCount,
  hasEnforceableLifecycleGuard,
  isActiveStorageWriteTx,
  isLifecycleObjectGuardedOnTx,
  markStorageTxAborted,
  type StorageReadTx,
  type StorageWriteTx,
  type SyncValue,
} from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { WorkspaceDb } from './db.js';
import { serverStoragePath } from './fs-layout.js';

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
// Single table-driven lifecycle & object-fact runners (CR-STORAGE-INV-1222 #3, #4, #5)
// ---------------------------------------------------------------------------

/** Permitted initial creation states for the 11 lifecycle objects in `docs/core/lifecycle-contract.json`. */
const INITIAL_CREATION_STATES: Readonly<Partial<Record<CoreObjectName, readonly string[]>>> = {
  Workspace: ['Active', 'Restoring'],
  Host: ['Online'],
  Sandbox: ['Allocating'],
  SandboxParticipant: ['Claimed'],
  Volume: ['Ready'],
  Agent: ['Active', 'Stopped'],
  Turn: ['Queued'],
  Item: ['Open', 'Complete'],
  Gate: ['Pending'],
  Task: ['Blocked', 'Active'],
  Goal: ['Blocked', 'Active'],
};

function assertStoreMatchesScope(
  objectContract: CoreObjectContract,
  scope: 'core' | 'workspace' | 'user' | 'app' | 'nanohost',
  edgeId?: LifecycleEdgeId
): void {
  if (objectContract.store === 'Deployment DB' && scope !== 'core') {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      objectContract.name,
      'owner_mismatch',
      `Object ${objectContract.name} belongs to Deployment DB (core), not ${scope}.`,
      edgeId
    );
  }
  if (
    (objectContract.store === 'Workspace DB' ||
      objectContract.store === 'Core Stream Buffer + Workspace DB Checkpoint') &&
    objectContract.states.length > 0 &&
    scope !== 'workspace'
  ) {
    throw new LifecycleGateError(
      objectContract.ownerModule,
      objectContract.name,
      'owner_mismatch',
      `Object ${objectContract.name} belongs to Workspace DB, not ${scope}.`,
      edgeId
    );
  }
}

function assertEnforceableLifecycleGuard(
  tx: StorageWriteTx,
  contract: CoreObjectContract,
  edgeId?: LifecycleEdgeId
): void {
  if (contract.states.length === 0) return;
  if (
    !hasEnforceableLifecycleGuard(contract.name) ||
    !isLifecycleObjectGuardedOnTx(tx, contract.name)
  ) {
    throw new LifecycleGateError(
      contract.ownerModule,
      contract.name,
      'object_mismatch',
      `Lifecycle object ${contract.name} has no enforceable subject guard on this database.`,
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
  assertStoreMatchesScope(contract, binding.scope, edgeId);
}

/** Applied result returned by a lifecycle transition `apply` callback, proving actual row mutation. */
export interface LifecycleTransitionApplyResult<TOutput> {
  readonly output: SyncValue<TOutput>;
  readonly changedRows: number;
}

/**
 * Facts supplied by an object owner to execute one lifecycle edge through the single
 * table-driven runner over `docs/core/lifecycle-contract.json` (`verifyLifecycleGate`).
 *
 * Every callback is strictly synchronous (compile-time and runtime) and receives only
 * restricted, transaction-bound handles (`StorageReadTx` for `load`/`authorize`, `StorageWriteTx`
 * for `apply`/`audit`).
 */
export interface LifecycleTransitionSpec<TRow, TOutput, TAuditResult = void> {
  readonly object: CoreObjectName;
  readonly ownerModule: CoreOwnerModuleId;
  readonly edgeId: LifecycleEdgeId;
  readonly subjectId: string;
  readonly originalKey: string;
  readonly requestId?: string | null | undefined;
  readonly nextState: string;
  readonly load: (tx: StorageReadTx) => {
    readonly row: TRow;
    readonly currentState: string;
    readonly versionEvidence: LifecycleVersionEvidence;
  };
  readonly authorize: (tx: StorageReadTx, row: TRow) => boolean;
  readonly apply: (
    tx: StorageWriteTx,
    row: TRow,
    gate: VerifiedLifecycleGate
  ) => LifecycleTransitionApplyResult<TOutput>;
  readonly intent?: ((row: TRow, output: TOutput) => Readonly<Record<string, unknown>>) | undefined;
  readonly audit?:
    | ((tx: StorageWriteTx, row: TRow, output: TOutput) => SyncValue<TAuditResult>)
    | undefined;
  readonly committedAt?: string | undefined;
  /** Explicit opt-out ONLY for objects whose contract does not own an original commit. */
  readonly recordOriginalCommit?: boolean | undefined;
}

/**
 * Facts supplied by an object owner for initial object creation (`kind: 'create'`) or non-state
 * fact mutation (`kind: 'fact'`). Lifecycle state transitions MUST use `runLifecycleTransition`.
 */
export type ObjectFactWriteSpec<TOutput, TAuditResult = void> =
  | {
      readonly kind: 'create';
      readonly object: CoreObjectName;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectId: string;
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly committedState: string;
      readonly load: (tx: StorageReadTx) => {
        readonly versionEvidence: {
          readonly kind: 'initial';
          readonly existingRowPresent: boolean;
        };
        readonly liveAuthority: boolean;
      };
      readonly apply: (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TOutput>;
      readonly intent?: ((output: TOutput) => Readonly<Record<string, unknown>>) | undefined;
      readonly audit?:
        | ((tx: StorageWriteTx, output: TOutput) => SyncValue<TAuditResult>)
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    }
  | {
      readonly kind: 'fact';
      readonly object: CoreObjectName;
      readonly ownerModule: CoreOwnerModuleId;
      readonly subjectId: string;
      readonly originalKey: string;
      readonly requestId?: string | null | undefined;
      readonly committedState: string;
      readonly load: (tx: StorageReadTx) => {
        readonly currentState: string;
        readonly versionEvidence: LifecycleVersionEvidence;
        readonly liveAuthority: boolean;
      };
      readonly apply: (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TOutput>;
      /** Reads the subject's persisted lifecycle state after `apply`; must equal `load.currentState`. */
      readonly readStateAfter: (tx: StorageReadTx) => string;
      readonly intent?: ((output: TOutput) => Readonly<Record<string, unknown>>) | undefined;
      readonly audit?:
        | ((tx: StorageWriteTx, output: TOutput) => SyncValue<TAuditResult>)
        | undefined;
      readonly committedAt?: string | undefined;
      readonly recordOriginalCommit?: boolean | undefined;
    };

function requireLifecycleOriginalCommitsTable(tx: StorageReadTx): void {
  const present =
    tx.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lifecycle_original_commits'`
    ) !== undefined;
  if (!present) {
    throw new ControlStoreWorkerError('integrity', 'not-committed');
  }
}

function writeLifecycleOriginalCommitInTx(
  tx: StorageWriteTx,
  input: DurableOriginalCommitInput
): void {
  requireLifecycleOriginalCommitsTable(tx);
  const intentJson = JSON.stringify(input.intent);
  const receiptDigest = input.receiptDigest ?? sha256CanonicalJson(input.intent);
  const result = tx.run(
    `INSERT INTO lifecycle_original_commits (
       original_key, owner_module, object_name, edge_id, request_id,
       committed_state, intent_json, receipt_digest, committed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.originalKey,
    input.ownerModule,
    input.objectName,
    input.edgeId ?? null,
    input.requestId ?? null,
    input.committedState,
    intentJson,
    receiptDigest,
    input.committedAt
  );
  if (result.changes !== 1) {
    throw new ControlStoreWorkerError('constraint', 'not-committed');
  }
}

/**
 * Single table-driven lifecycle transition runner (CR-STORAGE-INV-1222 #3, #4, #5).
 *
 * Enforces inside the active `ControlStore.write` transaction:
 * - active restricted participant handle (never opens a second transaction)
 * - registry owner, declared object, and store binding
 * - read-only `load` and `authorize`, synchronous check on every callback including `audit`
 * - `verifyLifecycleGate` against `docs/core/lifecycle-contract.json`
 * - non-zero actual conditional SQL row mutation (`changedRows >= 1` AND real SQLite changes > 0)
 * - mandatory `lifecycle_original_commits` write unless explicitly opted out (zero silent skip)
 * - transaction poisoning on any failure so partial effects cannot survive even if caught.
 */
export function runLifecycleTransition<TRow, TOutput, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: LifecycleTransitionSpec<TRow, TOutput, TAuditResult>
): { readonly gate: VerifiedLifecycleGate; readonly output: SyncValue<TOutput> } {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    if (typeof spec.subjectId !== 'string' || spec.subjectId.trim().length === 0) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'object_mismatch',
        'Lifecycle transition requires a non-empty subjectId.',
        spec.edgeId
      );
    }
    assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object, spec.edgeId);

    const readTx = asReadOnlyTx(tx);
    const loaded = (
      spec.load as (tx: StorageReadTx) => {
        readonly row: TRow;
        readonly currentState: string;
        readonly versionEvidence: LifecycleVersionEvidence;
      }
    )(readTx);
    assertSynchronousValue(loaded);

    const liveAuthority = (spec.authorize as (tx: StorageReadTx, row: TRow) => boolean)(
      readTx,
      loaded.row
    );
    assertSynchronousValue(liveAuthority);
    if (typeof liveAuthority !== 'boolean') {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'authority_denied',
        'Lifecycle transition authority check must return a boolean.',
        spec.edgeId
      );
    }

    const gate = verifyLifecycleGate({
      ownerModule: spec.ownerModule,
      object: spec.object,
      edgeId: spec.edgeId,
      originalKey: spec.originalKey,
      currentState: loaded.currentState,
      nextState: spec.nextState,
      versionEvidence: loaded.versionEvidence,
      liveAuthority,
    });
    assertEnforceableLifecycleGuard(tx, gate.objectContract, spec.edgeId);

    const beforeMutations = getStorageTxMutationCount(tx);
    const { guardId } = enterLifecycleGuard(tx, {
      object: spec.object,
      subjectId: spec.subjectId,
      expectedFrom: loaded.currentState,
      expectedTo: spec.nextState,
      mode: 'transition',
    });
    let applyResult: LifecycleTransitionApplyResult<TOutput>;
    let touched = 0;
    try {
      applyResult = (
        spec.apply as (
          tx: StorageWriteTx,
          row: TRow,
          gate: VerifiedLifecycleGate
        ) => LifecycleTransitionApplyResult<TOutput>
      )(tx, loaded.row, gate);
      assertSynchronousValue(applyResult);
    } finally {
      touched = exitLifecycleGuard(tx, guardId);
    }
    if (
      !applyResult ||
      typeof applyResult !== 'object' ||
      !Number.isSafeInteger(applyResult.changedRows) ||
      applyResult.changedRows < 1
    ) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle transition ${spec.edgeId} reported zero changed rows.`,
        spec.edgeId
      );
    }
    assertSynchronousValue(applyResult.output);
    if (getStorageTxMutationCount(tx) <= beforeMutations) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle transition ${spec.edgeId} executed zero row mutations.`,
        spec.edgeId
      );
    }
    if (touched !== 1) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        `Lifecycle transition ${spec.edgeId} did not transition its declared subject row.`,
        spec.edgeId
      );
    }

    if (spec.recordOriginalCommit !== false) {
      const intent = spec.intent
        ? (spec.intent as (row: TRow, output: TOutput) => Readonly<Record<string, unknown>>)(
            loaded.row,
            applyResult.output as TOutput
          )
        : {
            object: spec.object,
            subjectId: spec.subjectId,
            edgeId: spec.edgeId,
            nextState: spec.nextState,
          };
      assertSynchronousValue(intent);
      writeLifecycleOriginalCommitInTx(tx, {
        originalKey: spec.originalKey,
        ownerModule: spec.ownerModule,
        objectName: spec.object,
        edgeId: spec.edgeId,
        requestId: spec.requestId ?? null,
        committedState: spec.nextState,
        intent,
        committedAt: spec.committedAt ?? new Date().toISOString(),
      });
    }

    if (spec.audit) {
      const auditResult: unknown = (
        spec.audit as (tx: StorageWriteTx, row: TRow, output: TOutput) => unknown
      )(tx, loaded.row, applyResult.output as TOutput);
      assertSynchronousValue(auditResult);
    }

    assertStorageTxAlive(tx);
    return { gate, output: applyResult.output };
  } catch (error) {
    markStorageTxAborted(tx);
    if (error instanceof Error && error.message.startsWith('LIFECYCLE_GUARD:')) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        'Lifecycle guard rejected an unauthorized or mismatched subject state change.',
        spec.edgeId,
        { cause: error }
      );
    }
    throw error;
  }
}

/**
 * Single object-fact creation or non-state fact runner backed by `verifyObjectFactGate`
 * (CR-STORAGE-INV-1222 #3, #4, #5).
 *
 * Refuses fabricated lifecycle state transitions:
 * - `kind: 'create'` requires `versionEvidence.kind === 'initial'` and a legal initial creation state.
 * - `kind: 'fact'` requires persisted lifecycle state to remain unchanged across `apply`.
 */
export function runObjectFactWrite<TOutput, TAuditResult = void>(
  tx: StorageWriteTx,
  spec: ObjectFactWriteSpec<TOutput, TAuditResult>
): { readonly contract: CoreObjectContract; readonly output: SyncValue<TOutput> } {
  if (!isActiveStorageWriteTx(tx)) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  try {
    assertStorageTxAlive(tx);
    if (typeof spec.subjectId !== 'string' || spec.subjectId.trim().length === 0) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'object_mismatch',
        'Object fact write requires a non-empty subjectId.'
      );
    }
    assertTxBindingAllowsObject(tx, spec.ownerModule, spec.object);

    const readTx = asReadOnlyTx(tx);
    const loaded = (
      spec.load as (tx: StorageReadTx) => {
        readonly currentState?: string;
        readonly versionEvidence: LifecycleVersionEvidence;
        readonly liveAuthority: boolean;
      }
    )(readTx);
    assertSynchronousValue(loaded);

    const contract = verifyObjectFactGate({
      ownerModule: spec.ownerModule,
      object: spec.object,
      originalKey: spec.originalKey,
      versionEvidence: loaded.versionEvidence,
      liveAuthority: loaded.liveAuthority,
    });
    assertEnforceableLifecycleGuard(tx, contract);

    if (spec.kind === 'create') {
      if (loaded.versionEvidence.kind !== 'initial') {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'missing_version_evidence',
          `Object creation for ${spec.object} requires initial version evidence.`
        );
      }
      if (contract.states.length > 0) {
        const allowedInitial = INITIAL_CREATION_STATES[spec.object] ?? [];
        if (!allowedInitial.includes(spec.committedState)) {
          throw new LifecycleGateError(
            contract.ownerModule,
            spec.object,
            'state_mismatch',
            `Object ${spec.object} cannot be created directly in state ${spec.committedState}.`
          );
        }
      }
    } else {
      if (contract.states.length > 0) {
        if (
          typeof loaded.currentState !== 'string' ||
          spec.committedState !== loaded.currentState
        ) {
          throw new LifecycleGateError(
            contract.ownerModule,
            spec.object,
            'state_mismatch',
            `Fact write on ${spec.object} cannot change lifecycle state (${String(loaded.currentState)} -> ${spec.committedState}).`
          );
        }
        if (spec.object === 'Item' && loaded.currentState === 'Complete') {
          throw new LifecycleGateError(
            contract.ownerModule,
            spec.object,
            'terminal_state_immutable',
            'Completed Item is immutable and cannot accept further revisions.'
          );
        }
      }
    }

    const beforeMutations = getStorageTxMutationCount(tx);
    let output: SyncValue<TOutput>;
    if (spec.kind === 'create') {
      if (contract.states.length > 0) {
        const { guardId } = enterLifecycleGuard(tx, {
          object: spec.object,
          subjectId: spec.subjectId,
          expectedFrom: null,
          expectedTo: spec.committedState,
          mode: 'create',
        });
        let touched = 0;
        try {
          output = (
            spec.apply as (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TOutput>
          )(tx, contract);
          assertSynchronousValue(output);
        } finally {
          touched = exitLifecycleGuard(tx, guardId);
        }
        if (getStorageTxMutationCount(tx) <= beforeMutations) {
          throw new LifecycleGateError(
            contract.ownerModule,
            spec.object,
            'state_mismatch',
            `Object creation for ${spec.object} executed zero row mutations.`
          );
        }
        if (touched !== 1) {
          throw new LifecycleGateError(
            contract.ownerModule,
            spec.object,
            'state_mismatch',
            `Object creation for ${spec.object} did not create its declared subject row.`
          );
        }
      } else {
        output = (
          spec.apply as (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TOutput>
        )(tx, contract);
        assertSynchronousValue(output);
        if (getStorageTxMutationCount(tx) <= beforeMutations) {
          throw new LifecycleGateError(
            contract.ownerModule,
            spec.object,
            'state_mismatch',
            `Object creation for ${spec.object} executed zero row mutations.`
          );
        }
      }
    } else if (contract.states.length > 0 && spec.object === 'Item') {
      const { guardId } = enterLifecycleGuard(tx, {
        object: spec.object,
        subjectId: spec.subjectId,
        expectedFrom: loaded.currentState!,
        expectedTo: spec.committedState,
        mode: 'fact',
      });
      let touched = 0;
      try {
        output = (
          spec.apply as (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TOutput>
        )(tx, contract);
        assertSynchronousValue(output);
      } finally {
        touched = exitLifecycleGuard(tx, guardId);
      }
      if (touched !== 1) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'state_mismatch',
          `Fact write on ${spec.object} did not append a revision for its declared subject.`
        );
      }
    } else {
      output = (
        spec.apply as (tx: StorageWriteTx, contract: CoreObjectContract) => SyncValue<TOutput>
      )(tx, contract);
      assertSynchronousValue(output);
    }

    if (spec.kind === 'fact' && contract.states.length > 0) {
      const stateAfter = (spec.readStateAfter as (tx: StorageReadTx) => string)(readTx);
      assertSynchronousValue(stateAfter);
      if (stateAfter !== loaded.currentState) {
        throw new LifecycleGateError(
          contract.ownerModule,
          spec.object,
          'state_mismatch',
          `Fact write on ${spec.object} illegally altered lifecycle state (${String(loaded.currentState)} -> ${stateAfter}).`
        );
      }
    }

    if (spec.recordOriginalCommit !== false) {
      const intent = spec.intent
        ? (spec.intent as (output: TOutput) => Readonly<Record<string, unknown>>)(output as TOutput)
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
      const auditResult: unknown = (spec.audit as (tx: StorageWriteTx, output: TOutput) => unknown)(
        tx,
        output as TOutput
      );
      assertSynchronousValue(auditResult);
    }

    assertStorageTxAlive(tx);
    return { contract, output };
  } catch (error) {
    markStorageTxAborted(tx);
    if (error instanceof Error && error.message.startsWith('LIFECYCLE_GUARD:')) {
      throw new LifecycleGateError(
        spec.ownerModule,
        spec.object,
        'state_mismatch',
        'Lifecycle guard rejected an unauthorized or mismatched subject state change.',
        undefined,
        { cause: error }
      );
    }
    throw error;
  }
}
