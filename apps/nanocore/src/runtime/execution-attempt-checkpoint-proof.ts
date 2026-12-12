import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { listSchedulerAdmissionLineage } from '../scheduler-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { readPublishedAgentSessionIds } from '../storage/workspace-file-records.js';
import { listExportableAgentEnvironmentPackageSnapshots } from './aep-snapshot-ledger.js';
import {
  listSchedulerExecutionAttemptsForTurn,
  type SchedulerExecutionAttemptRecord,
} from './execution-attempt-records.js';
import {
  classifyWorkerCheckpointDiagnostics,
  type WorkerCheckpointRecord,
} from './worker-checkpoints.js';
import { isTerminalWorkerTurnStage } from './worker-stage.js';
import { readWorkspaceStorageCleanupCensus } from './worker-storage-binding-records.js';

type ReadCheckpointReceipts = () => readonly {
  readonly requestId: string;
  readonly response: object;
}[];
/** Supplies exact Turn evidence from a validated NanoHost cut. Undefined means unproved. */
export type ReadCheckpointNativeEvidence = (
  turnId: string,
  leases: readonly SchedulerExecutionAttemptRecord[]
) => boolean | undefined;

type Classification = {
  readonly decision: 'removable' | 'refused';
  readonly reason: string;
};

/** Proves a missing Product Turn was cancelled before any Scheduler attempt or runtime effect. */
export function provesCancelledTaskBeforeAdmission(
  coreDb: CoreDb,
  workspaceDb: WorkspaceDb,
  checkpoint: WorkerCheckpointRecord,
  readReceipts: ReadCheckpointReceipts,
  readNativeEvidence?: ReadCheckpointNativeEvidence
): boolean {
  const verdict = classifyCheckpointExecution(
    coreDb,
    workspaceDb,
    checkpoint,
    readReceipts,
    readNativeEvidence ? { readNativeEvidence } : undefined
  );
  return verdict.decision === 'removable' && verdict.reason === 'cancelled-admission';
}

