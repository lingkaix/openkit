import { recordServerAuditEvent } from '../audit-events.js';
import type { CoreDb } from '../storage/db.js';
import {
  type ControlBackendSessionInput,
  getWorkerBackendSessionByPackageOffMain,
  listWorkerBackendSessionsOffMain,
  listWorkspaceTurnBackendSessionsOffMain,
  mutateWorkerBackendSessionOffMain,
  readWorkerBackendSessionOffMain,
} from '../storage/worker-backend-session-storage-ops.js';
import type {
  MarkWorkerBackendSessionLaunchingInput,
  MarkWorkerBackendWorkspaceHandoffCompleteInput,
  RecordWorkerBackendSessionMaterializingInput,
  TransitionWorkerBackendSessionStateInput,
} from './worker-backend-session-records.js';

export {
  getWorkerBackendSession,
  listWorkerBackendSessions,
  type MarkWorkerBackendSessionLaunchingInput,
  type MarkWorkerBackendWorkspaceHandoffCompleteInput,
  type RecordWorkerBackendSessionMaterializingInput,
  readNanoHostOriginalPlacement,
  type TransitionWorkerBackendSessionStateInput,
  type WorkerBackendBuildLineage,
  type WorkerBackendLineage,
  type WorkerBackendReferenceLineage,
  type WorkerBackendSessionIdentity,
  type WorkerBackendSessionRecord,
  type WorkerBackendSessionState,
  workerBackendImageIdentity,
  workerBackendLineageFromRuntimeImage,
} from './worker-backend-session-records.js';
export {
  getWorkerBackendSessionByPackageOffMain,
  listWorkerBackendSessionsOffMain,
  listWorkspaceTurnBackendSessionsOffMain,
  mutateWorkerBackendSessionOffMain,
  readWorkerBackendSessionOffMain,
};

/** Captures immutable domain input and commits off-Main through the registered NanoHost owner. */
async function publishBackendSession(db: CoreDb, input: ControlBackendSessionInput) {
  return mutateWorkerBackendSessionOffMain(db.dataRoot, structuredClone(input));
}

/** Commits the original materializing tuple before acknowledging its dependent effect. */
export async function recordWorkerBackendSessionMaterializing(
  db: CoreDb,
  input: RecordWorkerBackendSessionMaterializingInput & {
    readonly attemptId?: string | undefined;
  }
) {
  const { now, attemptId, ...facts } = input;
  return publishBackendSession(db, {
    kind: 'materializing',
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...facts,
    // Only the three retained binding coordinates cross this closed publication boundary.
    lineage: {
      workspaceId: facts.lineage.workspaceId,
      threadId: facts.lineage.threadId,
      turnId: facts.lineage.turnId,
    },
    ...(now ? { observedAt: now() } : {}),
  });
}

/** Commits the original transition tuple before acknowledging its dependent effect. */
export async function transitionWorkerBackendSessionState(
  db: CoreDb,
  input: TransitionWorkerBackendSessionStateInput
) {
  const { now, ...facts } = input;
  return publishBackendSession(db, {
    kind: 'transition',
    ...facts,
    ...(now ? { observedAt: now() } : {}),
  });
}

/** Commits the original launching tuple before acknowledging its dependent effect. */
export async function markWorkerBackendSessionLaunching(
  db: CoreDb,
  input: MarkWorkerBackendSessionLaunchingInput
) {
  const { now, ...facts } = input;
  return publishBackendSession(db, {
    kind: 'launching',
    ...facts,
    ...(now ? { observedAt: now() } : {}),
  });
}

/** Commits the original handoff tuple before acknowledging its dependent effect. */
export async function markWorkerBackendWorkspaceHandoffComplete(
  db: CoreDb,
  input: MarkWorkerBackendWorkspaceHandoffCompleteInput
) {
  const { now, ...facts } = input;
  return publishBackendSession(db, {
    kind: 'handoff',
    ...facts,
    ...(now ? { observedAt: now() } : {}),
  });
}

/** Commits the original retire-orphan tuple on NanoHost and records the Server Audit off-Main. */
export async function retireOrphanWorkerBackendSession(
  db: CoreDb,
  input: MarkWorkerBackendSessionLaunchingInput
) {
  const { now, ...facts } = input;
  const session = await publishBackendSession(db, {
    kind: 'retire-orphan',
    ...facts,
    ...(now ? { observedAt: now() } : {}),
  });
  await recordServerAuditEvent(db.dataRoot, {
    action: 'scheduler.orphan-backend-retired',
    category: 'system',
    outcome: 'succeeded',
    resource: `server:worker-backend-session:${session.attemptId}`,
    severity: 'warning',
    summary: 'Unowned worker backend session physically cleaned and retired.',
    workspaceId: session.workspaceId,
    threadId: session.threadId,
    turnId: session.turnId,
    launchId: session.launchId,
  });
  return session;
}
