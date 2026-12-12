import type { FsStore } from '../lib/store.js';
import { TurnStartValidationError } from '../operation-error.js';
import type { WorkspaceDb } from '../storage/db.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import { AgentSessionRetainedStorageSchema } from '../storage/workspace-file-records.js';
import { findNamedAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';

/** D20 selects exactly one reported launch. A preparation or a clock change cannot move the binding. */
export function selectThreadNativeResumeSource(
  threadId: string,
  successorId: string,
  selected: { readonly agentId: string; readonly runtimeKind: string; readonly adapter: string },
  workspaceDb: WorkspaceDb | null
) {
  if (!workspaceDb) return null;
  try {
    const proof = readThreadResumeProof(workspaceDb.sqlite, workspaceDb.workspaceId, threadId);
    if (!proof || proof.harnessKind !== selected.adapter) return null;
    // History has already decoded the retained AgentSession and checked its indexed owner.
    const source = proof.session as ReturnType<FsStore['getAgentSession']>;
    if (source.id === successorId || source.agentId !== selected.agentId) return null;
    const snapshot =
      source.environmentPackageSnapshotId &&
      findNamedAgentEnvironmentPackageSnapshot(
        workspaceDb,
        workspaceDb.workspaceId,
        source.id,
        source.environmentPackageSnapshotId
      );
    if (
      !snapshot ||
      snapshot.agentId !== source.agentId ||
      snapshot.threadId !== threadId ||
      snapshot.snapshot.control.adapter.targetRuntime !== proof.harnessKind ||
      !AgentSessionRetainedStorageSchema.safeParse(source.retainedStorage).success
    )
      throw new Error('Incomplete native resume evidence.');
    if (snapshot.runtimeKind !== selected.runtimeKind) return null;
    return source;
  } catch {
    throw new TurnStartValidationError(
      'recovery_required',
      'The Thread session report, native handle or storage attachment is unproved.',
      409
    );
  }
}
