import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import type { JsonOperationId } from '@openkit/app-api-schemas';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createArtifactReview, getArtifactReview } from './artifact-reviews.js';
import { listSqliteAuditEvents } from './audit-events.js';
import {
  initializeDefaultKnowledgeBaseId,
  readDefaultKnowledgeBaseId,
} from './config/knowledge-base.js';
import { createRuntimeConfigManager } from './config/runtime-config.js';
import { createWorkerContextPackageAuthorityReader } from './context/worker-context-authorities.js';
import { readWorkerContextPackageTrace } from './context/worker-context-package.js';
import { readVerifiedThreadWorkerContextTraces } from './context/worker-context-projection.js';
import { readWorkspaceNotebookSelection } from './knowledge/notebook-workspace-selection.js';
import { FsStore } from './lib/store.js';
import { createOperationInvocation } from './operation-composition.js';
import { OperationError } from './operation-error.js';
import { closeRetrievalServices } from './retrieval-service.js';
import { recordAgentEnvironmentPackageSnapshot } from './runtime/aep-snapshot-ledger.js';
import { commandInputHash } from './runtime/idempotent-command.js';
import {
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
  workerBackendLineageFromRuntimeImage,
} from './runtime/worker-backend-sessions.js';
import {
  createWorkerCheckpointContextDiagnostics,
  upsertWorkerCheckpoint,
} from './runtime/worker-checkpoints.js';
import {
  acceptPreparedWorkerTurnContextPackage,
  prepareWorkerTurnContextPackage,
} from './runtime/worker-governance-turn-executor.js';
import { recordWorkspaceBackendHandoff } from './runtime/workspace-backend-handoff.js';
import {
  buildWorkspaceInputSnapshots,
  buildWorkspaceMaterializationRecords,
} from './runtime/workspace-materializer.js';
import { createSchedulerAdmissionEntry } from './scheduler-records.js';
import { artifactVersionRecordPath } from './storage/artifacts/artifact-version-records.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import { withCanonicalFileWriteAdmission } from './storage/canonical-write-capacity.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { agentSessionsRoot } from './storage/workspace-file-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
} from './test-support/admitted-nanohost.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { testEntityId } from './test-support/entity-ids.js';
import { recordTestExecutionAttempt } from './test-support/execution-attempt.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { transitionTestNativeRuntimeTargetFields } from './test-support/native-environment.js';
import { resolveAgentEnvironmentPackage } from './test-support/prepared-agent-environment.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { selectQueuedThreadMaterialRevision } from './workspace-materials.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

const schemaHandoffCut = vi.hoisted(() => ({
  gate: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
  mutate: undefined as (() => void) | undefined,
  error: undefined as unknown,
}));

// Fence only the original schema SQL savepoint after its real forecast and history publication.
vi.mock('node:worker_threads', async (load) => {
  const native = await load<typeof import('node:worker_threads')>();
  return {
    ...native,
    Worker: class extends native.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        const hook = `
          const { parentPort, workerData } = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const gate = workerData.schemaHandoffGate;
          let schema;
          let forecastApproved = false;
          parentPort.on('message', (frame) => {
            if (frame.operation === 'schema-application') schema = frame;
            if (schema && frame.operation === 'physical-forecast' &&
                frame.id === schema.id && frame.decision === 'admitted') forecastApproved = true;
          });
          const exec = Database.prototype.exec;
          Database.prototype.exec = function(sql) {
            if (sql === 'SAVEPOINT control_transition' && forecastApproved &&
                schema.database === 'workspace:' + this.name &&
                Atomics.compareExchange(gate, 0, 1, 2) === 1) {
              parentPort.postMessage({ schemaHandoffFinalCut: true });
              if (Atomics.wait(gate, 0, 2, 5000) === 'timed-out')
                throw new Error('Test Native handoff write did not finish at the final cut.');
            }
            return exec.call(this, sql);
          };
        `;
        super(
          hook +
            (options?.eval ? String(filename) : `import(${JSON.stringify(String(filename))});`),
          {
            ...options,
            eval: true,
            workerData: {
              ...((options?.workerData ?? {}) as object),
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
              schemaHandoffGate: schemaHandoffCut.gate,
            },
          }
        );
        const emit = this.emit.bind(this);
        this.emit = ((event: string | symbol, ...args: unknown[]) => {
          if (
            event === 'message' &&
            (args[0] as { schemaHandoffFinalCut?: true } | null)?.schemaHandoffFinalCut
          ) {
            try {
              schemaHandoffCut.mutate?.();
            } catch (error) {
              schemaHandoffCut.error = error;
            } finally {
              Atomics.store(schemaHandoffCut.gate, 0, 3);
              Atomics.notify(schemaHandoffCut.gate, 0);
            }
            return true;
          }
          return emit(event, ...args);
        }) as native.Worker['emit'];
      }
    },
  };
});

