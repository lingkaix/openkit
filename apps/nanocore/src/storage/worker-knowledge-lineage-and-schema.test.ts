// Contract: docs/core/knowledge.md and docs/core/context-package.md: direct-Task Knowledge
// delivery preserves exact body and bounded excerpts, completed-work proposal lineage refuses
// missing recovery evidence without overwriting human edits, and live schema preview/apply
// preserves completed and live Task history without freezing or leaving open transactions.
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  KnowledgeManagerDraftProposalResponseSchema,
  operationToolName,
  PreviewKnowledgeSchemaResponseSchema,
} from '@openkit/app-api-schemas';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import {
  allocateEntityId,
  canonicalJsonText,
  formatReferenceUri,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { parseWorkerContextPackageTrace } from '../context/worker-context-package.js';
import { readStrictWorkerContextPackageDigest } from '../context/worker-context-projection.js';
import {
  pinKnowledgeManagerExecution,
  runKnowledgeManagerAgent,
} from '../internal-agents/knowledge-manager-agent.js';
import { askKnowledgeAgent } from '../knowledge/knowledge-agent.js';
import { maintainKnowledgeAgent } from '../knowledge/knowledge-agent-maintenance.js';
import type { FsStore } from '../lib/store.js';
import type { LLMGatewayProviderDispatcher } from '../llm/provider-dispatcher.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  prepareAuthorizedWorkspaceNotebookRead,
  prepareWorkspaceNotebookWorkHandoffs,
  readAuthorizedWorkspaceNotebookPages,
} from '../retrieval-knowledge-adapter.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { createExecutionStepJournalReader } from '../runtime/execution-journal.js';
import type { ExecutionJournalRef } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import {
  createWorkerCheckpointContextDiagnostics,
  getWorkerCheckpoint,
  upsertWorkerCheckpoint,
} from '../runtime/worker-checkpoints.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
} from '../runtime/workspace-sync-records.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  createAppWithLocalIdentity as createApp,
  createAppWithWorkspaceAuthority,
} from '../test-support/app.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { knowledgeOperationRequest } from '../test-support/knowledge-operation.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { createWorkerContextExecutorFixture } from '../test-support/worker-context-executor.js';
import {
  DEFAULT_WORKER_WORKSPACE_ID,
  openTestWorkspaceDb,
  turnRuntimeSha256,
} from '../test-support/worker-governance-executor.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { withCanonicalFileWriteAdmission } from './canonical-write-capacity.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { workspaceDbPath } from './fs-layout.js';
import { retrieveWorkspaceKnowledge } from './index-rebuild.js';
import { readRetrievalTrace, retrievalTraceRelativePath } from './retrieval-traces.js';
import { readPublishedTurnRun } from './work-turn-admission-read.js';
import { launchesRoot } from './workspace-file-records.js';

function readOriginalTurnRun(
  dataRoot: string,
  turn: Pick<ReturnType<FsStore['getTurnById']>, 'id' | 'threadId'>
) {
  return readPublishedTurnRun(workspaceDbPath(dataRoot, DEFAULT_WORKER_WORKSPACE_ID), {
    workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    threadId: turn.threadId,
    turnId: turn.id,
  });
}

