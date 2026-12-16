import { isDeepStrictEqual } from 'node:util';

import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import type {
  WorkerCanonicalEventRecord,
  WorkerCapabilityCallSummary,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { StorageResult } from '../storage/core-write-ports.js';
import type { NanoHostSnapshotRead } from '../storage/core-write-reads.js';
import type { CoreDb } from '../storage/db.js';
import { readNanoHostRecoveryLease } from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';

import type { NanoHostExecutionAttemptRecord } from './nanohost-attempt-records.js';
import {
  listWorkerBackendSessions,
  readNanoHostWorkerRouteBinding,
} from './worker-backend-session-records.js';
import {
  getWorkerControlAcceptedFinalStatus,
  hasPendingWorkerCancellationFinal,
} from './worker-control-final-receipt.js';
import {
  assertWorkerControlRestoreRecords,
  type WorkerControlArtifactNotice,
  type WorkerControlGateway,
  type WorkerControlLineage,
  type WorkerControlSessionRestoreInput,
  type WorkerControlSupplyRefreshAck,
} from './worker-control-gateway.js';

interface WorkerControlRecordRow {
  readonly schemaVersion: unknown;
  readonly acceptedAt: string;
  readonly operation: string;
  readonly recordJson: string;
}

/** A closed predecessor whose own Workspace cannot prove its replay; it holds only that replay. */
interface WorkerControlRestoreHold {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly causeCode: 'workspace-not-admitted' | 'package-unreadable';
}

/**
 * Restores live control, cancellation-only first-final serving state and exact final replay.
 * The acknowledged NanoHost reader must cover the entire plan before any session is published.
 * A closed predecessor's own Workspace fault holds only its replay. Any other fault holds all.
 */
export async function rebuildWorkerControlGatewaySessions(
  coreDb: CoreDb,
  gateway: WorkerControlGateway,
  read: NanoHostSnapshotRead
): Promise<StorageResult<'nanohost', void>> {
  const held: WorkerControlRestoreHold[] = [];
  try {
    const observed = await read('nanohost.core-control-restore', []);
    if (observed.state !== 'ready') return observed;
    const inputs: WorkerControlSessionRestoreInput[] = [];
    for (const { lease, admission, session } of observed.value) {
      const closed = lease.phase === 'closed';
      if (!isScopeAdmitted(coreDb.dataRoot, 'workspace', lease.workspaceId)) {
        if (!closed) throw new Error('Worker restore Workspace unavailable.');
        held.push({ ...ownerOf(lease), causeCode: 'workspace-not-admitted' });
        continue;
      }
      const pkg = await getControlStoreWorkerClient().readWorkspaceSnapshotAtRoot(
        coreDb.dataRoot,
        lease.workspaceId,
        'workspace.control-package',
        { workspaceId: lease.workspaceId, snapshotId: lease.inputRef }
      );
      if (pkg.state !== 'value') throw new Error('Worker restore package unavailable.');
      if (pkg.value === null) {
        if (!closed) throw new Error('Worker restore package unreadable.');
        held.push({ ...ownerOf(lease), causeCode: 'package-unreadable' });
        continue;
      }
      assertRestoredPackageLineage(pkg.value.snapshot, lease, admission);
      inputs.push({ ...session, environmentPackage: pkg.value.snapshot });
    }
    if (observed.value.length) {
      const current = await read('nanohost.core-control-restore', []);
      if (
        current.state !== 'ready' ||
        !isDeepStrictEqual(observed.value, current.value) ||
        inputs.some(
          (input) => !isScopeAdmitted(coreDb.dataRoot, 'workspace', input.lineage.workspaceId)
        )
      )
        throw new Error('Worker restore plan changed.');
    }
    gateway.restoreSessions(inputs);
  } catch {
    return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
  }
  for (const hold of held) reportWorkerControlRestoreHold(hold);
  return { state: 'ready', value: undefined };
}
/** Makes one per-owner replay hold inspectable with finite fields: no paths or exception text. */
function reportWorkerControlRestoreHold(hold: WorkerControlRestoreHold): void {
  try {
    console.error(
      JSON.stringify({
        event: 'worker.control.restore-held',
        errorCode: 'recovery_required',
        causeCode: hold.causeCode,
        attemptId: hold.attemptId,
        workspaceId: hold.workspaceId,
      })
    );
  } catch {
    // Diagnostics must not change the owning operation.
  }
}

export function planWorkerControlRestore(
  coreDb: CoreDb,
  owner: { readonly sqlite: Database.Database }
) {
  const now = new Date().toISOString();
  const leases = listAdmittedWorkerControlLeases(coreDb, owner);
  const planned: Array<{
    lease: NanoHostExecutionAttemptRecord;
    admission: ReturnType<typeof requireSchedulerExecutionAttemptAdmissionContext>;
    session: Omit<WorkerControlSessionRestoreInput, 'environmentPackage'>;
  }> = [];
  for (const lease of leases) {
    if (
      !lease.bindingRef ||
      !lease.workerControlTokenHash ||
      !lease.workerInferenceTokenHash ||
      !lease.workerCapabilityTokenHash
    ) {
      continue;
    }

    const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, lease.attemptId);
    const lineage: WorkerControlLineage = {
      launchId: lease.launchId,
      packageSnapshotId: lease.inputRef,
      requestId: admission.requestId,
      threadId: lease.threadId,
      turnId: lease.turnId,
      workspaceId: lease.workspaceId,
    };
    if (
      lease.phase !== 'open' &&
      !getWorkerControlAcceptedFinalStatus(owner, lineage) &&
      !hasPendingWorkerCancellationFinal(lease, now) &&
      !(
        lease.phase === 'closing' &&
        lease.terminalCause === 'worker-final-status' &&
        lease.fenceRef === null &&
        lease.recoveryState === null &&
        lease.heartbeatDeadline > now &&
        lease.deadline &&
        lease.deadline > now
      )
    )
      continue;
    // Native accepted records are shared authority. Read and validate them before either
    // owner-local skip so an unreadable or schema-invalid record holds the whole restore plan.
    const records = readAcceptedRecords(owner, lineage);
    assertWorkerControlRestoreRecords(records);
    planned.push({
      lease,
      admission,
      session: {
        ...records,
        lineage,
        registeredAt: lease.createdAt,
        sandboxBindingRef: lease.bindingRef,
        workerControlTokenHash: lease.workerControlTokenHash,
        workerInferenceTokenHash: lease.workerInferenceTokenHash,
        workerCapabilityTokenHash: lease.workerCapabilityTokenHash,
      },
    });
  }
  return planned;
}