/** Computes the digest independently from the command and revision owners. */
function digest(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** Real public invocation, native Store and private SQLite; no test transaction surrounds commands. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'material-native-authority-'));
  const coreDb = openCoreDb(root);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  initializeDefaultKnowledgeBaseId({
    dataRoot: root,
    scope: { kind: 'server' },
    knowledgeBaseId: allocateEntityId('kb'),
  });
  let store = new FsStore({ dataRoot: root });
  const workspace = await store.createWorkspace('Material commands');
  const thread = await store.createThread(workspace.id, 'Bound source');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
  let db = openWorkspaceDb(root, workspace.id);
  let readOnlyMain = false;
  const entry = { kind: 'public', actor: { kind: 'session', userId } } as const;
  const compose = () =>
    createOperationInvocation({
      coreDb,
      store,
      dataRoot: root,
      inflightCommands: new WeakMap(),
      repositoryWorkspaceDb: (id) => {
        const handle = openWorkspaceDb(root, id);
        if (readOnlyMain) {
          // Connection-local read authority: the real native worker's connection remains writable.
          handle.sqlite.pragma('query_only = ON');
          expect(handle.sqlite.pragma('query_only', { simple: true })).toBe(1);
        }
        return handle;
      },
    });
  let invoke = compose();
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    closeRetrievalServices();
    if (db.sqlite.open) db.sqlite.close();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    coreDb,
    workspace,
    thread,
    userId,
    get store() {
      return store;
    },
    get db() {
      return db;
    },
    call: <K extends JsonOperationId>(id: K, input: object) =>
      invoke(id, { workspaceId: workspace.id, ...input }, entry),
    readersOnly() {
      readOnlyMain = true;
    },
    snapshot() {
      return {
        materials: db.sqlite
          .prepare('SELECT * FROM workspace_materials ORDER BY material_id')
          .all(),
        revisions: db.sqlite
          .prepare('SELECT * FROM workspace_material_revisions ORDER BY revision_id')
          .all(),
        bindings: db.sqlite
          .prepare('SELECT * FROM thread_material_bindings ORDER BY thread_id, material_id')
          .all(),
        reviews: db.sqlite
          .prepare('SELECT * FROM artifact_reviews ORDER BY artifact_id, artifact_version')
          .all(),
        receipts: db.sqlite
          .prepare('SELECT * FROM idempotency_requests ORDER BY request_key')
          .all(),
      };
    },
    abortReceipt() {
      db.sqlite.exec(`CREATE TRIGGER refuse_material_receipt BEFORE INSERT ON idempotency_requests
        WHEN NEW.request_id = 'tested-command'
        BEGIN SELECT RAISE(ABORT, 'private fixture receipt abort'); END`);
    },
    allowReceipt() {
      db.sqlite.exec('DROP TRIGGER refuse_material_receipt');
    },
    async reopen() {
      await shutdownControlStoreWorkerClient();
      db.sqlite.close();
      store = new FsStore({ dataRoot: root });
      db = openWorkspaceDb(root, workspace.id);
      invoke = compose();
    },
  };
}

const commands = [
  'material.create',
  'material.revision-save',
  'material.bind',
  'material.unbind',
  'material.exclude',
  'material.restore',
  'evaluation.judgement-add',
  'material.range-correct',
] as const;

it.each(commands)(
  '%s commits its full tuple and original receipt with Main restricted to reads',
  async (command) => {
    const f = await fixture();
    const { materialId } = await f.call('material.create', {
      requestId: 'seed-material',
      title: 'Original source',
      kind: 'text',
      sensitivity: 'internal',
    });
    const content = 'Original source\n';
    const { revisionId } = await f.call('material.revision-save', {
      materialId,
      requestId: 'seed-revision',
      expectedRevisionId: null,
      content,
      contentDigest: digest(content),
    });
    const threadId = f.thread.id;
    await f.call('material.bind', {
      materialId,
      threadId,
      requestId: 'seed-binding',
      expectedBindingState: 'not_bound',
    });
    if (command === 'material.bind') {
      await f.call('material.unbind', {
        materialId,
        threadId,
        requestId: 'seed-unbinding',
        expectedBindingState: 'bound',
      });
    }
    if (command === 'material.restore') {
      await f.call('material.exclude', {
        materialId,
        threadId,
        requestId: 'seed-exclusion',
        expectedBindingState: 'bound',
        expectedInclusionState: 'included',
        expectedQueuedRevisionId: revisionId,
      });
    }
    const target = {
      kind: 'material-range',
      materialId,
      revisionId,
      contentDigest: digest(content),
      start: 0,
      end: 8,
      originalText: 'Original',
    };
    const input = {
      'material.create': { title: 'New source', kind: 'text', sensitivity: 'internal' },
      'material.revision-save': {
        materialId,
        expectedRevisionId: revisionId,
        content: 'Revised source\n',
        contentDigest: digest('Revised source\n'),
      },
      'material.bind': { materialId, threadId, expectedBindingState: 'not_bound' },
      'material.unbind': { materialId, threadId, expectedBindingState: 'bound' },
      'material.exclude': {
        materialId,
        threadId,
        expectedBindingState: 'bound',
        expectedInclusionState: 'included',
        expectedQueuedRevisionId: revisionId,
      },
      'material.restore': {
        materialId,
        threadId,
        expectedBindingState: 'bound',
        expectedInclusionState: 'excluded',
      },
      'evaluation.judgement-add': {
        judgement: {
          kind: 'rate',
          target,
          choice: { value: 2, lowerBound: 1, upperBound: 3 },
          note: 'Human assessment',
        },
      },
      'material.range-correct': { target, replacementText: 'Corrected', decision: 'apply' },
    }[command];
    const request = { ...input, requestId: 'tested-command' };
    const before = f.snapshot();
    f.abortReceipt();
    await expect(f.call(command, request)).rejects.toThrow();
    expect(f.snapshot(), 'receipt abort rolls back every owned row').toEqual(before);
    await f.reopen();
    expect(f.snapshot(), 'no partial tuple survives cold reopen').toEqual(before);
    f.allowReceipt();
    f.readersOnly();
    const result = await Promise.allSettled([f.call(command, request)]);
    expect(result, 'the native writer must acknowledge without a Main write').toEqual([
      { status: 'fulfilled', value: expect.any(Object) },
    ]);
    if (result[0]!.status !== 'fulfilled') throw new Error('Missing acknowledged Material outcome');
    const response = result[0]!.value;
    const receipts = f.db.sqlite
      .prepare(
        'SELECT command_name, response_kind, response_id FROM idempotency_requests WHERE request_id = ?'
      )
      .all(request.requestId);
    const durableCommand = command === 'material.revision-save' ? 'material.save' : command;
    const expectedResponseKind =
      command === 'material.create'
        ? 'material'
        : command === 'material.revision-save'
          ? 'material_revision'
          : command === 'evaluation.judgement-add' || command === 'material.range-correct'
            ? 'evaluation_judgement'
            : 'thread_material_binding';
    const expectedResponseId =
      'revisionId' in response
        ? response.revisionId
        : 'materialId' in response
          ? response.materialId
          : request.requestId;
    expect(receipts).toEqual([
      {
        command_name: durableCommand,
        response_kind: expectedResponseKind,
        response_id: expectedResponseId,
      },
    ]);
    if (command === 'material.create') {
      expect(f.snapshot().materials).toHaveLength(before.materials.length + 1);
      expect(await f.call('material.read', { materialId: expectedResponseId })).toMatchObject({
        material: { title: 'New source', currentRevisionId: null },
      });
    } else if (command === 'material.revision-save' || command === 'material.range-correct') {
      const { material } = await f.call('material.read', { materialId });
      expect(material.currentRevisionId).not.toBe(revisionId);
      const { revision } = await f.call('material.revision-read', {
        materialId,
        revisionId: material.currentRevisionId,
      });
      expect(revision).toMatchObject({
        parentRevisionId: revisionId,
        content: command === 'material.range-correct' ? 'Corrected source\n' : 'Revised source\n',
      });
      expect(revision.contentDigest).toBe(digest(revision.content));
      if (command === 'material.range-correct') {
        expect(response).toMatchObject({
          judgement: {
            kind: 'correct',
            choice: {
              outcome: 'apply',
              resultingRevision: {
                materialId,
                revisionId: revision.revisionId,
                contentDigest: revision.contentDigest,
              },
            },
          },
        });
      }

      expect(f.snapshot().revisions).toHaveLength(before.revisions.length + 1);
      expect(
        f.db.sqlite
          .prepare(
            'SELECT latest_queued_revision_id FROM thread_material_bindings WHERE thread_id = ?'
          )
          .get(threadId)
      ).toEqual({ latest_queued_revision_id: revision.revisionId });
    } else if (command !== 'evaluation.judgement-add') {
      expect(
        f.db.sqlite
          .prepare(
            'SELECT binding_state, inclusion_state, latest_queued_revision_id FROM thread_material_bindings WHERE thread_id = ?'
          )
          .get(threadId)
      ).toEqual({
        binding_state: command === 'material.unbind' ? 'unbound' : 'bound',
        inclusion_state: command === 'material.exclude' ? 'excluded' : 'included',
        latest_queued_revision_id: command === 'material.unbind' ? null : revisionId,
      });
    }
    if (command === 'evaluation.judgement-add' || command === 'material.range-correct') {
      expect(await f.call('material.revision-read', { materialId, revisionId })).toMatchObject({
        revision: {
          content,
          judgements: [expect.objectContaining({ requestId: request.requestId, target })],
        },
      });
    }
    const acknowledged = f.snapshot();
    await f.reopen();
    expect(await f.call(command, request)).toEqual(response);
    expect(await f.call(command, request)).toEqual(response);
    expect(f.snapshot(), 'cold replay must not add a tuple or second receipt').toEqual(
      acknowledged
    );
    if (command === 'material.bind') {
      const other = await f.store.createThread(f.workspace.id, 'First binding');
      const freshRequest = {
        materialId,
        threadId: other.id,
        requestId: 'new-binding',
        expectedBindingState: 'not_bound',
      };
      expect(await f.call('material.bind', freshRequest)).toMatchObject({
        materialId,
        threadId: other.id,
        outcome: 'bound',
      });
      expect(
        f.db.sqlite
          .prepare(
            'SELECT latest_queued_revision_id FROM thread_material_bindings WHERE thread_id = ?'
          )
          .get(other.id)
      ).toEqual({ latest_queued_revision_id: revisionId });
      expect(
        f.db.sqlite
          .prepare(
            'SELECT response_id FROM idempotency_requests WHERE command_name = ? AND request_id = ?'
          )
          .all('material.bind', freshRequest.requestId)
      ).toEqual([{ response_id: materialId }]);
    }
  }
);

