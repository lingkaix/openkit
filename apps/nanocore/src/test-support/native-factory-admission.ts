import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import type { ExecutionBackend } from '../runtime/execution-backend.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-bindings.js';
import type { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { ensureLayout, workspaceDbPath } from '../storage/fs-layout.js';
import {
  readPublishedTurnRun,
  readThreadResumeProof,
} from '../storage/work-turn-admission-read.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import { mutateAdmittedTestNanoHost, readAdmittedNanoHostNamed } from './admitted-nanohost.js';
import { createTestAgentSetup } from './agent-environment.js';
import { testEntityId } from './entity-ids.js';
import { recordTestExecutionAttempt } from './execution-attempt.js';
import {
  admitTestNativeEnvironment,
  admitTestNativeEnvironmentForRoot,
} from './native-environment.js';
import type { createNativeTaskAdmissionFixture } from './native-task-admission.js';
import { createTestQueueEntry } from './scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb, createTestWorkspaceDb } from './store.js';

export type FactoryOutside = NonNullable<Parameters<typeof createNativeTaskAdmissionFixture>[3]>;

/** Creates an isolated CoreDb with the standard native images admitted for factory lifecycle tests. */
export async function createNativeFactoryCoreDb(
  prefix = 'openkit-native-factory-'
): Promise<CoreDb> {
  const dataRoot = mkdtempSync(join(tmpdir(), prefix));
  ensureLayout(dataRoot);
  const coreDb = createTestCoreDb(dataRoot);
  for (const adapter of ['codex', 'pi', 'opencode'] as const) {
    await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup({ adapter }).manifest);
  }
  for (const digit of ['1', '2', '3', '4', '5', '6', '7', 'a', 'f']) {
    await admitTestNativeEnvironmentForRoot(
      coreDb,
      createTestAgentSetup({ imageRef: `sha256:${digit.repeat(64)}` }).manifest
    );
  }
  return coreDb;
}

/** Seeds image evidence in the admitted NanoHost file of an already admitted fixture root. */
export async function admitFactoryNativeEnvironment(
  coreDb: CoreDb,
  manifest: Parameters<typeof admitTestNativeEnvironment>[1]
): Promise<void> {
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    admitTestNativeEnvironment({ sqlite }, manifest)
  );
}

/** Reads one storage binding through the admitted owner's named snapshot. */
export function readFactoryStorageBinding(coreDb: CoreDb, storageRef: string) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', { storageRef });
}

/** Reads the workspace storage ledger through the admitted owner's named snapshot. */
export function readFactoryWorkspaceBindings(coreDb: CoreDb, workspaceId: string) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-storage-binding', { workspaceId });
}

/** Reads the current resident worker snapshot for one Thread scope. */
export function readFactoryResidentWorker(
  coreDb: CoreDb,
  scope: { readonly workspaceId: string; readonly threadId: string }
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.resident-worker', [scope]);
}

/** Reads the current Thread handle launch through the admitted owner's named snapshot. */
export function readAdmittedThreadHandleLaunch(
  coreDb: CoreDb,
  input: { readonly workspaceId: string; readonly threadId: string }
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.thread-handle', [input]);
}

/** Reads the published Worker T1 launch record for a Turn without raw SQLite handles. */
export function originalLaunch(
  core: Pick<CoreDb, 'dataRoot'>,
  scope: { workspaceId: string; threadId: string; turnId: string }
) {
  const run = readPublishedTurnRun(workspaceDbPath(core.dataRoot, scope.workspaceId), scope);
  if (!run) throw new Error('Expected an original Worker T1.');
  return run.launch;
}

/** Reads the retained Thread resume proof without raw SQLite handles. */
export function threadProof(
  core: Pick<CoreDb, 'dataRoot'>,
  scope: { workspaceId: string; threadId: string }
) {
  const db = createTestWorkspaceDb(core.dataRoot, scope.workspaceId);
  try {
    return readThreadResumeProof(db, scope.workspaceId, scope.threadId);
  } finally {
    closeTestCoreDb(db);
  }
}

/** Resolves the original staged input for the fixture's pending Turn and receipt. */
function readFactoryAdmissionInput(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>
): string {
  const dataRoot = store.getDataRoot();
  if (!dataRoot) throw new Error('Factory fixture has no Workspace input owner.');
  const original = readWorkspaceQueueInput(dataRoot, entry, entry.inputRef);
  if (!original || original.originalInvocationId !== (entry.requestId ?? entry.queueEntryId)) {
    throw new Error('Factory fixture has no verified original Workspace input.');
  }
  return original.text;
}

/** Publishes the same pending Turn and ordinary receipt produced by the command owner before dispatch. */
export async function publishFactoryAdmission(
  store: FsStore,
  entry: ReturnType<typeof createSchedulerAdmissionEntry>
) {
  const turnInput = readFactoryAdmissionInput(store, entry);
  const createdAt = new Date().toISOString();
  const scope = {
    workspaceId: entry.workspaceId,
    threadId: entry.threadId,
    actorId:
      entry.triggerActor.kind === 'user'
        ? entry.triggerActor.id
        : entry.triggerActor.responsibleUserId!,
  };
  const requestId = entry.requestId ?? entry.queueEntryId;
  await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    turnInput,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      commandReceipt: {
        key: commandRequestKey('turn.start', requestId, scope),
        command: 'turn.start',
        requestId,
        scope,
        inputHash: commandInputHash({
          queueEntryId: entry.queueEntryId,
          turnInput,
        }),
        responseKind: 'turn',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
    }
  );
}

