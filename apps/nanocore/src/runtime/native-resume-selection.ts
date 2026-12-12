import { TurnStartValidationError } from '../operation-error.js';
import type { WorkspaceDb } from '../storage/db.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';

/** D20 selects exactly one reported launch. A preparation or a clock change cannot move the binding. */
export function selectThreadNativeResumeSource(
  threadId: string,
  successorId: string | null,
  selected: { readonly agentId: string; readonly runtimeKind: string; readonly adapter: string },
  workspaceDb: WorkspaceDb | null
) {
  if (!workspaceDb) return null;
  try {
    const proof = readThreadResumeProof(workspaceDb.sqlite, workspaceDb.workspaceId, threadId);
    if (!proof || proof.harnessKind !== selected.adapter) return null;
    if (proof.launchId === successorId) return null;
    const snapshot = findNamedAgentEnvironmentPackageSnapshot(
      workspaceDb,
      workspaceDb.workspaceId,
      proof.launchId,
      proof.packageSnapshotId
    );
    if (
      !snapshot ||
      snapshot.turnId !== proof.turnId ||
      snapshot.threadId !== threadId ||
      snapshot.snapshot.control.adapter.targetRuntime !== proof.harnessKind
    )
      throw new Error('Incomplete native resume evidence.');
    if (snapshot.agentId !== selected.agentId || snapshot.runtimeKind !== selected.runtimeKind)
      return null;
    return {
      id: proof.launchId,
      workspaceId: workspaceDb.workspaceId,
      threadId,
      turnId: proof.turnId,
      runId: proof.runId,
      environmentPackageSnapshotId: proof.packageSnapshotId,
      retainedStorage: proof.retainedStorage,
      nativeHandleDigest: proof.nativeHandleDigest,
    };
  } catch {
    throw new TurnStartValidationError(
      'recovery_required',
      'The Thread session report, native handle or storage attachment is unproved.',
      409
    );
  }
}
