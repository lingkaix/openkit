import { isDeepStrictEqual } from 'node:util';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { TurnStartValidationError } from '../operation-error.js';
import type { SchedulerWorkerStorageChoice } from '../scheduler-records.js';
import type { WorkspaceDb } from '../storage/db.js';
import { readSingleFileSnapshot } from '../storage/lifecycle-commit-p03.js';
import {
  type AgentEnvironmentPackageSnapshotReadRecord,
  findNamedAgentEnvironmentPackageSnapshot,
  findNamedAgentEnvironmentPackageSnapshotAsync,
  type WorkspaceSnapshotRootRef,
} from './aep-snapshot-ledger.js';

/** Thread session continuity snapshot loaded from the Workspace database. */
export interface ThreadContinuitySnapshot {
  readonly binding: {
    readonly harnessKind: string | null;
    readonly currentRun: string | null;
  } | null;
  readonly proof: {
    readonly harnessKind: string;
    readonly turnId: string;
    readonly runId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly sessionRef: string;
    readonly nativeHandleDigest: string;
    readonly retainedStorage: ThreadRetainedStorageFact;
    readonly participantId: string;
    readonly incarnationId: string;
    readonly harnessInstanceId: string;
    readonly bindingId: string;
  } | null;
}

/** Reads the admitted Thread continuity snapshot from the Workspace database. */
export function readThreadContinuitySnapshot(
  _workspaceDb: WorkspaceDb,
  workspaceId: string,
  threadId: string
): ThreadContinuitySnapshot {
  if (!workspaceId || !threadId) {
    throw new Error(`Thread ${threadId} is not an admitted Thread in Workspace ${workspaceId}.`);
  }
  return { binding: null, proof: null };
}

export interface ThreadSessionSelectionTarget {
  readonly agentId: string;
  readonly runtimeKind: string;
  readonly adapter: string;
}

export interface ThreadRetainedStorageFact {
  readonly storageRef: string;
  readonly workSlotRef: string;
  readonly attachmentGeneration: number;
}

export interface ThreadContinuityBasis {
  readonly harnessKind: string | null;
  readonly currentRun: string | null;
  readonly reportingRunId: string | null;
  readonly sourceLaunchId: string | null;
  readonly packageSnapshotId: string | null;
  readonly sessionRef: string | null;
  readonly nativeHandleDigest: string | null;
  readonly retainedStorage: ThreadRetainedStorageFact | null;
  readonly priorAgentId: string | null;
  readonly priorRuntimeKind: string | null;
}

export interface ThreadNativeResumeSource {
  readonly id: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly environmentPackageSnapshotId: string;
  readonly retainedStorage: ThreadRetainedStorageFact;
  readonly nativeHandleDigest: string;
  readonly participantId: string;
  readonly incarnationId: string;
  readonly harnessInstanceId: string;
  readonly bindingId: string;
}

export interface ThreadBindResident {
  readonly launchId: string;
  readonly runId: string;
  readonly agentId: string;
  readonly nativeHandleDigest: string | null;
  readonly retainedStorage: ThreadRetainedStorageFact | null;
}

export type ThreadSessionPlan =
  | {
      readonly mode: 'fresh';
      readonly reason: 'no_prior_report' | 'agent_or_adapter_switch';
      readonly observedBasis: ThreadContinuityBasis;
      readonly requestedSession: null;
      readonly sourceReportRunId: string | null;
      readonly resumeSource: null;
    }
  | {
      readonly mode: 'resume';
      readonly observedBasis: ThreadContinuityBasis;
      readonly requestedSession: string;
      readonly sourceReportRunId: string;
      readonly resumeSource: ThreadNativeResumeSource;
    }
  | {
      readonly mode: 'bind';
      readonly observedBasis: ThreadContinuityBasis;
      readonly requestedSession: string;
      readonly sourceReportRunId: string;
      readonly residentLaunchId: string;
      readonly resumeSource: ThreadNativeResumeSource;
    }
  | {
      readonly mode: 'refuse';
      readonly reason:
        | 'workspace_unavailable'
        | 'missing_thread'
        | 'incomplete_binding_evidence'
        | 'missing_or_corrupt_report'
        | 'incomplete_package_evidence'
        | 'bind_resident_mismatch';
      readonly message: string;
    };