/** Prepares real package bytes and owner records; backend materialization evidence is fixture input. */
async function preparedMaterial(
  options: { readonly deferBackendHandoff?: boolean; readonly includeArtifact?: boolean } = {}
) {
  const f = await fixture();
  const { materialId } = await f.call('material.create', {
    requestId: 'source',
    title: 'Worker source',
    kind: 'text',
    sensitivity: 'internal',
  });
  const content = 'Original source\n';
  const { revisionId } = await f.call('material.revision-save', {
    materialId,
    requestId: 'source-revision',
    expectedRevisionId: null,
    content,
    contentDigest: digest(content),
  });
  await f.call('material.bind', {
    materialId,
    threadId: f.thread.id,
    requestId: 'bind-worker',
    expectedBindingState: 'not_bound',
  });
  const requestId = 'worker-context';
  // Use the same admitted direct-import owner composition as the existing real S39 runtime test.
  const artifactId = allocateEntityId('ar');
  const artifactContent = 'An actual imported original selected by its exact version.\n';
  const recordedAt = new Date().toISOString();
  const selectedArtifact = options.includeArtifact
    ? withCanonicalFileWriteAdmission(new FileStorageAdmission(f.root, () => 0n), () =>
        f.store.createArtifact({
          id: artifactId,
          workspaceId: f.workspace.id,
          threadId: null,
          turnId: null,
          kind: 'file',
          title: 'Strict S39 selected original',
          status: 'ready',
          summary: null,
          version: 1,
          content: { format: 'text', body: artifactContent },
          contentDigest: digest(artifactContent),
          lastMutationRequestId: artifactId,
          origin: {
            kind: 'imported',
            sourceKind: 'direct-import',
            sourceId: artifactId,
            sourceDigest: digest(artifactContent),
            actor: { kind: 'user', id: f.userId },
            requestId: artifactId,
            recordedAt,
          },
          createdAt: recordedAt,
          updatedAt: recordedAt,
        })
      )
    : null;
  const workerRequest = JSON.stringify({
    schemaVersion: 1,
    objective: 'Review the source.',
    acceptanceCriteria: ['Review the exact original.'],
    contextRefs: [
      { kind: 'workspace', id: f.workspace.id },
      ...(selectedArtifact
        ? [{ kind: 'artifact', id: selectedArtifact.id, artifactVersion: selectedArtifact.version }]
        : []),
    ],
    resources: [],
    expectedArtifacts: [],
    constraints: { maxContextTokens: 12000, maxWorkerIterations: 1 },
    verification: [{ kind: 'manual', description: 'Review source' }],
    reviewPolicy: { required: true, reviewers: ['human'], instructions: 'Review the proposal.' },
    escalationConditions: [],
    reviewContext: null,
  });
  const actor = { kind: 'user', id: f.userId } as const;
  const created = await f.store.createTurn(f.workspace.id, f.thread.id, workerRequest, actor);
  const agentSessionId = allocateEntityId('as');
  const timestamp = created.startedAt!;
  const now = () => timestamp;
  const agentSetup = createTestAgentSetup();
  await f.store.createAgentSession({
    id: agentSessionId,
    agentId: agentSetup.manifest.id,
    workspaceId: f.workspace.id,
    threadId: f.thread.id,
    status: 'ready',
    message: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const turn = await f.store.updateTurn(created.id, {
    agentId: agentSetup.manifest.id,
    agentSessionId,
  });
  const target = await transitionTestNativeRuntimeTargetFields('allocate', f.coreDb, {
    deploymentId: 'fixture-deployment',
    identityId: 'fixture-host',
    observedAt: timestamp,
    targetId: 'fixture-target',
  });
  await transitionTestNativeRuntimeTargetFields('ready', f.coreDb, {
    ...target,
    freshEmpty: true,
    observedAt: timestamp,
    physicalEpoch: testEntityId('hepoch', 'epoch-a'),
    predecessorFenced: true,
    ready: true,
  });
  const entry = createSchedulerAdmissionEntry(f.coreDb, {
    backendId: 'nanohost',
    triggerActor: actor,
    profileRef: 'profile_worker',
    queueEntryId: `queue_${turn.id}`,
    requestId,
    requestedAgentId: agentSetup.manifest.id,
    threadId: f.thread.id,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(f.workspace.id, turn.id, workerRequest),
    workspaceId: f.workspace.id,
    now,
  });
  const attemptId = allocateEntityId('attempt');
  const bindingRef = `fixture-binding:${turn.id}`;
  recordTestExecutionAttempt(f.coreDb, {
    entry,
    attemptId,
    agentSessionId,
    inputRef: `aepsnap_${turn.id}_${agentSessionId}`,
    bindingRef,
    sessionCompatibilityKey: 'fixture-context',
    now,
  });
  const checkpoint = await upsertWorkerCheckpoint(f.db, {
    // S39 retains historical Goal/Task lineage without requiring a still-live Goal owner.
    goalId: 'goal_material_context',
    taskId: 'task_material_context',
    iteration: 0,
    requestId,
    requestInputHash: commandInputHash({}),
    stage: 'preparing',
    threadId: f.thread.id,
    turnId: turn.id,
    workspaceId: f.workspace.id,
    diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
      contextDigest: commandInputHash(workerRequest),
      contextRefs: [],
      knowledgeSelectionInput: null,
    }),
  });
  const admission = new FileStorageAdmission(f.root, () => 0n);
  const preparedContext = await prepareWorkerTurnContextPackage(
    f.coreDb,
    f.db,
    f.store,
    checkpoint,
    {
      agentSessionId,
      workerRequest,
      requestId,
      workspaceId: f.workspace.id,
      threadId: f.thread.id,
      turnId: turn.id,
    },
    admission
  );
  const resolvedPackage = await resolveAgentEnvironmentPackage({
    coreDb: f.coreDb,
    agentSetup,
    agentSessionId,
    triggerActor: actor,
    backend: { kind: 'openshell' },
    createdAt: timestamp,
    requestId,
    turn,
    turnInput: workerRequest,
    workspaceCwd: '/workspace',
    workspaceRoots: [],
    preparedContextPackage: preparedContext.preparedContextPackage,
  });
  const environmentPackage = {
    ...resolvedPackage,
    scope: { ...resolvedPackage.scope, itemId: deriveEntityId('it', ['task-user', turn.id]) },
  };
  await f.store.updateAgentSession(agentSessionId, {
    environmentPackageSnapshotId: environmentPackage.snapshotId,
  });
  await f.store.createItem({
    id: deriveEntityId('it', ['task-user', turn.id]),
    owner: { kind: 'workspace', workspaceId: f.workspace.id },
    threadId: f.thread.id,
    turnId: turn.id,
    type: 'user-message',
    actor,
    text: workerRequest,
    status: 'completed',
    createdAt: timestamp,
    completedAt: timestamp,
  });
  await recordAgentEnvironmentPackageSnapshot(f.db, { environmentPackage, createdAt: timestamp });
  const backendSessionId = `fixture-session-${agentSessionId}`;
  await recordWorkerBackendSessionMaterializing(f.coreDb, {
    identity: {
      agentSessionId,
      backendKind: 'openshell',
      backendSessionId,
      deploymentId: 'fixture-deployment',
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: 'fixture-target',
      stagingDirectoryRef: `staging/${agentSessionId}`,
      transientProviderInstanceId: null,
    },
    backendVersion: '1.0.0',
    backendLineage: workerBackendLineageFromRuntimeImage(environmentPackage.runtime.image),
    lineage: { workspaceId: f.workspace.id, threadId: f.thread.id, turnId: turn.id },
    sandboxBindingRef: bindingRef,
    now,
  });
  const snapshots = buildWorkspaceInputSnapshots({
    backendKind: 'openshell',
    backendCapabilities: environmentPackage.backend.requiredCapabilities,
    createdAt: timestamp,
    environmentPackage,
  });
  const materializations = buildWorkspaceMaterializationRecords({
    createdAt: timestamp,
    inputSnapshots: snapshots,
    materialization: {
      backendKind: 'openshell',
      packageSnapshotId: environmentPackage.snapshotId,
      workspaceInputs: environmentPackage.workspace.inputs.map(({ id, target }) => ({
        id,
        target,
      })),
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
      backendStatus: { health: 'ready', version: '1.0.0' },
      sandbox: { name: backendSessionId, state: 'created' },
    },
  });
  /** Completes the existing Workspace handoff before marking its real Core attempt complete. */
  const completeBackendHandoff = async () => {
    await recordWorkspaceBackendHandoff(f.db, snapshots, materializations);
    await markWorkerBackendWorkspaceHandoffComplete(f.coreDb, { attemptId, now });
  };
  if (!options.deferBackendHandoff) await completeBackendHandoff();
  return {
    f,
    completeBackendHandoff,
    selectedArtifact,
    materialId,
    revisionId,
    content,
    turn,
    admission,
    environmentPackage,
    preparedContext,
    accept: () =>
      Promise.resolve().then(() =>
        acceptPreparedWorkerTurnContextPackage({
          coreDb: f.coreDb,
          store: f.store,
          workspaceDb: f.db,
          environmentPackage,
          preparedContext,
        })
      ),
    verify: () =>
      readWorkerContextPackageTrace({
        authorities: createWorkerContextPackageAuthorityReader({
          coreDb: f.coreDb,
          store: f.store,
          workspaceDb: f.db,
        }),
        workspaceId: f.workspace.id,
        threadId: f.thread.id,
        turnId: turn.id,
        workspaceRoot: preparedContext.workspaceRoot,
      }),
  };
}

