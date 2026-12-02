import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { finishCapabilityCall, startCapabilityCall } from '../capability/usage-ledger.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, type WorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { submitPreparedTestNanoHostLease } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { hashWorkerRouteToken, type WorkerControlLineage } from './worker-control-gateway.js';
import { getWorkerControlAcceptedFinalStatus } from './worker-control-records.js';
import {
  initializeWorkerRawOutput,
  observeWorkerRawOutput,
  settleWorkerRawOutput,
} from './worker-raw-output.js';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from './workspace-materializer.js';
import {
  listBackendWorkspaceHandles,
  recordWorkspaceInputSnapshots,
  recordWorkspaceMaterializationRecords,
  requireCompleteBackendWorkspaceHandleHandoff,
} from './workspace-sync-records.js';

/** Captures complete retained handoff and raw-proof rows, including their original payload bytes. */
function handoffBytes(db: WorkspaceDb): string {
  return JSON.stringify(
    [
      'workspace_input_snapshots',
      'workspace_materialization_records',
      'backend_workspace_handles',
      'runtime_evidence',
      'capability_calls',
    ].map((table) => [table, db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])
  );
}

/** Reads the accepted Worker control receipts from the admitted NanoHost file, where K8 keeps them. */
function receiptRows(db: ReturnType<typeof openCoreDb>): unknown[] {
  return readAdmittedTestNanoHost(db, (sqlite) =>
    sqlite.prepare('SELECT * FROM worker_control_records ORDER BY rowid').all()
  );
}

/** Captures the Core attempt and the Native receipt members of the final-status atomic tuple. */
function finalTupleBytes(db: ReturnType<typeof openCoreDb>, attemptId: string): string {
  return JSON.stringify({
    attempt: requireSchedulerExecutionAttempt(db, attemptId),
    fingerprints: readAdmittedTestNanoHost(db, (sqlite) =>
      sqlite.prepare('SELECT * FROM worker_control_sequence_fingerprints ORDER BY rowid').all()
    ),
    receipts: receiptRows(db),
  });
}

/** Reads the exact accepted final status from the same admitted generation as production. */
function acceptedFinal(db: ReturnType<typeof openCoreDb>, lineage: WorkerControlLineage) {
  return readAdmittedTestNanoHost(db, (sqlite) =>
    getWorkerControlAcceptedFinalStatus({ sqlite }, lineage)
  );
}

