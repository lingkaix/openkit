import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HumanAttentionActionKindSchema,
  HumanAttentionKindSchema,
  ListHumanAttentionResponseSchema,
  type WorkspaceSyncReviewItem,
} from '@openkit/app-api-schemas';
import { formatReferenceUri } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readHumanAttention } from './action-center.js';
import { createArtifactReview, decideArtifactReview } from './artifact-reviews.js';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { readDefaultKnowledgeBaseId } from './config/knowledge-base.js';
import { readWorkspaceNotebookSelection } from './knowledge/notebook-workspace-selection.js';
import { raiseRecordedPendingRequest } from './runtime/pending-request-flow.js';
import { upsertWorkerCheckpoint } from './runtime/worker-checkpoints.js';
import * as workerRecovery from './runtime/worker-recovery.js';
import { recordWorkspaceReconciliationRecord } from './runtime/workspace-reconciliation-records.js';
import {
  recordWorkspaceSyncReview,
  updateWorkspaceSyncReviewDecision,
} from './runtime/workspace-sync-records.js';
import { createSchedulerAdmissionEntry, denySchedulerAdmissionEntry } from './scheduler-records.js';
import { closeWorkspaceProductReadHandles } from './storage/control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import {
  type CoreDb,
  openCoreDb,
  openWorkspaceDb,
  serverStoragePath,
  type WorkspaceDb,
} from './storage/db.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { openAdmittedTestNanoHost } from './test-support/admitted-nanohost.js';
import { type createApp, createAppWithWorkspaceAuthority } from './test-support/app.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { recordTestWorkspaceReviewMaterialization } from './test-support/workspace-sync.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

const timestamp = '2026-05-31T00:00:00.000Z';

/**
 * Opens a migrated Core database for action center route tests.
 *
 * @returns Migrated Core database handles.
 */
function createCoreDb(): CoreDb {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-action-center-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  return coreDb;
}

/**
 * Creates a Core-backed test app with the local actor authorized for every fixture Workspace.
 *
 * @param coreDb Core database that owns authorization facts.
 * @param store Test store whose Workspaces need canonical owner membership.
 * @returns NanoCore test app with local Workspace access.
 */
function createAuthorizedCoreApp(
  coreDb: CoreDb,
  store: ReturnType<typeof createDemoStore>,
  nanoHostStorage?: Awaited<ReturnType<typeof openAdmittedTestNanoHost>>
): ReturnType<typeof createApp> {
  ensureLocalUser(coreDb);
  for (const workspace of store.listWorkspaces()) {
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
  }
  return createAppWithWorkspaceAuthority({
    coreDb,
    store,
    ...(nanoHostStorage ? { nanoHostStorage } : {}),
  });
}

/** Installs one failed-health catalog summary after createApp wires the live projection. */
function projectFailedAgentHealth(
  store: ReturnType<typeof createDemoStore>,
  health: { message: string; checkedAt: string }
): void {
  const failedHealth = {
    status: 'failed' as const,
    message: health.message,
    checkedAt: health.checkedAt,
  };
  const summary = {
    id: 'agent_codex_host',
    name: 'Codex Host Agent',
    kind: null,
    status: 'enabled' as const,
    modelId: null,
    skillIds: [],
    profiles: [],
    defaultProfileId: null,
    capabilities: [],
    sandboxSummary: null,
    health: failedHealth,
  };
  store.setWorkspaceAgentCatalogProjection(() => [summary]);
}

/**
 * Opens a migrated workspace database for action center tests.
 *
 * @param coreDb Core database whose data root owns the workspace database.
 * @param workspaceId Workspace id to open.
 * @returns Migrated workspace database handle.
 */
function openTestWorkspaceDb(coreDb: CoreDb, workspaceId: string): WorkspaceDb {
  const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
  applyScopedMigrations(workspaceDb);
  return workspaceDb;
}

/**
 * Creates one strict immutable Knowledge Proposal for Action Center projection tests.
 *
 * @param store Test store that owns the Workspace.
 * @param workspaceId Workspace that owns the proposal.
 * @param label Stable lowercase fixture label.
 * @param rationale Human-readable proposal rationale.
 * @returns Deterministic pending proposal authority.
 */
function createKnowledgeProposalFixture(
  store: ReturnType<typeof createDemoStore>,
  workspaceId: string,
  label: string,
  rationale: string
) {
  const source = store.getWorkspaceResources(workspaceId).knowledge[0]!;
  const dataRoot = store.getDataRoot()!;
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot,
    scope: { kind: 'workspace', workspaceId },
  });
  const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
  let selection: ReturnType<typeof readWorkspaceNotebookSelection>;
  try {
    selection = readWorkspaceNotebookSelection({
      workspaceDb,
      workspaceRoot: join(dataRoot, 'workspaces', workspaceId),
      knowledgeBaseId,
    });
  } finally {
    workspaceDb.sqlite.close();
  }
  const { notebook } = selection;
  const baseRevision = selection.head.notebookCommit;
  const sourceBytes = notebook.readRevision(baseRevision).files[`${source.id}.md`];
  if (!sourceBytes) throw new Error('The Action Center source page is missing from its Git base.');
  const sourceReference = formatReferenceUri(
    { scopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`, objectId: source.id },
    `sha256:${createHash('sha256').update(sourceBytes, 'utf8').digest('hex')}`
  );
  const knowledgePageId = `action-center/${label}`;
  const canonicalPageBytes = serializeKnowledgePageFixture(
    {
      title: `Review ${label}`,
      content: rationale,
      sourceReferences: [sourceReference],
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    { kind: 'workspace', workspaceId }
  ).replace('review_state: "user-authored"', 'review_state: "accepted"');
  const requestSuffix = createHash('sha256').update(label, 'utf8').digest('hex').slice(0, 12);

  return store.createKnowledgeProposal({
    workspaceId,
    baseRevision,
    requestId: `00000000-0000-4000-8000-${requestSuffix}`,
    knowledgePageId,
    canonicalPageBytes,
    contentDigest: `sha256:${createHash('sha256')
      .update(canonicalPageBytes, 'utf8')
      .digest('hex')}`,
    sourceReferences: [sourceReference],
    rationale,
    confidence: 0.9,
    verifiedExternalReferences: [],
    producer: {
      kind: 'system',
      id: 'system_action_center',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
    },
    createdAt: timestamp,
  });
}

/**
 * Persists a manually assembled workspace review with its trusted materialization fixture.
 *
 * @param workspaceDb Workspace database owned by the test.
 * @param input Durable workspace review fixture.
 */
function recordTestWorkspaceSyncReview(
  workspaceDb: WorkspaceDb,
  input: { item: WorkspaceSyncReviewItem }
): void {
  recordTestWorkspaceReviewMaterialization(workspaceDb, input.item);
  recordWorkspaceSyncReview(workspaceDb, input);
}

/** Store-valid origins exercised by Workspace Review attention projection tests. */
type WorkspaceReviewOriginKind = 'visible' | 'private' | 'imported';

/**
 * Creates one Store-valid Artifact for workspace-review origin projection tests.
 *
 * Imported origin is the durable non-turn-output shape. ArtifactSchema rejects mismatched turn-output lineage.
 *
 * @param store Product store owned by the test.
 * @param workspaceId Workspace that owns the review.
 * @param input Artifact identity and origin kind.
 * @returns After actual Artifact publication, Thread and Turn ids when a turn-output origin exists.
 */
async function createWorkspaceReviewBackingArtifact(
  store: Awaited<ReturnType<typeof createDemoStore>>,
  workspaceId: string,
  input: {
    readonly artifactId: string;
    readonly origin: WorkspaceReviewOriginKind;
  }
): Promise<{ readonly threadId?: string; readonly turnId?: string; readonly turnRef: string }> {
  const artifactRequestId = `action-center-${input.origin}-workspace-review-1`;
  const artifactBody = `{"review":"${input.origin}"}`;
  const contentDigest = `sha256:${createHash('sha256').update(artifactBody, 'utf8').digest('hex')}`;
  if (input.origin === 'imported') {
    await store.createArtifact({
      id: input.artifactId,
      workspaceId,
      threadId: null,
      turnId: null,
      kind: 'file',
      title: 'Imported workspace changes',
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'json', body: artifactBody },
      contentDigest,
      lastMutationRequestId: artifactRequestId,
      origin: {
        kind: 'imported',
        sourceKind: 'direct-import',
        sourceId: artifactRequestId,
        sourceDigest: contentDigest,
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        requestId: artifactRequestId,
        recordedAt: timestamp,
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    return { turnRef: 'tu_00000000-0000-7063-9e7a-b90df6c45c01' };
  }

  const thread = await store.createThread(
    workspaceId,
    `${input.origin} origin conversation`,
    undefined,
    'conversation',
    input.origin === 'private'
      ? { privateOwnerUserId: 'usr_00000000-0000-73d4-904a-d4c4b905df7c', visibility: 'private' }
      : undefined
  );
  const turn = await store.createTurn(
    workspaceId,
    thread.id,
    `Produce ${input.origin} workspace changes`,
    {
      kind: 'user',
      id:
        input.origin === 'private'
          ? 'usr_00000000-0000-73d4-904a-d4c4b905df7c'
          : 'usr_00000000-0000-7000-8000-000000000001',
    },
    null,
    { turnId: testEntityId('tu', `turn_${input.origin}_origin`) }
  );
  await store.createArtifact({
    id: input.artifactId,
    workspaceId,
    threadId: thread.id,
    turnId: turn.id,
    kind: 'diff',
    title: `${input.origin} workspace changes`,
    status: 'ready',
    summary: `${input.origin} origin.`,
    version: 1,
    content: { format: 'json', body: artifactBody },
    contentDigest,
    lastMutationRequestId: artifactRequestId,
    origin: {
      kind: 'turn-output',
      threadId: thread.id,
      turnId: turn.id,
      requestId: artifactRequestId,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return { threadId: thread.id, turnId: turn.id, turnRef: turn.id };
}

/**
 * Persists one pending git workspace-review fixture for Action Center lineage tests.
 *
 * @param workspaceDb Workspace database owned by the test.
 * @param input Review, Artifact, and path identities.
 */
function recordPendingWorkspaceReview(
  workspaceDb: WorkspaceDb,
  input: {
    readonly workspaceId: string;
    readonly artifactId: string;
    readonly reviewId: string;
    readonly path: string;
    readonly turnRef: string;
  }
): void {
  const patchText = `diff --git a/${input.path} b/${input.path}\n`;
  const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;
  const changeSetId = `wcs_${input.reviewId}`;
  recordTestWorkspaceSyncReview(workspaceDb, {
    item: {
      artifactId: input.artifactId,
      changeSet: {
        id: changeSetId,
        materializationRecordId: `wmr_${input.reviewId}`,
        inputSnapshotId: `wis_${input.reviewId}`,
        workspaceId: input.workspaceId,
        resourceId: 'repo_default',
        strategy: 'git',
        base: { commit: 'abc123', contentDigest: null },
        head: { commit: 'def456', contentDigest: null },
        changedPaths: [{ path: input.path, status: 'modified', binary: false }],
        patch: {
          ref: 'artifact://patch',
          digest: patchDigest,
          bytes: Buffer.byteLength(patchText, 'utf8'),
        },
        bundle: null,
        artifactIds: [input.artifactId],
        evidenceRefs: [{ kind: 'worker', ref: input.turnRef }],
        redaction: { status: 'redacted', notes: [] },
        createdAt: timestamp,
      },
      patchPayload: {
        mediaType: 'text/x-diff',
        text: patchText,
        digest: patchDigest,
        bytes: Buffer.byteLength(patchText, 'utf8'),
      },
      review: {
        id: input.reviewId,
        changeSetId,
        workspaceId: input.workspaceId,
        status: 'pending',
        staging: {
          strategy: 'git_worktree',
          ref: `staging://workspace/${changeSetId}`,
          branch: `openkit/review/${input.reviewId}`,
        },
        diffSummary: { filesChanged: 1, additions: 0, deletions: 0 },
        riskSummary: '1 changed path staged for human review.',
        validation: [{ command: 'worker', status: 'passed', ref: input.turnRef }],
        actionCenterRowId: `workspace-review:${input.reviewId}`,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    },
  });
}