it('refuses first strict S39 acceptance until its original native backend handoff is complete', async () => {
  const p = await preparedMaterial({ deferBackendHandoff: true });
  const { f } = p;
  const authorities = createWorkerContextPackageAuthorityReader({
    coreDb: f.coreDb,
    store: f.store,
    workspaceDb: f.db,
  });
  expect(
    authorities.readAgentEnvironmentPackage(f.workspace.id, p.environmentPackage.snapshotId)
  ).toMatchObject({
    snapshotId: p.environmentPackage.snapshotId,
    scope: { agentSessionId: p.turn.agentSessionId, turnId: p.turn.id },
  });
  expect(
    authorities.readBackendHandoff(f.workspace.id, p.environmentPackage.snapshotId)
  ).toBeNull();
  const tracePath = join(
    p.preparedContext.workspaceRoot,
    'threads',
    f.thread.id,
    'turns',
    p.turn.id,
    'context-package.json'
  );
  expect(existsSync(tracePath)).toBe(false);
  await expect(p.accept()).rejects.toThrow(/backend handoff mismatch/);
  expect(existsSync(tracePath)).toBe(false);
  expect(selectQueuedThreadMaterialRevision(f.db, f.thread.id)).toMatchObject({
    materialId: p.materialId,
    revisionId: p.revisionId,
  });

  // Only the original Workspace and Core owners complete the missing proof. No replacement
  // Session, AEP, Context Package, admission or trace is supplied to the verifier.
  await p.completeBackendHandoff();
  const accepted = await p.accept();
  expect(p.verify()).toEqual(accepted);
  expect(accepted).toMatchObject({
    agentSessionId: p.turn.agentSessionId,
    packageSnapshotId: p.environmentPackage.snapshotId,
    materialSelections: [{ materialId: p.materialId, revisionId: p.revisionId }],
  });
  expect(selectQueuedThreadMaterialRevision(f.db, f.thread.id)).toBeNull();
});

