import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createStructuredWorkerDelegationRequest,
  serializeStructuredWorkerDelegationRequest,
} from '../internal-agents/delegation.js';
import {
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  createSchedulerAdmissionEntry,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { closeWorkspaceProductReadHandles } from '../storage/main-read-handles.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, seedDemoWorkspace } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestStore } from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  createWorkerContextPackageAuthorityReader,
  createWorkerContextPackageAuthorityStepReader,
} from './worker-context-authorities.js';
import {
  buildWorkerContextPackageWorkspaceInput,
  createWorkerContextPackageFiles,
  createWorkerContextPackagePolicyDigest,
  createWorkerContextPackageTrace,
  readPortableWorkerContextPackageTrace,
  readPortableWorkerContextPackageTraceSteps,
  readWorkerContextPackageTrace,
  type WorkerContextPackageAuthorityReader,
  type WorkerContextPackageAuthorityStepReader,
  type WorkerContextPackageTrace,
  writeWorkerContextPackageFiles,
  writeWorkerContextPackageTrace,
} from './worker-context-package.js';
import {
  projectThreadMaterialContext,
  projectThreadTaskInputs,
  projectVerifiedThreadMaterialTraces,
  readVerifiedThreadWorkerContextTraces,
  type VerifiedWorkerContextTrace,
} from './worker-context-projection.js';

vi.mock('./worker-context-authorities.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worker-context-authorities.js')>();
  return {
    ...actual,
    createWorkerContextPackageAuthorityReader: vi.fn(
      actual.createWorkerContextPackageAuthorityReader
    ),
    createWorkerContextPackageAuthorityStepReader: vi.fn(
      actual.createWorkerContextPackageAuthorityStepReader
    ),
  };
});

vi.mock('./worker-context-package.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worker-context-package.js')>();
  return {
    ...actual,
    readWorkerContextPackageTrace: vi.fn(actual.readWorkerContextPackageTrace),
    readPortableWorkerContextPackageTraceSteps: vi.fn(
      actual.readPortableWorkerContextPackageTraceSteps
    ),
  };
});

/** Adapts the fixture's synchronous owners to the async projection reader. */
function stepAuthorities(
  authorities: WorkerContextPackageAuthorityReader
): WorkerContextPackageAuthorityStepReader {
  const adapt = <Args extends readonly unknown[], Result>(read: (...args: Args) => Result) =>
    function* adapted(...args: Args): Generator<void, Result, void> {
      yield;
      return read(...args);
    };
  return {
    get readAssistantTaskHandoffSource() {
      const read = authorities.readAssistantTaskHandoffSource;
      return read ? adapt(read.bind(authorities)) : undefined;
    },
    readAdmission: adapt(authorities.readAdmission.bind(authorities)),
    readAgentEnvironmentPackage: adapt(authorities.readAgentEnvironmentPackage.bind(authorities)),
    readBackendHandoff: adapt(authorities.readBackendHandoff.bind(authorities)),
    readMaterialRevision: adapt(authorities.readMaterialRevision.bind(authorities)),
    readThreadItems: adapt(authorities.readThreadItems.bind(authorities)),
    readThreadParent: adapt(authorities.readThreadParent.bind(authorities)),
    readTurn: adapt(authorities.readTurn.bind(authorities)),
    readWorkspaceImportedFrom: adapt(authorities.readWorkspaceImportedFrom.bind(authorities)),
    readWorkspaceInputSnapshot: adapt(authorities.readWorkspaceInputSnapshot.bind(authorities)),
    readWorkspaceMaterializationRecord: adapt(
      authorities.readWorkspaceMaterializationRecord.bind(authorities)
    ),
  };
}

/** Builds the trace fields consumed by the pure read projector. */
function trace(
  turnId: string,
  selections: readonly [materialId: string, revisionId: string][]
): WorkerContextPackageTrace {
  return {
    turnId,
    materialSelections: selections.map(([materialId, revisionId]) => ({
      materialId,
      revisionId,
    })),
  } as WorkerContextPackageTrace;
}