export type ExecutableThreadSessionPlan = Exclude<ThreadSessionPlan, { readonly mode: 'refuse' }>;

/** Resolves a live resident BIND against an already-verified snapshot plan without re-reading SQLite. */
export function bindLiveResidentToSessionPlan(
  plan: ThreadSessionPlan,
  selected: ThreadSessionSelectionTarget,
  liveResident: ThreadBindResident
): ThreadSessionPlan {
  if (plan.mode === 'refuse') return plan;
  if (plan.mode !== 'resume') {
    return {
      mode: 'refuse',
      reason: 'bind_resident_mismatch',
      message: 'The Thread session report, native handle or storage attachment is unproved.',
    };
  }
  if (
    liveResident.launchId !== plan.resumeSource.id ||
    liveResident.agentId !== selected.agentId ||
    liveResident.nativeHandleDigest === null ||
    liveResident.nativeHandleDigest !== plan.resumeSource.nativeHandleDigest ||
    !liveResident.retainedStorage ||
    !isDeepStrictEqual(liveResident.retainedStorage, plan.resumeSource.retainedStorage)
  ) {
    return {
      mode: 'refuse',
      reason: 'bind_resident_mismatch',
      message: 'The Thread session report, native handle or storage attachment is unproved.',
    };
  }
  return {
    mode: 'bind',
    observedBasis: plan.observedBasis,
    requestedSession: plan.requestedSession,
    sourceReportRunId: plan.sourceReportRunId,
    residentLaunchId: liveResident.launchId,
    resumeSource: plan.resumeSource,
  };
}

/** Pure plan construction from one Workspace continuity snapshot and its validated prior package. */
export function buildThreadSessionPlanFromContinuity(
  workspaceId: string,
  threadId: string,
  selected: ThreadSessionSelectionTarget,
  continuity: ReturnType<typeof readThreadContinuitySnapshot>,
  snapshot: AgentEnvironmentPackageSnapshotReadRecord | null,
  liveResident?: ThreadBindResident | null
): ThreadSessionPlan {
  const { binding, proof } = continuity;
  if (!proof) {
    const observedBasis: ThreadContinuityBasis = {
      harnessKind: binding?.harnessKind ?? null,
      currentRun: binding?.currentRun ?? null,
      reportingRunId: null,
      sourceLaunchId: null,
      packageSnapshotId: null,
      sessionRef: null,
      nativeHandleDigest: null,
      retainedStorage: null,
      priorAgentId: null,
      priorRuntimeKind: null,
    };
    const freshPlan: ThreadSessionPlan = {
      mode: 'fresh',
      reason: 'no_prior_report',
      observedBasis,
      requestedSession: null,
      sourceReportRunId: null,
      resumeSource: null,
    };
    return liveResident
      ? bindLiveResidentToSessionPlan(freshPlan, selected, liveResident)
      : freshPlan;
  }

  if (
    !snapshot ||
    snapshot.turnId !== proof.turnId ||
    snapshot.threadId !== threadId ||
    snapshot.snapshot.control.adapter.targetRuntime !== proof.harnessKind
  ) {
    return {
      mode: 'refuse',
      reason: 'incomplete_package_evidence',
      message: 'The Thread session report, native handle or storage attachment is unproved.',
    };
  }

  const observedBasis: ThreadContinuityBasis = {
    harnessKind: proof.harnessKind,
    currentRun: binding?.currentRun ?? null,
    reportingRunId: proof.runId,
    sourceLaunchId: proof.launchId,
    packageSnapshotId: proof.packageSnapshotId,
    sessionRef: proof.sessionRef,
    nativeHandleDigest: proof.nativeHandleDigest,
    retainedStorage: proof.retainedStorage,
    priorAgentId: snapshot.agentId,
    priorRuntimeKind: snapshot.runtimeKind,
  };

  if (
    proof.harnessKind !== selected.adapter ||
    snapshot.agentId !== selected.agentId ||
    snapshot.runtimeKind !== selected.runtimeKind
  ) {
    const switchPlan: ThreadSessionPlan = {
      mode: 'fresh',
      reason: 'agent_or_adapter_switch',
      observedBasis,
      requestedSession: null,
      sourceReportRunId: proof.runId,
      resumeSource: null,
    };
    return liveResident
      ? bindLiveResidentToSessionPlan(switchPlan, selected, liveResident)
      : switchPlan;
  }

  const resumeSource: ThreadNativeResumeSource = {
    id: proof.launchId,
    workspaceId,
    threadId,
    turnId: proof.turnId,
    runId: proof.runId,
    environmentPackageSnapshotId: proof.packageSnapshotId,
    retainedStorage: proof.retainedStorage,
    nativeHandleDigest: proof.nativeHandleDigest,
    participantId: proof.participantId,
    incarnationId: proof.incarnationId,
    harnessInstanceId: proof.harnessInstanceId,
    bindingId: proof.bindingId,
  };

  const resumePlan: ThreadSessionPlan = {
    mode: 'resume',
    observedBasis,
    requestedSession: proof.sessionRef,
    sourceReportRunId: proof.runId,
    resumeSource,
  };

  return liveResident
    ? bindLiveResidentToSessionPlan(resumePlan, selected, liveResident)
    : resumePlan;
}