it('requires the real selected Artifact original for first S39 acceptance and preserves exact retained delivery', async () => {
  const p = await preparedMaterial({ includeArtifact: true });
  const { f, selectedArtifact } = p;
  expect(selectedArtifact).not.toBeNull();
  const artifact = selectedArtifact!;
  expect(
    f.store.getArtifactVersion(f.workspace.id, artifact.id, artifact.version).artifact
  ).toEqual(artifact);
  const selected = p.preparedContext.packageFiles.sourceFiles!.find(
    (source) => source.source.kind === 'artifact'
  )!;
  expect(selected).toMatchObject({
    source: { kind: 'artifact', artifactVersion: artifact.version },
    originalDigest: artifact.contentDigest,
  });
  const authorities = createWorkerContextPackageAuthorityReader({
    coreDb: f.coreDb,
    store: f.store,
    workspaceDb: f.db,
  });
  expect(authorities.readSourceFile!(selected)).toMatchObject({
    originalDigest: artifact.contentDigest,
  });
  const original = artifactVersionRecordPath(
    p.preparedContext.workspaceRoot,
    artifact.id,
    artifact.version
  );
  const held = join(f.root, 'held-original-artifact-version.json');
  const tracePath = join(
    p.preparedContext.workspaceRoot,
    'threads',
    f.thread.id,
    'turns',
    p.turn.id,
    'context-package.json'
  );
  const originalBytes = readFileSync(original);
  onTestFinished(() => {
    if (existsSync(held)) renameSync(held, original);
  });
  // The original owner created all valid records. Move only its real immutable version record
  // out of reach; no replacement record or verifier result is supplied.
  renameSync(original, held);
  try {
    expect(authorities.readSourceFile!(selected)).toBeNull();
    await expect(p.accept()).rejects.toThrow(/original source authority mismatch/);
    expect(existsSync(tracePath)).toBe(false);
  } finally {
    renameSync(held, original);
  }
  expect(readFileSync(original)).toEqual(originalBytes);
  const accepted = await p.accept();
  expect(p.verify()).toEqual(accepted);
  // S39 and File Storage distinguish first admission from historical delivery. Once accepted,
  // exact package bytes and original lineage remain proof even if the source is unavailable.
  renameSync(original, held);
  try {
    expect(authorities.readSourceFile!(selected)).toBeNull();
    expect(p.verify()).toEqual(accepted);
  } finally {
    renameSync(held, original);
  }
  expect(
    f.store.getArtifactVersion(f.workspace.id, artifact.id, artifact.version).artifact
  ).toEqual(artifact);
});