function ownerOf(lease: NanoHostExecutionAttemptRecord) {
  return { attemptId: lease.attemptId, workspaceId: lease.workspaceId };
}

/** Native supplies the candidate tuples; the retained Core submission and phase still decide. */
function listAdmittedWorkerControlLeases(
  coreDb: CoreDb,
  owner: { readonly sqlite: Database.Database }
): NanoHostExecutionAttemptRecord[] {
  const live: NanoHostExecutionAttemptRecord[] = [];
  const terminal: NanoHostExecutionAttemptRecord[] = [];
  for (const session of listWorkerBackendSessions(owner)) {
    const original = readRetainedNanoHostSubmission(coreDb, session.attemptId);
    if (!original || !readNanoHostWorkerRouteBinding(owner, original.lease.grant)) {
      if (session.state === 'launching')
        throw new Error('Native Worker Gateway restore lacks its original submission.');
      continue;
    }
    const { attempt } = readNanoHostRecoveryLease(owner.sqlite, original.lease);
    (attempt.phase === 'open' ? live : terminal).push(attempt);
  }
  return [...live, ...terminal];
}

/**
 * Verifies that a durable AEP belongs to the execution attempt and admission actor being restored.
 *
 * @param environmentPackage Durable redacted AEP snapshot.
 * @param lease Restorable execution attempt.
 * @param admission Admission authority resolved through the scheduler chain.
 * @throws Error when any authority-bearing lineage field disagrees.
 */
