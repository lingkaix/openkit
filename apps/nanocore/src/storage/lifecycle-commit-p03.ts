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
  type RejectAsync,
  type RunnerWritePermit,
  type SqlPrimitive,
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
// Exclusive lifecycle & object-fact runner (CR-LIFECYCLE-ENF-1222 Cut 3)
// ---------------------------------------------------------------------------
//
// Owners supply ONLY a bound subject key, expected version, synchronous read-only
// `decide` predicate, and typed data. This runner owns every write to protected
// lifecycle tables (`pending_requests`, `control_turns`, `control_product_entries`)
// and `lifecycle_original_commits`, generating fixed `UPDATE OR ABORT` or plain
// `INSERT OR ABORT` statements from declarative per-object bindings and verifying
// the stored post-trigger state by indexed read before certifying success.

/** Stateful lifecycle objects currently bound with declarative storage representations. */
export type BoundLifecycleObject = 'Gate' | 'Turn' | 'Item';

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

/** Canonical stored `pending_requests` row loaded privately by the runner. */
export interface StoredGateRow {
  readonly request_id: string;
  readonly workspace_id: string;
  readonly thread_id: string;
  readonly raising_turn_id: string;
  readonly request_item_id: string;
  readonly kind: 'approval' | 'user-input';
  readonly requester_kind:
    | 'worker'
    | 'assistant'
    | 'coordinator'
    | 'person'
    | 'automation'
    | 'external-agent';
  readonly agent_id: string | null;
  readonly launch_id: string | null;
  readonly responsible_user_id: string;
  readonly state: 'pending' | 'resolved' | 'ended';
  readonly resolution: 'granted' | 'denied' | 'answered' | null;
  readonly deciding_actor_kind: 'user' | 'system' | null;
  readonly deciding_actor_id: string | null;
  readonly deciding_actor_context_json: string | null;
  readonly decided_at: string | null;
  readonly answer_map_json: string | null;
  readonly ending: 'withdrawn' | 'invalidated' | null;
  readonly invalidating_event: string | null;
  readonly ending_actor_kind: 'user' | 'system' | null;
  readonly ending_actor_id: string | null;
  readonly ended_at: string | null;
  readonly server_id: string | null;
  readonly catalog_revision: string | null;
  readonly schema_snapshot_id: string | null;
  readonly tool_name: string | null;
  readonly canonical_arguments_json: string | null;
  readonly arguments_digest: string | null;
  readonly package_digest: string | null;
  readonly policy_decision_id: string | null;
  readonly authorization_context_json: string | null;
  readonly governed_intent_json: string | null;
  readonly questions_json: string | null;
  readonly approval_kind: 'permission' | 'destructive-action' | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly claim: 'unclaimed' | 'claimed' | 'finished';
  readonly execution_call_id: string | null;
  readonly disposition:
    | 'approved-executed'
    | 'denied-not-executed'
    | 'execution-error'
    | 'outcome-unknown'
    | null;
  readonly disposition_reason: string | null;
  readonly held_result_json: string | null;
  readonly publication_turn_id: string | null;
  readonly invalidation_turn_id: string | null;
  readonly delivery: 'undelivered' | 'frozen' | 'delivered' | 'delivery-unknown' | 'closed-out';
  readonly delivery_turn_id: string | null;
  readonly delivery_cause: 'outcome' | 'carried' | null;
  readonly assistant_handoff_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** Canonical stored `control_turns` row loaded privately by the runner. */
export interface StoredTurnRow {
  readonly id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly schema_version: number;
  readonly revision: number;
  readonly record_json: string;
  readonly admission_order: number;
  readonly thread_read_order: number;
}

/** Canonical stored `control_product_entries` Item row loaded privately by the runner. */
export interface StoredItemRow {
  readonly kind: 'item';
  readonly turn_id: string;
  readonly sequence: number;
  readonly id: string;
  readonly revision: number;
  readonly schema_version: number;
  readonly content_json: string;
  readonly identity_json: string;
  readonly read_metadata_json: string | null;
  readonly is_current: number;
  readonly turn_admission_order: number;
  readonly item_order: number;
}

/** Canonical stored `control_product_entries` Event row loaded privately by the runner. */
export interface StoredControlEventRow {
  readonly kind: 'event';
  readonly turn_id: string;
  readonly sequence: number;
  readonly id: string;
  readonly revision: number;
  readonly schema_version: number;
  readonly content_json: string;
  readonly identity_json: string;
  readonly read_metadata_json: string | null;
  readonly is_current: number;
  readonly turn_admission_order: number;
  readonly item_order: number;
}

/** Typed maps for the declarative bindings of currently bound stateful objects. */
export interface LifecycleStoredRowMap {
  readonly Gate: StoredGateRow;
  readonly Turn: StoredTurnRow;
  readonly Item: StoredItemRow;
}

export interface LifecycleSubjectKeyMap {
  readonly Gate: { readonly requestId: string };
  readonly Turn: { readonly id: string };
  readonly Item: { readonly id: string };
}

export interface LifecycleExpectedVersionMap {
  readonly Gate: string;
  readonly Turn: number;
  readonly Item: number;
}

export interface GateCreateData {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly raisingTurnId: string;
  readonly requestItemId: string;
  readonly kind: 'approval' | 'user-input';
  readonly requesterKind: StoredGateRow['requester_kind'];
  readonly agentId?: string | null | undefined;
  readonly launchId?: string | null | undefined;
  readonly responsibleUserId: string;
  readonly serverId?: string | null | undefined;
  readonly catalogRevision?: string | null | undefined;
  readonly schemaSnapshotId?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly canonicalArgumentsJson?: string | null | undefined;
  readonly argumentsDigest?: string | null | undefined;
  readonly packageDigest?: string | null | undefined;
  readonly policyDecisionId?: string | null | undefined;
  readonly authorizationContextJson?: string | null | undefined;
  readonly governedIntentJson?: string | null | undefined;
  readonly questionsJson?: string | null | undefined;
  readonly approvalKind?: 'permission' | 'destructive-action' | null | undefined;
  readonly title?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly assistantHandoffJson?: string | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TurnCreateData {
  readonly threadId: string;
  readonly record: Readonly<Record<string, unknown>>;
}

export interface ItemCreateData {
  readonly turnId: string;
  readonly sequence?: number | undefined;
  readonly openStatus?: 'in_progress' | 'open' | 'streaming' | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
}

export interface LifecycleCreateDataMap {
  readonly Gate: GateCreateData;
  readonly Turn: TurnCreateData;
  readonly Item: ItemCreateData;
}

export interface GateTransitionPatch {
  /** Required for `G_2` (`Pending -> Denied`); forbidden for `G_1` (`Pending -> Approved`). */
  readonly outcome?: 'denied' | 'withdrawn' | 'invalidated' | undefined;
  readonly decidingActorKind?: 'user' | 'system' | null | undefined;
  readonly decidingActorId?: string | null | undefined;
  readonly decidingActorContextJson?: string | null | undefined;
  readonly decidedAt?: string | null | undefined;
  readonly answerMapJson?: string | null | undefined;
  readonly invalidatingEvent?: string | null | undefined;
  readonly endingActorKind?: 'user' | 'system' | null | undefined;
  readonly endingActorId?: string | null | undefined;
  readonly endedAt?: string | null | undefined;
  readonly claim: StoredGateRow['claim'];
  readonly executionCallId?: string | null | undefined;
  readonly disposition?: StoredGateRow['disposition'] | undefined;
  readonly dispositionReason?: string | null | undefined;
  readonly updatedAt: string;
}

export interface TurnTransitionPatch {
  readonly record: Readonly<Record<string, unknown>>;
}

export interface ItemTransitionPatch {
  readonly turnId: string;
  readonly sequence?: number | undefined;
  readonly incompleteStatus?: 'incomplete' | 'failed' | 'cancelled' | 'interrupted' | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
}

export interface LifecycleTransitionPatchMap {
  readonly Gate: GateTransitionPatch;
  readonly Turn: TurnTransitionPatch;
  readonly Item: ItemTransitionPatch;
}

export interface GateFactPatch {
  readonly claim?: StoredGateRow['claim'] | undefined;
  readonly executionCallId?: string | null | undefined;
  readonly disposition?: StoredGateRow['disposition'] | undefined;
  readonly dispositionReason?: string | null | undefined;
  readonly heldResultJson?: string | null | undefined;
  readonly publicationTurnId?: string | null | undefined;
  readonly invalidationTurnId?: string | null | undefined;
  readonly delivery?: StoredGateRow['delivery'] | undefined;
  readonly deliveryTurnId?: string | null | undefined;
  readonly deliveryCause?: StoredGateRow['delivery_cause'] | undefined;
  readonly updatedAt: string;
}

export interface TurnFactPatch {
  readonly record: Readonly<Record<string, unknown>>;
}

export interface ItemFactPatch {
  readonly turnId: string;
  readonly sequence?: number | undefined;
  readonly status?: string | undefined;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
}

export interface LifecycleFactPatchMap {
  readonly Gate: GateFactPatch;
  readonly Turn: TurnFactPatch;
  readonly Item: ItemFactPatch;
}

const SELECT_STORED_GATE_COLUMNS = `
  request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
  kind, requester_kind, agent_id, launch_id, responsible_user_id,
  state, resolution, deciding_actor_kind, deciding_actor_id, deciding_actor_context_json,
  decided_at, answer_map_json, ending, invalidating_event, ending_actor_kind,
  ending_actor_id, ended_at, server_id, catalog_revision, schema_snapshot_id,
  tool_name, canonical_arguments_json, arguments_digest, package_digest, policy_decision_id,
  authorization_context_json, governed_intent_json, questions_json, approval_kind,
  title, description, claim, execution_call_id, disposition, disposition_reason,
  held_result_json, publication_turn_id, invalidation_turn_id, delivery,
  delivery_turn_id, delivery_cause, assistant_handoff_json, created_at, updated_at
`;

const SELECT_STORED_ITEM_COLUMNS = `
  kind, turn_id, sequence, id, revision, schema_version,
  content_json, identity_json, read_metadata_json,
  is_current, turn_admission_order, item_order
`;

const OPEN_ITEM_STATUSES = new Set(['in_progress', 'open', 'streaming']);
const INCOMPLETE_ITEM_STATUSES = new Set(['incomplete', 'failed', 'cancelled', 'interrupted']);
const TERMINAL_TURN_STATES = new Set(['Completed', 'Failed', 'Cancelled']);

function requireNonEmptyId(
  value: unknown,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  label: string,
  edgeId?: LifecycleEdgeId
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'object_mismatch',
      `${object} requires a non-empty ${label}.`,
      edgeId
    );
  }
  return value;
}