/** Prepares an exact public schema request over the original accepted Material trace. */
async function prepareMaterialSchemaApplication(
  p: Awaited<ReturnType<typeof preparedMaterial>>,
  comment: string
) {
  const {
    f,
    preparedContext: { workspaceRoot },
  } = p;
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot: f.root,
    scope: { kind: 'workspace', workspaceId: f.workspace.id },
  });
  const select = () =>
    readWorkspaceNotebookSelection({ workspaceDb: f.db, workspaceRoot, knowledgeBaseId });
  const fileAdmission = new FileStorageAdmission(f.root, () => 0n);
  getControlStoreWorkerClient().setFileStorageAdmission(f.root, fileAdmission);
  const invoke = createOperationInvocation({
    coreDb: f.coreDb,
    store: f.store,
    dataRoot: f.root,
    fileAdmission,
    inflightCommands: new WeakMap(),
    runtimeConfigManager: createRuntimeConfigManager({
      dataRoot: f.root,
      captureCoverage: f.store,
    }),
    repositoryWorkspaceDb: (id) => openWorkspaceDb(f.root, id),
  });
  const entry = { kind: 'public', actor: { kind: 'session', userId: f.userId } } as const;
  const selected = select();
  const candidate = `${selected.scopeSchemaText.trimEnd()}\n# ${comment}\n`;
  const reviewed = await invoke(
    'knowledge.schema.preview',
    {
      workspaceId: f.workspace.id,
      requestId: randomUUID(),
      baseRevision: selected.head.notebookCommit,
      schemaText: candidate,
    },
    entry
  );
  const requestId = randomUUID();
  const apply = () =>
    invoke(
      'knowledge.schema.apply',
      {
        workspaceId: f.workspace.id,
        requestId,
        baseRevision: reviewed.notebookRevision,
        schemaText: candidate,
        reviewedReport: reviewed,
      },
      entry
    );
  return { select, selected, candidate, reviewed, requestId, apply, workspaceRoot };
}

it.each(['retired opening', 'late Native handoff change'] as const)(
  'keeps the original Material schema request uncommitted after %s',
  async (fault) => {
    const p = await preparedMaterial({ includeArtifact: true });
    const { f } = p;
    const accepted = await p.accept();
    expect(p.verify()).toEqual(accepted);
    const { select, selected, candidate, reviewed, requestId, apply, workspaceRoot } =
      await prepareMaterialSchemaApplication(p, fault);
    expect(reviewed.inventoryComplete).toBe(true);
    let observedCut = false;
    const client = getControlStoreWorkerClient();
    const database = `server-owner:${serverStoragePath(f.root, 'nanohost')}`;
    const queued = Promise.withResolvers<() => void>();
    const post = Worker.prototype.postMessage;
    const capture = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      ...args: Parameters<Worker['postMessage']>
    ) {
      const frame = args[0] as { operation?: string };
      if (fault === 'retired opening' && !observedCut && frame.operation === 'schema-application') {
        observedCut = true;
        queued.resolve(() => post.apply(this, args));
      } else post.apply(this, args);
    });
    if (fault === 'late Native handoff change') {
      schemaHandoffCut.error = undefined;
      schemaHandoffCut.mutate = () => {
        observedCut = true;
        // The cut is after writing the original forecasted history but before its SQL reference.
        expect(
          existsSync(
            join(
              workspaceRoot,
              'knowledge',
              'schema',
              'history',
              `${digest(candidate).slice(7)}.yaml`
            )
          )
        ).toBe(true);
        mutateAdmittedTestNanoHost(f.coreDb, (sqlite) => {
          expect(
            sqlite
              .prepare(`UPDATE worker_backend_sessions SET workspace_handoff_state='pending'
            WHERE package_snapshot_id=? AND workspace_handoff_state='complete'`)
              .run(accepted.packageSnapshotId).changes
          ).toBe(1);
        });
      };
      Atomics.store(schemaHandoffCut.gate, 0, 1);
    }
    const pending = apply().then(
      (value) => ({ state: 'committed' as const, value }),
      (error: unknown) => ({ state: 'refused' as const, error })
    );
    let forward: (() => void) | undefined;
    const audit = () =>
      listSqliteAuditEvents(f.db.sqlite, f.workspace.id).filter(
        (row) => row.requestId === requestId
      );
    const receipt = () =>
      f.store.getCommandRequest(
        'knowledge.schema.apply',
        requestId,
        { workspaceId: f.workspace.id, actorId: f.userId },
        f.db
      );
    try {
      if (fault === 'retired opening') {
        forward = await Promise.race([
          queued.promise,
          pending.then(() => {
            throw new Error('Schema returned before its original command queued.');
          }),
        ]);
        await client.close(database);
        await openAdmittedTestNanoHost(f.coreDb);
        forward();
        forward = undefined;
      }
      const outcome = await pending;
      expect(schemaHandoffCut.error).toBeUndefined();
      expect(observedCut).toBe(true);
      expect(outcome.state).toBe('refused');
      expect(select().head).toEqual(selected.head);
      expect(audit()).toEqual([]);
      expect(receipt()).toBeNull();
      if (fault === 'retired opening') {
        const applied = await apply();
        await client.close(database);
        await expect(apply()).resolves.toEqual(applied);
      }
    } finally {
      forward?.();
      capture.mockRestore();
      schemaHandoffCut.mutate = undefined;
      schemaHandoffCut.error = undefined;
      Atomics.store(schemaHandoffCut.gate, 0, 0);
      await pending;
    }
  }
);