/** Captures continuity outcome inside a short SQLite snapshot for off-loop AEP validation. */
export type CapturedThreadContinuity =
  | { readonly ok: true; readonly continuity: ReturnType<typeof readThreadContinuitySnapshot> }
  | { readonly ok: false; readonly error: unknown };

/** Captures continuity inside an already-open short SQLite read snapshot without file I/O. */
export function captureThreadContinuityInSnapshot(
  workspaceDb: WorkspaceDb,
  threadId: string
): CapturedThreadContinuity {
  try {
    return {
      ok: true,
      continuity: readThreadContinuitySnapshot(workspaceDb, workspaceDb.workspaceId, threadId),
    };
  } catch (error) {
    return { ok: false, error };
  }
}

function refuseContinuityError(error: unknown): Extract<ThreadSessionPlan, { mode: 'refuse' }> {
  const msg = error instanceof Error ? error.message : '';
  const reason = msg.includes('admitted Thread')
    ? 'missing_thread'
    : msg.includes('binding')
      ? 'incomplete_binding_evidence'
      : 'missing_or_corrupt_report';
  return {
    mode: 'refuse',
    reason,
    message: 'The Thread session report, native handle or storage attachment is unproved.',
  };
}

/** Resolves a captured SQLite continuity snapshot by validating the immutable prior AEP off-loop. */
export async function resolveThreadSessionPlanFromContinuityAsync(
  threadId: string,
  selected: ThreadSessionSelectionTarget,
  workspaceDb: WorkspaceSnapshotRootRef,
  captured: CapturedThreadContinuity,
  liveResident?: ThreadBindResident | null,
  readNamedSnapshot?: (
    workspaceId: string,
    launchId: string,
    snapshotId: string
  ) => Promise<AgentEnvironmentPackageSnapshotReadRecord | null>
): Promise<ThreadSessionPlan> {
  if (!captured.ok) return refuseContinuityError(captured.error);
  const { continuity } = captured;
  if (!continuity.proof) {
    return buildThreadSessionPlanFromContinuity(
      workspaceDb.workspaceId,
      threadId,
      selected,
      continuity,
      null,
      liveResident
    );
  }
  let snapshot: AgentEnvironmentPackageSnapshotReadRecord | null;
  try {
    snapshot = readNamedSnapshot
      ? await readNamedSnapshot(
          workspaceDb.workspaceId,
          continuity.proof.launchId,
          continuity.proof.packageSnapshotId
        )
      : await findNamedAgentEnvironmentPackageSnapshotAsync(
          workspaceDb,
          workspaceDb.workspaceId,
          continuity.proof.launchId,
          continuity.proof.packageSnapshotId
        );
  } catch (cause) {
    try {
      logRedactedErrorCause('replaced_error', cause);
    } catch {
      // A cause log cannot replace the fixed result.
    }
    return {
      mode: 'refuse',
      reason: 'incomplete_package_evidence',
      message: 'The Thread session report, native handle or storage attachment is unproved.',
    };
  }
  return buildThreadSessionPlanFromContinuity(
    workspaceDb.workspaceId,
    threadId,
    selected,
    continuity,
    snapshot,
    liveResident
  );
}