function assertRestoredPackageLineage(
  environmentPackage: AgentEnvironmentPackage,
  lease: NanoHostExecutionAttemptRecord,
  admission: ReturnType<typeof requireSchedulerExecutionAttemptAdmissionContext>
): void {
  const scope = environmentPackage.scope;

  if (
    environmentPackage.snapshotId !== lease.inputRef ||
    scope.launchId !== lease.launchId ||
    scope.workspaceId !== lease.workspaceId ||
    scope.threadId !== lease.threadId ||
    scope.turnId !== lease.turnId ||
    !isDeepStrictEqual(scope.triggerActor, admission.triggerActor) ||
    scope.requestId !== admission.requestId
  ) {
    throw new Error(`Restored worker-control package lineage mismatch: ${lease.attemptId}`);
  }
}

/**
 * Reads product-safe accepted worker-control records without authorizing session restoration.
 *
 * @param owner Admitted SQLite owner of the accepted records.
 * @param lineage Worker-control lineage selector.
 * @returns Accepted records grouped by snapshot field.
 */
export function readAcceptedRecords(
  owner: { readonly sqlite: Database.Database },
  lineage: WorkerControlLineage
): {
  artifacts: WorkerControlArtifactNotice[];
  capabilitySummaries: WorkerCapabilityCallSummary[];
  events: WorkerCanonicalEventRecord[];
  supplyRefreshAcks: WorkerControlSupplyRefreshAck[];
} {
  const rows = owner.sqlite
    .prepare(
      `
      SELECT schema_version AS schemaVersion, operation, record_json AS recordJson, accepted_at AS acceptedAt
      FROM worker_control_records
      WHERE workspace_id = ?
        AND thread_id = ?
        AND turn_id = ?
        AND launch_id = ?
        AND package_snapshot_id = ?
        AND request_id IS ?
        AND operation <> 'heartbeat'
      ORDER BY accepted_at ASC, operation ASC
      `
    )
    .all(
      lineage.workspaceId,
      lineage.threadId,
      lineage.turnId,
      lineage.launchId,
      lineage.packageSnapshotId,
      lineage.requestId ?? null
    ) as WorkerControlRecordRow[];
  const result = {
    artifacts: [] as WorkerControlArtifactNotice[],
    capabilitySummaries: [] as WorkerCapabilityCallSummary[],
    supplyRefreshAcks: [] as WorkerControlSupplyRefreshAck[],
  };

  const eventsByAcceptedAt = new Map<string, WorkerCanonicalEventRecord[]>();

  for (const row of rows) {
    const record = readRetainedV1(row, () => JSON.parse(row.recordJson) as unknown);

    // Historical heartbeat snapshots are inert; only the attempt and sequence owners survive restart.
    if (row.operation === 'artifact_notice') {
      result.artifacts.push(record as WorkerControlArtifactNotice);
    } else if (row.operation === 'supply_refresh_ack') {
      result.supplyRefreshAcks.push(record as WorkerControlSupplyRefreshAck);
    } else if (row.operation === 'capability_summary') {
      result.capabilitySummaries.push(record as WorkerCapabilityCallSummary);
    } else if (row.operation === 'event_append') {
      const eventType = (record as { event?: { type?: string } }).event?.type;
      // Observation transport receipts are not canonical transcript or public session events.
      // Their existing durable sequence fingerprints remain the replay authority.
      if (eventType !== 'observation.recorded' && eventType !== 'observation.content.chunk') {
        const event = record as WorkerCanonicalEventRecord;
        const events = eventsByAcceptedAt.get(row.acceptedAt);
        if (events) events.push(event);
        else eventsByAcceptedAt.set(row.acceptedAt, [event]);
      }
    }
  }

  return {
    ...result,
    // Buckets retain SQL timestamp order. Only events accepted in the same instant can swap.
    events: [...eventsByAcceptedAt.values()].flatMap((events) =>
      events.sort((left, right) => left.sequence - right.sequence)
    ),
  };
}