it('recomputes schema impact when an absent named AEP becomes unreadable in another real retained Session', async () => {
  const p = await preparedMaterial({ includeArtifact: true });
  const { f } = p;
  const accepted = await p.accept();
  expect(p.verify()).toEqual(accepted);
  expect(accepted.sourceFiles).toContainEqual(
    expect.objectContaining({
      source: expect.objectContaining({
        kind: 'artifact',
        artifactVersion: p.selectedArtifact!.version,
        reference: expect.objectContaining({ objectId: p.selectedArtifact!.id }),
      }),
      originalDigest: p.selectedArtifact!.contentDigest,
    })
  );
  // This pre-existing reader must stay live even when a new retained Session is added later.
  const liveAuthorities = createWorkerContextPackageAuthorityReader({
    coreDb: f.coreDb,
    store: f.store,
    workspaceDb: f.db,
  });
  const namedAep = () =>
    liveAuthorities.readAgentEnvironmentPackage(f.workspace.id, accepted.packageSnapshotId);
  expect(namedAep()).toMatchObject({ snapshotId: accepted.packageSnapshotId });
  const projection = () =>
    readVerifiedThreadWorkerContextTraces({
      coreDb: f.coreDb,
      store: f.store,
      workspaceDb: f.db,
      threadId: f.thread.id,
    });
  expect(projection()).toEqual([
    { startedAt: p.turn.startedAt, trace: accepted, verification: 'strict' },
  ]);

  // The negative named lookup must belong to a real retained Session. This Session has no
  // accepted worker Turn and claims no AEP, admission, backend acceptance or delivery.
  const otherThread = await f.store.createThread(f.workspace.id, 'Named AEP absence owner');
  const otherSession = await f.store.createAgentSession({
    id: allocateEntityId('as'),
    agentId: p.environmentPackage.agent.agentId,
    workspaceId: f.workspace.id,
    threadId: otherThread.id,
    status: 'ready',
    message: null,
    createdAt: p.turn.startedAt!,
    updatedAt: p.turn.startedAt!,
  });
  expect(f.store.listWorkspaceAgentSessions(f.workspace.id).map((session) => session.id)).toEqual(
    expect.arrayContaining([accepted.agentSessionId, otherSession.id])
  );
  const originalAepPath = join(
    agentSessionsRoot(f.db),
    accepted.agentSessionId,
    'aep-snapshots',
    `${accepted.packageSnapshotId}.json`
  );
  const originalAepBytes = readFileSync(originalAepPath);
  const absentAepPath = join(
    agentSessionsRoot(f.db),
    otherSession.id,
    'aep-snapshots',
    `${accepted.packageSnapshotId}.json`
  );
  expect(existsSync(absentAepPath)).toBe(false);
  expect(p.verify()).toEqual(accepted);

  const { select, selected, reviewed, requestId, apply, workspaceRoot } =
    await prepareMaterialSchemaApplication(p, 'Real strict S39 named AEP absence.');
  expect(reviewed.inventoryComplete).toBe(true);
  expect(reviewed.dependencyInventory.every((row) => row.complete)).toBe(true);
  const historyRoot = join(workspaceRoot, 'knowledge', 'schema', 'history');
  const history = () =>
    existsSync(historyRoot)
      ? readdirSync(historyRoot)
          .sort()
          .map((name) => [name, readFileSync(join(historyRoot, name))])
      : [];
  const initialHistory = history();
  const historyPaths: string[] = [];
  let injections = 0;
  const forPath = FileStorageAdmission.prototype.forPath;
  const forecast = vi.spyOn(FileStorageAdmission.prototype, 'forPath').mockImplementation(function (
    this: FileStorageAdmission,
    path
  ) {
    if (dirname(path) === historyRoot) {
      historyPaths.push(path);
      if (injections === 0) {
        injections += 1;
        // Deliberate invalid-file fault AFTER genuine first acceptance and complete preview.
        // These bytes are not offered as a valid duplicate AEP or fabricated package lineage.
        mkdirSync(dirname(absentAepPath), { recursive: true });
        writeFileSync(absentAepPath, '{}');
      }
    }
    return forPath.call(this, path);
  });
  onTestFinished(() => {
    forecast.mockRestore();
    rmSync(absentAepPath, { force: true });
  });
  try {
    const [outcome] = await Promise.allSettled([apply()]);
    expect(injections).toBe(1);
    expect(historyPaths.length).toBeGreaterThan(0);
    // The first physical forecast contains each original history destination once. Once the
    // changed absence is proved, recomputation must refuse before another physical forecast.
    expect(new Set(historyPaths).size).toBe(historyPaths.length);
    expect(namedAep()).toBeNull();
    expect(() => p.verify()).toThrow(/AEP mismatch/);
    expect(projection).toThrow();
    // Intended RED: publishing the pre-fault complete report returns success here. A bare
    // readset-busy refusal also fails: the recomputed current inventory must explain refusal.
    expect(outcome.status).toBe('rejected');
    if (outcome.status !== 'rejected')
      throw new Error('Schema published a stale complete S39 inventory.');
    expect(outcome.reason).toBeInstanceOf(OperationError);
    expect(outcome.reason).toMatchObject({ code: 'conflict', status: 409 });
    const actual = outcome.reason.details?.actualReport as typeof reviewed | undefined;
    expect(actual?.inventoryComplete).toBe(false);
    expect(actual?.dependencyInventory).toContainEqual(
      expect.objectContaining({
        family: 'trace-references',
        complete: false,
        diagnostics: expect.arrayContaining([{ code: 'schema.inventory_unavailable' }]),
      })
    );
    expect(select().head).toEqual(selected.head);
    expect(select().scopeSchemaText).toBe(selected.scopeSchemaText);
    expect(history()).toEqual(initialHistory);
    expect(
      f.store.getCommandRequest(
        'knowledge.schema.apply',
        requestId,
        { workspaceId: f.workspace.id, actorId: f.userId },
        f.db
      )
    ).toBeNull();
    expect(
      listSqliteAuditEvents(f.db.sqlite, f.workspace.id).filter(
        (row) => row.requestId === requestId
      )
    ).toEqual([]);
    expect(readFileSync(originalAepPath)).toEqual(originalAepBytes);
  } finally {
    forecast.mockRestore();
    rmSync(absentAepPath, { force: true });
  }
  expect(namedAep()).toMatchObject({ snapshotId: accepted.packageSnapshotId });
  expect(p.verify()).toEqual(accepted);
  expect(projection()).toEqual([
    { startedAt: p.turn.startedAt, trace: accepted, verification: 'strict' },
  ]);
});