/** Pairs one minimal trace with its verification branch and ordering timestamp. */
function verifiedTrace(
  turnId: string,
  selections: readonly [materialId: string, revisionId: string][],
  verification: VerifiedWorkerContextTrace['verification'] = 'strict',
  startedAt = '2026-07-18T00:00:00.000Z'
): VerifiedWorkerContextTrace {
  return { startedAt, trace: trace(turnId, selections), verification };
}

describe('worker Context Package read projection', () => {
  it('projects the exact Material revision from a retained compact trace and canonical manifest', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-material-compact-trace-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    applyScopedMigrations(workspaceDb);
    const thread = await store.createThread(workspaceId, 'Compact trace Material projection');
    const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
    const queued = await store.createTurn(
      workspaceId,
      thread.id,
      'Read the selected revision.',
      actor,
      null,
      { status: 'pending', agentId: 'agent_codex_host', executorKind: 'worker' }
    );
    const launchId = 'launch_00000000-0000-7000-8000-000000000004';
    const itemId = 'it_00000000-0000-7000-8000-000000000003';
    const requestId = 'material_compact_trace';
    const request = structuredRequestText('Read the selected revision.');
    const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
    const material = {
      materialId: 'mat_00000000-0000-780b-aa01-5f7fb6dd4093',
      revisionId: 'mrev_00000000-0000-73b7-bfe3-9b5c8390209e',
      parentRevisionId: null,
      mediaType: 'text/markdown' as const,
      content: '# Exact selected revision\n',
      contentDigest: `sha256:${createHash('sha256').update('# Exact selected revision\n').digest('hex')}`,
      sensitivity: 'internal' as const,
    };
    try {
      const files = createWorkerContextPackageFiles({
        workspaceId,
        threadId: thread.id,
        turnId: queued.id,
        workerRequestBytes: request,
        workerRequestItemId: itemId,
        includedItemIds: [itemId],
        contextBudgetTokens: 4096,
        materialSelections: [
          { ...material, inclusionReason: 'thread_binding', bindingMutationRequestId: 'bind_1' },
        ],
      });
      await writeWorkerContextPackageFiles(workspaceRoot, files, {
        admission: new FileStorageAdmission(dataRoot, () => 0n),
      });
      const contextInput = buildWorkerContextPackageWorkspaceInput({
        launchId,
        threadId: thread.id,
        turnId: queued.id,
        packageRootDigest: files.packageRootDigest,
      });
      const unresolved = await resolveAgentEnvironmentPackage({
        launchId,
        agentSetup: createTestAgentSetup(),
        backend: { kind: 'openshell' },
        captureCoverage: { scope: 'server', value: 'off' },
        requestId,
        triggerActor: actor,
        turn: queued,
        turnInput: request,
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      const environmentPackage = AgentEnvironmentPackageSchema.parse({
        ...unresolved,
        scope: { ...unresolved.scope, itemId },
        workspace: { ...unresolved.workspace, inputs: [contextInput] },
      });
      const packageSnapshotId = environmentPackage.snapshotId;
      const turn = admitTestWorkerTurn(store, queued, launchId, {
        environmentPackageSnapshotId: packageSnapshotId,
      });
      const fullTrace = createWorkerContextPackageTrace({
        launchId,
        excludedItems: [],
        goalId: 'goal_history',
        taskId: 'task_history',
        packageFiles: files,
        packageSnapshotId,
        requestId,
      });
      const readinessEvidence = [{ kind: 'backend.ready', ref: 'fixture' }];
      const base = { commit: null, contentDigest: files.packageRootDigest };
      const authorities: WorkerContextPackageAuthorityReader = {
        readAdmission: () => ({
          workspaceId,
          threadId: thread.id,
          turnId: turn.id,
          requestId,
          status: 'admitted',
        }),
        readAgentEnvironmentPackage: () => environmentPackage,
        readBackendHandoff: () => ({
          workspaceId,
          threadId: thread.id,
          turnId: turn.id,
          launchId,
          packageSnapshotId,
          backendKind: 'openshell',
          backendSessionId: 'sandbox_projection',
          workspaceHandoffState: 'complete',
          readinessEvidence,
        }),
        readMaterialRevision: () => ({ ...material, workspaceId }),
        readThreadItems: () => [
          {
            id: itemId,
            owner: { kind: 'workspace', workspaceId: workspaceId },
            threadId: thread.id,
            turnId: turn.id,
            type: 'user-message',
            status: 'completed',
            text: request,
          },
        ],
        readThreadParent: () => null,
        readTurn: () => turn,
        readWorkspaceImportedFrom: () => null,
        readWorkspaceInputSnapshot: () => ({
          backend: {
            capabilitySummary: [...environmentPackage.backend.requiredCapabilities],
            kind: 'openshell',
            label: 'openshell worker backend',
          },
          base,
          createdAt: turn.startedAt,
          generatedFiles: [],
          id: fullTrace.workspaceInputSnapshotId,
          ignoredPaths: [],
          pathScope: [`context_${turn.id}`],
          resourceId: `context_${turn.id}`,
          resourceKind: 'filesystem',
          strategy: 'filesystem',
          workspaceId,
          writableRoots: [],
        }),
        readWorkspaceMaterializationRecord: () => ({
          backendKind: 'openshell',
          base,
          createdAt: turn.startedAt,
          id: fullTrace.workspaceMaterializationRecordId,
          inputSnapshotId: fullTrace.workspaceInputSnapshotId,
          materializedRootRef: contextInput.target,
          packageSnapshotId,
          policyDigest: createWorkerContextPackagePolicyDigest({
            backendKind: 'openshell',
            packageSnapshotId,
            requiredCapabilities: environmentPackage.backend.requiredCapabilities,
          }),
          readinessEvidence,
          strategy: 'filesystem',
          workerSessionId: 'sandbox_projection',
          workspaceId,
        }),
      };
      writeWorkerContextPackageTrace({ authorities, trace: fullTrace, workspaceRoot });
      const turnRoot = join(workspaceRoot, 'threads', thread.id, 'turns', turn.id);
      expect(
        JSON.parse(readFileSync(join(turnRoot, 'context-package.json'), 'utf8'))
      ).not.toHaveProperty('materialSelections');
      expect(
        readPortableWorkerContextPackageTrace({
          authorities,
          workspaceId,
          threadId: thread.id,
          turnId: turn.id,
          workspaceRoot,
        }).trace.materialSelections
      ).toMatchObject([{ materialId: material.materialId, revisionId: material.revisionId }]);
      // The ordinary root consumes these same controlled owners through the async reader.
      const input = {
        coreDb,
        workspaceDb,
        store,
        threadId: thread.id,
        materialId: material.materialId,
      };
      const expected = {
        lastWorkerSeenRevisionId: material.revisionId,
        currentTurnRevisionId: material.revisionId,
      };
      vi.mocked(createWorkerContextPackageAuthorityStepReader).mockReturnValue(
        stepAuthorities(authorities)
      );
      await expect(projectThreadMaterialContext(input)).resolves.toEqual(expected);
      expect(createWorkerContextPackageAuthorityStepReader).toHaveBeenCalledWith({
        ...input,
        // The only added authority input: the Native backend handoff reader.
        readNativeBackendHandoff: expect.any(Function),
      });
      const manifestPath = join(turnRoot, 'context-package/package.json');
      const originalBytes = readFileSync(manifestPath);
      chmodSync(manifestPath, 0o600);
      writeFileSync(manifestPath, Buffer.concat([originalBytes, Buffer.from('\n')]));
      await expect(projectThreadMaterialContext(input)).rejects.toThrow(
        'Worker Context Package verification failed: owner=worker-context-projection; check=readPortableWorkerContextPackageTrace; stage=thread-material-read.'
      );
      // A failure at an earlier owner must name that observed check, not the later reader.
      vi.mocked(createWorkerContextPackageAuthorityStepReader).mockImplementation(() => {
        throw new Error('Private authority failure at /private/source with source-content.');
      });
      let refusal: unknown;
      try {
        await projectThreadMaterialContext(input);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({
        code: 'recovery_required',
        status: 409,
        message:
          'Worker Context Package verification failed: owner=worker-context-projection; check=createWorkerContextPackageAuthorityReader; stage=thread-material-read.',
      });
      expect(String(refusal)).not.toMatch(/private|source-content/);
    } finally {
      vi.mocked(createWorkerContextPackageAuthorityReader).mockRestore();
      vi.mocked(createWorkerContextPackageAuthorityStepReader).mockRestore();
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'orders last-seen traces by startedAt and then Turn id descending',
      traces: [
        verifiedTrace('tu_00000000-0000-7000-8000-000000000001', [
          ['mat_00000000-0000-780b-aa01-5f7fb6dd4093', 'mrev_00000000-0000-73b7-bfe3-9b5c8390209e'],
        ]),
        verifiedTrace('tu_00000000-0000-7000-8000-000000000002', [
          ['mat_00000000-0000-780b-aa01-5f7fb6dd4093', 'mrev_00000000-0000-7ae0-81e6-eaf3820b674e'],
        ]),
      ],
      currentTurnId: 'tu_00000000-0000-7000-8000-000000000001',
      expected: {
        lastWorkerSeenRevisionId: 'mrev_00000000-0000-7ae0-81e6-eaf3820b674e',
        currentTurnRevisionId: 'mrev_00000000-0000-73b7-bfe3-9b5c8390209e',
      },
    },
    {
      name: 'returns null when no verified trace selected the Material',
      traces: [
        verifiedTrace('tu_00000000-0000-7000-8000-000000000001', [
          ['mat_00000000-0000-7ab0-b20c-4dc5a61a957a', 'mrev_00000000-0000-7ae0-81e6-eaf3820b674e'],
        ]),
      ],
      currentTurnId: 'tu_00000000-0000-7000-8000-000000000001',
      expected: { lastWorkerSeenRevisionId: null, currentTurnRevisionId: null },
    },
    {
      name: 'does not substitute a historical trace for the current Turn',
      traces: [
        verifiedTrace('tu_00000000-0000-7000-8000-000000000001', [
          ['mat_00000000-0000-780b-aa01-5f7fb6dd4093', 'mrev_00000000-0000-73b7-bfe3-9b5c8390209e'],
        ]),
      ],
      currentTurnId: 'tu_00000000-0000-7000-8000-000000000002',
      expected: {
        lastWorkerSeenRevisionId: 'mrev_00000000-0000-73b7-bfe3-9b5c8390209e',
        currentTurnRevisionId: null,
      },
    },
    {
      name: 'uses imported history only for last-seen revision',
      traces: [
        verifiedTrace(
          'tu_00000000-0000-75d9-956c-5ec2769cb134',
          [
            [
              'mat_00000000-0000-780b-aa01-5f7fb6dd4093',
              'mrev_00000000-0000-7282-92b9-561b941e9a5a',
            ],
          ],
          'imported-history',
          '2026-07-18T01:00:00.000Z'
        ),
      ],
      currentTurnId: 'tu_00000000-0000-75d9-956c-5ec2769cb134',
      expected: {
        lastWorkerSeenRevisionId: 'mrev_00000000-0000-7282-92b9-561b941e9a5a',
        currentTurnRevisionId: null,
      },
    },
  ])('$name', ({ traces, currentTurnId, expected }) => {
    expect(
      projectVerifiedThreadMaterialTraces({
        currentTurnId,
        materialId: 'mat_00000000-0000-780b-aa01-5f7fb6dd4093',
        traces,
      })
    ).toEqual(expected);
  });

  it.each(['accepted-turn', 'admission'] as const)(
    'fails closed when %s authority lacks its canonical trace',
    async (authority) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-context-missing-trace-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ownerUserId: ensureLocalUser(coreDb),
      });
      const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
      applyScopedMigrations(workspaceDb);
      const thread = await store.createThread(
        'ws_00000000-0000-7000-8000-000000000001',
        'Missing accepted context trace'
      );
      const turn = await store.createTurn(
        'ws_00000000-0000-7000-8000-000000000001',
        thread.id,
        'Run accepted worker turn.',
        {
          kind: 'user',
          id: 'usr_00000000-0000-7000-8000-000000000001',
        },
        null,
        { status: 'pending', agentId: 'agent_codex_host', executorKind: 'worker' }
      );

      try {
        if (authority === 'accepted-turn') {
          admitTestWorkerTurn(store, turn, 'launch_00000000-0000-7b9a-ba85-578bca58899d');
        } else {
          const entry = createSchedulerAdmissionEntry(coreDb, {
            backendId: 'nanohost',
            queueEntryId: 'queue_missing_context_trace',
            requestId: 'request_missing_context_trace',
            triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: thread.id,
            turnId: turn.id,
            inputRef: schedulerFixtureInput(
              'ws_00000000-0000-7000-8000-000000000001',
              turn.id,
              'Run accepted worker turn.'
            ),
            requestedAgentId: 'agent_codex_host',
            profileRef: 'agent_codex_host',
          });
          createSchedulerExecutionAttempt(coreDb, {
            entry,
            preparationInput: { admission: entry },
          });
        }

        await expect(
          projectThreadMaterialContext({
            coreDb,
            store,
            workspaceDb,
            threadId: thread.id,
            materialId: 'mat_00000000-0000-780b-aa01-5f7fb6dd4093',
          })
        ).rejects.toThrow(
          'An accepted worker Turn or admitted scheduler entry lacks its Context Package trace.'
        );
      } finally {
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
      }
    }
  );
});