describe('direct-Task Knowledge delivery and completed-work lineage', { concurrent: false }, () => {
  type DeliveryObservation = {
    readonly trace: ReturnType<typeof parseWorkerContextPackageTrace>;
    readonly retrievalTraceRef: { readonly scopeId: string; readonly objectId: string };
    readonly knowledgeId: string;
    readonly knowledgePageBytes: string;
    readonly knowledgePageDigest: string;
    readonly deliveredBody: string;
    readonly oversizedKnowledgeId: string;
    readonly oversizedKnowledgePageBytes: string;
    readonly oversizedKnowledgePageDigest: string;
    readonly deliveredExcerpt: string;
    readonly notebookOversizedBytes: string;
    readonly knowledgeBaseId: string;
    readonly notebookRevision: string;
  };
  type CompletedKnowledgeTask = {
    fixture: Awaited<ReturnType<typeof createWorkerContextExecutorFixture>>;
    app: ReturnType<typeof createApp>;
    launchSpy: MockInstance<WorkerGovernanceBackend['submit']>;
    native: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>>;
    selectedArtifact: ReturnType<FsStore['createArtifact']>;
    selectedArtifactBytes: string;
    journalRef: ExecutionJournalRef | null;
    deliveryObservation: DeliveryObservation | null;
  };
  let completed: CompletedKnowledgeTask;

  /** Produces one real completed Task and its governed Knowledge through the existing owners. */
  async function prepareCompletedKnowledgeTask(
    retainForCleanup: (value: CompletedKnowledgeTask) => void
  ): Promise<CompletedKnowledgeTask> {
    const selectedArtifactId = allocateEntityId('ar');
    const selectedArtifactBytes = 'Exact selected Artifact history. '.repeat(300);
    let selectedArtifact!: ReturnType<FsStore['createArtifact']>;
    const fixture = await createWorkerContextExecutorFixture('task-knowledge', {
      maxContextTokens: 240_000,
      queuedTurn: true,
      skipInitialKnowledgeSelection: true,
      useConfiguredRuntimeTarget: true,
      selectedArtifact: { id: selectedArtifactId, artifactVersion: 1 },
      prepareThread: async (store) => {
        const recordedAt = new Date().toISOString();
        selectedArtifact = withCanonicalFileWriteAdmission(
          new FileStorageAdmission(store.getDataRoot()!, () => 0n),
          () =>
            store.createArtifact({
              id: selectedArtifactId,
              workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
              threadId: null,
              turnId: null,
              kind: 'file',
              title: 'Schema application selected history',
              status: 'ready',
              summary: null,
              version: 1,
              content: { format: 'text', body: selectedArtifactBytes },
              contentDigest: turnRuntimeSha256(Buffer.from(selectedArtifactBytes, 'utf8')),
              lastMutationRequestId: 'schema598-selected-artifact',
              origin: {
                kind: 'imported',
                sourceKind: 'direct-import',
                sourceId: 'schema598-selected-artifact',
                sourceDigest: turnRuntimeSha256(Buffer.from(selectedArtifactBytes, 'utf8')),
                actor: { kind: 'user', id: LOCAL_USER_ID },
                requestId: 'schema598-selected-artifact',
                recordedAt,
              },
              createdAt: recordedAt,
              updatedAt: recordedAt,
            })
        );
      },
    });
    const app = createApp({
      coreDb: fixture.coreDb,
      dataRoot: fixture.coreDb.dataRoot,
      mode: 'local',
      store: fixture.store,
    });
    const workspaceId = workspaceIdForOwner(fixture.turn.owner);
    const knowledge = {
      id: 'worker-guidance',
      title: 'Zygomorphic worker guidance',
      content: 'Zygomorphic worker guidance belongs in the existing Context Package.',
    };
    const oversizedKnowledge = {
      id: 'oversized-worker-guidance',
      title: 'Oversized zygomorphic worker guidance',
      content: `Zygomorphic worker guidance that exceeds the package budget.\n${'X'.repeat(55_000)}`,
    };
    const authoredAt = new Date().toISOString();
    const seeded = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.notebook.update',
        { workspaceId },
        {
          body: JSON.stringify({
            requestId: randomUUID(),
            baseRevision: fixture.notebook.publishedRevision(),
            changes: [knowledge, oversizedKnowledge].map((entry) => ({
              path: `${entry.id}.md`,
              content: serializeKnowledgePageFixture(
                { ...entry, createdAt: authoredAt, updatedAt: authoredAt },
                { kind: 'workspace', workspaceId }
              ),
            })),
            summary: 'Seed human-authored Knowledge for direct Task delivery.',
          }),
        }
      )
    );
    expect(seeded.status, await seeded.clone().text()).toBe(200);
    const retrievalTraceId = 'krt_0190f4c8-0000-7000-8000-000000000398';
    const retrievalTraceRef = {
      scopeId: `retrieval-trace/turn/${workspaceId}/${fixture.turn.threadId}/${fixture.turn.id}`,
      objectId: retrievalTraceId,
    };
    const retrieval = await retrieveWorkspaceKnowledge({
      access: {
        actor: fixture.turn.triggerActor,
        coreDb: fixture.coreDb,
        outputThreadId: fixture.turn.threadId,
        outputTurnId: fixture.turn.id,
        store: fixture.store,
      },
      caller: 'task-mode',
      dataRoot: fixture.coreDb.dataRoot,
      limit: 5,
      pinnedReferences: [],
      query: 'Zygomorphic worker guidance',
      traceId: retrievalTraceId,
      workspaceId,
    });
    const publishedNotebook = fixture.notebook.readRevision(fixture.notebook.publishedRevision());
    expect(publishedNotebook.metadata.producer).toEqual({ kind: 'user', id: LOCAL_USER_ID });
    const publishedPages = publishedNotebook.files;
    const knowledgePageBytes = publishedPages[`${knowledge.id}.md`]!;
    const knowledgePageDigest = turnRuntimeSha256(Buffer.from(knowledgePageBytes, 'utf8'));
    const oversizedKnowledgePageBytes = publishedPages[`${oversizedKnowledge.id}.md`]!;
    const oversizedKnowledgePageDigest = turnRuntimeSha256(
      Buffer.from(oversizedKnowledgePageBytes, 'utf8')
    );
    const knowledgeBaseId = readDefaultKnowledgeBaseId({
      dataRoot: fixture.coreDb.dataRoot,
      scope: { kind: 'workspace', workspaceId },
    });
    expect(retrieval.selected).toHaveLength(2);
    expect(retrieval.selected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contentDigest: knowledgePageDigest,
          reference: {
            objectId: knowledge.id,
            scopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`,
          },
          sourceReferences: [],
        }),
        expect.objectContaining({
          contentDigest: oversizedKnowledgePageDigest,
          reference: {
            objectId: oversizedKnowledge.id,
            scopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`,
          },
          sourceReferences: [],
        }),
      ])
    );

    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    try {
      const checkpoint = getWorkerCheckpoint(
        workspaceDb,
        workspaceId,
        fixture.turn.threadId,
        fixture.turn.id
      )!;
      await upsertWorkerCheckpoint(workspaceDb, {
        diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
          contextDigest: commandInputHash(fixture.workerRequest),
          contextRefs: [],
          knowledgeSelectionInput: { retrievalTraceRef },
          repositoryResourceId: 'repo_default',
        }),
        goalId: null,
        iteration: checkpoint.iteration,
        requestId: checkpoint.requestId,
        requestInputHash: checkpoint.requestInputHash,
        stage: 'preparing',
        taskId: null,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workspaceId,
      });
    } finally {
      closeTestCoreDb(workspaceDb);
    }

    const setup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    await admitTestNativeEnvironmentForRoot(fixture.coreDb, setup.manifest);
    const native = await createNativeTaskAdmissionFixture(fixture.coreDb, fixture.store, {
      readRuntimeConfig: () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(fixture.coreDb.dataRoot),
          agentManifests: [setup.manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Fixture Provider',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        }),
    });
    const backend = native.runtime.turnExecutor.executionBackend as WorkerGovernanceBackend;
    const launch = backend.submit.bind(backend);
    let deliveryObservation: DeliveryObservation | null = null;
    const launchSpy = vi.spyOn(backend, 'submit').mockImplementation(async (...args) => {
      if (args[0].attemptId !== testEntityId('attempt', `lease_${fixture.turn.id}`))
        return launch(...args);
      const notebookRevision = fixture.notebook.publishedRevision();
      deliveryObservation = {
        trace: parseWorkerContextPackageTrace(
          JSON.parse(readFileSync(fixture.tracePath, 'utf8')),
          readFileSync(join(fixture.packageRoot, 'package.json'))
        ),
        retrievalTraceRef,
        knowledgeId: knowledge.id,
        knowledgePageBytes,
        knowledgePageDigest,
        deliveredBody: readFileSync(
          join(fixture.packageRoot, 'knowledge', 'pages', `${knowledge.id}.md`),
          'utf8'
        ),
        oversizedKnowledgeId: oversizedKnowledge.id,
        oversizedKnowledgePageBytes,
        oversizedKnowledgePageDigest,
        deliveredExcerpt: readFileSync(
          join(fixture.packageRoot, 'knowledge', 'pages', `${oversizedKnowledge.id}.md`),
          'utf8'
        ),
        notebookOversizedBytes:
          fixture.notebook.readRevision(notebookRevision).files[`${oversizedKnowledge.id}.md`]!,
        knowledgeBaseId,
        notebookRevision,
      };
      return launch(...args);
    });
    const task: CompletedKnowledgeTask = {
      fixture,
      app,
      launchSpy,
      native,
      selectedArtifact,
      selectedArtifactBytes,
      journalRef: null,
      deliveryObservation: null,
    };
    retainForCleanup(task);
    const turnUpdates = vi.spyOn(fixture.store, 'updateTurn');
    const execution = native.executor.startTurn(
      fixture.store,
      fixture.turn.id,
      fixture.workerRequest,
      {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: setup,
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      }
    );
    const worker = native.executionFor(fixture.turn.id);
    try {
      await Promise.race([worker.launched.promise, execution]);
    } finally {
      worker.completion.resolve();
      await execution;
    }
    const admissions = turnUpdates.mock.calls.flatMap(([id, , options]) =>
      id === fixture.turn.id ? [...(options?.journalIntents ?? [])] : []
    );
    expect(admissions.length).toBeGreaterThan(0);
    task.journalRef = admissions[0]!.execution.ref;
    expect(
      admissions.every((row) => row.execution.ref.executionId === task.journalRef!.executionId)
    ).toBe(true);
    task.deliveryObservation = deliveryObservation;
    turnUpdates.mockRestore();
    return task;
  }

  beforeAll(async () => {
    await prepareCompletedKnowledgeTask((value) => {
      completed = value;
    });
  }, 60_000);

  afterAll(async () => {
    if (completed) {
      completed.launchSpy.mockRestore();
      await completed.native.restore();
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(completed.fixture.coreDb);
      rmSync(completed.fixture.coreDb.dataRoot, { force: true, recursive: true });
    }
  });

  /** Proves the original exact lineage through public draft, human decision and retrieval. */
  async function proveCompletedWorkLineage(task: CompletedKnowledgeTask) {
    const { fixture, app } = task;
    await openAdmittedTestNanoHost(fixture.coreDb);

    const workspaceId = workspaceIdForOwner(fixture.turn.owner);
    const completedTurn = fixture.store.getTurn(
      workspaceId,
      fixture.turn.threadId,
      fixture.turn.id
    );
    const completedAssistantItems = fixture.store
      .listThreadItems(workspaceId, fixture.turn.threadId)
      .filter(
        (item) =>
          item.turnId === fixture.turn.id &&
          item.type === 'assistant-message' &&
          item.status === 'completed'
      );
    const finalAssistantItem = completedAssistantItems.at(-1)!;
    const earlierAssistantItem = completedAssistantItems[0]!;
    const contextTrace = JSON.parse(readFileSync(fixture.tracePath, 'utf8')) as {
      contextPackageDigest: string;
      goalId: string | null;
      knowledgeSelectionInput: unknown | null;
      taskId: string | null;
    };
    expect(completedTurn.status).toBe('completed');
    expect(contextTrace).toMatchObject({
      goalId: null,
      knowledgeSelectionInput: expect.any(Object),
      taskId: null,
    });
    expect(finalAssistantItem.id).not.toBe(earlierAssistantItem.id);

    const sourceReferences = [
      `context-package:${fixture.turn.id}@${contextTrace.contextPackageDigest}`,
      `item:${finalAssistantItem.id}`,
      `turn:${fixture.turn.id}`,
    ];
    const candidatePageBytes = [
      '---',
      'type: "KnowledgePage"',
      'title: "Direct Task lesson"',
      'schema_version: "openkit-scope-knowledge-schema-v1"',
      'openkit_status: "active"',
      'status: "stable"',
      `scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
      'required_features: [openkit.knowledge-owner-scope.v1, openkit.knowledge-git-notebook.v1]',
      'openkit_entry_id: "direct-task-lesson"',
      `source_refs: ${JSON.stringify(sourceReferences)}`,
      'review_state: "accepted"',
      'sensitivity: "normal"',
      'freshness: "current"',
      'created_at: "2026-07-19T00:00:00.000Z"',
      'updated_at: "2026-07-19T00:00:00.000Z"',
      '---',
      'The retained direct Task supports this reusable lesson.',
      '',
    ].join('\n');
    const draftRequest = {
      requestId: '00000000-0000-4000-8000-000000000639',
      baseRevision: fixture.notebook.publishedRevision(),
      knowledgePageId: 'direct-task-lesson',
      canonicalPageBytes: candidatePageBytes,
      contentDigest: turnRuntimeSha256(Buffer.from(candidatePageBytes, 'utf8')),
      sourceReferences,
      rationale: 'Retain one source-traceable lesson from the completed direct Task.',
      confidence: 0.8,
    };
    const draftResponse = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.proposal.draft',
        { workspaceId: DEFAULT_WORKER_WORKSPACE_ID },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draftRequest),
        }
      )
    );
    expect(draftResponse.status, await draftResponse.clone().text()).toBe(200);
    const drafted = KnowledgeManagerDraftProposalResponseSchema.parse(await draftResponse.json());
    expect(drafted.validation).toEqual({
      conformance: 'scope-schema-valid',
      generatedFromCompletedWorkHistory: true,
    });

    const invalidSourceReferences = sourceReferences.map((reference) =>
      reference === `item:${finalAssistantItem.id}` ? `item:${earlierAssistantItem.id}` : reference
    );
    const invalidCandidatePageBytes = candidatePageBytes.replace(
      JSON.stringify(sourceReferences),
      JSON.stringify(invalidSourceReferences)
    );
    const invalidDraftResponse = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.proposal.draft',
        { workspaceId: DEFAULT_WORKER_WORKSPACE_ID },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            requestId: '00000000-0000-4000-8000-000000000640',
            baseRevision: draftRequest.baseRevision,
            knowledgePageId: 'direct-task-lesson',
            canonicalPageBytes: invalidCandidatePageBytes,
            contentDigest: turnRuntimeSha256(Buffer.from(invalidCandidatePageBytes, 'utf8')),
            sourceReferences: invalidSourceReferences,
            rationale: 'An earlier completed Item must not masquerade as final worker output.',
            confidence: 0.8,
          }),
        }
      )
    );
    expect(invalidDraftResponse.status).toBe(400);
    await expect(invalidDraftResponse.json()).resolves.toMatchObject({ code: 'invalid_request' });
    expect(fixture.store.listKnowledgeProposals(DEFAULT_WORKER_WORKSPACE_ID)).toHaveLength(1);

    const decisionRequestId = '00000000-0000-4000-8000-000000000641';
    const decisionInput = {
      requestId: decisionRequestId,
      decision: 'accepted',
      baseRevision: drafted.proposal.baseRevision,
      candidateRevision: drafted.proposal.candidateRevision,
      proposalDigest: fixture.store.knowledgeProposalDigest(workspaceId, drafted.proposal.id),
    };
    const acceptedDecision = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.proposal.decide',
        {
          workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
          proposalId: drafted.proposal.id,
        },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(decisionInput),
        }
      )
    );
    expect(acceptedDecision.status, await acceptedDecision.clone().text()).toBe(200);
    const retrievalResponse = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.retrieval',
        { workspaceId: DEFAULT_WORKER_WORKSPACE_ID },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: 'Direct Task lesson',
            limit: 5,
            pinnedReferences: [],
          }),
        }
      )
    );
    expect(retrievalResponse.status, await retrievalResponse.clone().text()).toBe(200);
    const acceptedRetrieval = (await retrievalResponse.json()) as {
      selected: Array<{
        reference: { scopeId: string; objectId: string };
        sourceReferences: string[];
      }>;
    };
    expect(acceptedRetrieval.selected).toEqual([
      expect.objectContaining({
        reference: {
          scopeId: `page/workspace/${workspaceId}/${readDefaultKnowledgeBaseId({ dataRoot: fixture.coreDb.dataRoot, scope: { kind: 'workspace', workspaceId } })}`,
          objectId: 'direct-task-lesson',
        },
        sourceReferences,
      }),
    ]);
    return {
      candidatePageBytes,
      sourceReferences,
      draftRequest,
      drafted,
      decisionRequestId,
      decisionInput,
    };
  }

  /** Proves history preservation at the real schema/Context Package seam while a public Task is live. */
  async function* assertLiveSchemaHistory(
    task: CompletedKnowledgeTask,
    sourceReferences: string[],
    candidatePageBytes: string
  ) {
    const { fixture, native, selectedArtifact, selectedArtifactBytes, journalRef } = task;
    const workspaceId = workspaceIdForOwner(fixture.turn.owner);
    const workspaceRoot = join(fixture.coreDb.dataRoot, 'workspaces', workspaceId);
    const db = openTestWorkspaceDb(fixture.coreDb);
    const backend = native.runtime.turnExecutor.executionBackend as WorkerGovernanceBackend;
    const submitCount = task.launchSpy.mock.calls.length;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const collect = backend.collectTranscript.bind(backend);
    const collection = vi
      .spyOn(backend, 'collectTranscript')
      .mockImplementation(async (...args) => {
        reached.resolve();
        await release.promise;
        return collect(...args);
      });
    const turnUpdates = vi.spyOn(fixture.store, 'updateTurn');
    const setup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const executor = native.executor;
    const app = createAppWithWorkspaceAuthority({
      coreDb: fixture.coreDb,
      dataRoot: fixture.coreDb.dataRoot,
      store: fixture.store,
      turnExecutor: executor,
      agentManifests: [setup.manifest],
      openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
    });
    const thread = await fixture.store.createThread(workspaceId, 'Live schema history companion');
    let liveTurnId: string | undefined;
    const freeze = vi.spyOn(getControlStoreWorkerClient(), 'tryFreezeWorkspace');
    try {
      const accepted = await app.request(
        ...operationRequest(
          'task.start',
          { workspaceId, threadId: thread.id },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: randomUUID(),
              input: 'Zygomorphic worker guidance',
            }),
          }
        )
      );
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const acceptedBody = (await accepted.json()) as { turn: { id: string } };
      liveTurnId = acceptedBody.turn.id;
      const worker = native.executionFor(liveTurnId);
      await worker.launched.promise;
      worker.completion.resolve();
      await Promise.race([
        reached.promise,
        worker.execution,
        delay(10_000).then(() => {
          throw new Error(
            'Live Task did not reach external collection after Context Package delivery.'
          );
        }),
      ]);
      expect(task.launchSpy.mock.calls.length - submitCount).toBe(1);
      const liveTurn = fixture.store.getTurnById(liveTurnId);
      expect(['pending', 'running', 'cancel-requested']).toContain(liveTurn.status);
      const liveAdmissions = turnUpdates.mock.calls.flatMap(([id, , options]) =>
        id === liveTurnId ? [...(options?.journalIntents ?? [])] : []
      );
      expect(liveAdmissions.length).toBeGreaterThan(0);
      const liveJournalRef = liveAdmissions[0]!.execution.ref;
      expect(journalRef).not.toBeNull();

      const history = async (turnId: string, ref: ExecutionJournalRef) => {
        const turn = fixture.store.getTurnById(turnId);
        const root = join(workspaceRoot, 'threads', turn.threadId, 'turns', turn.id);
        const traceBytes = readFileSync(join(root, 'context-package.json'));
        const packageBytes = readFileSync(join(root, 'context-package', 'package.json'));
        const trace = parseWorkerContextPackageTrace(
          JSON.parse(traceBytes.toString('utf8')),
          packageBytes
        );
        const digest = await readStrictWorkerContextPackageDigest({
          coreDb: fixture.coreDb,
          store: fixture.store,
          workspaceDb: db,
          threadId: turn.threadId,
          turnId,
        });
        expect(digest).toBe(trace.contextPackageDigest);
        expect(trace.launchId).toBe(fixture.store.getTurnLineage(turn)?.launchId);
        const run = readOriginalTurnRun(fixture.coreDb.dataRoot, turn);
        expect(run?.launch).toMatchObject({
          launchId: trace.launchId,
          packageSnapshotId: trace.packageSnapshotId,
        });
        const aep = requireAgentEnvironmentPackageSnapshot(
          db,
          workspaceId,
          trace.packageSnapshotId
        );
        expect(aep.snapshot.scope).toMatchObject({
          workspaceId,
          threadId: turn.threadId,
          turnId,
          launchId: trace.launchId,
        });
        const leases = attempts.listSchedulerExecutionAttemptsForTurn(fixture.coreDb, {
          workspaceId,
          threadId: turn.threadId,
          turnId,
        });
        expect(leases).toHaveLength(1);
        expect(leases[0]).toMatchObject({
          launchId: trace.launchId,
          inputRef: trace.packageSnapshotId,
        });
        const backendSession = await readAdmittedBackendSession(
          fixture.coreDb,
          leases[0]!.attemptId
        );
        expect(backendSession).toMatchObject({
          workspaceId,
          threadId: turn.threadId,
          turnId,
          launchId: trace.launchId,
          packageSnapshotId: trace.packageSnapshotId,
          workspaceHandoffState: 'complete',
        });
        const journal = createExecutionStepJournalReader(db, ref.owner);
        const execution = await journal.readExecution(ref);
        expect(execution.workId).toBe(turnId);
        expect(execution.definitionVersion).toBe('workspace-worker-turn/v1');
        const ended = await journal.readEndedSteps(ref);
        expect(ended.length).toBeGreaterThan(0);
        const openInvocations = await Promise.all(
          execution.openSteps.map(async (step) => {
            const { remainingMs: _remainingMs, ...stored } = await journal.readInvocation(step);
            return stored;
          })
        );
        const linkedInspections = await Promise.all(
          [...execution.openSteps, ...ended.map((step) => step.ref)].map((step) =>
            journal.readLinkedInspections(step)
          )
        );
        const retrieval = trace.knowledgeSelectionInput!.retrievalTraceRef;
        expect(readRetrievalTrace(workspaceRoot, retrieval)).not.toBeNull();
        return {
          trace,
          traceBytes,
          packageBytes,
          turn,
          run,
          aep,
          aepBytes: readFileSync(
            join(
              launchesRoot(db),
              trace.launchId,
              'aep-snapshots',
              `${trace.packageSnapshotId}.json`
            )
          ),
          leases,
          backendSession,
          execution,
          ended,
          openInvocations,
          linkedInspections,
          selectedArtifact: fixture.store.getArtifactVersion(
            workspaceId,
            selectedArtifact.id,
            selectedArtifact.version
          ).artifact,
          inputs: listWorkspaceInputSnapshots(db, workspaceId),
          materializations: listWorkspaceMaterializationRecords(db, workspaceId),
          handles: listBackendWorkspaceHandles(db, workspaceId),
          retrievalBytes: readFileSync(join(workspaceRoot, retrievalTraceRelativePath(retrieval))),
          files: trace.fileInventory.map((entry) => ({
            path: entry.path,
            bytes: readFileSync(join(root, 'context-package', entry.path)),
          })),
        };
      };
      const before = await history(fixture.turn.id, journalRef!);
      const liveBefore = await history(liveTurnId, liveJournalRef);
      expect(before.execution.phase).toBe('closed');
      expect(['open', 'closing']).toContain(liveBefore.leases[0]!.phase);
      expect(liveBefore.openInvocations.some((step) => step.control.kind === 'collect')).toBe(true);
      expect(
        liveBefore.openInvocations.every(
          (step) =>
            step.control.workId === liveTurnId &&
            step.control.attemptId === liveBefore.leases[0]!.attemptId
        )
      ).toBe(true);
      expect(before.trace.sourceFiles).toContainEqual(
        expect.objectContaining({
          source: expect.objectContaining({
            kind: 'artifact',
            artifactVersion: selectedArtifact.version,
            reference: expect.objectContaining({ objectId: selectedArtifact.id }),
          }),
          originalDigest: selectedArtifact.contentDigest,
          byteLength: Buffer.byteLength(selectedArtifactBytes),
        })
      );
      expect(
        fixture.store.getArtifactVersion(workspaceId, selectedArtifact.id, selectedArtifact.version)
          .artifact
      ).toEqual(selectedArtifact);
      expect(sourceReferences).toEqual([
        `context-package:${fixture.turn.id}@${before.trace.contextPackageDigest}`,
        `item:${
          fixture.store
            .listThreadItems(workspaceId, fixture.turn.threadId)
            .filter(
              (item) =>
                item.turnId === fixture.turn.id &&
                item.type === 'assistant-message' &&
                item.status === 'completed'
            )
            .at(-1)!.id
        }`,
        `turn:${fixture.turn.id}`,
      ]);
      const selected = readTestWorkspaceNotebookSelection(fixture.coreDb.dataRoot, workspaceId);
      const notebookBytes = selected.notebook.readContent(selected.head.notebookCommit);
      expect(notebookBytes['direct-task-lesson.md']).toBe(candidatePageBytes);
      const originalSchema = selected.scopeSchemaText;
      const candidate = `${originalSchema.trimEnd()}
# Compatible schema with live Worker and immutable history.
`;
      const preview = await app.request(
        ...operationRequest(
          'knowledge.schema.preview',
          { workspaceId },
          {
            body: JSON.stringify({
              requestId: randomUUID(),
              baseRevision: selected.head.notebookCommit,
              schemaText: candidate,
            }),
          }
        )
      );
      expect(preview.status, await preview.clone().text()).toBe(200);
      const reviewed = PreviewKnowledgeSchemaResponseSchema.parse(await preview.json());
      expect(reviewed.inventoryComplete).toBe(true);
      expect(
        reviewed.records.every((row) => row.status === 'valid' && row.diagnostics.length === 0)
      ).toBe(true);
      expect(reviewed.dependencyInventory.map((row) => row.family).sort()).toEqual([
        'indexes',
        'maintenance',
        'proposals',
        'trace-references',
      ]);
      expect(
        reviewed.dependencyInventory.every(
          (row) =>
            row.complete &&
            row.inventoryDigest &&
            row.diagnostics.length === 0 &&
            row.records.every(
              (record) => record.status === 'valid' && record.diagnostics.length === 0
            )
        )
      ).toBe(true);
      const traces = reviewed.dependencyInventory.find((row) => row.family === 'trace-references')!;
      expect(traces.records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: `context-package:${fixture.turn.id}`, status: 'valid' }),
          expect.objectContaining({ id: `context-package:${liveTurnId}`, status: 'valid' }),
        ])
      );
      // Keep the same live Task and captured history across this boundary, never a SQL read cut.
      expect(db.sqlite.inTransaction).toBe(false);
      yield;
      const requestId = randomUUID();
      const applyInput = {
        requestId,
        baseRevision: reviewed.notebookRevision,
        schemaText: candidate,
        reviewedReport: reviewed,
      };
      const apply = () =>
        app.request(
          ...knowledgeOperationRequest(
            'knowledge.schema.apply',
            { workspaceId },
            { body: JSON.stringify(applyInput) }
          )
        );
      const applied = await apply();
      expect(applied.status, await applied.clone().text()).toBe(200);
      const result = (await applied.json()) as { reportDigest: string };
      expect(freeze).not.toHaveBeenCalled();
      expect(
        getControlStoreWorkerClient().isWorkspaceMutationClosed(
          fixture.coreDb.dataRoot,
          workspaceId
        )
      ).toBe(false);
      expect(await history(fixture.turn.id, journalRef!)).toEqual(before);
      expect(await history(liveTurnId, liveJournalRef)).toEqual(liveBefore);
      const after = readTestWorkspaceNotebookSelection(fixture.coreDb.dataRoot, workspaceId);
      expect(after.head.notebookCommit).toBe(selected.head.notebookCommit);
      expect(after.scopeSchemaText).toBe(candidate);
      expect(after.notebook.readContent(after.head.notebookCommit)).toEqual(notebookBytes);
      const reportBytes = canonicalJsonText(
        writeRetainedV1({
          requiredFeatures: [],
          reviewedReport: reviewed,
          actualReport: reviewed,
        })
      );
      expect(result).toEqual({
        workspaceId,
        notebookRevision: reviewed.notebookRevision,
        baseSchemaDigest: reviewed.baseSchemaDigest,
        candidateSchemaDigest: reviewed.candidateSchemaDigest,
        reportDigest: turnRuntimeSha256(Buffer.from(reportBytes, 'utf8')),
      });
      const schemaHistory = join(workspaceRoot, 'knowledge', 'schema', 'history');
      expect(
        readFileSync(join(schemaHistory, `${reviewed.baseSchemaDigest.slice(7)}.yaml`), 'utf8')
      ).toBe(originalSchema);
      expect(
        readFileSync(join(schemaHistory, `${reviewed.candidateSchemaDigest.slice(7)}.yaml`), 'utf8')
      ).toBe(candidate);
      expect(
        readFileSync(join(schemaHistory, `${result.reportDigest.slice(7)}.json`), 'utf8')
      ).toBe(reportBytes);
      const receipt = fixture.store.getCommandRequest(
        'knowledge.schema.apply',
        requestId,
        { workspaceId, actorId: LOCAL_USER_ID },
        db
      );
      expect(receipt?.response).toEqual({
        kind: 'knowledge_schema_report',
        id: result.reportDigest,
      });
      const audits = listWorkspaceAuditEvents(db, workspaceId).filter(
        (row) => row.requestId === requestId
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        outcome: 'succeeded',
        resource: `knowledge-schema-report:${result.reportDigest}`,
      });
      const replay = await apply();
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(await replay.json()).toEqual(result);
      expect(
        fixture.store.getCommandRequest(
          'knowledge.schema.apply',
          requestId,
          { workspaceId, actorId: LOCAL_USER_ID },
          db
        )
      ).toEqual(receipt);
      expect(
        listWorkspaceAuditEvents(db, workspaceId).filter((row) => row.requestId === requestId)
      ).toEqual(audits);
      expect(await history(fixture.turn.id, journalRef!)).toEqual(before);
      expect(await history(liveTurnId, liveJournalRef)).toEqual(liveBefore);
    } finally {
      release.resolve();
      try {
        if (liveTurnId) {
          await vi.waitFor(
            () => {
              expect(fixture.store.getTurnById(liveTurnId!).status).toBe('completed');
            },
            { timeout: 10_000 }
          );
        }
      } finally {
        collection.mockRestore();
        turnUpdates.mockRestore();
        freeze.mockRestore();
        closeTestCoreDb(db);
      }
    }
  }

  it('delivers selected Knowledge body and bounded excerpt through the Context Package', () => {
    const { launchSpy, deliveryObservation } = completed;
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(deliveryObservation).not.toBeNull();
    const obs = deliveryObservation!;
    expect(obs.trace).toMatchObject({
      goalId: null,
      knowledgeExclusions: [],
      knowledgeSelectionInput: { retrievalTraceRef: obs.retrievalTraceRef },
      knowledgeSelections: expect.arrayContaining([
        expect.objectContaining({
          contentDigest: obs.knowledgePageDigest,
          knowledgePageId: obs.knowledgeId,
          knowledgeBaseId: obs.knowledgeBaseId,
          notebookRevision: obs.notebookRevision,
          packagePath: `knowledge/pages/${obs.knowledgeId}.md`,
          sourceRefs: [],
          projection: expect.objectContaining({ kind: 'body', truncated: false }),
        }),
        expect.objectContaining({
          contentDigest: obs.oversizedKnowledgePageDigest,
          knowledgePageId: obs.oversizedKnowledgeId,
          knowledgeBaseId: obs.knowledgeBaseId,
          notebookRevision: obs.notebookRevision,
          projection: expect.objectContaining({
            kind: 'excerpt',
            representationDigest: obs.oversizedKnowledgePageDigest,
            sourceRevision: obs.notebookRevision,
            truncated: true,
            availability: 'incomplete',
          }),
        }),
      ]),
      taskId: null,
    });
    expect(obs.deliveredBody).toBe(obs.knowledgePageBytes);
    expect(Buffer.byteLength(obs.deliveredExcerpt)).toBeLessThanOrEqual(2048);
    expect(obs.oversizedKnowledgePageBytes.startsWith(obs.deliveredExcerpt)).toBe(true);
    expect(obs.deliveredExcerpt).not.toBe(obs.oversizedKnowledgePageBytes);
    expect(obs.notebookOversizedBytes).toBe(obs.oversizedKnowledgePageBytes);
  }, 60_000);

  it('proves exact completed-work proposal lineage and refuses unavailable recovery evidence', async () => {
    const { fixture, app } = completed;
    const { candidatePageBytes, draftRequest, drafted, decisionRequestId, decisionInput } =
      await proveCompletedWorkLineage(completed);

    const changedPageBytes = `${candidatePageBytes.replace('review_state: "accepted"', 'review_state: "user-authored"')}Intervening edit.\n`;
    const editedResponse = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.notebook.update',
        { workspaceId: workspaceIdForOwner(fixture.turn.owner) },
        {
          body: JSON.stringify({
            requestId: '00000000-0000-4000-8000-000000000642',
            baseRevision: fixture.notebook.publishedRevision(),
            changes: [{ path: 'direct-task-lesson.md', content: changedPageBytes }],
            summary: 'Intervening human edit',
          }),
        }
      )
    );
    expect(editedResponse.status, await editedResponse.clone().text()).toBe(200);

    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    try {
      workspaceDb.sqlite
        .prepare(
          `DELETE FROM idempotency_requests
           WHERE command_name = 'knowledge.proposal.draft' AND request_id = ?`
        )
        .run(draftRequest.requestId);
      workspaceDb.sqlite
        .prepare(
          `DELETE FROM idempotency_requests
           WHERE command_name = 'knowledge.proposal.decide' AND request_id = ?`
        )
        .run(decisionRequestId);
      workspaceDb.sqlite
        .prepare('DELETE FROM audit_events WHERE request_id = ?')
        .run(decisionRequestId);
    } finally {
      closeTestCoreDb(workspaceDb);
    }
    rmSync(fixture.tracePath);
    const interruptedReplay = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.proposal.draft',
        { workspaceId: DEFAULT_WORKER_WORKSPACE_ID },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draftRequest),
        }
      )
    );
    expect(interruptedReplay.status).toBe(409);
    await expect(interruptedReplay.json()).resolves.toMatchObject({
      code: 'recovery_required',
    });
    expect(fixture.store.listKnowledgeProposals(DEFAULT_WORKER_WORKSPACE_ID)).toHaveLength(1);

    const conflictingResume = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.proposal.decide',
        {
          workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
          proposalId: drafted.proposal.id,
        },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(decisionInput),
        }
      )
    );
    expect(conflictingResume.status, await conflictingResume.clone().text()).toBe(409);
    await expect(conflictingResume.json()).resolves.toMatchObject({
      code: 'recovery_required',
    });
    expect(
      fixture.notebook.readRevision(fixture.notebook.publishedRevision()).files[
        'direct-task-lesson.md'
      ]
    ).toBe(changedPageBytes);
  }, 60_000);

  describe('live schema application with independent completed-work history', {
    concurrent: false,
  }, () => {
    let companion: CompletedKnowledgeTask | undefined;
    let lineage: Awaited<ReturnType<typeof proveCompletedWorkLineage>>;
    let history: ReturnType<typeof assertLiveSchemaHistory> | undefined;
    let previewed = false;

    beforeAll(async () => {
      const prepared = await prepareCompletedKnowledgeTask((value) => {
        companion = value;
      });
      lineage = await proveCompletedWorkLineage(prepared);
      history = assertLiveSchemaHistory(
        companion!,
        lineage.sourceReferences,
        lineage.candidatePageBytes
      );
      expect((await history.next()).done).toBe(false);
      previewed = true;
    }, 185_000);

    afterAll(async () => {
      try {
        await history?.return(undefined);
      } finally {
        if (companion) {
          companion.launchSpy.mockRestore();
          await companion.native.restore();
          await shutdownControlStoreWorkerClient();
          await closeRetrievalServices();
          closeTestCoreDb(companion.fixture.coreDb);
          rmSync(companion.fixture.coreDb.dataRoot, { force: true, recursive: true });
        }
      }
    });

    it('previews complete schema dependencies with exact completed and live Task history and preserves it across schema application and replay', async () => {
      expect(previewed, 'the real live-Task preview must complete before application').toBe(true);
      expect((await history!.next()).done).toBe(true);
    }, 60_000);
  });

  it('applies a schema with a retained retrieval trace selecting a completed-work page', async () => {
    let owned: CompletedKnowledgeTask | undefined;
    try {
      const task = await prepareCompletedKnowledgeTask((value) => {
        owned = value;
      });
      const { fixture, app } = task;
      const { sourceReferences } = await proveCompletedWorkLineage(task);
      const { dataRoot } = fixture.coreDb;
      const workspaceId = workspaceIdForOwner(fixture.turn.owner);
      const selected = readTestWorkspaceNotebookSelection(dataRoot, workspaceId);
      const notebookRevision = selected.head.notebookCommit;
      const retrieval = await retrieveWorkspaceKnowledge({
        access: {
          actor: fixture.turn.triggerActor,
          requestActor: { kind: 'local', userId: LOCAL_USER_ID },
          coreDb: fixture.coreDb,
          outputThreadId: fixture.turn.threadId,
          store: fixture.store,
        },
        caller: 'app-api',
        dataRoot,
        workspaceId,
        query: 'Direct Task lesson',
        limit: 1,
        pinnedReferences: [],
        traceId: allocateEntityId('krt'),
      });
      const reference = retrieval.retrievalTraceRef;
      if (!reference) throw new Error('Expected the original Thread retrieval trace.');
      const trace = readRetrievalTrace(join(dataRoot, 'workspaces', workspaceId), reference);
      expect(trace).toMatchObject({
        notebookRevision,
        selected: [
          {
            reference: { objectId: 'direct-task-lesson' },
            revision: notebookRevision,
            contentDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
            sourceReferences,
          },
        ],
      });

      const schemaText = `${selected.scopeSchemaText.trimEnd()}\n# Retained completed-work trace.\n`;
      const preview = await app.request(
        ...operationRequest(
          'knowledge.schema.preview',
          { workspaceId },
          {
            body: JSON.stringify({
              requestId: randomUUID(),
              baseRevision: notebookRevision,
              schemaText,
            }),
          }
        )
      );
      expect(preview.status, await preview.clone().text()).toBe(200);
      const reviewedReport = PreviewKnowledgeSchemaResponseSchema.parse(await preview.json());
      expect(reviewedReport.inventoryComplete).toBe(true);
      expect(
        reviewedReport.dependencyInventory.find((row) => row.family === 'trace-references')?.records
      ).toContainEqual({ id: formatReferenceUri(reference), status: 'valid', diagnostics: [] });

      const applied = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.schema.apply',
          { workspaceId },
          {
            body: JSON.stringify({
              requestId: randomUUID(),
              baseRevision: notebookRevision,
              schemaText,
              reviewedReport,
            }),
          }
        )
      );
      expect(applied.status, await applied.clone().text()).toBe(200);
      expect(readTestWorkspaceNotebookSelection(dataRoot, workspaceId).scopeSchemaText).toBe(
        schemaText
      );
    } finally {
      if (owned) {
        owned.launchSpy.mockRestore();
        await owned.native.restore();
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(owned.fixture.coreDb);
        rmSync(owned.fixture.coreDb.dataRoot, { force: true, recursive: true });
      }
    }
  }, 185_000);

  describe('Knowledge Manager maintenance and ask with completed-work page', () => {
    let owned: CompletedKnowledgeTask | undefined;
    let workspaceId = '';
    let workspaceScope = '';
    let countBeforeLesson = 0;

    beforeAll(async () => {
      const task = await prepareCompletedKnowledgeTask((value) => {
        owned = value;
      });
      workspaceId = workspaceIdForOwner(task.fixture.turn.owner);
      const beforeRead = await task.app.request(
        ...operationRequest('workspace.read', { workspaceId })
      );
      expect(beforeRead.status, await beforeRead.clone().text()).toBe(200);
      countBeforeLesson = ((await beforeRead.json()) as { counts: { knowledgeEntryCount: number } })
        .counts.knowledgeEntryCount;
      await proveCompletedWorkLineage(task);
      const knowledgeBaseId = readDefaultKnowledgeBaseId({
        dataRoot: task.fixture.coreDb.dataRoot,
        scope: { kind: 'workspace', workspaceId },
      });
      workspaceScope = `page/workspace/${workspaceId}/${knowledgeBaseId}`;
    }, 120_000);

    afterAll(async () => {
      if (owned) {
        owned.launchSpy.mockRestore();
        await owned.native.restore();
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(owned.fixture.coreDb);
        rmSync(owned.fixture.coreDb.dataRoot, { force: true, recursive: true });
      }
    });

    const createKmRuntime = (
      dataRoot: string,
      store: FsStore,
      createResponses: LLMGatewayProviderDispatcher['createResponses']
    ) => {
      const metadata = { tool_call: true, limit: { context: 64_000, output: 2_000 } };
      const providerRegistry = new ProviderRegistry([
        {
          id: 'fixture',
          displayName: 'Fake transport',
          kind: 'custom',
          baseUrl: 'https://provider.invalid/v1',
          models: ['knowledge-model'],
          modelMetadata: { 'knowledge-model': metadata },
        },
      ]);
      const snapshot = createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        providerRegistry,
        gatewayConfig: {
          schemaVersion: 1,
          enabled: true,
          requiredFeatures: [],
          defaultLogicalModelId: 'knowledge',
          logicalModels: [
            {
              id: 'knowledge',
              displayName: 'knowledge',
              contextManagement: [{ type: 'compaction', compactThreshold: 32_000 }],
              routes: [
                {
                  id: 'route',
                  providerProfileId: 'fixture',
                  providerModel: 'knowledge-model',
                },
              ],
            },
          ],
        },
        internalRoleProfiles: {
          schemaVersion: 1,
          profiles: [
            {
              id: 'workspace-knowledge',
              roleId: 'knowledge-manager',
              preferredLogicalModelId: 'knowledge',
              compatibleLogicalModelIds: [],
              requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
              limits: { maxModelTurns: 8, maxToolCalls: 24, deadlineMs: 120_000 },
            },
          ],
        },
        workspaceConfigs: [
          {
            workspaceId,
            path: join(dataRoot, 'workspace.yaml'),
            config: WorkspaceConfigSchema.parse({
              schemaVersion: 1,
              workspace: {
                name: store.getWorkspace(workspaceId).name,
                internalRoles: [{ roleId: 'knowledge-manager', profileId: 'workspace-knowledge' }],
                knowledgeMaintenance: { enabled: true, reviewRequiredPageIds: [] },
              },
            }),
          },
        ],
      });
      return {
        snapshot,
        runtimeConfigManager: createRuntimeConfigManager({ dataRoot, initialSnapshot: snapshot }),
        kmDeps: {
          store,
          runtimeConfig: () => snapshot,
          dispatcher: { createResponses },
          resolveGatewayProvider: (_id: string, model: string) => ({
            id: 'fixture',
            displayName: 'Fake transport',
            adapterId: 'fixture',
            models: [model],
            baseUrl: null,
            apiKey: '',
            requiresApiKey: false,
            gatewayCapabilities: {
              responses: 'native' as const,
              chatCompletions: 'native' as const,
            },
            modelMetadata: { [model]: metadata },
          }),
          openWorkspace: (id: string) => openTestWorkspaceDb(owned!.fixture.coreDb, id),
        },
      };
    };

    const toolCallResponse = (
      name: string,
      args: Record<string, unknown>,
      callId = `call-${name}-${randomUUID()}`
    ) => ({
      id: randomUUID(),
      object: 'response' as const,
      output: [
        {
          type: 'function_call' as const,
          call_id: callId,
          name: operationToolName(name),
          arguments: JSON.stringify(args),
        },
      ],
    });

    it('admits first knowledge.maintain dispatch with a valid completed-work page and preserves admission after a same-revision human edit', async () => {
      const { fixture, app } = owned!;
      await openAdmittedTestNanoHost(fixture.coreDb);
      const dataRoot = fixture.coreDb.dataRoot;

      const workspaceRead = await app.request(
        ...operationRequest('workspace.read', { workspaceId })
      );
      expect(workspaceRead.status, await workspaceRead.clone().text()).toBe(200);
      const workspaceBody = (await workspaceRead.json()) as {
        counts: { knowledgeEntryCount: number };
      };
      expect(workspaceBody.counts.knowledgeEntryCount).toBe(countBeforeLesson + 1);

      let round = 0;
      const seenRequests: unknown[] = [];
      const createResponses = vi.fn(
        async (
          _provider: unknown,
          request: unknown
        ): Promise<Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>> => {
          round += 1;
          seenRequests.push(request);
          if (round === 1) {
            return toolCallResponse('knowledge.notebook.update', {
              summary: 'Verified active completed-work lesson requires no change.',
            });
          }
          return toolCallResponse('knowledge.result', {
            summary: 'Verified active completed-work lesson requires no change.',
          });
        }
      );
      const initialRuntime = createKmRuntime(dataRoot, fixture.store, createResponses);
      const kmStore = await createTestServerWorkStore(
        fixture.coreDb,
        initialRuntime.runtimeConfigManager
      );
      const { runtimeConfigManager, kmDeps } = createKmRuntime(dataRoot, kmStore, createResponses);
      const maintenanceDeps = {
        store: kmStore,
        coreDb: fixture.coreDb,
        runtimeConfigManager,
        openWorkspace: (id: string) => openTestWorkspaceDb(fixture.coreDb, id),
        inflightCommands: new WeakMap(),
        pin: (run: Parameters<typeof pinKnowledgeManagerExecution>[1]) =>
          pinKnowledgeManagerExecution(kmDeps, run),
        run: (run: Parameters<typeof runKnowledgeManagerAgent>[1]) =>
          runKnowledgeManagerAgent(kmDeps, run),
      };
      const firstResult = await maintainKnowledgeAgent(maintenanceDeps, {
        workspaceId,
        requestId: randomUUID(),
        actor: { kind: 'user', id: LOCAL_USER_ID },
        requestActor: { kind: 'local', userId: LOCAL_USER_ID },
        trigger: 'request',
        instructions: 'Inspect the active completed-work lesson.',
        pageIds: ['direct-task-lesson', 'worker-guidance'],
        sources: [],
        signal: new AbortController().signal,
      });
      expect(createResponses).toHaveBeenCalledTimes(2);
      expect(firstResult.outcome).toBe('no-change');
      expect(JSON.stringify(seenRequests[0])).toContain('direct-task-lesson.md');

      const selected = readTestWorkspaceNotebookSelection(dataRoot, workspaceId);
      const beforeEditRevision = selected.notebook.publishedRevision();
      const currentWorkerGuidance = selected.notebook.readRevision(beforeEditRevision, [
        'worker-guidance.md',
      ]).files['worker-guidance.md']!;
      const humanUpdate = await app.request(
        ...knowledgeOperationRequest(
          'knowledge.notebook.update',
          { workspaceId },
          {
            body: JSON.stringify({
              requestId: randomUUID(),
              baseRevision: beforeEditRevision,
              changes: [
                {
                  path: 'worker-guidance.md',
                  content: `${currentWorkerGuidance}\nHuman clarification on worker guidance.\n`,
                },
              ],
              summary: 'Append one line to worker-guidance.md only.',
            }),
          }
        )
      );
      expect(humanUpdate.status, await humanUpdate.clone().text()).toBe(200);

      round = 0;
      seenRequests.length = 0;
      createResponses.mockClear();
      const secondResult = await maintainKnowledgeAgent(maintenanceDeps, {
        workspaceId,
        requestId: randomUUID(),
        actor: { kind: 'user', id: LOCAL_USER_ID },
        requestActor: { kind: 'local', userId: LOCAL_USER_ID },
        trigger: 'request',
        instructions: 'Inspect the active completed-work lesson after human edit.',
        pageIds: ['direct-task-lesson', 'worker-guidance'],
        sources: [],
        signal: new AbortController().signal,
      });
      expect(createResponses).toHaveBeenCalledTimes(2);
      expect(secondResult.outcome).toBe('no-change');
      expect(JSON.stringify(seenRequests[0])).toContain('direct-task-lesson.md');
    }, 60_000);

    it('prepares work-backed inventory handoffs without synchronous Main Core SQLite reads', async () => {
      const { fixture } = owned!;
      await openAdmittedTestNanoHost(fixture.coreDb);
      const dataRoot = fixture.coreDb.dataRoot;
      const target = {
        dataRoot,
        workspaceId,
        access: {
          store: fixture.store,
          coreDb: fixture.coreDb,
          actor: { kind: 'user' as const, id: LOCAL_USER_ID },
          requestActor: { kind: 'local' as const, userId: LOCAL_USER_ID },
        },
      };
      const read = await prepareAuthorizedWorkspaceNotebookRead(target, 'inventory');
      const prepareSpy = vi.spyOn(fixture.coreDb.sqlite, 'prepare');
      let handoffRead: Awaited<ReturnType<typeof prepareWorkspaceNotebookWorkHandoffs>>;
      let preparedSql: string[];
      try {
        handoffRead = await prepareWorkspaceNotebookWorkHandoffs(target, read);
        preparedSql = prepareSpy.mock.calls.map(([sql]) => String(sql));
      } finally {
        prepareSpy.mockRestore();
      }
      expect(preparedSql).toEqual([]);
      expect(handoffRead).toBeTypeOf('function');
      const inventory = readAuthorizedWorkspaceNotebookPages({
        ...target,
        notebookRead: read,
        readNativeBackendHandoff: handoffRead,
        requirePreparedMatch: true,
      });
      expect(inventory.pages.map((page) => page.id)).toContain('direct-task-lesson');
      expect(inventory.pages).toHaveLength(countBeforeLesson + 1);
    }, 60_000);

    it('admits next model round and result after knowledge.page.read of a completed-work page', async () => {
      const { fixture } = owned!;
      await openAdmittedTestNanoHost(fixture.coreDb);
      const dataRoot = fixture.coreDb.dataRoot;
      const lessonPageId = formatReferenceUri({
        scopeId: workspaceScope,
        objectId: 'direct-task-lesson',
      });
      let round = 0;
      const createResponses = vi.fn(
        async (
          _provider: unknown,
          _request: unknown
        ): Promise<Awaited<ReturnType<LLMGatewayProviderDispatcher['createResponses']>>> => {
          round += 1;
          if (round === 1) {
            return toolCallResponse('knowledge.retrieval', {
              query: 'direct Task reusable lesson',
            });
          }
          if (round === 2) {
            return toolCallResponse('knowledge.page.read', {
              pageId: lessonPageId,
            });
          }
          return toolCallResponse('knowledge.result', {
            answer: 'The retained direct Task supports this reusable lesson.',
            citationIds: [lessonPageId],
            uncertainty: 'Server Knowledge is unavailable in this workspace.',
          });
        }
      );
      const initialRuntime = createKmRuntime(dataRoot, fixture.store, createResponses);
      const kmStore = await createTestServerWorkStore(
        fixture.coreDb,
        initialRuntime.runtimeConfigManager
      );
      const { kmDeps } = createKmRuntime(dataRoot, kmStore, createResponses);
      const answer = await askKnowledgeAgent(kmDeps, {
        workspaceId,
        question: 'What does the direct Task reusable lesson state?',
        caller: 'app-api',
        access: {
          store: kmStore,
          coreDb: fixture.coreDb,
          actor: { kind: 'user', id: LOCAL_USER_ID },
          requestActor: { kind: 'local', userId: LOCAL_USER_ID },
        },
        signal: new AbortController().signal,
      });
      expect(createResponses).toHaveBeenCalledTimes(3);
      expect(answer.citations).toHaveLength(1);
      expect(answer.citations[0]!.reference).toContain(lessonPageId);
    }, 60_000);
  });
});