describe('action center app API', () => {
  it('names the actual changed paths of a multi-page Proposal', async () => {
    const coreDb = createCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    onTestFinished(() => {
      coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const workspaceId = DEMO_WORKSPACE_ID;
    const single = await createKnowledgeProposalFixture(
      store,
      workspaceId,
      'preview-title',
      'Review exact pages.'
    );
    const secondId = 'action-center/second';
    const proposal = await store.createKnowledgeProposal({
      workspaceId,
      requestId: randomUUID(),
      baseRevision: single.baseRevision,
      changes: [
        { path: `${single.knowledgePageId}.md`, content: single.canonicalPageBytes! },
        {
          path: `${secondId}.md`,
          content: single.canonicalPageBytes!.replaceAll(single.knowledgePageId!, secondId),
        },
      ],
      summary: 'Organize two pages',
      sourceReferences: single.sourceReferences,
      verifiedExternalReferences: [],
      producer: single.producer,
      createdAt: timestamp,
    });
    const app = createAuthorizedCoreApp(coreDb, store);
    const response = await app.request(
      ...operationRequest('attention.list', { workspaceId }, undefined)
    );
    expect(response.status).toBe(200);
    const body = ListHumanAttentionResponseSchema.parse(await response.json());
    const row = body.items.find(({ id }) => id === `knowledge:${proposal.id}`);
    expect(row?.title).toBe(
      `Review knowledge proposal for action-center/preview-title.md, action-center/second.md`
    );
  });

  it('rejects a missing workspace without creating its canonical directory', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspaceRoot = join(
      coreDb.dataRoot,
      'workspaces',
      'ws_00000000-0000-7490-845b-dcfa3ee49925'
    );

    try {
      const response = await createAuthorizedCoreApp(coreDb, store).request(
        ...operationRequest(
          'attention.list',
          { workspaceId: 'ws_00000000-0000-7490-845b-dcfa3ee49925' },
          undefined
        )
      );

      expect(response.status).toBe(403);
      expect(existsSync(workspaceRoot)).toBe(false);
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('returns unified human attention rows for pending approval and question gates', async () => {
    const coreDb = createCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Needs human input'
    );
    const approvalTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Run guarded work',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const approval = store.createApproval({
      id: 'ap_action_center',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: thread.id,
      turnId: approvalTurn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve command',
      description: 'Allow the worker to continue.',
      createdAt: timestamp,
      resolvedAt: null,
    });
    const approvalItemId = 'it_00000000-0000-7a4e-a3f7-f8716b2eab5f';
    const approvalDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await raiseRecordedPendingRequest(store, approvalDb.sqlite, {
        requestId: approval.id,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        raisingTurnId: approvalTurn.id,
        requestItemId: approvalItemId,
        kind: 'approval',
        requesterKind: 'worker',
        agentId: 'agent_demo',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        approval: { kind: 'permission', title: approval.title, description: approval.description },
        now: timestamp,
      });
    } finally {
      approvalDb.sqlite.close();
    }
    await store.completeTurn(approvalTurn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    const questionTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Request a secret',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const questionItem = await store.createItem({
      id: 'it_00000000-0000-786f-8510-7bf50e243b95',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: questionTurn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      userInputRequestId: 'ui_action_center',
      prompt: 'Choose a path.',
      questions: [
        {
          id: 'path',
          header: 'Path',
          question: 'Which path should the worker use?',
          options: null,
          isOther: true,
          isSecret: true,
        },
      ],
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const questionDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await raiseRecordedPendingRequest(
        store,
        questionDb.sqlite,
        {
          requestId: questionItem.userInputRequestId,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: thread.id,
          raisingTurnId: questionTurn.id,
          requestItemId: questionItem.id,
          kind: 'user-input',
          requesterKind: 'assistant',
          responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
          questions: questionItem.questions,
          questionDigest: 'digest-action-center',
          now: timestamp,
        },
        questionItem
      );
    } finally {
      questionDb.sqlite.close();
    }
    await store.completeTurn(questionTurn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    const toolUseTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Use an MCP tool',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const incompleteToolApproval = store.createApproval({
      id: 'ap_incomplete_tool_use',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: thread.id,
      turnId: toolUseTurn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve MCP tool use',
      description: 'Approve one exact MCP tool effect.',
      createdAt: timestamp,
      resolvedAt: null,
    });
    await store.createItem({
      id: 'it_00000000-0000-7889-8a7a-bcb2cd747522',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: toolUseTurn.id,
      type: 'approval-request',
      status: 'completed',
      approvalRequestId: incompleteToolApproval.id,
      kind: 'permission',
      title: incompleteToolApproval.title,
      description: incompleteToolApproval.description,
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const app = createAuthorizedCoreApp(coreDb, store);

    const res = await app.request(
      ...operationRequest(
        'attention.list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );

    expect(res.status).toBe(200);
    expect(ListHumanAttentionResponseSchema.parse(await res.json()).items).toEqual([
      expect.objectContaining({
        id: `approval:${approval.id}`,
        kind: 'approval',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        turnId: approvalTurn.id,
        itemId: approvalItemId,
        title: 'Approve command',
        severity: 'needs_input',
        source: expect.objectContaining({ type: 'approval', approvalRequestId: approval.id }),
      }),
      expect.objectContaining({
        id: `question:${questionItem.userInputRequestId}`,
        kind: 'question',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        turnId: questionTurn.id,
        itemId: questionItem.id,
        title: 'Answer required',
        severity: 'needs_input',
        source: expect.objectContaining({ type: 'protocol_item', itemId: questionItem.id }),
        actions: expect.arrayContaining([
          expect.objectContaining({
            kind: 'answer_question',
            disabled: true,
            reason: 'Secret answers are not supported.',
          }),
        ]),
      }),
    ]);

    expect(
      (
        await app.request(
          '/api/app/workspaces/ws_00000000-0000-7000-8000-000000000001/action-center/approvals'
        )
      ).status
    ).toBe(404);
    expect(
      (
        await app.request(
          '/api/app/workspaces/ws_00000000-0000-7000-8000-000000000001/action-center/questions'
        )
      ).status
    ).toBe(404);

    const workspaceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      upsertWorkerCheckpoint(workspaceDb, {
        diagnosticsSummary: null,
        iteration: 1,
        requestId: `req_${approvalTurn.id}`,
        requestInputHash: `sha256:${approvalTurn.id}`,
        stage: 'running_worker',
        threadId: thread.id,
        turnId: approvalTurn.id,
        workerSessionId: 'as_00000000-0000-7000-8a26-1372601b80b6',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });
    } finally {
      workspaceDb.sqlite.close();
    }
    const incompleteWorkerGate = await app.request(
      ...operationRequest(
        'attention.list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    expect(
      ListHumanAttentionResponseSchema.parse(await incompleteWorkerGate.json()).items.map(
        (item) => item.id
      )
    ).toEqual([`approval:${approval.id}`, `question:${questionItem.userInputRequestId}`]);
    coreDb.sqlite.close();
  });

  it('projects eligible member actions and admits an administrator to foreign private requests', async () => {
    const coreDb = createCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Actor-scoped attention'
    );
    const approvalTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Request approval',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      }
    );
    const approval = store.createApproval({
      id: 'ap_actor_scoped',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: thread.id,
      turnId: approvalTurn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve actor-scoped work',
      description: 'Only a current decision authority may see this row.',
      createdAt: timestamp,
      resolvedAt: null,
    });
    const approvalItemId = 'it_00000000-0000-785a-bff3-9cad41a613f3';
    const approvalRequest = {
      requestId: approval.id,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: thread.id,
      raisingTurnId: approvalTurn.id,
      requestItemId: approvalItemId,
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      approval: { kind: 'permission', title: approval.title, description: approval.description },
      governedIntent: { action: 'review.apply' },
      now: timestamp,
    } as const;
    const approvalDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await raiseRecordedPendingRequest(store, approvalDb.sqlite, approvalRequest);
    } finally {
      approvalDb.sqlite.close();
    }
    await store.completeTurn(approvalTurn.id, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    const questionTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Request responsible input',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7eb0-931a-b5d2be1d760f',
      }
    );
    const questionItem = await store.createItem({
      id: 'it_00000000-0000-7474-b15d-84d3b876c505',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: questionTurn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: 'usr_00000000-0000-7eb0-931a-b5d2be1d760f',
      userInputRequestId: 'ui_actor_scoped',
      prompt: 'Provide the responsible user input.',
      questions: [
        {
          id: 'choice',
          header: 'Choice',
          question: 'Which option should the worker use?',
          options: null,
          isOther: true,
          isSecret: false,
        },
      ],
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const questionRequest = {
      requestId: questionItem.userInputRequestId,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: thread.id,
      raisingTurnId: questionTurn.id,
      requestItemId: questionItem.id,
      kind: 'user-input',
      requesterKind: 'assistant',
      responsibleUserId: 'usr_00000000-0000-7eb0-931a-b5d2be1d760f',
      questions: questionItem.questions,
      questionDigest: 'digest-actor-scoped',
      now: timestamp,
    } as const;
    const questionDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await raiseRecordedPendingRequest(store, questionDb.sqlite, questionRequest, questionItem);
    } finally {
      questionDb.sqlite.close();
    }
    const knowledgeProposal = await createKnowledgeProposalFixture(
      store,
      'ws_00000000-0000-7000-8000-000000000001',
      'actor-scoped',
      'Only current review authority may see this row.'
    );

    const now = Date.now();
    coreDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
        ) VALUES
          ('usr_00000000-0000-7011-88df-c2b1e8466b6f', 'Owner', 'owner@example.com', false, ?, ?, 'human', 'active', NULL),
          ('usr_00000000-0000-7eb0-931a-b5d2be1d760f', 'Responsible', 'responsible@example.com', false, ?, ?, 'human', 'active', NULL),
          ('usr_00000000-0000-7609-aed5-db4b5c95e76c', 'Editor', 'editor@example.com', false, ?, ?, 'human', 'active', NULL),
          ('usr_00000000-0000-7b43-8df8-fd24a5ccdbe8', 'Viewer', 'viewer@example.com', false, ?, ?, 'human', 'active', NULL),
          ('usr_00000000-0000-7171-af76-f9d024000442', 'Removed', 'removed@example.com', false, ?, ?, 'human', 'active', NULL)`
      )
      .run(now, now, now, now, now, now, now, now, now, now);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id,
          joined_at, removed_at, revision, created_at, updated_at
        ) VALUES
          ('ws_00000000-0000-7000-8000-000000000001', 'usr_00000000-0000-7eb0-931a-b5d2be1d760f', 'active', NULL, ?, NULL, 1, ?, ?),
          ('ws_00000000-0000-7000-8000-000000000001', 'usr_00000000-0000-7609-aed5-db4b5c95e76c', 'active', NULL, ?, NULL, 1, ?, ?),
          ('ws_00000000-0000-7000-8000-000000000001', 'usr_00000000-0000-7b43-8df8-fd24a5ccdbe8', 'active', NULL, ?, NULL, 1, ?, ?),
          ('ws_00000000-0000-7000-8000-000000000001', 'usr_00000000-0000-7171-af76-f9d024000442', 'removed', NULL, ?, ?, 2, ?, ?)`
      )
      .run(
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp
      );

    /** Issues one Workspace-bound token for the table actor. */
    const issueToken = (ownerUserId: string, scope: 'workspace' | 'workspace-readonly') =>
      createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId,
        scope,
        workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      }).secret;
    const app = createAppWithWorkspaceAuthority({
      auth: {
        api: { getSession: async () => null },
        handler: async () => new Response(null, { status: 404 }),
      },
      coreDb,
      dataRoot: coreDb.dataRoot,
      mode: 'server',
      store,
    });
    projectFailedAgentHealth(store, {
      message: 'Shared runtime status remains visible.',
      checkedAt: timestamp,
    });
    const cases = [
      {
        name: 'owner',
        secret: issueToken('usr_00000000-0000-7011-88df-c2b1e8466b6f', 'workspace'),
        status: 200,
        visibleIds: [
          'agent-readiness:agent_codex_host',
          `approval:${approval.id}`,
          `knowledge:${knowledgeProposal.id}`,
        ],
      },
      {
        name: 'responsible member',
        secret: issueToken('usr_00000000-0000-7eb0-931a-b5d2be1d760f', 'workspace'),
        status: 200,
        visibleIds: [
          'agent-readiness:agent_codex_host',
          `knowledge:${knowledgeProposal.id}`,
          `question:${questionItem.userInputRequestId}`,
        ],
      },
      {
        name: 'nonresponsible member',
        secret: issueToken('usr_00000000-0000-7609-aed5-db4b5c95e76c', 'workspace'),
        status: 200,
        visibleIds: ['agent-readiness:agent_codex_host', `knowledge:${knowledgeProposal.id}`],
      },
      {
        name: 'readonly responsible member',
        secret: issueToken('usr_00000000-0000-7eb0-931a-b5d2be1d760f', 'workspace-readonly'),
        status: 200,
        visibleIds: ['agent-readiness:agent_codex_host'],
      },
      {
        name: 'second active member',
        secret: issueToken('usr_00000000-0000-7b43-8df8-fd24a5ccdbe8', 'workspace'),
        status: 200,
        visibleIds: ['agent-readiness:agent_codex_host', `knowledge:${knowledgeProposal.id}`],
      },
      {
        name: 'removed member',
        secret: issueToken('usr_00000000-0000-7171-af76-f9d024000442', 'workspace'),
        status: 403,
        visibleIds: [],
      },
    ];
    const scopedRowIds = new Set([
      'agent-readiness:agent_codex_host',
      `approval:${approval.id}`,
      `question:${questionItem.userInputRequestId}`,
      `knowledge:${knowledgeProposal.id}`,
    ]);

    try {
      for (const testCase of cases) {
        const response = await app.request(
          ...operationRequest(
            'attention.list',
            { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
            {
              headers: { authorization: `Bearer ${testCase.secret}` },
            }
          )
        );
        expect(response.status, testCase.name).toBe(testCase.status);
        if (response.status === 200) {
          const attention = ListHumanAttentionResponseSchema.parse(await response.json());
          const proposalRow = attention.items.find(
            (row) => row.id === `knowledge:${knowledgeProposal.id}`
          );
          if (proposalRow)
            expect(proposalRow.source).toMatchObject({
              workspaceId: knowledgeProposal.workspaceId,
              proposalDigest: store.knowledgeProposalDigest(
                knowledgeProposal.workspaceId,
                knowledgeProposal.id
              ),
              baseRevision: knowledgeProposal.baseRevision,
              candidateRevision: knowledgeProposal.candidateRevision,
            });
          const visibleIds = attention.items
            .map((row) => row.id)
            .filter((rowId) => scopedRowIds.has(rowId));
          expect(visibleIds, testCase.name).toEqual(testCase.visibleIds);
        }
      }

      const privateThread = await store.createThread(
        approval.workspaceId,
        'Foreign private requests',
        undefined,
        'conversation',
        { visibility: 'private', privateOwnerUserId: questionItem.responsibleUserId }
      );
      const privateTurn = await store.createTurn(
        approval.workspaceId,
        privateThread.id,
        'Request private decisions',
        approvalTurn.triggerActor
      );
      const privateApprovalRequestId = 'ap_actor_scoped_private';
      const privateQuestionItem = {
        ...questionItem,
        id: testEntityId('it', 'private-actor-question'),
        threadId: privateThread.id,
        turnId: privateTurn.id,
        userInputRequestId: 'ui_actor_scoped_private',
      };
      const privateDb = openTestWorkspaceDb(coreDb, approval.workspaceId);
      try {
        await raiseRecordedPendingRequest(store, privateDb.sqlite, {
          ...approvalRequest,
          requestId: privateApprovalRequestId,
          threadId: privateThread.id,
          raisingTurnId: privateTurn.id,
          requestItemId: testEntityId('it', 'private-actor-approval'),
        });
        await store.completeTurn(privateTurn.id, {
          status: 'completed',
          completedAt: new Date().toISOString(),
        });
        const privateQuestionTurn = await store.createTurn(
          approval.workspaceId,
          privateThread.id,
          'Request private input',
          questionTurn.triggerActor
        );
        privateQuestionItem.turnId = privateQuestionTurn.id;
        await raiseRecordedPendingRequest(
          store,
          privateDb.sqlite,
          {
            ...questionRequest,
            requestId: privateQuestionItem.userInputRequestId,
            threadId: privateThread.id,
            raisingTurnId: privateQuestionTurn.id,
            requestItemId: privateQuestionItem.id,
          },
          privateQuestionItem
        );
      } finally {
        privateDb.sqlite.close();
      }
      const admin = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2999-01-01T00:00:00.000Z',
      }).secret;
      const adminResponse = await app.request(
        ...operationRequest(
          'attention.list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          { headers: { authorization: `Bearer ${admin}` } }
        )
      );
      expect(adminResponse.status).toBe(200);
      expect(
        ListHumanAttentionResponseSchema.parse(await adminResponse.json()).items.map(
          (row) => row.id
        )
      ).toEqual(
        expect.arrayContaining([
          `approval:${privateApprovalRequestId}`,
          `question:${privateQuestionItem.userInputRequestId}`,
        ])
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('projects only the exact unresolved current ready turn-output Artifact Review', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspace = await store.createWorkspace('Versioned Artifact Review');
    const thread = await store.createThread(workspace.id, 'Review worker output');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Produce reviewable output',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      {
        turnId: 'tu_00000000-0000-7736-95e8-e0d3120ed060',
      }
    );
    await store.updateTurn(turn.id, { agentId: 'agent_codex_host' });
    const workspaceDb = openTestWorkspaceDb(coreDb, workspace.id);
    const content = '# Current output';
    const contentDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
    const artifact = await store.createArtifact({
      id: testEntityId('ar', 'artifact_versioned_review'),
      workspaceId: workspace.id,
      threadId: thread.id,
      turnId: turn.id,
      kind: 'report',
      title: 'Current output',
      status: 'ready',
      summary: 'Review the current Artifact version.',
      version: 1,
      content: { format: 'markdown', body: content },
      contentDigest,
      lastMutationRequestId: 'artifact-version-1',
      origin: {
        kind: 'turn-output',
        threadId: thread.id,
        turnId: turn.id,
        requestId: 'artifact-version-1',
      },
      createdAt: timestamp,
      updatedAt: '2026-05-31T00:01:00.000Z',
    });
    try {
      const reviewInput = {
        artifactId: artifact.id,
        contentDigest: artifact.contentDigest,
        sourceThreadId: thread.id,
        sourceTurnId: turn.id,
        sourceAgentId: 'agent_codex_host',
        materialProposal: null,
      } as const;
      createArtifactReview(workspaceDb, {
        ...reviewInput,
        artifactVersion: 2,
        contentDigest: `sha256:${createHash('sha256').update('# Unavailable version').digest('hex')}`,
        createdAt: '2026-05-31T00:02:00.000Z',
      });
      const currentReview = createArtifactReview(workspaceDb, {
        ...reviewInput,
        artifactVersion: artifact.version,
        createdAt: '2026-05-31T00:01:00.000Z',
      });
      const app = createAuthorizedCoreApp(coreDb, store);
      const response = await app.request(
        ...operationRequest('attention.list', { workspaceId: workspace.id }, undefined)
      );
      const responsePayload = await response.json();
      expect(response.status, JSON.stringify(responsePayload)).toBe(200);
      const rows = ListHumanAttentionResponseSchema.parse(responsePayload).items.filter(
        (row) => row.source.type === 'artifact_review'
      );
      expect(rows).toEqual([
        expect.objectContaining({
          id: `artifact-review:${currentReview.reviewId}`,
          kind: 'artifact_review',
          workspaceId: workspace.id,
          threadId: thread.id,
          turnId: turn.id,
          reviewId: currentReview.reviewId,
          artifactId: artifact.id,
          artifactVersion: artifact.version,
          source: {
            type: 'artifact_review',
            reviewId: currentReview.reviewId,
            artifactId: artifact.id,
            artifactVersion: artifact.version,
            workspaceId: workspace.id,
            threadId: thread.id,
            turnId: turn.id,
          },
        }),
      ]);
      expect(rows[0]?.actions).toEqual([
        {
          kind: 'open_artifact',
          label: 'Open artifact',
          method: 'POST',
          href: '/api/app/operations/artifact.read',
        },
      ]);

      await store.updateTurn(turn.id, { agentId: null });
      const contradictoryResponse = await app.request(
        ...operationRequest('attention.list', { workspaceId: workspace.id }, undefined)
      );
      expect(
        ListHumanAttentionResponseSchema.parse(await contradictoryResponse.json()).items.some(
          (row) => row.id === `artifact-review:${currentReview.reviewId}`
        )
      ).toBe(false);
      await store.updateTurn(turn.id, { agentId: 'agent_codex_host' });

      decideArtifactReview(workspaceDb, {
        actorId: 'usr_00000000-0000-7000-8000-000000000001',
        artifactId: artifact.id,
        artifactVersion: artifact.version,
        decision: 'deferred',
        feedback: null,
        requestId: 'defer-current-review',
        artifactContent: content,
        artifactMediaType: 'text/markdown',
        decidedAt: '2026-05-31T00:02:00.000Z',
      });
      const decidedResponse = await app.request(
        ...operationRequest('attention.list', { workspaceId: workspace.id }, undefined)
      );
      expect(
        ListHumanAttentionResponseSchema.parse(await decidedResponse.json()).items.some(
          (row) => row.source.type === 'artifact_review'
        )
      ).toBe(false);
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('omits approval and question requests without an exact completed Gate tuple', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-attention-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Invalid human input gates'
    );
    const approvalTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Incomplete approval request',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const questionThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Independent ungated question'
    );
    const questionTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      questionThread.id,
      'Ungated question request',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const approval = store.createApproval({
      id: 'ap_incomplete_gate',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: thread.id,
      turnId: approvalTurn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve command',
      description: 'Allow the worker to continue.',
      createdAt: timestamp,
      resolvedAt: null,
    });
    await store.createItem({
      id: 'it_00000000-0000-7dc5-a15f-0a5300c223d5',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: approvalTurn.id,
      type: 'approval-request',
      status: 'in_progress',
      approvalRequestId: approval.id,
      title: approval.title,
      description: approval.description,
      kind: approval.kind,
      createdAt: timestamp,
      completedAt: null,
    });
    await store.createItem({
      id: 'it_00000000-0000-7c05-8065-c7352ae9fde5',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: questionThread.id,
      turnId: questionTurn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      userInputRequestId: 'ui_ungated_question',
      prompt: 'Choose a path.',
      questions: [
        {
          id: 'path',
          header: 'Path',
          question: 'Which path should the worker use?',
          options: null,
          isOther: true,
          isSecret: false,
        },
      ],
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const app = createAppWithWorkspaceAuthority({ store });

    const res = await app.request(
      ...operationRequest(
        'attention.list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );

    expect(ListHumanAttentionResponseSchema.parse(await res.json())).toEqual({ items: [] });
  });

  it('omits approval and question rows after matching decisions and answers exist', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-attention-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Resolved human input'
    );
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Run guarded work',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const approval = store.createApproval({
      id: 'ap_resolved',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: thread.id,
      turnId: turn.id,
      kind: 'permission',
      status: 'granted',
      title: 'Approve command',
      description: 'Allow the worker to continue.',
      createdAt: timestamp,
      resolvedAt: timestamp,
    });
    await store.createItem({
      id: 'it_00000000-0000-7153-98b7-1cf814bed058',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'approval-request',
      status: 'completed',
      approvalRequestId: approval.id,
      title: approval.title,
      description: approval.description,
      kind: approval.kind,
      createdAt: timestamp,
      completedAt: timestamp,
    });
    await store.createItem({
      id: 'it_00000000-0000-7938-bfa8-78284423ae95',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'approval-decision',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      causationId: 'it_00000000-0000-7153-98b7-1cf814bed058',
      approvalRequestId: approval.id,
      decision: 'granted',
      decidedAt: timestamp,
      createdAt: timestamp,
      completedAt: timestamp,
    });
    await store.createItem({
      id: 'it_00000000-0000-7d73-bda8-038e78a5a544',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      userInputRequestId: 'ui_resolved',
      prompt: 'Choose a path.',
      questions: [
        {
          id: 'path',
          header: 'Path',
          question: 'Which path should the worker use?',
          options: null,
          isOther: true,
          isSecret: false,
        },
      ],
      createdAt: timestamp,
      completedAt: timestamp,
    });
    await store.createItem({
      id: 'it_00000000-0000-7cbf-a902-22191d1cc0d9',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-input-response',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      causationId: 'it_00000000-0000-7d73-bda8-038e78a5a544',
      userInputRequestId: 'ui_resolved',
      answers: { path: ['Use path A'] },
      answeredAt: timestamp,
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const app = createAppWithWorkspaceAuthority({ store });

    const res = await app.request(
      ...operationRequest(
        'attention.list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );

    expect(ListHumanAttentionResponseSchema.parse(await res.json())).toEqual({ items: [] });
  });

  it('projects scheduler admissions into the unified action center', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const queuedThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Queued scheduler turn'
    );
    const deniedThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Denied scheduler turn'
    );

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_action_center',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: queuedThread.id,
        turnId: 'tu_00000000-0000-759a-99ef-aac3b45895dd',
        inputRef: schedulerFixtureInput(
          'ws_00000000-0000-7000-8000-000000000001',
          'tu_00000000-0000-759a-99ef-aac3b45895dd',
          'Run when capacity is available.'
        ),
        requestedAgentId: 'agent_codex_host',
        profileRef: 'agent_codex_host',
        now: () => timestamp,
      });
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_denied_action_center',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: deniedThread.id,
        turnId: 'tu_00000000-0000-797c-b78d-19110d9c6bdc',
        inputRef: schedulerFixtureInput(
          'ws_00000000-0000-7000-8000-000000000001',
          'tu_00000000-0000-797c-b78d-19110d9c6bdc',
          'Run after pool configuration.'
        ),
        requestedAgentId: 'agent_codex_host',
        profileRef: 'agent_codex_host',
        now: () => timestamp,
      });
      denySchedulerAdmissionEntry(coreDb, {
        queueEntryId: 'queue_denied_action_center',
        denialReason: 'authority-denied',
      });

      const app = createAuthorizedCoreApp(coreDb, store);
      const res = await app.request(
        ...operationRequest(
          'attention.list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          undefined
        )
      );
      const byId = new Map(
        ListHumanAttentionResponseSchema.parse(await res.json()).items.map((row) => [row.id, row])
      );

      expect(byId.get('scheduler-admission:queue_action_center')).toMatchObject({
        kind: 'pending_input',
        severity: 'info',
        threadId: queuedThread.id,
        turnId: 'tu_00000000-0000-759a-99ef-aac3b45895dd',
        source: {
          type: 'scheduler_admission',
          queueEntryId: 'queue_action_center',
          status: 'queued',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: queuedThread.id,
          turnId: 'tu_00000000-0000-759a-99ef-aac3b45895dd',
          requestedAgentId: 'agent_codex_host',
        },
        actions: expect.arrayContaining([
          expect.objectContaining({
            href: '/api/app/operations/scheduler.cancel',
            kind: 'abort',
            method: 'POST',
          }),
        ]),
      });
      // Public attention preserves product lineage while retired scheduling policy stays absent.
      expect(byId.get('scheduler-admission:queue_action_center')?.source).not.toHaveProperty(
        'priorityClass'
      );
      expect(byId.get('scheduler-admission:queue_denied_action_center')).toMatchObject({
        kind: 'blocked_turn',
        severity: 'blocked',
        threadId: deniedThread.id,
        turnId: 'tu_00000000-0000-797c-b78d-19110d9c6bdc',
        summary: expect.stringMatching(/authority/i),
        source: {
          type: 'scheduler_admission',
          queueEntryId: 'queue_denied_action_center',
          status: 'denied',
          denialReason: 'authority-denied',
        },
        actions: expect.arrayContaining([
          expect.objectContaining({
            href: '/api/app/operations/scheduler.retry',
            kind: 'retry_work',
            method: 'POST',
          }),
          expect.objectContaining({
            href: '/api/app/operations/scheduler.cancel',
            kind: 'abort',
            method: 'POST',
          }),
        ]),
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('projects Workspace admissions across authenticated trigger actors', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const shared = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Shared other-user admission'
    );

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_other_user_action_center',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7ed6-81e5-051501208741' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: shared.id,
        turnId: 'tu_00000000-0000-7443-9631-34586a5154c5',
        inputRef: schedulerFixtureInput(
          'ws_00000000-0000-7000-8000-000000000001',
          'tu_00000000-0000-7443-9631-34586a5154c5',
          'Show the Workspace admission to current authorized editors.'
        ),
        requestedAgentId: 'agent_codex_host',
        profileRef: 'agent_codex_host',
        now: () => timestamp,
      });

      const app = createAuthorizedCoreApp(coreDb, store);
      const res = await app.request(
        ...operationRequest(
          'attention.list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          undefined
        )
      );
      const items = ListHumanAttentionResponseSchema.parse(await res.json()).items;

      expect(res.status).toBe(200);
      expect(items.map((row) => row.id)).toContain(
        'scheduler-admission:queue_other_user_action_center'
      );
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('projects recovery evidence into the unified action center', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Recovery evidence'
    );
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Recover worker',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );

    const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
    const nativeDb = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
      fileMustExist: true,
    });
    try {
      nativeDb
        .prepare(
          `
          INSERT INTO worker_control_rejected_evidence (
            rejection_id,
            workspace_id,
            thread_id,
            turn_id,
            agent_session_id,
            package_snapshot_id,
            request_id,
            route,
            operation,
            error_code,
            http_status,
            message,
            rejected_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
        )
        .run(
          'wcr_action_center',
          'ws_00000000-0000-7000-8000-000000000001',
          thread.id,
          turn.id,
          'as_00000000-0000-7f2d-8645-219af3a982a2',
          'pkg_rejected',
          'req_rejected',
          '/api/worker-control/events/append',
          'event_append',
          'worker_control_lineage_mismatch',
          403,
          'Worker control request lineage does not match the active lease.',
          timestamp
        );
      const app = createAuthorizedCoreApp(coreDb, store, nanoHostStorage);
      const queueEntryId = 'queue_action_center';
      const entry = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId,
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: thread.id,
        turnId: turn.id,
        inputRef: schedulerFixtureInput(DEMO_WORKSPACE_ID, turn.id, 'Recover worker'),
        requestedAgentId: 'agent_codex_host',
        profileRef: 'agent_codex_host',
        now: () => timestamp,
      });
      const { recordTestExecutionAttempt } = await import('./test-support/execution-attempt.js');
      const { markSchedulerExecutionAttemptClosing } = await import(
        './runtime/execution-attempt-records.js'
      );
      const attempt = recordTestExecutionAttempt(coreDb, {
        entry,
        attemptId: 'attempt_00000000-0000-7fc1-bf4d-d1a128657cd8',
        agentSessionId: 'as_00000000-0000-7f85-a231-397f40994baa',
        inputRef: 'pkg_orphan',
        bindingRef: 'binding_action_center',
        operationId: 'operation_action_center',
        now: () => timestamp,
      });
      markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: attempt.attemptId,
        cause: 'native-liveness-expired',
        now: () => timestamp,
      });
      const res = await app.request(
        ...operationRequest(
          'attention.list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          undefined
        )
      );
      const byId = new Map(
        ListHumanAttentionResponseSchema.parse(await res.json()).items.map((row) => [row.id, row])
      );

      const rejection = byId.get('worker-control-rejection:wcr_action_center');
      expect(rejection).toMatchObject({
        kind: 'blocked_turn',
        severity: 'risk',
        threadId: thread.id,
        turnId: turn.id,
        source: {
          type: 'worker_control_rejection',
          rejectionId: 'wcr_action_center',
          errorCode: 'worker_control_lineage_mismatch',
          httpStatus: 403,
        },
        actions: [expect.objectContaining({ kind: 'open_thread' })],
      });
      expect(JSON.stringify(rejection)).not.toContain('as_00000000-0000-7f2d-8645-219af3a982a2');
      expect(rejection?.source).not.toHaveProperty('agentSessionId');

      const orphan = byId.get('execution-attempt:attempt_00000000-0000-7fc1-bf4d-d1a128657cd8');
      expect(orphan).toMatchObject({
        kind: 'blocked_turn',
        severity: 'risk',
        threadId: thread.id,
        turnId: turn.id,
        source: {
          type: 'execution_attempt',
          attemptId: 'attempt_00000000-0000-7fc1-bf4d-d1a128657cd8',
          backendId: 'nanohost',
          phase: 'closing',
          disposition: 'unknown',
        },
        actions: [expect.objectContaining({ kind: 'open_thread' })],
      });
      expect(JSON.stringify(orphan)).not.toContain('as_00000000-0000-7f85-a231-397f40994baa');
      expect(orphan?.source).not.toHaveProperty('agentSessionId');

      await shutdownControlStoreWorkerClient();
      const unavailable = await app.request(
        ...operationRequest('attention.list', { workspaceId: DEMO_WORKSPACE_ID }, undefined)
      );
      expect(unavailable.status).toBe(200);
      const remaining = ListHumanAttentionResponseSchema.parse(await unavailable.json()).items;
      expect(remaining.find((row) => row.id === orphan!.id)).toEqual(orphan);
      expect(remaining.some((row) => row.id === rejection!.id)).toBe(false);
    } finally {
      nativeDb.close();
      coreDb.sqlite.close();
    }
  });

  it('advertises the user-input answer route for question actions', async () => {
    const coreDb = createCoreDb();
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Question route metadata'
    );
    const turn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Ask before continuing',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const questionItem = await store.createItem({
      id: 'it_00000000-0000-73c4-a45a-aa883a62b5d1',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: turn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      userInputRequestId: 'ui_question_route',
      prompt: 'Choose the next action.',
      questions: [
        {
          id: 'next_action',
          header: 'Action',
          question: 'Which action should run next?',
          options: null,
          isOther: true,
          isSecret: false,
        },
      ],
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const workspaceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await raiseRecordedPendingRequest(
        store,
        workspaceDb.sqlite,
        {
          requestId: questionItem.userInputRequestId,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: thread.id,
          raisingTurnId: turn.id,
          requestItemId: questionItem.id,
          kind: 'user-input',
          requesterKind: 'assistant',
          responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
          questions: questionItem.questions,
          questionDigest: 'digest-question-route',
          now: timestamp,
        },
        questionItem
      );
    } finally {
      workspaceDb.sqlite.close();
    }
    const app = createAuthorizedCoreApp(coreDb, store);

    const res = await app.request(
      ...operationRequest(
        'attention.list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const row = ListHumanAttentionResponseSchema.parse(await res.json()).items.find(
      (item) => item.id === `question:${questionItem.userInputRequestId}`
    );

    expect(row?.actions.find((action) => action.kind === 'answer_question')).toMatchObject({
      method: 'POST',
      href: '/api/app/operations/question.answer',
    });
    coreDb.sqlite.close();
  });

  it('projects durable staged workspace reviews when artifact rows are not available', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspace = await store.createWorkspace('Durable workspace review');
    const patchText = 'diff --git a/docs/loop.md b/docs/loop.md\n';
    const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;

    try {
      const workspaceDb = openTestWorkspaceDb(coreDb, workspace.id);
      try {
        recordTestWorkspaceSyncReview(workspaceDb, {
          item: {
            artifactId: 'ar_00000000-0000-7ffd-89dd-fe01edeec5cf',
            changeSet: {
              id: 'wcs_durable_review',
              materializationRecordId: 'wmr_durable_review',
              inputSnapshotId: 'wis_durable_review',
              workspaceId: workspace.id,
              resourceId: 'repo_default',
              strategy: 'git',
              base: { commit: 'abc123', contentDigest: null },
              head: { commit: 'def456', contentDigest: null },
              changedPaths: [{ path: 'docs/loop.md', status: 'modified', binary: false }],
              patch: {
                ref: 'artifact://patch',
                digest: patchDigest,
                bytes: Buffer.byteLength(patchText, 'utf8'),
              },
              bundle: null,
              artifactIds: ['ar_00000000-0000-7ffd-89dd-fe01edeec5cf'],
              evidenceRefs: [{ kind: 'worker', ref: 'tu_00000000-0000-795d-ba8d-2a1bd102f9be' }],
              redaction: { status: 'redacted', notes: [] },
              createdAt: timestamp,
            },
            patchPayload: {
              mediaType: 'text/x-diff',
              text: patchText,
              digest: patchDigest,
              bytes: Buffer.byteLength(patchText, 'utf8'),
            },
            review: {
              id: 'swr_durable_review',
              changeSetId: 'wcs_durable_review',
              workspaceId: workspace.id,
              status: 'pending',
              staging: {
                strategy: 'git_worktree',
                ref: 'staging://workspace/wcs_durable_review',
                branch: 'openkit/review/swr_durable_review',
              },
              diffSummary: { filesChanged: 1, additions: 0, deletions: 0 },
              riskSummary: '1 changed path staged for human review.',
              validation: [
                {
                  command: 'worker',
                  status: 'passed',
                  ref: 'tu_00000000-0000-795d-ba8d-2a1bd102f9be',
                },
              ],
              actionCenterRowId: 'workspace-review:swr_durable_review',
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          },
        });
      } finally {
        workspaceDb.sqlite.close();
      }

      ensureLocalUser(coreDb);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: workspace.id,
      });
      const app = createAppWithWorkspaceAuthority({ coreDb, store, mode: 'server' });
      const memberToken = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        scope: 'workspace',
        workspaceIds: [workspace.id],
        expiresAt: '2099-01-01T00:00:00.000Z',
      }).secret;
      const res = await app.request(
        ...operationRequest(
          'attention.list',
          { workspaceId: workspace.id },
          { headers: { authorization: `Bearer ${memberToken}` } }
        )
      );
      const row = ListHumanAttentionResponseSchema.parse(await res.json()).items.find(
        (item) => item.id === 'workspace-review:swr_durable_review'
      );

      expect(row).toMatchObject({
        kind: 'workspace_review',
        artifactId: 'ar_00000000-0000-7ffd-89dd-fe01edeec5cf',
        title: 'Review workspace changes',
        source: {
          type: 'workspace_review',
          reviewId: 'swr_durable_review',
          changeSetId: 'wcs_durable_review',
          status: 'pending',
        },
      });
      expect(row).not.toHaveProperty('threadId');
      expect(row).not.toHaveProperty('turnId');
      const reviewHref = '/api/app/operations/sync.review-read';
      const decisionHref = '/api/app/operations/sync.review-decide';
      expect(row?.actions).toEqual([
        expect.objectContaining({ kind: 'open_artifact', href: reviewHref }),
        { kind: 'accepted', label: 'Accept', method: 'POST', href: decisionHref },
        { kind: 'needs_refinement', label: 'Refine', method: 'POST', href: decisionHref },
        { kind: 'rejected', label: 'Reject', method: 'POST', href: decisionHref },
        { kind: 'blocked', label: 'Block', method: 'POST', href: decisionHref },
      ]);
      expect(row?.actions.some((action) => action.disabled)).toBe(false);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each([
    {
      origin: 'visible' as const,
      artifactId: 'ar_00000000-0000-7c43-906a-222124909c22',
      reviewId: 'swr_visible_origin',
      expectOriginIds: true,
    },
    {
      origin: 'private' as const,
      artifactId: 'ar_00000000-0000-711f-b2c4-08f43f0f334a',
      reviewId: 'swr_private_origin',
      expectOriginIds: false,
    },
    {
      origin: 'imported' as const,
      artifactId: 'ar_00000000-0000-7662-9977-1643ac36023e',
      reviewId: 'swr_imported_origin',
      expectOriginIds: false,
    },
  ])(
    'retains the workspace-review row and actions for $origin backing Artifact origin',
    async ({ origin, artifactId, reviewId, expectOriginIds }) => {
      const coreDb = createCoreDb();
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(coreDb.dataRoot);
        if (coreDb.sqlite.open) coreDb.sqlite.close();
        rmSync(coreDb.dataRoot, { recursive: true, force: true });
      });
      const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
      const workspace = await store.createWorkspace(`${origin} workspace review origin`);

      try {
        const backing = await createWorkspaceReviewBackingArtifact(store, workspace.id, {
          artifactId,
          origin,
        });
        const workspaceDb = openTestWorkspaceDb(coreDb, workspace.id);
        try {
          recordPendingWorkspaceReview(workspaceDb, {
            workspaceId: workspace.id,
            artifactId,
            reviewId,
            path: `docs/${origin}.md`,
            turnRef: backing.turnRef,
          });
        } finally {
          workspaceDb.sqlite.close();
        }

        ensureLocalUser(coreDb);
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          workspaceId: workspace.id,
        });
        const app = createAppWithWorkspaceAuthority({ coreDb, store, mode: 'server' });
        const memberToken = createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          scope: 'workspace',
          workspaceIds: [workspace.id],
          expiresAt: '2099-01-01T00:00:00.000Z',
        }).secret;
        const res = await app.request(
          ...operationRequest(
            'attention.list',
            { workspaceId: workspace.id },
            { headers: { authorization: `Bearer ${memberToken}` } }
          )
        );
        const row = ListHumanAttentionResponseSchema.parse(await res.json()).items.find(
          (item) => item.id === `workspace-review:${reviewId}`
        );
        const reviewHref = '/api/app/operations/sync.review-read';
        const decisionHref = '/api/app/operations/sync.review-decide';

        expect(row).toMatchObject({
          kind: 'workspace_review',
          artifactId,
          source: { type: 'workspace_review', reviewId, status: 'pending' },
        });
        if (expectOriginIds) {
          expect(row).toMatchObject({ threadId: backing.threadId, turnId: backing.turnId });
        } else {
          expect(row).not.toHaveProperty('threadId');
          expect(row).not.toHaveProperty('turnId');
        }
        expect(row?.actions).toEqual([
          expect.objectContaining({ kind: 'open_artifact', href: reviewHref }),
          { kind: 'accepted', label: 'Accept', method: 'POST', href: decisionHref },
          { kind: 'needs_refinement', label: 'Refine', method: 'POST', href: decisionHref },
          { kind: 'rejected', label: 'Reject', method: 'POST', href: decisionHref },
          { kind: 'blocked', label: 'Block', method: 'POST', href: decisionHref },
        ]);
        expect(row?.actions.some((action) => action.disabled)).toBe(false);
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('keeps contradictory Review owners inspect-only after the workspace review is resolved', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspace = await store.createWorkspace('Resolved durable workspace review');
    const thread = await store.createThread(workspace.id, 'Resolved workspace review worker');
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Produce resolved workspace changes',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      {
        turnId: 'tu_00000000-0000-75f9-b75b-8418fe89fe0e',
      }
    );
    const artifactId = 'ar_00000000-0000-78fd-a1c7-c01e811140aa';
    const workspaceDb = openTestWorkspaceDb(coreDb, workspace.id);
    const artifactBody = '{}';
    const artifactRequestId = 'action-center-resolved-workspace-review-output-1';
    const artifactContentDigest = `sha256:${createHash('sha256')
      .update(artifactBody, 'utf8')
      .digest('hex')}`;
    const patchText = 'diff --git a/docs/resolved.md b/docs/resolved.md\n';
    const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;

    try {
      const artifact = await store.createArtifact({
        id: artifactId,
        workspaceId: workspace.id,
        threadId: thread.id,
        turnId: turn.id,
        kind: 'diff',
        title: 'Workspace changes ready for review',
        status: 'ready',
        summary: 'Resolved workspace changes.',
        version: 1,
        content: { format: 'json', body: artifactBody },
        contentDigest: artifactContentDigest,
        lastMutationRequestId: artifactRequestId,
        origin: {
          kind: 'turn-output',
          threadId: thread.id,
          turnId: turn.id,
          requestId: artifactRequestId,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      const genericReview = createArtifactReview(workspaceDb, {
        artifactId: artifact.id,
        artifactVersion: artifact.version,
        contentDigest: artifact.contentDigest,
        sourceThreadId: thread.id,
        sourceTurnId: turn.id,
        sourceAgentId: 'agent_codex_host',
        materialProposal: null,
        createdAt: timestamp,
      });
      recordTestWorkspaceSyncReview(workspaceDb, {
        item: {
          artifactId,
          changeSet: {
            id: 'wcs_resolved_workspace_review',
            materializationRecordId: 'wmr_resolved_workspace_review',
            inputSnapshotId: 'wis_resolved_workspace_review',
            workspaceId: workspace.id,
            resourceId: 'repo_default',
            strategy: 'git',
            base: { commit: 'abc123', contentDigest: null },
            head: { commit: 'def456', contentDigest: null },
            changedPaths: [{ path: 'docs/resolved.md', status: 'modified', binary: false }],
            patch: {
              ref: 'artifact://patch',
              digest: patchDigest,
              bytes: Buffer.byteLength(patchText, 'utf8'),
            },
            bundle: null,
            artifactIds: [artifactId],
            evidenceRefs: [{ kind: 'worker', ref: 'tu_00000000-0000-75f9-b75b-8418fe89fe0e' }],
            redaction: { status: 'redacted', notes: [] },
            createdAt: timestamp,
          },
          patchPayload: {
            mediaType: 'text/x-diff',
            text: patchText,
            digest: patchDigest,
            bytes: Buffer.byteLength(patchText, 'utf8'),
          },
          review: {
            id: 'swr_resolved',
            changeSetId: 'wcs_resolved_workspace_review',
            workspaceId: workspace.id,
            status: 'pending',
            staging: {
              strategy: 'git_worktree',
              ref: 'staging://workspace/wcs_resolved_workspace_review',
              branch: 'openkit/review/swr_resolved',
            },
            diffSummary: { filesChanged: 1, additions: 0, deletions: 0 },
            riskSummary: 'Resolved workspace changes.',
            validation: [],
            actionCenterRowId: 'workspace-review:swr_resolved',
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
      });
      const app = createAuthorizedCoreApp(coreDb, store);
      const pendingResponse = await app.request(
        ...operationRequest('attention.list', { workspaceId: workspace.id }, undefined)
      );
      const pendingRows = ListHumanAttentionResponseSchema.parse(
        await pendingResponse.json()
      ).items;
      const pendingWorkspaceReview = pendingRows.find(
        (row) => row.id === 'workspace-review:swr_resolved'
      );

      expect(pendingRows.map((row) => row.id)).not.toContain(
        `artifact-review:${genericReview.reviewId}`
      );
      expect(pendingWorkspaceReview?.actions[0]).toMatchObject({ kind: 'open_artifact' });
      expect(pendingWorkspaceReview?.actions[0]?.disabled).not.toBe(true);
      expect(
        pendingWorkspaceReview?.actions
          .slice(1)
          .every(
            (action) => action.disabled === true && action.reason?.includes('recovery_required')
          )
      ).toBe(true);
      updateWorkspaceSyncReviewDecision(workspaceDb, {
        requestId: 'resolve-backing-artifact',
        reviewId: 'swr_resolved',
        status: 'rejected',
        updatedAt: '2026-05-31T00:01:00.000Z',
        workspaceId: workspace.id,
      });

      const response = await app.request(
        ...operationRequest('attention.list', { workspaceId: workspace.id }, undefined)
      );
      const resolvedRows = ListHumanAttentionResponseSchema.parse(await response.json()).items;
      const rowIds = resolvedRows.map((row) => row.id);
      const resolvedWorkspaceReview = resolvedRows.find(
        (row) => row.id === 'workspace-review:swr_resolved'
      );

      expect(rowIds).not.toContain(`artifact-review:${genericReview.reviewId}`);
      expect(resolvedWorkspaceReview).toMatchObject({
        severity: 'risk',
        source: { type: 'workspace_review', status: 'rejected' },
      });
      expect(resolvedWorkspaceReview?.actions).toEqual([
        expect.objectContaining({ kind: 'open_artifact', method: 'POST' }),
      ]);
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('projects requires-human workspace recovery rows and omits terminal reconciliation records', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspace = await store.createWorkspace('Workspace recovery review');

    try {
      const workspaceDb = openTestWorkspaceDb(coreDb, workspace.id);
      try {
        recordWorkspaceReconciliationRecord(workspaceDb, {
          id: 'wrr_requires_human',
          workspaceId: workspace.id,
          triggerReason: 'restart',
          affectedRecordIds: ['wmr_requires_human', 'bwh_requires_human'],
          backendHandleSummary: {
            backendKind: 'openshell',
            handleId: 'bwh_requires_human',
            workerSessionId: 'session_requires_human',
            cleanupStatus: 'pending',
          },
          backendReachability: { status: 'unavailable', checkedAt: timestamp, detail: null },
          collectedOutputManifestIds: ['wom_requires_human'],
          evidenceBundleIds: ['evb_requires_human'],
          stateBefore: 'ready',
          stateAfter: 'requires-human',
          quarantineRefs: [],
          requiredHumanDecision: 'inspect_recovery',
          retentionDecision: 'retain-backend',
          startedAt: timestamp,
          finishedAt: null,
        });
        recordWorkspaceReconciliationRecord(workspaceDb, {
          id: 'wrr_recovered',
          workspaceId: workspace.id,
          triggerReason: 'restart',
          affectedRecordIds: ['wmr_recovered'],
          backendHandleSummary: {},
          backendReachability: { status: 'reachable', checkedAt: timestamp, detail: null },
          collectedOutputManifestIds: [],
          evidenceBundleIds: [],
          stateBefore: 'requires-human',
          stateAfter: 'recovered',
          quarantineRefs: [],
          requiredHumanDecision: null,
          retentionDecision: 'teardown-backend',
          startedAt: timestamp,
          finishedAt: timestamp,
        });
      } finally {
        workspaceDb.sqlite.close();
      }

      ensureLocalUser(coreDb);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: workspace.id,
      });
      const app = createAppWithWorkspaceAuthority({ coreDb, store, mode: 'server' });
      const memberToken = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        scope: 'workspace',
        workspaceIds: [workspace.id],
        expiresAt: '2099-01-01T00:00:00.000Z',
      }).secret;
      const res = await app.request(
        ...operationRequest(
          'attention.list',
          { workspaceId: workspace.id },
          { headers: { authorization: `Bearer ${memberToken}` } }
        )
      );
      const rows = ListHumanAttentionResponseSchema.parse(await res.json()).items;
      const row = rows.find((item) => item.id === 'workspace-recovery:wrr_requires_human');

      expect(rows.map((item) => item.id)).not.toContain('workspace-recovery:wrr_recovered');
      expect(row).toMatchObject({
        kind: 'blocked_turn',
        title: 'Workspace recovery needs review',
        summary: 'Recovery requires a human decision: inspect_recovery.',
        severity: 'blocked',
        source: {
          type: 'workspace_recovery',
          reconciliationRecordId: 'wrr_requires_human',
          workspaceId: workspace.id,
          triggerReason: 'restart',
          stateAfter: 'requires-human',
          affectedRecordIds: ['wmr_requires_human', 'bwh_requires_human'],
          evidenceBundleIds: ['evb_requires_human'],
          requiredHumanDecision: 'inspect_recovery',
        },
      });
      expect(row?.actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'open_artifact',
            href: '/api/app/operations/sync.reconciliation-list',
          }),
          expect.objectContaining({
            kind: 'retry_work',
            label: 'Resume collection',
            href: '/api/app/operations/sync.recovery-decide',
            method: 'POST',
          }),
          expect.objectContaining({
            kind: 'accept_review',
            label: 'Stage verified',
            href: '/api/app/operations/sync.recovery-decide',
          }),
          expect.objectContaining({
            kind: 'mark_blocked',
            label: 'Quarantine',
            href: '/api/app/operations/sync.recovery-decide',
          }),
          expect.objectContaining({
            kind: 'abort',
            label: 'Abandon',
            href: '/api/app/operations/sync.recovery-decide',
          }),
        ])
      );
      expect(row?.actions.filter((action) => action.disabled).length).toBe(0);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('agrees produced human attention output with the public schema', async () => {
    const coreDb = createCoreDb();
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(coreDb.dataRoot);
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    const userId = 'usr_00000000-0000-7000-8000-000000000001';
    const actor = { kind: 'user' as const, id: userId };
    const thread = await store.createThread(workspaceId, 'Produced attention');
    const approvalTurn = await store.createTurn(workspaceId, thread.id, 'Approve work', actor);
    const approval = store.createApproval({
      id: 'ap_produced_attention',
      workspaceId,
      threadId: thread.id,
      turnId: approvalTurn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve command',
      description: 'Allow the worker to continue.',
      createdAt: timestamp,
      resolvedAt: null,
    });
    const approvalDb = openTestWorkspaceDb(coreDb, workspaceId);
    try {
      await raiseRecordedPendingRequest(store, approvalDb.sqlite, {
        requestId: approval.id,
        workspaceId,
        threadId: thread.id,
        raisingTurnId: approvalTurn.id,
        requestItemId: 'it_00000000-0000-7a4e-a3f7-f8716b2eab60',
        kind: 'approval',
        requesterKind: 'worker',
        agentId: 'agent_demo',
        responsibleUserId: userId,
        approval: { kind: 'permission', title: approval.title, description: approval.description },
        now: timestamp,
      });
    } finally {
      approvalDb.sqlite.close();
    }
    await store.completeTurn(approvalTurn.id, { status: 'completed', completedAt: timestamp });
    const questionTurn = await store.createTurn(workspaceId, thread.id, 'Ask a question', actor);
    const questionItem = await store.createItem({
      id: 'it_00000000-0000-786f-8510-7bf50e243b96',
      owner: { kind: 'workspace', workspaceId },
      threadId: thread.id,
      turnId: questionTurn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: userId,
      userInputRequestId: 'ui_produced_attention',
      prompt: 'Choose a path.',
      questions: [
        {
          id: 'path',
          header: 'Path',
          question: 'Which path should the worker use?',
          options: null,
          isOther: true,
          isSecret: false,
        },
      ],
      createdAt: timestamp,
      completedAt: timestamp,
    });
    const questionDb = openTestWorkspaceDb(coreDb, workspaceId);
    try {
      await raiseRecordedPendingRequest(
        store,
        questionDb.sqlite,
        {
          requestId: questionItem.userInputRequestId,
          workspaceId,
          threadId: thread.id,
          raisingTurnId: questionTurn.id,
          requestItemId: questionItem.id,
          kind: 'user-input',
          requesterKind: 'assistant',
          responsibleUserId: userId,
          questions: questionItem.questions,
          questionDigest: 'digest-produced-attention',
          now: timestamp,
        },
        questionItem
      );
    } finally {
      questionDb.sqlite.close();
    }
    await store.completeTurn(questionTurn.id, { status: 'completed', completedAt: timestamp });
    const reviewTurn = await store.createTurn(workspaceId, thread.id, 'Review output', actor);
    await store.updateTurn(reviewTurn.id, { agentId: 'agent_codex_host' });
    const content = '# Produced output';
    const contentDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
    const artifact = await store.createArtifact({
      id: testEntityId('ar', 'produced_attention_review'),
      workspaceId,
      threadId: thread.id,
      turnId: reviewTurn.id,
      kind: 'report',
      title: 'Produced output',
      status: 'ready',
      summary: 'Review the produced Artifact version.',
      version: 1,
      content: { format: 'markdown', body: content },
      contentDigest,
      lastMutationRequestId: 'produced-artifact-1',
      origin: {
        kind: 'turn-output',
        threadId: thread.id,
        turnId: reviewTurn.id,
        requestId: 'produced-artifact-1',
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await store.completeTurn(reviewTurn.id, { status: 'completed', completedAt: timestamp });
    const patchText = 'diff --git a/docs/loop.md b/docs/loop.md\n';
    const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;
    const workspaceDb = openTestWorkspaceDb(coreDb, workspaceId);
    try {
      createArtifactReview(workspaceDb, {
        artifactId: artifact.id,
        artifactVersion: artifact.version,
        contentDigest: artifact.contentDigest,
        sourceThreadId: thread.id,
        sourceTurnId: reviewTurn.id,
        sourceAgentId: 'agent_codex_host',
        materialProposal: null,
        createdAt: timestamp,
      });
      recordTestWorkspaceSyncReview(workspaceDb, {
        item: {
          artifactId: 'ar_00000000-0000-7ffd-89dd-fe01edeec5d0',
          changeSet: {
            id: 'wcs_produced_attention',
            materializationRecordId: 'wmr_produced_attention',
            inputSnapshotId: 'wis_produced_attention',
            workspaceId,
            resourceId: 'repo_default',
            strategy: 'git',
            base: { commit: 'abc123', contentDigest: null },
            head: { commit: 'def456', contentDigest: null },
            changedPaths: [{ path: 'docs/loop.md', status: 'modified', binary: false }],
            patch: {
              ref: 'artifact://patch',
              digest: patchDigest,
              bytes: Buffer.byteLength(patchText, 'utf8'),
            },
            bundle: null,
            artifactIds: ['ar_00000000-0000-7ffd-89dd-fe01edeec5d0'],
            evidenceRefs: [{ kind: 'worker', ref: reviewTurn.id }],
            redaction: { status: 'redacted', notes: [] },
            createdAt: timestamp,
          },
          patchPayload: {
            mediaType: 'text/x-diff',
            text: patchText,
            digest: patchDigest,
            bytes: Buffer.byteLength(patchText, 'utf8'),
          },
          review: {
            id: 'swr_produced_attention',
            changeSetId: 'wcs_produced_attention',
            workspaceId,
            status: 'pending',
            staging: {
              strategy: 'git_worktree',
              ref: 'staging://workspace/wcs_produced_attention',
              branch: 'openkit/review/swr_produced_attention',
            },
            diffSummary: { filesChanged: 1, additions: 0, deletions: 0 },
            riskSummary: '1 changed path staged for human review.',
            validation: [{ command: 'worker', status: 'passed', ref: reviewTurn.id }],
            actionCenterRowId: 'workspace-review:swr_produced_attention',
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
      });
      recordWorkspaceReconciliationRecord(workspaceDb, {
        id: 'wrr_produced_attention',
        workspaceId,
        triggerReason: 'restart',
        affectedRecordIds: ['wmr_produced_attention'],
        backendHandleSummary: {},
        backendReachability: { status: 'unavailable', checkedAt: timestamp, detail: null },
        collectedOutputManifestIds: [],
        evidenceBundleIds: ['evb_produced_attention'],
        stateBefore: 'ready',
        stateAfter: 'requires-human',
        quarantineRefs: [],
        requiredHumanDecision: 'inspect_recovery',
        retentionDecision: 'retain-backend',
        startedAt: timestamp,
        finishedAt: null,
      });
    } finally {
      workspaceDb.sqlite.close();
    }

    createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: actor,
      queueEntryId: 'queue_produced_attention',
      workspaceId,
      threadId: thread.id,
      turnId: approvalTurn.id,
      inputRef: schedulerFixtureInput(workspaceId, approvalTurn.id, 'Queue produced attention.'),
      requestedAgentId: 'agent_codex_host',
      profileRef: 'agent_codex_host',
      now: () => timestamp,
    });
    createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      triggerActor: actor,
      queueEntryId: 'queue_denied_produced_attention',
      workspaceId,
      threadId: thread.id,
      turnId: questionTurn.id,
      inputRef: schedulerFixtureInput(workspaceId, questionTurn.id, 'Deny produced attention.'),
      requestedAgentId: 'agent_codex_host',
      profileRef: 'agent_codex_host',
      now: () => timestamp,
    });
    denySchedulerAdmissionEntry(coreDb, {
      queueEntryId: 'queue_denied_produced_attention',
      denialReason: 'authority-denied',
    });
    await createKnowledgeProposalFixture(
      store,
      workspaceId,
      'produced-attention',
      'Review this page.'
    );
    projectFailedAgentHealth(store, {
      message: 'Shared runtime status remains visible.',
      checkedAt: timestamp,
    });
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });

    // Eligible checkpoint closeout belongs to the worker-release owner. This supplies that
    // owner's interrupted state so the Action Center branch can emit its real row and action.
    const materialized = vi
      .spyOn(workerRecovery, 'materializeInterruptedWorkerStates')
      .mockReturnValue([
        {
          kind: 'interrupted_worker_state',
          checkpointId: 'checkpoint_produced_attention',
          workspaceId,
          threadId: thread.id,
          turnId: approvalTurn.id,
          goalId: null,
          taskId: null,
          stage: 'running_worker',
          iteration: 1,
          workerSessionId: testEntityId('as', 'produced_attention_session'),
          contextDigest: null,
          contextAssembly: null,
          stopReason: null,
          diagnosticsSummary: null,
          replayInstruction: false,
          choices: [{ kind: 'retry', label: 'Retry interrupted worker turn' }],
          materializedAt: timestamp,
          sourceUpdatedAt: timestamp,
        } as ReturnType<typeof workerRecovery.materializeInterruptedWorkerStates>[number],
      ]);
    onTestFinished(() => materialized.mockRestore());

    const rows = readHumanAttention({
      actor: { kind: 'local', userId },
      administratorEligible: true,
      coreDb,
      repositoryWorkspaceDb: (id) => openWorkspaceDb(coreDb.dataRoot, id),
      store,
      workspaceId,
    }).items;
    const emittedKinds = new Set(rows.map((row) => row.kind));
    const emittedActions = new Set(rows.flatMap((row) => row.actions.map((action) => action.kind)));
    const reservedRowKinds = new Set<string>();
    const reservedActionKinds = new Set<string>();

    expect([...emittedKinds].sort()).toEqual(
      [...HumanAttentionKindSchema.options].filter((kind) => !reservedRowKinds.has(kind)).sort()
    );
    expect([...emittedActions].sort()).toEqual(
      [...HumanAttentionActionKindSchema.options]
        .filter((kind) => !reservedActionKinds.has(kind))
        .sort()
    );
    for (const kind of reservedRowKinds) expect(emittedKinds.has(kind)).toBe(false);
    for (const kind of reservedActionKinds) expect(emittedActions.has(kind)).toBe(false);
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