/** Compact structured worker request used to prove objective extraction. */
function structuredRequestText(objective: string): string {
  return serializeStructuredWorkerDelegationRequest(
    createStructuredWorkerDelegationRequest({
      acceptanceCriteria: ['The projection returns only a proven objective.'],
      constraints: { maxContextTokens: 4_096, maxWorkerIterations: 1 },
      contextRefs: [
        { kind: 'workspace', id: 'ws_00000000-0000-7000-8000-000000000001' },
        { kind: 'thread', id: 'th_00000000-0000-7000-8000-000000000001' },
      ],
      escalationConditions: [],
      expectedArtifacts: [],
      objective,
      resources: [],
      reviewContext: null,
      reviewPolicy: {
        instructions: 'Review the worker result.',
        required: false,
        reviewers: ['human'],
      },
      verification: [{ description: 'Report the bounded result.', kind: 'manual' }],
    })
  );
}

describe('thread taskInputs projection', () => {
  afterEach(async () => {
    await shutdownControlStoreWorkerClient();
    vi.mocked(createWorkerContextPackageAuthorityReader).mockRestore();
    vi.mocked(createWorkerContextPackageAuthorityStepReader).mockRestore();
    vi.mocked(readWorkerContextPackageTrace).mockRestore();
    vi.mocked(readPortableWorkerContextPackageTraceSteps).mockRestore();
  });

  it.each(['An ordinary human instruction.', '{"tone":"Concise"}'])(
    'leaves an ineligible request verbatim without Context Package verification: %s',
    async (text) => {
      // Task Mode's readable initiating request owner permits only proven structured requests.
      // A negative eligibility check must not spend the full verifier on an impossible summary.
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-task-inputs-ineligible-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      applyScopedMigrations(workspaceDb);
      try {
        const thread = await store.createThread(workspaceId, 'Ordinary initiating request');
        const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
        const turn = await store.createTurn(workspaceId, thread.id, text, actor);
        const item = await store.createItem({
          id: 'it_00000000-0000-7420-8000-000000000001',
          owner: { kind: 'workspace', workspaceId },
          threadId: thread.id,
          turnId: turn.id,
          type: 'user-message',
          status: 'completed',
          actor,
          text,
          createdAt: turn.startedAt!,
          completedAt: turn.startedAt,
        });
        vi.mocked(readWorkerContextPackageTrace).mockClear();
        vi.mocked(readPortableWorkerContextPackageTraceSteps).mockClear();
        expect(
          await projectThreadTaskInputs({ coreDb, store, threadId: thread.id, workspaceDb })
        ).toEqual([]);
        expect(store.listThreadItems(workspaceId, thread.id)).toContainEqual(item);
        expect(readPortableWorkerContextPackageTraceSteps).not.toHaveBeenCalled();
      } finally {
        closeWorkspaceProductReadHandles();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
        await shutdownControlStoreWorkerClient();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('maps the objective from a verified trace through the exact request Item', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-task-inputs-valid-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    applyScopedMigrations(workspaceDb);
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Proven initiating request'
    );
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Run proven worker request.',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const requestText = structuredRequestText('Implement the bounded dashboard projection.');
    const otherText = structuredRequestText('Ignore this unproven matching JSON.');
    const item = await store.createItem({
      id: 'it_00000000-0000-7b9d-9e1a-2632c3b76ed5',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-message',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      text: requestText,
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt,
    });
    await store.createItem({
      id: 'it_00000000-0000-7275-b9e3-6a2e51407254',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-message',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      text: otherText,
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt,
    });
    const input = {
      coreDb,
      store,
      threadId: thread.id,
      workspaceDb,
    };
    const authorities = createWorkerContextPackageAuthorityReader(input);

    try {
      vi.mocked(createWorkerContextPackageAuthorityStepReader).mockReturnValue(
        authorities as never
      );
      const verified = (digest: string) =>
        function* verifiedTrace() {
          yield;
          return {
            trace: {
              workerRequestItemId: item.id,
              workerRequestDigest: digest,
            } as WorkerContextPackageTrace,
            verification: 'strict' as const,
          };
        };
      vi.mocked(readPortableWorkerContextPackageTraceSteps).mockImplementation(
        verified(`sha256:${createHash('sha256').update(requestText).digest('hex')}`)
      );

      expect(await projectThreadTaskInputs(input)).toEqual([
        { itemId: item.id, objective: 'Implement the bounded dashboard projection.' },
      ]);
      expect(createWorkerContextPackageAuthorityStepReader).toHaveBeenCalledWith({
        ...input,
        // Declared trace scope plus the Native backend handoff reader; nothing else.
        readNativeBackendHandoff: expect.any(Function),
        turnId: turn.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        workspaceRoot: resolveDataRootPath(
          dataRoot,
          'workspaces',
          'ws_00000000-0000-7000-8000-000000000001'
        ),
      });
      expect(readPortableWorkerContextPackageTraceSteps).toHaveBeenCalledWith({
        // The declared owner inputs, the step authorities and the trace scope; nothing else.
        ...input,
        authorities,
        threadId: thread.id,
        turnId: turn.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        workspaceRoot: resolveDataRootPath(
          dataRoot,
          'workspaces',
          'ws_00000000-0000-7000-8000-000000000001'
        ),
      });
      vi.mocked(readPortableWorkerContextPackageTraceSteps).mockImplementation(
        verified(`sha256:${createHash('sha256').update(otherText).digest('hex')}`)
      );
      expect(await projectThreadTaskInputs(input)).toEqual([]);
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('omits a summary when the shared verifier throws missing or corrupt proof', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-task-inputs-corrupt-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    applyScopedMigrations(workspaceDb);
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Corrupt initiating request'
    );
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Run unproven worker request.',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    await store.createItem({
      id: 'it_00000000-0000-75e6-8332-7e496922d8d5',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-message',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      text: structuredRequestText('Do not treat matching JSON as proof.'),
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt,
    });
    const input = {
      coreDb,
      store,
      threadId: thread.id,
      workspaceDb,
    };
    const authorities = createWorkerContextPackageAuthorityReader(input);

    try {
      vi.mocked(createWorkerContextPackageAuthorityStepReader).mockReturnValue(
        authorities as never
      );
      vi.mocked(readPortableWorkerContextPackageTraceSteps).mockImplementation(() => {
        throw new Error('Worker Context Package trace is unavailable.');
      });

      expect(await projectThreadTaskInputs(input)).toEqual([]);
      expect(createWorkerContextPackageAuthorityStepReader).toHaveBeenCalledWith({
        ...input,
        // Declared trace scope plus the Native backend handoff reader; nothing else.
        readNativeBackendHandoff: expect.any(Function),
        turnId: turn.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        workspaceRoot: resolveDataRootPath(
          dataRoot,
          'workspaces',
          'ws_00000000-0000-7000-8000-000000000001'
        ),
      });
      expect(readPortableWorkerContextPackageTraceSteps).toHaveBeenCalledWith({
        // The declared owner inputs, the step authorities and the trace scope; nothing else.
        ...input,
        authorities,
        threadId: thread.id,
        turnId: turn.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        workspaceRoot: resolveDataRootPath(
          dataRoot,
          'workspaces',
          'ws_00000000-0000-7000-8000-000000000001'
        ),
      });
      expect(store.listThreadItems('ws_00000000-0000-7000-8000-000000000001', thread.id)).toEqual([
        expect.objectContaining({
          id: 'it_00000000-0000-75e6-8332-7e496922d8d5',
          text: expect.stringContaining('Do not treat matching JSON as proof.'),
        }),
      ]);
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });
});

it.each(['authority', 'thread-projection'] as const)(
  'keeps the ordinary S39 admission cut when a real WAL owner requeues the selected attempt (%s)',
  async (route) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 's39-admission-snapshot-'));
    const coreDb = openCoreDb(dataRoot);
    let workspaceDb: ReturnType<typeof openWorkspaceDb> | undefined;
    let writer: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      if (writer?.sqlite.open) writer.sqlite.close();
      if (workspaceDb?.sqlite.open) workspaceDb.sqlite.close();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    applyMigrations(coreDb);
    const userId = ensureLocalUser(coreDb);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const store = createTestStore({ dataRoot });
    await seedDemoWorkspace(store);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const selectedThread = await store.createThread(
      workspaceId,
      'Original S39 admission inventory'
    );
    workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
    let selected: ReturnType<typeof requireSchedulerAdmissionEntry> | undefined;
    let attemptId = '';
    for (let index = 0; index < 129; index += 1) {
      const entry = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: userId },
        queueEntryId:
          index === 128 ? 'queue_s39_z' : `queue_s39_f${String(index).padStart(3, '0')}`,
        workspaceId,
        threadId: index === 128 ? selectedThread.id : testEntityId('th', `s39-snapshot-${index}`),
        turnId: testEntityId('tu', `s39-snapshot-${index}`),
        inputRef: schedulerFixtureInput(
          workspaceId,
          testEntityId('tu', `s39-snapshot-${index}`),
          'Inspect original admission selection.'
        ),
        requestedAgentId: 'agent_worker',
        now: () => '2026-07-05T00:00:00.000Z',
      });
      const attempt = createSchedulerExecutionAttempt(coreDb, {
        entry,
        preparationInput: { admission: entry },
      });
      if (index === 128) {
        selected = requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId);
        attemptId = attempt.attemptId;
      }
    }
    const expected = selected!;
    expect(expected.status).toBe('admitted');
    const actualOwner = await vi.importActual<typeof import('./worker-context-authorities.js')>(
      './worker-context-authorities.js'
    );
    const reader = actualOwner.createWorkerContextPackageAuthorityReader({
      coreDb,
      store,
      workspaceDb,
    });
    writer = openCoreDb(dataRoot);
    const writeDb = writer;
    const prepare = coreDb.sqlite.prepare.bind(coreDb.sqlite);
    let crossed = false;
    // This is one owner callback, not complete S39 verification or an execution grant.
    const observation = vi.spyOn(coreDb.sqlite, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (
        sql.includes('FROM scheduler_admission_entries') &&
        sql.includes('ORDER BY enqueued_at ASC')
      ) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, 'all').mockImplementation((...parameters) => {
          const rows = all(...parameters);
          if (!crossed) {
            crossed = true;
            closeSchedulerExecutionAttemptWithoutEffects(writeDb, {
              attemptId,
              noOutstandingEffects: true,
              cause: 'fixture-no-effects',
              requeue: true,
            });
          }
          return rows;
        });
      }
      return statement;
    });
    try {
      expect(coreDb.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(writeDb.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      const observed =
        route === 'authority'
          ? reader.readAdmission(workspaceId, expected.threadId, expected.turnId)
          : undefined;
      let projectionFailure: unknown;
      if (route === 'thread-projection') {
        // The original ordinary root must retain this admitted row and refuse its absent trace.
        try {
          await readVerifiedThreadWorkerContextTraces({
            coreDb,
            store,
            workspaceDb: workspaceDb!,
            threadId: expected.threadId,
          });
        } catch (error) {
          projectionFailure = error;
        }
      }
      expect(crossed).toBe(true);
      expect(requireSchedulerExecutionAttempt(writeDb, attemptId).phase).toBe('closed');
      expect(requireSchedulerAdmissionEntry(writeDb, expected.queueEntryId).status).toBe('queued');
      if (route === 'authority') expect(observed).toEqual(expected);
      else
        expect(projectionFailure).toMatchObject({
          code: 'recovery_required',
          status: 409,
          message:
            'An accepted worker Turn or admitted scheduler entry lacks its Context Package trace.',
        });
    } finally {
      observation.mockRestore();
    }
  }
);
