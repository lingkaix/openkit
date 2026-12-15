import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseReferenceScope } from '@openkit/protocol';
import {
  readAssistantTaskHandoffSource,
  readAssistantTaskHandoffSourceSteps,
} from '../internal-agents/assistant-handoff-source.js';
import type { FsStore } from '../lib/store.js';
import { findNamedAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import {
  isSchedulerExecutionBusyRefusal,
  listSchedulerExecutionAttemptsForTurn,
  readSchedulerExecutionAttemptPagesForTurn,
} from '../runtime/execution-attempt-records.js';
import type { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import {
  type CoreSchedulerQueueEntry,
  listSchedulerAdmissionEntriesForWorkspace,
  readSchedulerAdmissionPagesForWorkspace,
} from '../scheduler-records.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { verifyTurnFileInput } from '../storage/workspace-file-records.js';
import {
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
  readWorkspaceInputSnapshotsSteps,
  readWorkspaceMaterializationRecordsSteps,
  requireCompleteBackendWorkspaceHandleHandoff,
  requireCompleteBackendWorkspaceHandleHandoffSteps,
} from '../storage/workspace-handoff-read.js';
import { getWorkspaceMaterial, getWorkspaceMaterialRevision } from '../workspace-materials.js';
import {
  readPortableWorkerContextPackageTraceSteps,
  type WorkerContextPackageAuthorityReader,
  type WorkerContextPackageAuthorityStepReader,
  type WorkerContextPackageTrace,
} from './worker-context-package.js';

type BackendSession = ReturnType<typeof getWorkerBackendSession>;
type HandoffRead = (attemptId: string) => BackendSession | Generator<void, BackendSession, void>;

/** Drive the portable verifier, waiting only at the exact Native owner step it reaches.
 * Imported history and earlier refusals never open Native. Each lookup is one-use.
 */
export async function withWorkerContextHandoffs<T>(
  dataRoot: string,
  verify: (read: HandoffRead) => Generator<void, T, void>
): Promise<T> {
  let pending: Promise<void> | undefined;
  const steps = verify(function* (attemptId) {
    let session: BackendSession = null;
    pending = import('../storage/nanohost-observation.js')
      .then(({ requireNanoHostSnapshot }) =>
        requireNanoHostSnapshot({ dataRoot }, 'nanohost.backend-session', { attemptId })
      )
      .then(
        (value) => {
          session = value;
        },
        () => {
          /* A refused owner cannot prove a handoff. */
        }
      );
    yield;
    return session;
  });
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (pending) {
      await pending;
      pending = undefined;
    }
  }
}

/** Verify one delivery on Main, including the exact completed Native handoff. */
export async function readCurrentWorkerContextTrace(
  input: WorkerContextPackageAuthorityReaderInput & {
    workspaceId: string;
    threadId: string;
    turnId: string;
    workspaceRoot: string;
  }
): Promise<WorkerContextPackageTrace> {
  const verified = await withWorkerContextHandoffs(
    input.coreDb.dataRoot,
    (readNativeBackendHandoff) =>
      readPortableWorkerContextPackageTraceSteps({
        ...input,
        authorities: createWorkerContextPackageAuthorityStepReader({
          ...input,
          readNativeBackendHandoff,
        }),
      })
  );
  if (verified.verification !== 'strict')
    throw new Error('Worker Context Package strict delivery rejects reserved import lineage.');
  return verified.trace;
}

/** Dependencies for the shared read-only S39 authority map. */
export interface WorkerContextPackageAuthorityReaderInput {
  /** Core database that owns scheduler and backend-session authority. */
  readonly coreDb: CoreDb;
  /** Product store that owns Turn and Item authority. */
  readonly store: FsStore;
  /** Workspace database that owns package, Goal, Material, and handoff authority. */
  readonly workspaceDb: WorkspaceDb;
  /** Schema apply supplies its pinned peer; Main supplies a lazy named snapshot step. */
  readonly readNativeBackendHandoff?: HandoffRead | undefined;
}

/**
 * Builds the live stateless authority reader with fresh reads at each original callback.
 * Portable predicates share the lazy owner-step bodies; first-delivery original-source reads stay live.
 *
 * @param input Existing Core, Workspace and product-store owners for one request scope.
 * @returns Live read-only callbacks consumed by the canonical Context Package verifier.
 * @throws Error when the supplied owners have different data roots or Workspace lineage.
 */
export function createWorkerContextPackageAuthorityReader(
  input: WorkerContextPackageAuthorityReaderInput
): WorkerContextPackageAuthorityReader {
  const { coreDb, store, workspaceDb } = input;
  const steps = workerContextAuthoritySteps(
    coreDb,
    store,
    workspaceDb,
    true,
    input.readNativeBackendHandoff
  );
  return {
    readSourceFile: (source) =>
      readOrNull(() => {
        const scope = parseReferenceScope(source.source.reference.scopeId);
        if (!scope || !('workspaceId' in scope) || scope.workspaceId !== workspaceDb.workspaceId)
          return null;
        if (source.source.kind === 'artifact') {
          const { artifact } = store.getArtifactVersion(
            scope.workspaceId,
            source.source.reference.objectId,
            source.source.artifactVersion
          );
          return {
            originalDigest: artifact.contentDigest,
            byteLength:
              artifact.content.format === 'file'
                ? artifact.content.byteLength
                : Buffer.byteLength(artifact.content.body, 'utf8'),
            mediaType:
              artifact.content.format === 'file'
                ? artifact.content.mediaType
                : artifact.content.format === 'markdown'
                  ? 'text/markdown'
                  : artifact.content.format === 'json'
                    ? 'application/json'
                    : 'text/plain',
          };
        }
        if (source.source.kind === 'material') {
          if (
            getWorkspaceMaterial(workspaceDb, source.source.reference.objectId).sensitivity ===
            'restricted'
          )
            return null;
          const revision = getWorkspaceMaterialRevision(
            workspaceDb,
            source.source.reference.objectId,
            source.source.revisionId
          );
          if (
            `sha256:${createHash('sha256').update(revision.content, 'utf8').digest('hex')}` !==
            revision.contentDigest
          )
            return null;
          return {
            originalDigest: revision.contentDigest,
            byteLength: Buffer.byteLength(revision.content, 'utf8'),
            mediaType: revision.mediaType,
          };
        }
        if (scope.family !== 'input') return null;
        const ordinal = Number(source.source.reference.objectId);
        if (
          !Number.isSafeInteger(ordinal) ||
          ordinal < 0 ||
          String(ordinal) !== source.source.reference.objectId
        )
          return null;
        const turn = store.getTurn(scope.workspaceId, scope.threadId, scope.turnId);
        const original = turn.fileInputs?.[ordinal];
        if (!original) return null;
        verifyTurnFileInput(join(coreDb.dataRoot, 'workspaces', scope.workspaceId), turn, ordinal);
        return {
          originalDigest: original.contentDigest,
          byteLength: original.sizeBytes,
          mediaType: original.mediaType,
        };
      }),
    readAssistantTaskHandoffSource: (...args) =>
      completeAuthoritySteps(steps.readAssistantTaskHandoffSource!(...args)),
    readAdmission: (...args) => completeAuthoritySteps(steps.readAdmission(...args)),
    readAgentEnvironmentPackage: (...args) =>
      completeAuthoritySteps(steps.readAgentEnvironmentPackage(...args)),
    readBackendHandoff: (...args) => completeAuthoritySteps(steps.readBackendHandoff(...args)),
    readMaterialRevision: (...args) => completeAuthoritySteps(steps.readMaterialRevision(...args)),
    readThreadParent: (...args) => completeAuthoritySteps(steps.readThreadParent(...args)),
    readThreadItems: (...args) => completeAuthoritySteps(steps.readThreadItems(...args)),
    readTurn: (...args) => completeAuthoritySteps(steps.readTurn(...args)),
    readWorkspaceImportedFrom: (...args) =>
      completeAuthoritySteps(steps.readWorkspaceImportedFrom(...args)),
    readWorkspaceInputSnapshot: (...args) =>
      completeAuthoritySteps(steps.readWorkspaceInputSnapshot(...args)),
    readWorkspaceMaterializationRecord: (...args) =>
      completeAuthoritySteps(steps.readWorkspaceMaterializationRecord(...args)),
  };
}

/**
 * Builds the same authority callbacks with lazy owner-step delegation at their original branches.
 * Construction performs only the original scope check. No collection, snapshot or allow decision is
 * captured; each invocation reads afresh. Cooperative callers must not hold an enclosing SQL cut.
 *
 * @param input The same existing Core, Workspace and product-store authority owners.
 * @returns Lazy callbacks that preserve each original branch, result and owner-error boundary.
 * @throws Error when the original construction-time scope check fails.
 */
export function createWorkerContextPackageAuthorityStepReader(
  input: WorkerContextPackageAuthorityReaderInput
): WorkerContextPackageAuthorityStepReader {
  const { coreDb, store, workspaceDb } = input;
  return workerContextAuthoritySteps(
    coreDb,
    store,
    workspaceDb,
    false,
    input.readNativeBackendHandoff
  );
}

/** Shares the original scope check and callback bodies without capturing any collection at creation. */
function workerContextAuthoritySteps(
  coreDb: CoreDb,
  store: FsStore,
  workspaceDb: WorkspaceDb,
  synchronousLeafReads: boolean,
  readNativeBackendHandoff?: WorkerContextPackageAuthorityReaderInput['readNativeBackendHandoff']
): WorkerContextPackageAuthorityStepReader {
  const workspace = readOrNull(() => store.getWorkspace(workspaceDb.workspaceId));
  if (
    coreDb.dataRoot !== workspaceDb.dataRoot ||
    store.getDataRoot() !== coreDb.dataRoot ||
    workspace?.id !== workspaceDb.workspaceId
  ) {
    throw new Error('Worker Context Package authority owners have different scopes.');
  }

  const readAgentEnvironmentPackage: WorkerContextPackageAuthorityStepReader['readAgentEnvironmentPackage'] =
    function* (workspaceId, packageSnapshotId, launchId) {
      yield;
      return (
        findNamedAgentEnvironmentPackageSnapshot(
          workspaceDb,
          workspaceId,
          launchId,
          packageSnapshotId
        )?.snapshot ?? null
      );
    };
  return {
    *readAssistantTaskHandoffSource(receiving) {
      if (receiving.workspaceId !== workspaceDb.workspaceId) return null;
      const source = {
        workspaceId: receiving.workspaceId,
        threadId: receiving.threadId,
        turnId: receiving.turnId,
        requestId: receiving.requestId,
        turnInput: receiving.workerRequest,
      };
      return synchronousLeafReads
        ? readAssistantTaskHandoffSource(store, workspaceDb, source)
        : yield* readAssistantTaskHandoffSourceSteps(store, workspaceDb, source);
    },
    *readAdmission(workspaceId, threadId, turnId) {
      const entries: CoreSchedulerQueueEntry[] = [];
      const selection = { workspaceId, statuses: ['admitted'] as const };
      const pages = synchronousLeafReads
        ? [listSchedulerAdmissionEntriesForWorkspace(coreDb, selection)]
        : readSchedulerAdmissionPagesForWorkspace(coreDb, selection);
      for (const page of pages) {
        entries.push(...page);
        yield;
      }
      const matches = entries.filter(
        (entry) => entry.threadId === threadId && entry.turnId === turnId
      );
      return matches.length === 1 ? matches[0]! : null;
    },
    readAgentEnvironmentPackage,
    *readBackendHandoff(workspaceId, packageSnapshotId, launchId) {
      try {
        // Preserve the original second fresh AEP lookup instead of retaining the verifier's result.
        const environmentPackage = yield* readAgentEnvironmentPackage(
          workspaceId,
          packageSnapshotId,
          launchId
        );
        if (!environmentPackage) {
          return null;
        }

        const scope = {
          workspaceId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
        };
        const currentAttempt = function* () {
          const pages = synchronousLeafReads
            ? [listSchedulerExecutionAttemptsForTurn(coreDb, scope)]
            : readSchedulerExecutionAttemptPagesForTurn(coreDb, scope);
          let id: string | null = null;
          for (const page of pages) {
            for (const lease of page) {
              if (
                lease.launchId !== launchId ||
                lease.inputRef !== packageSnapshotId ||
                isSchedulerExecutionBusyRefusal(lease)
              )
                continue;
              if (id !== null) return null;
              id = lease.attemptId;
            }
            yield;
          }
          return id;
        };
        const attemptId = yield* currentAttempt();
        if (!attemptId) return null;
        const handoff = readNativeBackendHandoff?.(attemptId);
        if (!handoff) return null;
        const deferred = 'next' in handoff;
        const session = deferred ? yield* handoff : handoff;
        if (deferred) {
          const current = yield* readAgentEnvironmentPackage(
            workspaceId,
            packageSnapshotId,
            launchId
          );
          if (
            !current ||
            current.scope.threadId !== scope.threadId ||
            current.scope.turnId !== scope.turnId
          )
            return null;
          if ((yield* currentAttempt()) !== attemptId) return null;
        }
        if (
          !session ||
          session.workspaceId !== workspaceId ||
          session.threadId !== environmentPackage.scope.threadId ||
          session.turnId !== environmentPackage.scope.turnId ||
          session.launchId !== environmentPackage.scope.launchId ||
          session.packageSnapshotId !== packageSnapshotId ||
          session.workspaceHandoffState !== 'complete'
        ) {
          return null;
        }
        const backend = {
          backendKind: session.backendKind,
          backendVersion: session.backendVersion,
          workerSessionId: session.backendSessionId,
        };
        if (synchronousLeafReads)
          requireCompleteBackendWorkspaceHandleHandoff(workspaceDb, environmentPackage, backend);
        else
          yield* requireCompleteBackendWorkspaceHandleHandoffSteps(
            workspaceDb,
            environmentPackage,
            backend
          );
        const materialization = (
          synchronousLeafReads
            ? listWorkspaceMaterializationRecords(workspaceDb, workspaceId)
            : yield* readWorkspaceMaterializationRecordsSteps(workspaceDb, workspaceId)
        ).find(
          (record) =>
            record.id === `wmr_${packageSnapshotId}_context_${environmentPackage.scope.turnId}`
        );
        return materialization
          ? {
              workspaceId,
              threadId: session.threadId,
              turnId: session.turnId,
              launchId: session.launchId,
              packageSnapshotId,
              backendKind: session.backendKind,
              backendSessionId: session.backendSessionId,
              workspaceHandoffState: session.workspaceHandoffState,
              readinessEvidence: materialization.readinessEvidence,
            }
          : null;
      } catch {
        return null;
      }
    },
    // biome-ignore lint/correctness/useYield: This original addressed owner read needs no collection or scheduling step.
    *readMaterialRevision(workspaceId, materialId, revisionId) {
      try {
        if (workspaceId !== workspaceDb.workspaceId) {
          return null;
        }
        const revision = getWorkspaceMaterialRevision(workspaceDb, materialId, revisionId);
        const material = getWorkspaceMaterial(workspaceDb, materialId);
        return revision.materialId === material.materialId
          ? { ...revision, sensitivity: material.sensitivity }
          : null;
      } catch {
        return null;
      }
    },
    // biome-ignore lint/correctness/useYield: This original addressed owner read needs no collection or scheduling step.
    *readThreadParent(workspaceId, threadId) {
      try {
        return store.getThread(workspaceId, threadId).parentThreadId ?? null;
      } catch {
        return null;
      }
    },
    *readThreadItems(workspaceId, threadId) {
      try {
        const turns = yield* store.listThreadTurnsSteps(workspaceId, threadId);
        return turns.flatMap((turn) => turn.items);
      } catch {
        return [];
      }
    },
    *readTurn(workspaceId, threadId, turnId) {
      try {
        const turn = yield* store.getTurnSteps(workspaceId, threadId, turnId);
        return turn;
      } catch {
        return null;
      }
    },
    // biome-ignore lint/correctness/useYield: This original addressed owner read needs no collection or scheduling step.
    *readWorkspaceImportedFrom(workspaceId) {
      try {
        return workspaceId === workspaceDb.workspaceId
          ? (store.getWorkspace(workspaceId).importedFrom ?? null)
          : null;
      } catch {
        return null;
      }
    },
    *readWorkspaceInputSnapshot(workspaceId, snapshotId) {
      try {
        return (
          (synchronousLeafReads
            ? listWorkspaceInputSnapshots(workspaceDb, workspaceId)
            : yield* readWorkspaceInputSnapshotsSteps(workspaceDb, workspaceId)
          ).find((snapshot) => snapshot.id === snapshotId) ?? null
        );
      } catch {
        return null;
      }
    },
    *readWorkspaceMaterializationRecord(workspaceId, recordId) {
      try {
        return (
          (synchronousLeafReads
            ? listWorkspaceMaterializationRecords(workspaceDb, workspaceId)
            : yield* readWorkspaceMaterializationRecordsSteps(workspaceDb, workspaceId)
          ).find((record) => record.id === recordId) ?? null
        );
      } catch {
        return null;
      }
    },
  };
}

/** Completes this owner's shared steps without scheduling and closes an interrupted child. */
function completeAuthoritySteps<T>(steps: Generator<void, T, void>): T {
  let complete = false;
  try {
    for (;;) {
      const step = steps.next();
      if (step.done) {
        complete = true;
        return step.value;
      }
    }
  } finally {
    if (!complete) steps.return(undefined as never);
  }
}

/** Executes one authority read and converts absence or invalid authority to null. */
function readOrNull<T>(read: () => T | null): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}