function parseJsonObject(
  raw: string | null,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  label: string,
  edgeId?: LifecycleEdgeId
): Record<string, unknown> {
  if (typeof raw !== 'string') {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} is missing or non-string.`,
      edgeId
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} is invalid JSON.`,
      edgeId,
      { cause }
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} must be a JSON object.`,
      edgeId
    );
  }
  return parsed as Record<string, unknown>;
}

function requirePlainJsonObject(
  value: unknown,
  ownerModule: CoreOwnerModuleId,
  object: CoreObjectName,
  label: string,
  edgeId?: LifecycleEdgeId
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LifecycleGateError(
      ownerModule,
      object,
      'state_mismatch',
      `${object} ${label} must be a plain JSON object.`,
      edgeId
    );
  }
  return value as Record<string, unknown>;
}

function decodeGateStateStrict(row: StoredGateRow, edgeId?: LifecycleEdgeId): string {
  if (row.kind !== 'approval' && row.kind !== 'user-input') {
    throw new LifecycleGateError(
      'History',
      'Gate',
      'state_mismatch',
      `Gate row has invalid kind ${String(row.kind)}.`,
      edgeId
    );
  }
  if (row.state === 'pending' && row.resolution === null && row.ending === null) {
    return 'Pending';
  }
  if (row.state === 'resolved' && row.ending === null) {
    if (row.kind === 'approval' && row.resolution === 'granted') return 'Approved';
    if (row.kind === 'approval' && row.resolution === 'denied') return 'Denied';
    if (row.kind === 'user-input' && row.resolution === 'answered') return 'Approved';
  }
  if (row.state === 'ended' && (row.ending === 'withdrawn' || row.ending === 'invalidated')) {
    if (row.kind === 'approval' && row.resolution === 'denied') return 'Denied';
    if (row.kind === 'user-input' && row.resolution === null) return 'Denied';
  }
  throw new LifecycleGateError(
    'History',
    'Gate',
    'state_mismatch',
    'Gate row holds an inconsistent composite lifecycle encoding.',
    edgeId
  );
}

function decodeTurnStateStrict(row: StoredTurnRow, edgeId?: LifecycleEdgeId): string {
  const record = parseJsonObject(row.record_json, 'History', 'Turn', 'record_json', edgeId);
  if (
    Object.hasOwn(record, 'status') ||
    Object.hasOwn(record, 'lifecycleState') ||
    Object.hasOwn(record, 'launchId')
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Turn record_json must not hold redundant status, lifecycleState, or launchId.',
      edgeId
    );
  }
  if (
    row.status === 'Cancelled' &&
    (typeof record.terminalReason !== 'string' || record.terminalReason.trim().length === 0)
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Cancelled Turn requires a non-empty terminalReason.',
      edgeId
    );
  }
  return row.status;
}

function validateTurnRecordInput(
  record: Readonly<Record<string, unknown>>,
  targetStatus: string,
  edgeId?: LifecycleEdgeId
): string {
  const obj = requirePlainJsonObject(record, 'History', 'Turn', 'record', edgeId);
  if (
    Object.hasOwn(obj, 'status') ||
    Object.hasOwn(obj, 'lifecycleState') ||
    Object.hasOwn(obj, 'launchId')
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Turn record patch must not put status, lifecycleState, or launchId into record_json.',
      edgeId
    );
  }
  if (
    targetStatus === 'Cancelled' &&
    (typeof obj.terminalReason !== 'string' || obj.terminalReason.trim().length === 0)
  ) {
    throw new LifecycleGateError(
      'History',
      'Turn',
      'state_mismatch',
      'Cancelled Turn patch requires a non-empty terminalReason.',
      edgeId
    );
  }
  return JSON.stringify(obj);
}

function decodeItemStatusString(
  status: unknown,
  edgeId?: LifecycleEdgeId
): 'Open' | 'Complete' | 'Incomplete' {
  if (typeof status !== 'string') {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item status must be a string.',
      edgeId
    );
  }
  if (OPEN_ITEM_STATUSES.has(status)) return 'Open';
  if (status === 'completed') return 'Complete';
  if (INCOMPLETE_ITEM_STATUSES.has(status)) return 'Incomplete';
  throw new LifecycleGateError(
    'History',
    'Item',
    'state_mismatch',
    `Unknown Item status "${status}".`,
    edgeId
  );
}

function decodeItemRowStrict(
  row: StoredItemRow,
  edgeId?: LifecycleEdgeId
): 'Open' | 'Complete' | 'Incomplete' {
  if (row.kind !== 'item') {
    throw new LifecycleGateError(
      'History',
      'Item',
      'object_mismatch',
      'Expected Item row with kind="item".',
      edgeId
    );
  }
  const content = parseJsonObject(row.content_json, 'History', 'Item', 'content_json', edgeId);
  const identity = parseJsonObject(row.identity_json, 'History', 'Item', 'identity_json', edgeId);
  if (identity.id !== row.id || identity.turnId !== row.turn_id) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item identity_json disagrees with row (id, turn_id).',
      edgeId
    );
  }
  const contentState = decodeItemStatusString(content.status, edgeId);
  if (row.read_metadata_json !== null) {
    const meta = parseJsonObject(
      row.read_metadata_json,
      'History',
      'Item',
      'read_metadata_json',
      edgeId
    );
    if (meta.status !== undefined) {
      if (meta.status !== content.status) {
        throw new LifecycleGateError(
          'History',
          'Item',
          'state_mismatch',
          'Item content_json.status and read_metadata_json.status disagree.',
          edgeId
        );
      }
      decodeItemStatusString(meta.status, edgeId);
    }
  }
  return contentState;
}

function resolveNextItemSequence(
  readTx: StorageReadTx,
  kind: 'item' | 'event',
  turnId: string,
  requestedSequence: number | undefined,
  object: CoreObjectName,
  edgeId?: LifecycleEdgeId
): number {
  if (requestedSequence !== undefined) {
    if (!Number.isSafeInteger(requestedSequence) || requestedSequence < 1) {
      throw new LifecycleGateError(
        'History',
        object,
        'state_mismatch',
        `${object} sequence must be a positive safe integer.`,
        edgeId
      );
    }
    return requestedSequence;
  }
  const seqRow = readTx.get<{ readonly maxSeq: number }>(
    `SELECT COALESCE(MAX(sequence), 0) AS maxSeq
     FROM control_product_entries
     WHERE kind = ? AND turn_id = ?`,
    kind,
    turnId
  );
  return (seqRow?.maxSeq ?? 0) + 1;
}

function encodeItemRowJson(input: {
  readonly itemId: string;
  readonly turnId: string;
  readonly targetState: 'Open' | 'Complete' | 'Incomplete';
  readonly encodedStatus: string;
  readonly content: Readonly<Record<string, unknown>>;
  readonly identity: Readonly<Record<string, unknown>>;
  readonly readMetadata: Readonly<Record<string, unknown>>;
  readonly edgeId?: LifecycleEdgeId | undefined;
}): {
  readonly contentJson: string;
  readonly identityJson: string;
  readonly readMetadataJson: string;
} {
  const contentObj = requirePlainJsonObject(
    input.content,
    'History',
    'Item',
    'content',
    input.edgeId
  );
  const identityObj = requirePlainJsonObject(
    input.identity,
    'History',
    'Item',
    'identity',
    input.edgeId
  );
  const metaObj = requirePlainJsonObject(
    input.readMetadata,
    'History',
    'Item',
    'readMetadata',
    input.edgeId
  );
  if (
    (identityObj.id !== undefined && identityObj.id !== input.itemId) ||
    (identityObj.turnId !== undefined && identityObj.turnId !== input.turnId)
  ) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item identity payload disagrees with bound (id, turnId).',
      input.edgeId
    );
  }
  if (contentObj.status !== undefined) {
    const contentDecoded = decodeItemStatusString(contentObj.status, input.edgeId);
    if (contentDecoded !== input.targetState || contentObj.status !== input.encodedStatus) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item content.status contradicts target state ${input.targetState}.`,
        input.edgeId
      );
    }
  }
  if (metaObj.status !== undefined) {
    const metaDecoded = decodeItemStatusString(metaObj.status, input.edgeId);
    if (metaDecoded !== input.targetState || metaObj.status !== input.encodedStatus) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item readMetadata.status contradicts target state ${input.targetState}.`,
        input.edgeId
      );
    }
  }
  return {
    contentJson: JSON.stringify({ ...contentObj, status: input.encodedStatus }),
    identityJson: JSON.stringify({ ...identityObj, id: input.itemId, turnId: input.turnId }),
    readMetadataJson: JSON.stringify({ ...metaObj, status: input.encodedStatus }),
  };
}

interface BuiltRunnerStatement {
  readonly permits: readonly RunnerWritePermit[];
  readonly sql: string;
  readonly params: readonly SqlPrimitive[];
}

/**
 * Pure declarative storage binding for one stateful lifecycle object (CR-LIFECYCLE-ENF-1222).
 *
 * Holds representation metadata (table, key, version discipline, state codec, statement templates,
 * and post-trigger verification) — never a per-module writer, dispatcher, or object-graph layer.
 */
interface DeclarativeLifecycleBinding<TObject extends BoundLifecycleObject> {
  readonly object: TObject;
  readonly table: string;
  readonly mode: 'in-place' | 'append-only';
  readonly versionKind: 'revision' | 'generation';
  readonly subjectIdOf: (key: LifecycleSubjectKeyMap[TObject]) => string;
  readonly hasPriorRecord: (readTx: StorageReadTx, key: LifecycleSubjectKeyMap[TObject]) => boolean;
  readonly loadCurrent: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    edgeId?: LifecycleEdgeId
  ) => LifecycleStoredRowMap[TObject] | null;
  readonly decodeState: (row: LifecycleStoredRowMap[TObject], edgeId?: LifecycleEdgeId) => string;
  readonly decodeVersion: (
    row: LifecycleStoredRowMap[TObject]
  ) => LifecycleExpectedVersionMap[TObject];
  readonly buildCreateStatement: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    initialState: string,
    data: LifecycleCreateDataMap[TObject]
  ) => BuiltRunnerStatement;
  readonly verifyCreated: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    initialState: string,
    data: LifecycleCreateDataMap[TObject]
  ) => LifecycleStoredRowMap[TObject];
  readonly buildTransitionStatement: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    current: LifecycleStoredRowMap[TObject],
    currentState: string,
    nextState: string,
    patch: LifecycleTransitionPatchMap[TObject],
    edgeId: LifecycleEdgeId
  ) => BuiltRunnerStatement;
  readonly verifyAfterTransition: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    before: LifecycleStoredRowMap[TObject],
    nextState: string,
    patch: LifecycleTransitionPatchMap[TObject],
    edgeId: LifecycleEdgeId
  ) => LifecycleStoredRowMap[TObject];
  readonly buildFactStatement: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    current: LifecycleStoredRowMap[TObject],
    currentState: string,
    patch: LifecycleFactPatchMap[TObject]
  ) => BuiltRunnerStatement;
  readonly verifyAfterFact: (
    readTx: StorageReadTx,
    key: LifecycleSubjectKeyMap[TObject],
    before: LifecycleStoredRowMap[TObject],
    currentState: string,
    patch: LifecycleFactPatchMap[TObject]
  ) => LifecycleStoredRowMap[TObject];
}

const GATE_BINDING: DeclarativeLifecycleBinding<'Gate'> = {
  object: 'Gate',
  table: 'pending_requests',
  mode: 'in-place',
  versionKind: 'generation',
  subjectIdOf: (key) => requireNonEmptyId(key?.requestId, 'History', 'Gate', 'requestId'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(`SELECT 1 FROM pending_requests WHERE request_id = ? LIMIT 1`, key.requestId) !==
    undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredGateRow>(
      `SELECT ${SELECT_STORED_GATE_COLUMNS} FROM pending_requests WHERE request_id = ?`,
      key.requestId
    );
    if (!row) return null;
    decodeGateStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeGateStateStrict(row, edgeId),
  decodeVersion: (row) => row.updated_at,
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Pending') {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        `Gate can only be created in Pending state, not ${initialState}.`
      );
    }
    return {
      // `pending_requests_goal_scope_insert` (audited) maintains `read_goal_id` on INSERT.
      permits: [
        { table: 'pending_requests', action: 'INSERT' },
        { table: 'pending_requests', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO pending_requests (
              request_id, workspace_id, thread_id, raising_turn_id, request_item_id,
              kind, requester_kind, agent_id, launch_id, responsible_user_id,
              state, resolution, ending,
              server_id, catalog_revision, schema_snapshot_id, tool_name,
              canonical_arguments_json, arguments_digest, package_digest, policy_decision_id,
              authorization_context_json, governed_intent_json, questions_json,
              approval_kind, title, description, assistant_handoff_json,
              claim, delivery, created_at, updated_at, schema_version
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              'pending', NULL, NULL,
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              'unclaimed', 'undelivered', ?, ?, 1
            )`,
      params: [
        key.requestId,
        data.workspaceId,
        data.threadId,
        data.raisingTurnId,
        data.requestItemId,
        data.kind,
        data.requesterKind,
        data.agentId ?? null,
        data.launchId ?? null,
        data.responsibleUserId,
        data.serverId ?? null,
        data.catalogRevision ?? null,
        data.schemaSnapshotId ?? null,
        data.toolName ?? null,
        data.canonicalArgumentsJson ?? null,
        data.argumentsDigest ?? null,
        data.packageDigest ?? null,
        data.policyDecisionId ?? null,
        data.authorizationContextJson ?? null,
        data.governedIntentJson ?? null,
        data.questionsJson ?? null,
        data.approvalKind ?? null,
        data.title ?? null,
        data.description ?? null,
        data.assistantHandoffJson ?? null,
        data.createdAt,
        data.updatedAt,
      ],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = GATE_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      decodeGateStateStrict(row) !== initialState ||
      row.workspace_id !== data.workspaceId ||
      row.thread_id !== data.threadId ||
      row.raising_turn_id !== data.raisingTurnId ||
      row.request_item_id !== data.requestItemId ||
      row.kind !== data.kind
    ) {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        'Created Gate row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    if (currentState !== 'Pending') {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'terminal_state_immutable',
        'Resolved or ended Gate is terminal and immutable.',
        edgeId
      );
    }
    let dbState: 'resolved' | 'ended';
    let dbResolution: 'granted' | 'denied' | 'answered' | null;
    let dbEnding: 'withdrawn' | 'invalidated' | null;
    if (nextState === 'Approved') {
      if (patch.outcome !== undefined) {
        throw new LifecycleGateError(
          'History',
          'Gate',
          'state_mismatch',
          'Approved transition must not specify a denial/ending outcome.',
          edgeId
        );
      }
      dbState = 'resolved';
      dbResolution = current.kind === 'approval' ? 'granted' : 'answered';
      dbEnding = null;
    } else if (nextState === 'Denied') {
      if (
        patch.outcome !== 'denied' &&
        patch.outcome !== 'withdrawn' &&
        patch.outcome !== 'invalidated'
      ) {
        throw new LifecycleGateError(
          'History',
          'Gate',
          'state_mismatch',
          'Denied transition requires outcome denied, withdrawn, or invalidated.',
          edgeId
        );
      }
      if (patch.outcome === 'denied') {
        if (current.kind !== 'approval') {
          throw new LifecycleGateError(
            'History',
            'Gate',
            'state_mismatch',
            'Only approval Gates can settle with resolution=denied.',
            edgeId
          );
        }
        dbState = 'resolved';
        dbResolution = 'denied';
        dbEnding = null;
      } else {
        dbState = 'ended';
        dbResolution = current.kind === 'approval' ? 'denied' : null;
        dbEnding = patch.outcome;
      }
    } else {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        `Unsupported Gate target state ${nextState}.`,
        edgeId
      );
    }
    return {
      permits: [{ table: 'pending_requests', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT pending_requests
            SET state = ?,
                resolution = ?,
                deciding_actor_kind = ?,
                deciding_actor_id = ?,
                deciding_actor_context_json = ?,
                decided_at = ?,
                answer_map_json = ?,
                ending = ?,
                invalidating_event = ?,
                ending_actor_kind = ?,
                ending_actor_id = ?,
                ended_at = ?,
                claim = ?,
                execution_call_id = ?,
                disposition = ?,
                disposition_reason = ?,
                updated_at = ?
            WHERE request_id = ?
              AND kind = ?
              AND state = 'pending'
              AND resolution IS NULL
              AND ending IS NULL
              AND updated_at = ?`,
      params: [
        dbState,
        dbResolution,
        patch.decidingActorKind ?? null,
        patch.decidingActorId ?? null,
        patch.decidingActorContextJson ?? null,
        patch.decidedAt ?? null,
        patch.answerMapJson ?? null,
        dbEnding,
        patch.invalidatingEvent ?? null,
        patch.endingActorKind ?? null,
        patch.endingActorId ?? null,
        patch.endedAt ?? null,
        patch.claim,
        patch.executionCallId ?? null,
        patch.disposition ?? null,
        patch.dispositionReason ?? null,
        patch.updatedAt,
        key.requestId,
        current.kind,
        current.updated_at,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, patch, edgeId) => {
    const after = GATE_BINDING.loadCurrent(readTx, key, edgeId);
    if (
      !after ||
      decodeGateStateStrict(after, edgeId) !== nextState ||
      after.updated_at !== patch.updatedAt ||
      after.workspace_id !== before.workspace_id ||
      after.thread_id !== before.thread_id ||
      after.raising_turn_id !== before.raising_turn_id ||
      after.request_item_id !== before.request_item_id ||
      after.kind !== before.kind
    ) {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        'Gate post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (_readTx, key, current, _currentState, patch) => ({
    permits: [{ table: 'pending_requests', action: 'UPDATE' }],
    sql: `UPDATE OR ABORT pending_requests
          SET claim = ?,
              execution_call_id = ?,
              disposition = ?,
              disposition_reason = ?,
              held_result_json = ?,
              publication_turn_id = ?,
              invalidation_turn_id = ?,
              delivery = ?,
              delivery_turn_id = ?,
              delivery_cause = ?,
              updated_at = ?
          WHERE request_id = ?
            AND kind = ?
            AND state = ?
            AND resolution IS ?
            AND ending IS ?
            AND updated_at = ?`,
    params: [
      patch.claim ?? current.claim,
      patch.executionCallId !== undefined ? patch.executionCallId : current.execution_call_id,
      patch.disposition !== undefined ? patch.disposition : current.disposition,
      patch.dispositionReason !== undefined ? patch.dispositionReason : current.disposition_reason,
      patch.heldResultJson !== undefined ? patch.heldResultJson : current.held_result_json,
      patch.publicationTurnId !== undefined ? patch.publicationTurnId : current.publication_turn_id,
      patch.invalidationTurnId !== undefined
        ? patch.invalidationTurnId
        : current.invalidation_turn_id,
      patch.delivery ?? current.delivery,
      patch.deliveryTurnId !== undefined ? patch.deliveryTurnId : current.delivery_turn_id,
      patch.deliveryCause !== undefined ? patch.deliveryCause : current.delivery_cause,
      patch.updatedAt,
      key.requestId,
      current.kind,
      current.state,
      current.resolution,
      current.ending,
      current.updated_at,
    ],
  }),
  verifyAfterFact: (readTx, key, before, currentState, patch) => {
    const after = GATE_BINDING.loadCurrent(readTx, key);
    if (
      !after ||
      decodeGateStateStrict(after) !== currentState ||
      after.state !== before.state ||
      after.resolution !== before.resolution ||
      after.ending !== before.ending ||
      after.updated_at !== patch.updatedAt ||
      after.workspace_id !== before.workspace_id ||
      after.thread_id !== before.thread_id ||
      after.raising_turn_id !== before.raising_turn_id ||
      after.request_item_id !== before.request_item_id ||
      after.kind !== before.kind
    ) {
      throw new LifecycleGateError(
        'History',
        'Gate',
        'state_mismatch',
        'Gate post-fact verification failed.'
      );
    }
    return after;
  },
};

const TURN_BINDING: DeclarativeLifecycleBinding<'Turn'> = {
  object: 'Turn',
  table: 'control_turns',
  mode: 'in-place',
  versionKind: 'revision',
  subjectIdOf: (key) => requireNonEmptyId(key?.id, 'History', 'Turn', 'id'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(`SELECT 1 FROM control_turns WHERE id = ? LIMIT 1`, key.id) !== undefined,
  loadCurrent: (readTx, key, edgeId) => {
    const row = readTx.get<StoredTurnRow>(
      `SELECT id, thread_id, status, schema_version, revision, record_json,
              admission_order, thread_read_order
       FROM control_turns WHERE id = ?`,
      key.id
    );
    if (!row) return null;
    decodeTurnStateStrict(row, edgeId);
    return row;
  },
  decodeState: (row, edgeId) => decodeTurnStateStrict(row, edgeId),
  decodeVersion: (row) => row.revision,
  buildCreateStatement: (_readTx, key, initialState, data) => {
    if (initialState !== 'Queued') {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        `Turn can only be created in Queued state, not ${initialState}.`
      );
    }
    const threadId = requireNonEmptyId(data.threadId, 'History', 'Turn', 'threadId');
    const recordJson = validateTurnRecordInput(data.record, 'Queued');
    return {
      // Audited `control_turns_assign_admission_order` and `control_turns_read_order_insert` run on INSERT.
      permits: [
        { table: 'control_turns', action: 'INSERT' },
        { table: 'control_turns', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_turns (
              id, thread_id, status, schema_version, revision, record_json
            ) VALUES (?, ?, 'Queued', 1, 1, ?)`,
      params: [key.id, threadId, recordJson],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const row = TURN_BINDING.loadCurrent(readTx, key);
    if (
      !row ||
      row.status !== initialState ||
      row.revision !== 1 ||
      row.thread_id !== data.threadId ||
      row.admission_order < 1
    ) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        'Created Turn row failed post-insert verification.'
      );
    }
    return row;
  },
  buildTransitionStatement: (_readTx, key, current, currentState, nextState, patch, edgeId) => {
    const recordJson = validateTurnRecordInput(patch.record, nextState, edgeId);
    return {
      permits: [{ table: 'control_turns', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT control_turns
            SET status = ?, revision = ?, record_json = ?
            WHERE id = ? AND thread_id = ? AND status = ? AND revision = ?`,
      params: [
        nextState,
        current.revision + 1,
        recordJson,
        key.id,
        current.thread_id,
        currentState,
        current.revision,
      ],
    };
  },
  verifyAfterTransition: (readTx, key, before, nextState, _patch, edgeId) => {
    const after = TURN_BINDING.loadCurrent(readTx, key, edgeId);
    if (
      !after ||
      after.status !== nextState ||
      after.revision !== before.revision + 1 ||
      after.thread_id !== before.thread_id ||
      after.admission_order !== before.admission_order
    ) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        'Turn post-transition verification failed.',
        edgeId
      );
    }
    return after;
  },
  buildFactStatement: (_readTx, key, current, currentState, patch) => {
    if (TERMINAL_TURN_STATES.has(currentState)) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'terminal_state_immutable',
        `Terminal Turn state ${currentState} is immutable.`
      );
    }
    const recordJson = validateTurnRecordInput(patch.record, currentState);
    return {
      permits: [{ table: 'control_turns', action: 'UPDATE' }],
      sql: `UPDATE OR ABORT control_turns
            SET revision = ?, record_json = ?
            WHERE id = ? AND thread_id = ? AND status = ? AND revision = ?`,
      params: [
        current.revision + 1,
        recordJson,
        key.id,
        current.thread_id,
        currentState,
        current.revision,
      ],
    };
  },
  verifyAfterFact: (readTx, key, before, currentState) => {
    const after = TURN_BINDING.loadCurrent(readTx, key);
    if (
      !after ||
      after.status !== currentState ||
      after.revision !== before.revision + 1 ||
      after.thread_id !== before.thread_id ||
      after.admission_order !== before.admission_order
    ) {
      throw new LifecycleGateError(
        'History',
        'Turn',
        'state_mismatch',
        'Turn post-fact verification failed.'
      );
    }
    return after;
  },
};

function verifyItemCurrentConsistency(
  readTx: StorageReadTx,
  itemId: string,
  edgeId?: LifecycleEdgeId
): StoredItemRow | null {
  const currentRows = readTx.all<StoredItemRow>(
    `SELECT ${SELECT_STORED_ITEM_COLUMNS}
     FROM control_product_entries
     WHERE kind = 'item' AND id = ? AND is_current = 1`,
    itemId
  );
  if (currentRows.length === 0) {
    const anyRow = readTx.get(
      `SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ? LIMIT 1`,
      itemId
    );
    if (anyRow !== undefined) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Item history exists without a current head revision.',
        edgeId
      );
    }
    return null;
  }
  if (currentRows.length !== 1) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item has multiple current head revisions.',
      edgeId
    );
  }
  const current = currentRows[0]!;
  const stats = readTx.get<{ readonly maxRev: number; readonly distinctTurns: number }>(
    `SELECT MAX(revision) AS maxRev, COUNT(DISTINCT turn_id) AS distinctTurns
     FROM control_product_entries
     WHERE kind = 'item' AND id = ?`,
    itemId
  );
  if (!stats || stats.maxRev !== current.revision || stats.distinctTurns !== 1) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item current revision disagrees with latest revision or lineage turn_id.',
      edgeId
    );
  }
  decodeItemRowStrict(current, edgeId);
  return current;
}

function verifyItemSuccessorAfterInsert(
  readTx: StorageReadTx,
  before: StoredItemRow,
  expectedState: 'Open' | 'Complete' | 'Incomplete',
  edgeId?: LifecycleEdgeId
): StoredItemRow {
  const after = verifyItemCurrentConsistency(readTx, before.id, edgeId);
  if (
    !after ||
    after.revision !== before.revision + 1 ||
    after.turn_id !== before.turn_id ||
    after.is_current !== 1 ||
    decodeItemRowStrict(after, edgeId) !== expectedState
  ) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item successor row failed post-insert verification.',
      edgeId
    );
  }
  const priorAfter = readTx.get<StoredItemRow>(
    `SELECT ${SELECT_STORED_ITEM_COLUMNS}
     FROM control_product_entries
     WHERE kind = 'item' AND id = ? AND revision = ?`,
    before.id,
    before.revision
  );
  if (
    !priorAfter ||
    priorAfter.is_current !== 0 ||
    priorAfter.turn_id !== before.turn_id ||
    priorAfter.sequence !== before.sequence ||
    priorAfter.content_json !== before.content_json ||
    priorAfter.identity_json !== before.identity_json ||
    priorAfter.read_metadata_json !== before.read_metadata_json
  ) {
    throw new LifecycleGateError(
      'History',
      'Item',
      'state_mismatch',
      'Item prior head was not cleanly demoted with intact history bytes.',
      edgeId
    );
  }
  return after;
}

const ITEM_BINDING: DeclarativeLifecycleBinding<'Item'> = {
  object: 'Item',
  table: 'control_product_entries',
  mode: 'append-only',
  versionKind: 'revision',
  subjectIdOf: (key) => requireNonEmptyId(key?.id, 'History', 'Item', 'id'),
  hasPriorRecord: (readTx, key) =>
    readTx.get(
      `SELECT 1 FROM control_product_entries WHERE kind = 'item' AND id = ? LIMIT 1`,
      key.id
    ) !== undefined,
  loadCurrent: (readTx, key, edgeId) => verifyItemCurrentConsistency(readTx, key.id, edgeId),
  decodeState: (row, edgeId) => decodeItemRowStrict(row, edgeId),
  decodeVersion: (row) => row.revision,
  buildCreateStatement: (readTx, key, initialState, data) => {
    if (initialState !== 'Open' && initialState !== 'Complete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item cannot be created directly in state ${initialState}.`
      );
    }
    const turnId = requireNonEmptyId(data.turnId, 'History', 'Item', 'turnId');
    const encodedStatus =
      initialState === 'Complete' ? 'completed' : (data.openStatus ?? 'in_progress');
    if (initialState === 'Open' && !OPEN_ITEM_STATUSES.has(encodedStatus)) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Invalid Open Item status "${encodedStatus}".`
      );
    }
    const sequence = resolveNextItemSequence(readTx, 'item', turnId, data.sequence, 'Item');
    const { contentJson, identityJson, readMetadataJson } = encodeItemRowJson({
      itemId: key.id,
      turnId,
      targetState: initialState,
      encodedStatus,
      content: data.content,
      identity: data.identity,
      readMetadata: data.readMetadata,
    });
    return {
      // Audited `control_product_read_index_insert` maintains `is_current`, `turn_admission_order`, `item_order`.
      permits: [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_product_entries (
              kind, turn_id, sequence, id, revision, schema_version,
              content_json, identity_json, read_metadata_json
            ) VALUES ('item', ?, ?, ?, 1, 1, ?, ?, ?)`,
      params: [turnId, sequence, key.id, contentJson, identityJson, readMetadataJson],
    };
  },
  verifyCreated: (readTx, key, initialState, data) => {
    const created = verifyItemCurrentConsistency(readTx, key.id);
    if (
      !created ||
      created.revision !== 1 ||
      created.is_current !== 1 ||
      created.turn_id !== data.turnId ||
      decodeItemRowStrict(created) !== initialState
    ) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Created Item row failed post-insert verification.'
      );
    }
    return created;
  },
  buildTransitionStatement: (readTx, key, current, _currentState, nextState, patch, edgeId) => {
    if (nextState !== 'Complete' && nextState !== 'Incomplete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Unsupported Item target state ${nextState}.`,
        edgeId
      );
    }
    if (patch.turnId !== current.turn_id) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Item successor cannot change its immutable parent turn_id.',
        edgeId
      );
    }
    const encodedStatus =
      nextState === 'Complete' ? 'completed' : (patch.incompleteStatus ?? 'incomplete');
    if (nextState === 'Incomplete' && !INCOMPLETE_ITEM_STATUSES.has(encodedStatus)) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Invalid Incomplete Item status "${encodedStatus}".`,
        edgeId
      );
    }
    const sequence = resolveNextItemSequence(
      readTx,
      'item',
      current.turn_id,
      patch.sequence,
      'Item',
      edgeId
    );
    const { contentJson, identityJson, readMetadataJson } = encodeItemRowJson({
      itemId: key.id,
      turnId: current.turn_id,
      targetState: nextState,
      encodedStatus,
      content: patch.content,
      identity: patch.identity,
      readMetadata: patch.readMetadata,
      edgeId,
    });
    return {
      permits: [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_product_entries (
              kind, turn_id, sequence, id, revision, schema_version,
              content_json, identity_json, read_metadata_json
            ) VALUES ('item', ?, ?, ?, ?, 1, ?, ?, ?)`,
      params: [
        current.turn_id,
        sequence,
        key.id,
        current.revision + 1,
        contentJson,
        identityJson,
        readMetadataJson,
      ],
    };
  },
  verifyAfterTransition: (readTx, _key, before, nextState, _patch, edgeId) =>
    verifyItemSuccessorAfterInsert(
      readTx,
      before,
      nextState as 'Open' | 'Complete' | 'Incomplete',
      edgeId
    ),
  buildFactStatement: (readTx, key, current, currentState, patch) => {
    if (currentState === 'Complete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'terminal_state_immutable',
        'Completed Item is immutable and cannot accept further revisions.'
      );
    }
    if (currentState !== 'Open' && currentState !== 'Incomplete') {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Unsupported Item state ${currentState} for same-state fact append.`
      );
    }
    if (patch.turnId !== current.turn_id) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        'Item fact revision cannot change its immutable parent turn_id.'
      );
    }
    const currentContent = parseJsonObject(current.content_json, 'History', 'Item', 'content_json');
    const encodedStatus =
      patch.status ??
      (typeof currentContent.status === 'string'
        ? currentContent.status
        : currentState === 'Open'
          ? 'in_progress'
          : 'incomplete');
    if (decodeItemStatusString(encodedStatus) !== currentState) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'state_mismatch',
        `Item fact write cannot change lifecycle state (${currentState} -> ${encodedStatus}).`
      );
    }
    const sequence = resolveNextItemSequence(
      readTx,
      'item',
      current.turn_id,
      patch.sequence,
      'Item'
    );
    const { contentJson, identityJson, readMetadataJson } = encodeItemRowJson({
      itemId: key.id,
      turnId: current.turn_id,
      targetState: currentState,
      encodedStatus,
      content: patch.content,
      identity: patch.identity,
      readMetadata: patch.readMetadata,
    });
    return {
      permits: [
        { table: 'control_product_entries', action: 'INSERT' },
        { table: 'control_product_entries', action: 'UPDATE' },
      ],
      sql: `INSERT OR ABORT INTO control_product_entries (
              kind, turn_id, sequence, id, revision, schema_version,
              content_json, identity_json, read_metadata_json
            ) VALUES ('item', ?, ?, ?, ?, 1, ?, ?, ?)`,
      params: [
        current.turn_id,
        sequence,
        key.id,
        current.revision + 1,
        contentJson,
        identityJson,
        readMetadataJson,
      ],
    };
  },
  verifyAfterFact: (readTx, _key, before, currentState) =>
    verifyItemSuccessorAfterInsert(readTx, before, currentState as 'Open' | 'Incomplete'),
};

const LIFECYCLE_OBJECT_BINDINGS: Readonly<{
  readonly [K in BoundLifecycleObject]: DeclarativeLifecycleBinding<K>;
}> = Object.freeze({
  Gate: GATE_BINDING,
  Turn: TURN_BINDING,
  Item: ITEM_BINDING,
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

    if (spec.kind === 'create') {
      const allowedInitial: readonly string[] = INITIAL_CREATION_STATES[spec.object] ?? [];
      if (!allowedInitial.includes(spec.initialState)) {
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
    const binding = getStorageTxBinding(tx);
    if (binding && (binding.ownerModule !== 'History' || binding.scope !== 'workspace')) {
      throw new LifecycleGateError(
        'History',
        'Item',
        'owner_mismatch',
        'Only History workspace operations may append control product events.'
      );
    }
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
    assertStorageTxAlive(tx);
    return created;
  } catch (error) {
    markStorageTxAborted(tx);
    throw error;
  }
}