it('accepts a Material proposal with revision, pointer, every bound queue, Review and original receipt in the native writer', async () => {
  const p = await preparedMaterial();
  const { f, materialId, revisionId } = p;
  await p.accept();
  expect(p.verify().materialSelections).toMatchObject([{ materialId, revisionId }]);
  const second = await f.store.createThread(f.workspace.id, 'Excluded subscriber');
  await f.call('material.bind', {
    materialId,
    threadId: second.id,
    requestId: 'bind-second',
    expectedBindingState: 'not_bound',
  });
  await f.call('material.exclude', {
    materialId,
    threadId: second.id,
    requestId: 'exclude-second',
    expectedBindingState: 'bound',
    expectedInclusionState: 'included',
    expectedQueuedRevisionId: revisionId,
  });
  const proposalContent = 'Reviewed proposal\n';
  const artifactId = allocateEntityId('ar');
  const recordedAt = p.turn.startedAt!;
  await f.store.createArtifact({
    id: artifactId,
    workspaceId: f.workspace.id,
    threadId: f.thread.id,
    turnId: p.turn.id,
    kind: 'report',
    title: 'Proposal',
    status: 'ready',
    summary: null,
    version: 1,
    content: { format: 'text', body: proposalContent },
    contentDigest: digest(proposalContent),
    lastMutationRequestId: 'proposal',
    origin: {
      kind: 'turn-output',
      threadId: f.thread.id,
      turnId: p.turn.id,
      requestId: 'proposal',
    },
    createdAt: recordedAt,
    updatedAt: recordedAt,
  });
  await createArtifactReview(f.db, {
    artifactId,
    artifactVersion: 1,
    contentDigest: digest(proposalContent),
    sourceThreadId: f.thread.id,
    sourceTurnId: p.turn.id,
    sourceAgentId: p.environmentPackage.agent.agentId,
    materialProposal: {
      materialId,
      baseRevisionId: revisionId,
      baseContentDigest: digest(p.content),
    },
    createdAt: recordedAt,
  });
  const request = {
    artifactId,
    artifactVersion: 1,
    decision: 'accepted',
    requestId: 'tested-command',
  };
  const before = f.snapshot();
  f.abortReceipt();
  await expect(f.call('artifact.review.decide', request)).rejects.toThrow();
  expect(
    f.snapshot(),
    'receipt abort retains the pending Review and all original Material state'
  ).toEqual(before);
  await f.reopen();
  await openAdmittedTestNanoHost(f.coreDb);
  expect(f.snapshot()).toEqual(before);
  f.allowReceipt();
  f.readersOnly();
  const result = await Promise.allSettled([f.call('artifact.review.decide', request)]);
  expect(result, 'the complete accepted proposal must need no Main writer').toEqual([
    { status: 'fulfilled', value: expect.any(Object) },
  ]);
  if (result[0]!.status !== 'fulfilled') throw new Error('Missing proposal acknowledgement');
  const review = getArtifactReview(f.db, artifactId, 1);
  expect(review).toMatchObject({
    decision: 'accepted',
    appliedMaterialRevisionId: expect.any(String),
  });
  expect(
    f.db.sqlite
      .prepare(
        'SELECT decision_request_id FROM artifact_reviews WHERE artifact_id = ? AND artifact_version = ?'
      )
      .get(artifactId, 1)
  ).toEqual({ decision_request_id: request.requestId });
  const appliedRevisionId = review.appliedMaterialRevisionId!;
  expect(await f.call('material.read', { materialId })).toMatchObject({
    material: { currentRevisionId: appliedRevisionId },
  });
  expect(
    await f.call('material.revision-read', { materialId, revisionId: appliedRevisionId })
  ).toMatchObject({
    revision: {
      parentRevisionId: revisionId,
      content: proposalContent,
      contentDigest: digest(proposalContent),
    },
  });
  expect(f.snapshot().revisions).toHaveLength(before.revisions.length + 1);
  expect(
    f.db.sqlite
      .prepare(
        'SELECT latest_queued_revision_id, inclusion_state FROM thread_material_bindings ORDER BY inclusion_state'
      )
      .all()
  ).toEqual([
    { latest_queued_revision_id: appliedRevisionId, inclusion_state: 'excluded' },
    { latest_queued_revision_id: appliedRevisionId, inclusion_state: 'included' },
  ]);
  expect(
    f.db.sqlite
      .prepare(
        'SELECT command_name, response_kind, response_id FROM idempotency_requests WHERE request_id = ?'
      )
      .all(request.requestId)
  ).toEqual([
    {
      command_name: 'artifact.review.decide',
      response_kind: 'artifact_review',
      response_id: review.reviewId,
    },
  ]);
  const acknowledged = f.snapshot();
  await f.reopen();
  expect(await f.call('artifact.review.decide', request)).toEqual(result[0]!.value);
  expect(f.snapshot()).toEqual(acknowledged);
});

it('clears the verified Material queue once in the native writer and replays after cold reopen', async () => {
  const p = await preparedMaterial();
  const { f } = p;
  const selected = selectQueuedThreadMaterialRevision(f.db, f.thread.id);
  expect(selected).toMatchObject({ materialId: p.materialId, revisionId: p.revisionId });
  const receipts = f.snapshot().receipts;
  f.db.sqlite.pragma('query_only = ON');
  const accepted = await Promise.allSettled([p.accept()]);
  // The real strict reader proves publication/verification reached the consumption boundary.
  expect(p.verify().materialSelections).toMatchObject([
    { materialId: p.materialId, revisionId: p.revisionId },
  ]);
  expect(accepted, 'verified queue consumption must need no Main writer').toEqual([
    { status: 'fulfilled', value: expect.any(Object) },
  ]);
  if (accepted[0]!.status !== 'fulfilled') throw new Error('Missing package acceptance');
  expect(selectQueuedThreadMaterialRevision(f.db, f.thread.id)).toBeNull();
  const cleared = f.snapshot();
  expect(cleared.receipts, 'queue consumption does not invent a command receipt').toEqual(receipts);
  await f.reopen();
  await openAdmittedTestNanoHost(f.coreDb);
  f.db.sqlite.pragma('query_only = ON');
  expect(await p.accept()).toEqual(accepted[0]!.value);
  expect(await p.accept()).toEqual(accepted[0]!.value);
  expect(f.snapshot(), 'replay preserves the same cleared queue and original receipt set').toEqual(
    cleared
  );
  f.db.sqlite.pragma('query_only = OFF');
  const latestContent = 'A later revision\n';
  const later = await f.call('material.revision-save', {
    materialId: p.materialId,
    requestId: 'later-save',
    expectedRevisionId: p.revisionId,
    content: latestContent,
    contentDigest: digest(latestContent),
  });
  f.db.sqlite.pragma('query_only = ON');
  expect(await p.accept()).toEqual(accepted[0]!.value);
  expect(selectQueuedThreadMaterialRevision(f.db, f.thread.id)).toMatchObject({
    revisionId: later.revisionId,
    bindingMutationRequestId: 'later-save',
  });
});