it('accepts the original Core final under a Workspace write lock without claiming handoff cleanup', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-final-handoff-'));
  let coreDb = openCoreDb(dataRoot);
  const workspaceId = testEntityId('ws', 'final-handoff');
  let workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
  const competingWriter = openWorkspaceDb(dataRoot, workspaceId);
  try {
    applyMigrations(coreDb);
    const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
    applyScopedMigrations(workspaceDb);
    const userId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
      coreDb,
      suffix: 'final_handoff',
      triggerActor: { kind: 'user', id: userId },
      workspaceInputIds: ['repo'],
    });
    const lineage = {
      agentSessionId: environmentPackage.scope.agentSessionId,
      packageSnapshotId: environmentPackage.snapshotId,
      requestId: environmentPackage.scope.requestId,
      threadId: environmentPackage.scope.threadId,
      turnId: environmentPackage.scope.turnId,
      workspaceId,
    };
    const timestamp = new Date().toISOString();
    const entry = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: 'queue_final_handoff',
      requestId: lineage.requestId,
      requestedAgentId: environmentPackage.agent.agentId,
      threadId: lineage.threadId,
      triggerActor: { kind: 'user', id: userId },
      turnId: lineage.turnId,
      inputRef: schedulerFixtureInput(workspaceId, lineage.turnId, 'Complete the admitted work.'),
      workspaceId,
      now: () => timestamp,
    });
    const attemptId = testEntityId('attempt', 'final-handoff');
    const sandboxBindingRef = 'binding:final-handoff';
    recordTestExecutionAttempt(coreDb, {
      entry,
      attemptId,
      agentSessionId: lineage.agentSessionId,
      inputRef: environmentPackage.snapshotId,
      bindingRef: sandboxBindingRef,
      sessionCompatibilityKey: 'final-handoff',
      now: () => timestamp,
    });
    const tokens = {
      workerControlToken: 'A'.repeat(43),
      workerInferenceToken: 'B'.repeat(43),
      workerCapabilityToken: 'C'.repeat(43),
    };
    // The original submission and its route-token hashes are decided with the admitted NanoHost grant.
    await submitPreparedTestNanoHostLease(coreDb, {
      admission: entry,
      attemptId,
      tokens: {
        control: hashWorkerRouteToken(tokens.workerControlToken),
        inference: hashWorkerRouteToken(tokens.workerInferenceToken),
        capability: hashWorkerRouteToken(tokens.workerCapabilityToken),
      },
      observedAt: timestamp,
    });
    const backendIdentity = {
      backendKind: 'openshell',
      backendVersion: '0.0.80',
      workerSessionId: 'sandbox_final_handoff',
    };
    const inputSnapshots = recordWorkspaceInputSnapshots(
      workspaceDb,
      buildWorkspaceInputSnapshots({
        backendCapabilities: ['trusted-worker-inference-relay'],
        backendKind: backendIdentity.backendKind,
        createdAt: timestamp,
        environmentPackage,
      })
    );
    recordWorkspaceMaterializationRecords(
      workspaceDb,
      buildWorkspaceMaterializationRecords({
        createdAt: timestamp,
        inputSnapshots,
        materialization: {
          backendKind: backendIdentity.backendKind,
          backendStatus: { health: 'ready', version: backendIdentity.backendVersion },
          packageSnapshotId: environmentPackage.snapshotId,
          requiredCapabilities: environmentPackage.backend.requiredCapabilities,
          sandbox: { name: backendIdentity.workerSessionId, state: 'created' },
          workspaceInputs: environmentPackage.workspace.inputs.map(({ id, target }) => ({
            id,
            target,
          })),
        },
      })
    );
    expect(
      requireCompleteBackendWorkspaceHandleHandoff(workspaceDb, environmentPackage, backendIdentity)
    ).toHaveLength(1);
    await openTestNativeWorkspace(workspaceDb);
    const call = await startCapabilityCall({
      workspaceDb,
      workspaceId,
      threadId: lineage.threadId,
      turnId: lineage.turnId,
      authorityActor: environmentPackage.scope.triggerActor,
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.gateway.use',
      redactionClass: 'metadata-only',
      serviceRef: 'worker-inference-gateway',
    });
    initializeWorkerRawOutput(workspaceDb, call, lineage);
    observeWorkerRawOutput(workspaceDb, {
      ...lineage,
      callId: call.id,
      attemptId: 'source_final_handoff',
      partId: 0,
      field: 'text',
      fromBytePosition: 0,
      bytePosition: 41,
    });
    settleWorkerRawOutput(workspaceDb, lineage, call.id, true);
    await finishCapabilityCall({ workspaceDb, callId: call.id, status: 'succeeded' });
    const before = handoffBytes(workspaceDb);
    const notifications: unknown[] = [];
    const gateway = createDefaultWorkerControlGateway(
      coreDb,
      (notification) => {
        expect(coreDb.sqlite.inTransaction).toBe(false);
        expect(acceptedFinal(coreDb, lineage)).not.toBeNull();
        notifications.push(notification);
      },
      nanoHostStorage
    );
    gateway.registerSession(environmentPackage, { ...tokens, sandboxBindingRef });
    const request = {
      authorization: `Bearer ${tokens.workerControlToken}`,
      lineage,
      sequence: 1,
      status: 'completed' as const,
      stopReason: 'completed',
      evidenceManifestDigests: { output: 'sha256:final-handoff' },
    };
    expect(coreDb.sqlite.pragma('synchronous', { simple: true })).toBe(2);
    const tupleBeforeRefusal = finalTupleBytes(coreDb, attemptId);
    const sessionBeforeRefusal = gateway.getSessionSnapshot(lineage.packageSnapshotId);
    // This persistent hook runs after both fingerprint and receipt writes, at the final attempt close.
    coreDb.sqlite.exec(`CREATE TRIGGER reject_final_status_attempt_close
      BEFORE UPDATE OF phase ON scheduler_execution_attempts
      WHEN OLD.attempt_id = '${attemptId}' AND NEW.phase = 'closing'
      BEGIN SELECT RAISE(ABORT, 'injected final status attempt-close refusal'); END`);
    coreDb.sqlite.pragma('query_only = ON');
    expect(coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
    const refused = gateway.recordFinalStatus(request);
    await expect(refused).rejects.toMatchObject({
      name: 'WorkerControlGatewayError',
      code: 'worker_observation_storage_unavailable',
      status: 503,
    });
    expect(finalTupleBytes(coreDb, attemptId)).toBe(tupleBeforeRefusal);
    expect(gateway.getSessionSnapshot(lineage.packageSnapshotId)).toEqual(sessionBeforeRefusal);
    expect(notifications).toEqual([]);
    const triggerWriter = openCoreDb(dataRoot);
    try {
      triggerWriter.sqlite.exec('DROP TRIGGER reject_final_status_attempt_close');
    } finally {
      triggerWriter.sqlite.close();
    }
    // A real competing SQLite writer models contention without inventing a native pause protocol.
    competingWriter.sqlite.exec('BEGIN IMMEDIATE');
    expect(competingWriter.sqlite.inTransaction).toBe(true);
    const response = await gateway.recordFinalStatus(request);
    expect(response).toMatchObject({ accepted: true, nextExpectedSequence: 2 });
    expect(notifications).toHaveLength(1);
    const originalFinal = acceptedFinal(coreDb, lineage);
    expect(originalFinal).toMatchObject({ status: 'completed', stopReason: 'completed' });
    const finalRow = readAdmittedTestNanoHost(
      coreDb,
      (sqlite) =>
        sqlite
          .prepare(
            "SELECT record_json, accepted_at FROM worker_control_records WHERE operation = 'final_status'"
          )
          .get() as { record_json: string; accepted_at: string }
    );
    expect(JSON.parse(finalRow.record_json)).toEqual({
      acceptedAt: originalFinal!.acceptedAt,
      sequence: 1,
      status: 'completed',
      stopReason: 'completed',
      evidenceManifestDigests: request.evidenceManifestDigests,
    });
    expect(finalRow.accepted_at).toBe(originalFinal!.acceptedAt);
    const coreRows = JSON.stringify(receiptRows(coreDb));
    expect(await gateway.recordFinalStatus(request)).toEqual(response);
    expect(JSON.stringify(receiptRows(coreDb))).toBe(coreRows);
    const expectedEvents = gateway.getSessionSnapshot(lineage.packageSnapshotId).events;
    expect(expectedEvents).toHaveLength(1);
    const coreTuple = finalTupleBytes(coreDb, attemptId);
    const replayGateway = createDefaultWorkerControlGateway(coreDb, undefined, nanoHostStorage);
    replayGateway.registerSession(environmentPackage, { ...tokens, sandboxBindingRef });
    expect(replayGateway.getSessionSnapshot(lineage.packageSnapshotId).events).toEqual([]);
    const concurrentReplay = await Promise.all([
      replayGateway.recordFinalStatus(request),
      replayGateway.recordFinalStatus(request),
    ]);
    expect(concurrentReplay).toEqual([response, response]);
    expect(finalTupleBytes(coreDb, attemptId)).toBe(coreTuple);
    expect(JSON.stringify(receiptRows(coreDb))).toBe(coreRows);
    expect(replayGateway.getSessionSnapshot(lineage.packageSnapshotId).events).toEqual(
      expectedEvents
    );
    expect(
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite.prepare('SELECT operation FROM worker_control_records ORDER BY operation').all()
      )
    ).toEqual([{ operation: 'event_append' }, { operation: 'final_status' }]);
    expect(requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
      phase: 'closing',
      terminalCause: 'worker-final-status',
    });
    expect(handoffBytes(workspaceDb)).toBe(before);
    expect(listBackendWorkspaceHandles(workspaceDb, workspaceId)).toEqual([
      expect.objectContaining({ cleanupStatus: 'pending', updatedAt: timestamp }),
    ]);
    competingWriter.sqlite.exec('ROLLBACK');
    await shutdownControlStoreWorkerClient();
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    coreDb = openCoreDb(dataRoot);
    await reopenAdmittedTestNanoHost(coreDb);
    expect(handoffBytes(workspaceDb)).toBe(before);
    expect(acceptedFinal(coreDb, lineage)).toEqual(originalFinal);
    expect(JSON.stringify(receiptRows(coreDb))).toBe(coreRows);
    expect(
      requireCompleteBackendWorkspaceHandleHandoff(workspaceDb, environmentPackage, backendIdentity)
    ).toHaveLength(1);
  } finally {
    if (competingWriter.sqlite.inTransaction) competingWriter.sqlite.exec('ROLLBACK');
    competingWriter.sqlite.close();
    await shutdownControlStoreWorkerClient();
    if (workspaceDb.sqlite.open) workspaceDb.sqlite.close();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