/** Admits an unpublished successor whose independent claim authorizes resident retirement. */
export async function admitFactoryRetirementSuccessor(
  coreDb: CoreDb,
  store: FsStore,
  resident: AgentEnvironmentPackage,
  label: string
) {
  const scope = {
    ...resident.scope,
    requestId: testEntityId('tu', `${label}_request`).slice(3),
    turnId: testEntityId('tu', label),
    launchId: testEntityId('launch', label),
  };
  const baseOpenkit = (resident.extensions.openkit ?? {}) as Record<string, unknown>;
  const environmentPackage: AgentEnvironmentPackage = {
    ...structuredClone(resident),
    snapshotId: `snapshot_${label}`,
    scope,
    extensions: {
      ...structuredClone(resident.extensions),
      openkit: {
        ...structuredClone(baseOpenkit),
        workerStorage: {
          ...((baseOpenkit.workerStorage as Record<string, unknown> | undefined) ?? {}),
          workSlotRef: workerStorageDefaultWorkSlotRef(scope.workspaceId, scope.threadId),
        },
      },
    },
  };
  const workSlotRef = workerStorageDefaultWorkSlotRef(scope.workspaceId, scope.threadId);
  const sessionWorkspace = planSessionWorkspaceMaterialization({ environmentPackage });
  (environmentPackage.extensions.openkit as Record<string, unknown>).sessionWorkspace =
    sessionWorkspace;
  await store.createTurn(
    scope.workspaceId,
    scope.threadId,
    'Retire the original resident',
    scope.triggerActor,
    null,
    { turnId: scope.turnId, agentId: environmentPackage.agent.agentId }
  );
  const admissionAttemptId = testEntityId('attempt', label);
  const queueEntryId = `queue:${admissionAttemptId}`;
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId,
    requestId: scope.requestId,
    requestedAgentId: environmentPackage.agent.agentId,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    turnId: scope.turnId,
    text: 'Retire the original resident',
    triggerActor: scope.triggerActor,
  });
  await withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId: scope.workspaceId },
    () =>
      recordTestExecutionAttempt(coreDb, {
        entry,
        attemptId: admissionAttemptId,
        launchId: scope.launchId,
        bindingRef: `lease-binding:${label}`,
        inputRef: environmentPackage.snapshotId,
        sessionCompatibilityKey: (sessionWorkspace as SessionWorkspaceMaterializationPlan)
          .compatibilityKey.digest,
        retirementSelection: {
          version: 1 as const,
          queueEntryId: entry.queueEntryId,
          admissionHash: entry.inputHash,
          workspaceId: scope.workspaceId,
          threadId: scope.threadId,
          turnId: scope.turnId,
          launchId: scope.launchId,
          packageSnapshotId: environmentPackage.snapshotId,
          agentId: environmentPackage.agent.agentId,
          workSlotRef,
          storageChoice: null,
          credentialDeclarations: [...environmentPackage.credentials.declarations],
          capabilityIds: [...environmentPackage.backend.requiredCapabilities],
          harnessLoginReferenceId: null,
        },
        now: () => new Date().toISOString(),
      })
  );
  return { environmentPackage, admissionAttemptId, admissionLaunchId: scope.launchId };
}

/** Copies a sealed data root into a new directory without nesting the source. */
export function cloneFactoryDataRoot(source: string, prefix = 'openkit-native-factory-'): string {
  const dest = mkdtempSync(join(tmpdir(), prefix));
  rmSync(dest, { recursive: true, force: true });
  cpSync(source, dest, { recursive: true });
  return dest;
}

/** Narrows a public ExecutionBackend to WorkerGovernanceBackend after verifying its runtime methods. */
export function requireWorkerGovernanceBackend(
  backend: ExecutionBackend | null | undefined
): WorkerGovernanceBackend {
  if (
    !backend ||
    typeof (backend as Partial<WorkerGovernanceBackend>).planSession !== 'function' ||
    typeof (backend as Partial<WorkerGovernanceBackend>).materialize !== 'function' ||
    typeof (backend as Partial<WorkerGovernanceBackend>).collectWorkspaceChanges !== 'function' ||
    typeof (backend as Partial<WorkerGovernanceBackend>).cleanupSession !== 'function' ||
    typeof (backend as Partial<WorkerGovernanceBackend>).prepareHarnessContinuity !== 'function'
  ) {
    throw new Error('Expected WorkerGovernanceBackend on turnExecutor.executionBackend.');
  }
  return backend as WorkerGovernanceBackend;
}

/** Builds the outside log the next cold runtime must already contain. */
export function seedFactoryOutside(effects: NanoHostSessionEffectRequest[]): FactoryOutside {
  return {
    bindings: new Map(),
    integrationBindingRef: undefined,
    transcripts: new Map(),
    effects: JSON.parse(JSON.stringify(effects)) as NanoHostSessionEffectRequest[],
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined,
      failSandboxDelete: false,
      failedExportPaths: [],
    },
  };
}
