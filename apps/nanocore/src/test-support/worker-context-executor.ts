import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { FsStore } from '../lib/store.js';
import {
  conversationTaskThreadId,
  conversationTaskTurnId,
} from '../runtime/conversation-identity.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import {
  createWorkerCheckpointContextDiagnostics,
  upsertWorkerCheckpoint,
} from '../runtime/worker-checkpoints.js';
import { retrieveWorkspaceKnowledge } from '../storage/index-rebuild.js';
import {
  bindThreadMaterial,
  createWorkspaceMaterial,
  saveWorkspaceMaterialRevision,
  selectQueuedThreadMaterialRevision,
} from '../workspace-materials.js';
import { seedDemoWorkspace } from './demo-store.js';
import { testEntityId } from './entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './local-user.js';
import { closeTestCoreDb, createTestCoreDb } from './store.js';
import {
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  openTestWorkspaceDb,
  recordExecutorAttempt,
  turnRuntimeSha256,
  turnStartFixtureReceipt,
} from './worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';
import { readTestWorkspaceNotebookSelection } from './workspace-notebook.js';

/** Derives the expected Task worker Turn identity from one complete command scope. */
export function expectedTaskModeTurnId(
  command: 'conversation.submit.task' | 'task.start',
  actorId: string,
  workspaceId: string,
  threadId: string,
  requestId: string
): string {
  if (command === 'task.start') {
    return deriveEntityId('tu', { command, actorId, workspaceId, threadId, requestId });
  }
  const actor = { kind: 'user' as const, id: actorId };
  const receivingThreadId = conversationTaskThreadId(actor, workspaceId, threadId, requestId);
  return conversationTaskTurnId(actor, workspaceId, threadId, receivingThreadId, requestId);
}