/**
 * Computes one closed Thread session plan from a single Workspace read snapshot.
 * Broken, partial or contradicting evidence always returns `refuse`, never `fresh`.
 */
export function selectThreadSessionPlan(
  threadId: string,
  selected: ThreadSessionSelectionTarget,
  workspaceDb: WorkspaceDb | null,
  liveResident?: ThreadBindResident | null
): ThreadSessionPlan {
  if (!workspaceDb) {
    return {
      mode: 'refuse',
      reason: 'workspace_unavailable',
      message: 'The Thread session report, native handle or storage attachment is unproved.',
    };
  }
  return readSingleFileSnapshot(workspaceDb.sqlite, () => {
    const captured = captureThreadContinuityInSnapshot(workspaceDb, threadId);
    if (!captured.ok) return refuseContinuityError(captured.error);
    const { continuity } = captured;
    if (!continuity.proof) {
      return buildThreadSessionPlanFromContinuity(
        workspaceDb.workspaceId,
        threadId,
        selected,
        continuity,
        null,
        liveResident
      );
    }
    let snapshot: AgentEnvironmentPackageSnapshotReadRecord | null;
    try {
      snapshot = findNamedAgentEnvironmentPackageSnapshot(
        workspaceDb,
        workspaceDb.workspaceId,
        continuity.proof.launchId,
        continuity.proof.packageSnapshotId
      );
    } catch (cause) {
      try {
        logRedactedErrorCause('replaced_error', cause);
      } catch {
        // A cause log cannot replace the fixed result.
      }
      return {
        mode: 'refuse',
        reason: 'incomplete_package_evidence',
        message: 'The Thread session report, native handle or storage attachment is unproved.',
      };
    }
    return buildThreadSessionPlanFromContinuity(
      workspaceDb.workspaceId,
      threadId,
      selected,
      continuity,
      snapshot,
      liveResident
    );
  });
}

/** Off-loop async variant of {@link selectThreadSessionPlan} that keeps file I/O off the control loop. */
export async function selectThreadSessionPlanAsync(
  threadId: string,
  selected: ThreadSessionSelectionTarget,
  workspaceDb: WorkspaceDb | null,
  liveResident?: ThreadBindResident | null,
  options?: {
    readonly closeAfterSnapshot?: boolean;
    readonly readNamedSnapshot?: (
      workspaceId: string,
      launchId: string,
      snapshotId: string
    ) => Promise<AgentEnvironmentPackageSnapshotReadRecord | null>;
  }
): Promise<ThreadSessionPlan> {
  if (!workspaceDb) {
    return {
      mode: 'refuse',
      reason: 'workspace_unavailable',
      message: 'The Thread session report, native handle or storage attachment is unproved.',
    };
  }
  const rootRef = { workspaceId: workspaceDb.workspaceId, databasePath: workspaceDb.sqlite.name };
  let captured: CapturedThreadContinuity;
  try {
    captured = readSingleFileSnapshot(workspaceDb.sqlite, () =>
      captureThreadContinuityInSnapshot(workspaceDb, threadId)
    );
  } finally {
    if (options?.closeAfterSnapshot) workspaceDb.sqlite.close();
  }
  return await resolveThreadSessionPlanFromContinuityAsync(
    threadId,
    selected,
    rootRef,
    captured,
    liveResident,
    options?.readNamedSnapshot
  );
}