/** Combines the owned Scheduler, Workspace and NanoHost facts for a missing-Turn checkpoint. */
export function classifyCheckpointExecution(
  coreDb: CoreDb,
  workspaceDb: WorkspaceDb,
  checkpoint: WorkerCheckpointRecord,
  readReceipts: ReadCheckpointReceipts,
  evidence?: {
    readonly turnConflict?: string | undefined;
    readonly readNativeEvidence: ReadCheckpointNativeEvidence;
  }
): Classification {
  const shape = classifyShape(checkpoint);
  if (shape) return shape;
  if (evidence?.turnConflict) return { decision: 'refused', reason: evidence.turnConflict };
  const leases = listLeasesForTurn(coreDb, checkpoint.turnId);
  if (leases === 'unreadable') {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  if (leases.some((lease) => lease.phase !== 'closed')) {
    return { decision: 'refused', reason: 'live-lease' };
  }
  if (leases.length > 1) {
    return { decision: 'refused', reason: 'multiple-leases' };
  }
  if (leases.some((lease) => !leaseMatches(lease, checkpoint))) {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  try {
    const native = evidence
      ? { state: 'ready' as const, value: evidence.readNativeEvidence(checkpoint.turnId, leases) }
      : getControlStoreWorkerClient().readAdmittedNanoHost(coreDb.dataRoot, (sqlite) =>
          prepareNativeExecutionEvidence(sqlite)(checkpoint.turnId, leases)
        );
    if (native.state !== 'ready' || native.value === undefined)
      return { decision: 'refused', reason: 'unreadable-history' };
    if (native.value) return { decision: 'refused', reason: 'runtime-evidence' };
  } catch {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  const workspaceEvidence = classifyExecutionEvidence({
    checkpoint,
    lease: leases[0],
    readReceipts,
    workspaceDb,
  });
  if (workspaceEvidence) return workspaceEvidence;
  return classifyProof(coreDb, checkpoint, leases[0]);
}

function classifyShape(checkpoint: WorkerCheckpointRecord): Classification | null {
  if (checkpoint.goalId !== null || checkpoint.taskId !== null) {
    return { decision: 'refused', reason: 'goal-ownership' };
  }
  if (!isTerminalWorkerTurnStage(checkpoint.stage)) {
    return { decision: 'refused', reason: 'nonterminal-checkpoint' };
  }
  if (checkpoint.stage !== 'failed' || checkpoint.stopReason !== 'error') {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  if (checkpoint.workerSessionId !== null) {
    return { decision: 'refused', reason: 'non-null-session' };
  }
  if (checkpoint.iteration !== 0) {
    return { decision: 'refused', reason: 'missing-provenance' };
  }
  const diagnostics = classifyWorkerCheckpointDiagnostics(checkpoint.diagnosticsSummary);
  if (diagnostics === 'unreadable') {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  if (checkpoint.contextDigest !== null || diagnostics === 'evidence') {
    return { decision: 'refused', reason: 'runtime-evidence' };
  }
  return null;
}

function classifyExecutionEvidence(input: {
  readonly checkpoint: WorkerCheckpointRecord;
  readonly lease: SchedulerExecutionAttemptRecord | undefined;
  readonly readReceipts: ReadCheckpointReceipts;
  readonly workspaceDb: WorkspaceDb;
}): Classification | null {
  const { checkpoint, lease, readReceipts, workspaceDb } = input;
  try {
    const runtime = workspaceDb.sqlite
      .prepare(
        `SELECT 1 AS found FROM runtime_evidence WHERE turn_id = ?
         UNION ALL SELECT 1 FROM evidence_bundles WHERE turn_id = ?
         LIMIT 1`
      )
      .get(checkpoint.turnId, checkpoint.turnId) as { found: number } | undefined;
    const snapshots = listExportableAgentEnvironmentPackageSnapshots(
      workspaceDb,
      checkpoint.workspaceId
    );
    const packageHit = snapshots.some(
      (snapshot) =>
        snapshot.turnId === checkpoint.turnId ||
        (lease !== undefined && snapshot.agentSessionId === lease.agentSessionId)
    );
    const sessions = readPublishedAgentSessionIds(workspaceDb.dataRoot, checkpoint.workspaceId);
    if (sessions.status === 'unreadable') {
      return { decision: 'refused', reason: 'unreadable-history' };
    }
    const sessionHit =
      lease !== undefined &&
      lease.agentSessionId !== null &&
      sessions.sessionIds.includes(lease.agentSessionId);
    if (runtime || packageHit || sessionHit) {
      return { decision: 'refused', reason: 'runtime-evidence' };
    }
    const receiptHit = readReceipts().some((record) => {
      const responseId = 'id' in record.response ? record.response.id : null;
      return record.requestId === checkpoint.requestId || responseId === checkpoint.turnId;
    });
    if (receiptHit) return { decision: 'refused', reason: 'missing-provenance' };
  } catch {
    return { decision: 'refused', reason: 'unreadable-history' };
  }
  return null;
}

/** A native row for the exact attempt defeats absence even if its retained Turn link disagrees. */
export function prepareNativeExecutionEvidence(sqlite: WorkspaceDb['sqlite']) {
  const db = drizzle(sqlite);
  const read = (turn: string, leases: readonly SchedulerExecutionAttemptRecord[]): boolean =>
    (leases.length ? leases : [undefined]).some((lease) =>
      db.get(sql`
    SELECT 1 FROM worker_backend_sessions
      WHERE turn_id = ${turn} OR (${lease?.attemptId ?? null} IS NOT NULL AND attempt_id = ${lease?.attemptId ?? null})
    UNION ALL SELECT 1 FROM worker_control_records
      WHERE turn_id = ${turn} OR (${lease?.agentSessionId ?? null} IS NOT NULL AND agent_session_id = ${lease?.agentSessionId ?? null})
    UNION ALL SELECT 1 FROM worker_control_rejected_evidence
      WHERE turn_id = ${turn} OR (${lease?.agentSessionId ?? null} IS NOT NULL AND agent_session_id = ${lease?.agentSessionId ?? null})
    UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints
      WHERE turn_id = ${turn} OR (${lease?.agentSessionId ?? null} IS NOT NULL AND agent_session_id = ${lease?.agentSessionId ?? null})
    UNION ALL SELECT 1 FROM harness_residency
      WHERE occupied_turn_id = ${turn}
         OR (${lease?.agentSessionId ?? null} IS NOT NULL AND agent_session_id = ${lease?.agentSessionId ?? null})
         OR (${lease?.attemptId ?? null} IS NOT NULL AND occupied_attempt_id = ${lease?.attemptId ?? null})
    UNION ALL SELECT 1 FROM sandbox_runtime_records
      WHERE ${lease?.bindingRef ?? null} IS NOT NULL AND sandbox_binding_ref = ${lease?.bindingRef ?? null}
    LIMIT 1`)
    );
  return Object.assign(read, {
    readVolumeRefs: (workspaceId: string) =>
      readWorkspaceStorageCleanupCensus({ sqlite }, workspaceId),
  });
}

/** Requires a complete cancelled entry or an exact closed no-effect attempt; absence never substitutes for execution proof. */
function classifyProof(
  coreDb: CoreDb,
  checkpoint: WorkerCheckpointRecord,
  attempt: SchedulerExecutionAttemptRecord | undefined
): Classification {
  const admissions = listAdmissions(coreDb, checkpoint);
  if (admissions === 'unreadable') return { decision: 'refused', reason: 'unreadable-history' };
  const admission = admissions.length === 1 ? admissions[0] : undefined;
  if (
    !admission ||
    admission.requestId !== checkpoint.requestId ||
    admission.workspaceId !== checkpoint.workspaceId ||
    admission.threadId !== checkpoint.threadId ||
    admission.turnId !== checkpoint.turnId
  )
    return { decision: 'refused', reason: 'missing-provenance' };
  if (!attempt)
    return admission.status === 'cancelled'
      ? { decision: 'removable', reason: 'cancelled-admission' }
      : { decision: 'refused', reason: 'missing-provenance' };
  if (
    attempt.queueEntryId !== admission.queueEntryId ||
    attempt.phase !== 'closed' ||
    attempt.disposition !== 'not_accepted' ||
    attempt.operationId !== null ||
    attempt.terminalCause !== 'turn-start-failed'
  )
    return { decision: 'refused', reason: 'missing-provenance' };
  return { decision: 'removable', reason: 'turn-start-failed' };
}

/** Reads every attempt under the Turn ID, including contradictory Workspace or Thread scopes. */
export function listLeasesForTurn(
  coreDb: CoreDb,
  turnId: string
): readonly SchedulerExecutionAttemptRecord[] | 'unreadable' {
  try {
    const rows = coreDb.sqlite
      .prepare(
        `SELECT DISTINCT workspace_id AS workspaceId, thread_id AS threadId
         FROM scheduler_execution_attempts WHERE turn_id = ?`
      )
      .all(turnId) as { readonly threadId: string; readonly workspaceId: string }[];
    const leases: SchedulerExecutionAttemptRecord[] = [];
    for (const row of rows) {
      leases.push(
        ...listSchedulerExecutionAttemptsForTurn(coreDb, {
          threadId: row.threadId,
          turnId,
          workspaceId: row.workspaceId,
        })
      );
    }
    return leases;
  } catch {
    return 'unreadable';
  }
}

function leaseMatches(
  lease: SchedulerExecutionAttemptRecord,
  checkpoint: WorkerCheckpointRecord
): boolean {
  return (
    lease.workspaceId === checkpoint.workspaceId &&
    lease.threadId === checkpoint.threadId &&
    lease.turnId === checkpoint.turnId
  );
}

function listAdmissions(coreDb: CoreDb, checkpoint: WorkerCheckpointRecord) {
  try {
    return listSchedulerAdmissionLineage(coreDb, checkpoint);
  } catch {
    return 'unreadable' as const;
  }
}

/** Resolves exact selected ownership through the existing read-only native metadata owner. */