/** Publishes ordinary Worker input with its native command cause, context checkpoint and Knowledge. */
export async function createWorkerContextExecutorFixture(
  name: string,
  options: {
    readonly prepareThread?: (store: FsStore, threadId: string) => Promise<void>;
    readonly captureValue?: 'on' | 'off';
    readonly attemptAdmittedAt?: string;
    readonly selectedArtifact?: { readonly id: string; readonly artifactVersion: number };
    readonly prepareTaskCheckpoint?: boolean;
    readonly materialContent?: string;
    readonly materialSensitivity?: 'public' | 'internal' | 'restricted';
    readonly knowledge?: Parameters<typeof seedDemoWorkspace>[2];
    readonly maxContextTokens?: number;
    readonly retrievalTraceOwner?: 'thread-before-turn' | 'turn';
    readonly skipInitialKnowledgeSelection?: boolean;
    readonly useConfiguredRuntimeTarget?: true;
    readonly turnId?: string;
    readonly originatingThreadId?: string;
    readonly workerRequest?: string;
    readonly turnStartReceipt?: { readonly input: string; readonly profileId: string };
    readonly queuedTurn?: boolean;
  } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-context-${name}-`));
  const coreDb = createTestCoreDb(dataRoot);
  ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  await seedDemoWorkspace(store, LOCAL_USER_ID, options.knowledge);
  if (options.captureValue)
    store.setLiveCaptureCoverage({ scope: 'server', value: options.captureValue });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: LOCAL_USER_ID,
    workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
  });
  const requestId = '00000000-0000-4000-8000-000000000270';
  const threadId = options.originatingThreadId
    ? conversationTaskThreadId(
        { kind: 'user', id: LOCAL_USER_ID },
        DEFAULT_WORKER_WORKSPACE_ID,
        options.originatingThreadId,
        requestId
      )
    : DEFAULT_WORKER_THREAD_ID;
  if (options.originatingThreadId) {
    await store.createThread(
      DEFAULT_WORKER_WORKSPACE_ID,
      'Receiving Task',
      threadId,
      'conversation',
      {
        visibility: 'workspace',
        threadSource: 'worker',
        parentThreadId: options.originatingThreadId,
      }
    );
  }

  const retrievalTraceId = 'krt_0190f4c8-0000-7000-8000-000000000397';
  const retrievalTraceOwner = options.retrievalTraceOwner ?? 'turn';
  if (retrievalTraceOwner === 'thread-before-turn' && !options.skipInitialKnowledgeSelection) {
    await retrieveWorkspaceKnowledge({
      access: {
        actor: { kind: 'user', id: LOCAL_USER_ID },
        coreDb,
        outputThreadId: threadId,
        store,
      },
      caller: 'task-mode',
      dataRoot,
      limit: 5,
      pinnedReferences: [],
      query: 'Prepare worker context',
      traceId: retrievalTraceId,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
  }
  await options.prepareThread?.(store, threadId);
  const turn = await createAssignedTurn(
    store,
    DEFAULT_WORKER_WORKSPACE_ID,
    threadId,
    'Prepare worker context',
    options.turnId,
    options.turnStartReceipt
      ? turnStartFixtureReceipt(
          requestId,
          { workspaceId: DEFAULT_WORKER_WORKSPACE_ID, threadId },
          commandInputHash({
            workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
            threadId,
            requestId,
            input: options.turnStartReceipt.input,
            profileId: options.turnStartReceipt.profileId,
          })
        )
      : !options.turnId && !options.originatingThreadId
        ? turnStartFixtureReceipt(
            requestId,
            { workspaceId: DEFAULT_WORKER_WORKSPACE_ID, threadId },
            commandInputHash({
              workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
              threadId,
              requestId,
              input: 'Prepare worker context',
              profileId: 'profile_worker',
            })
          )
        : undefined,
    undefined,
    options.queuedTurn
  );
  const contextItemId = testEntityId('it', `it_context_${name}`);
  const maxContextTokens = options.maxContextTokens ?? 12000;
  const workerRequest =
    options.workerRequest ??
    JSON.stringify({
      schemaVersion: 1,
      objective: 'Prepare the accepted worker context.',
      acceptanceCriteria: ['The requested context is available.'],
      contextRefs: [
        { kind: 'item', id: contextItemId },
        ...(options.selectedArtifact ? [{ kind: 'artifact', ...options.selectedArtifact }] : []),
      ],
      resources: [],
      expectedArtifacts: [],
      constraints: { maxContextTokens, maxWorkerIterations: 1 },
      verification: [{ kind: 'manual', description: 'Inspect the worker context.' }],
      reviewPolicy: {
        required: true,
        reviewers: ['human'],
        instructions: 'Review the accepted context.',
      },
      escalationConditions: [],
      reviewContext: null,
    });
  await store.createItem({
    completedAt: turn.startedAt,
    createdAt: turn.startedAt ?? new Date().toISOString(),
    id: contextItemId,
    status: 'completed',
    text: 'Existing Thread context.',
    threadId: turn.threadId,
    turnId: turn.id,
    type: 'assistant-message',
    owner: { kind: 'workspace', workspaceId: workspaceIdForOwner(turn.owner) },
  });
  const launchId = testEntityId('launch', `as_context_${name}`);
  const sandboxBindingRef = `lease-binding:context-${name}`;
  await recordExecutorAttempt(coreDb, {
    admittedAt: options.attemptAdmittedAt ?? new Date().toISOString(),
    launchId,
    packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
    requestId,
    sandboxBindingRef,
    threadId: turn.threadId,
    turnId: turn.id,
    turnInput: workerRequest,
    ...(options.useConfiguredRuntimeTarget ? { useConfiguredRuntimeTarget: true } : {}),
  });
  const retrievalTraceRef = {
    scopeId:
      retrievalTraceOwner === 'thread-before-turn'
        ? `retrieval-trace/thread/${workspaceIdForOwner(turn.owner)}/${turn.threadId}`
        : `retrieval-trace/turn/${workspaceIdForOwner(turn.owner)}/${turn.threadId}/${turn.id}`,
    objectId: retrievalTraceId,
  };
  if (retrievalTraceOwner === 'turn' && !options.skipInitialKnowledgeSelection) {
    await retrieveWorkspaceKnowledge({
      access: {
        actor: turn.triggerActor,
        coreDb,
        outputThreadId: turn.threadId,
        outputTurnId: turn.id,
        store,
      },
      caller: 'task-mode',
      dataRoot,
      limit: 5,
      pinnedReferences: [],
      query: 'Prepare worker context',
      traceId: retrievalTraceId,
      workspaceId: workspaceIdForOwner(turn.owner),
    });
  }
  const workspaceDb = openTestWorkspaceDb(coreDb);
  try {
    if (options.prepareTaskCheckpoint !== false)
      await upsertWorkerCheckpoint(workspaceDb, {
        goalId: null,
        taskId: null,
        iteration: 0,
        requestId,
        requestInputHash: commandInputHash({}),
        stage: 'preparing',
        threadId: turn.threadId,
        turnId: turn.id,
        workspaceId: workspaceIdForOwner(turn.owner),
        diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
          contextDigest: commandInputHash(workerRequest),
          contextRefs: [{ kind: 'item', id: contextItemId }],
          knowledgeSelectionInput:
            options.workerRequest || options.skipInitialKnowledgeSelection
              ? null
              : { retrievalTraceRef },
        }),
      });
    const materialContent = options.materialContent ?? '# Exact queued context\n';
    const materialContentDigest = turnRuntimeSha256(Buffer.from(materialContent, 'utf8'));
    const material = createWorkspaceMaterial(workspaceDb, {
      acceptedAt: '2026-07-18T01:00:00.000Z',
      actor: { kind: 'user', id: LOCAL_USER_ID },
      kind: 'markdown',
      requestId: `request_create_context_${name}`,
      sensitivity: options.materialSensitivity ?? 'internal',
      title: 'Context material',
    });
    const revision = saveWorkspaceMaterialRevision(workspaceDb, {
      acceptedAt: '2026-07-18T01:00:01.000Z',
      actor: { kind: 'user', id: LOCAL_USER_ID },
      content: materialContent,
      contentDigest: materialContentDigest,
      expectedRevisionId: null,
      materialId: material.materialId,
      requestId: `request_save_context_${name}`,
    });
    bindThreadMaterial(workspaceDb, {
      acceptedAt: '2026-07-18T01:00:02.000Z',
      expectedBindingState: 'not_bound',
      materialId: material.materialId,
      requestId: `request_bind_context_${name}`,
      threadId: turn.threadId,
    });
    const queuedMaterial = selectQueuedThreadMaterialRevision(workspaceDb, turn.threadId);
    const packageRoot = join(
      dataRoot,
      'workspaces',
      workspaceIdForOwner(turn.owner),
      'threads',
      turn.threadId,
      'turns',
      turn.id,
      'context-package'
    );
    return {
      launchId,
      contextItemId,
      coreDb,
      get notebook() {
        return readTestWorkspaceNotebookSelection(dataRoot, workspaceIdForOwner(turn.owner))
          .notebook;
      },
      material,
      materialContentDigest,
      packageRoot,
      queuedMaterial,
      requestId,
      retrievalTraceRef,
      revision,
      sandboxBindingRef,
      store,
      tracePath: `${packageRoot}.json`,
      turn,
      workerRequest,
    };
  } finally {
    closeTestCoreDb(workspaceDb);
  }
}