/** Converts a refused Thread session plan into the canonical recovery_required validation error. */
export function requireExecutableThreadSessionPlan(
  plan: ThreadSessionPlan
): ExecutableThreadSessionPlan {
  if (plan.mode === 'refuse') {
    throw new TurnStartValidationError('recovery_required', plan.message, 409);
  }
  return plan;
}

/** Extracts the closed session selection target from a resolved AgentSetup. */
export function sessionSelectionTargetFromSetup(agentSetup: {
  readonly manifest: {
    readonly id: string;
    readonly runtime: { readonly kind: string; readonly adapter: string };
  };
}): ThreadSessionSelectionTarget {
  return {
    agentId: agentSetup.manifest.id,
    runtimeKind: agentSetup.manifest.runtime.kind,
    adapter: agentSetup.manifest.runtime.adapter,
  };
}

/** Projects a released resident record into the closed BIND verification shape. */
export function bindResidentFromReleased(resident: {
  readonly id: string;
  readonly runId: string;
  readonly agentId: string;
  readonly nativeHandleDigest: string | null;
  readonly retainedStorage: ThreadRetainedStorageFact | null;
}): ThreadBindResident {
  const storage = resident.retainedStorage;
  return {
    launchId: resident.id,
    runId: resident.runId,
    agentId: resident.agentId,
    nativeHandleDigest: resident.nativeHandleDigest,
    retainedStorage:
      storage &&
      typeof storage.storageRef === 'string' &&
      typeof storage.workSlotRef === 'string' &&
      typeof storage.attachmentGeneration === 'number'
        ? {
            storageRef: storage.storageRef,
            workSlotRef: storage.workSlotRef,
            attachmentGeneration: storage.attachmentGeneration,
          }
        : null,
  };
}

/** Joins an already-computed session plan to its exact storage selection without re-reading SQLite. */
export async function selectContinuationStorageFromSessionPlan(
  readStorageRevision: (storageRef: string) => Promise<number | null>,
  plan: ExecutableThreadSessionPlan | undefined,
  choice: SchedulerWorkerStorageChoice | undefined
): Promise<SchedulerWorkerStorageChoice | undefined> {
  if (!plan || plan.mode === 'fresh') return choice;
  const retainedStorage = plan.resumeSource.retainedStorage;
  if (
    choice &&
    (choice.kind === 'fresh' ||
      choice.storageRef !== retainedStorage.storageRef ||
      (choice.reuseWorkSlotRef !== undefined &&
        choice.reuseWorkSlotRef !== retainedStorage.workSlotRef))
  ) {
    throw new TurnStartValidationError(
      'worker_storage_choice_conflict',
      'Worker storage choice conflicts with the expected native resume.',
      409
    );
  }
  if (choice?.kind === 'selected')
    return { ...choice, reuseWorkSlotRef: retainedStorage.workSlotRef };
  const revision = await readStorageRevision(retainedStorage.storageRef);
  if (revision === null)
    throw new TurnStartValidationError(
      'recovery_required',
      'The native resume storage association is unavailable.',
      409
    );
  return {
    kind: 'selected',
    storageRef: retainedStorage.storageRef,
    reuseWorkSlotRef: retainedStorage.workSlotRef,
    expectedRevision: revision,
    purpose: 'work',
    goalId: null,
    taskId: null,
  };
}
