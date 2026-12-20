import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyEdits, modify } from 'jsonc-parser';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from './config/runtime-config.js';
import { ProviderRegistry } from './providers/registry.js';
import { raiseRecordedPendingRequest } from './runtime/pending-request-flow.js';
import { readPendingRequest, validateCanonicalLoad } from './runtime/pending-requests.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import * as dbModule from './storage/db.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { closeWorkspaceProductReadHandles } from './storage/main-read-handles.js';
import { applyMigrations } from './storage/migrate.js';
import * as workspaceFileRecords from './storage/workspace-file-records.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority as createApp } from './test-support/app.js';
import { createDemoStore } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { admitTestWorkerTurn } from './test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

describe('workspace dashboard app API', () => {
  it('projects the authenticated User Agent preference in Workspace and empty-Thread dashboards', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-dashboard-user-preference-'));
    let coreDb: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      if (coreDb?.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: FIXTURE_LOCAL_USER_ID, workspaceId });
    const serverAgent = 'agent_server';
    const workspaceAgent = 'agent_workspace';
    const userAgent = 'agent_user';
    const serverPath = join(dataRoot, 'config', 'server.jsonc');
    const workspacePath = join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
    const userPath = join(dataRoot, 'users', FIXTURE_LOCAL_USER_ID, 'config', 'user.jsonc');
    const workspaceSource = readFileSync(workspacePath, 'utf8');
    writeFileSync(
      workspacePath,
      applyEdits(
        workspaceSource,
        modify(workspaceSource, ['workspace', 'defaultAgentId'], workspaceAgent, {})
      )
    );
    for (const [path, config] of [
      [serverPath, { schemaVersion: 1, defaults: { defaultAgentId: serverAgent } }],
      [userPath, { schemaVersion: 1, workspaces: [{ workspaceId, agentId: userAgent }] }],
    ] as const) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(config));
    }
    const snapshot = createInMemoryRuntimeConfigSnapshot({
      dataRoot,
      openKitConfig: JSON.parse(readFileSync(serverPath, 'utf8')),
      agentManifests: [serverAgent, workspaceAgent, userAgent].map(
        (agentId) => createTestAgentSetup({ agentId }).manifest
      ),
      workspaceConfigs: [
        {
          workspaceId,
          path: workspacePath,
          config: JSON.parse(readFileSync(workspacePath, 'utf8')),
        },
      ],
      userConfigs: [
        {
          userId: FIXTURE_LOCAL_USER_ID,
          path: userPath,
          config: JSON.parse(readFileSync(userPath, 'utf8')),
        },
      ],
    });
    const runtimeConfigManager = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: snapshot,
    });
    const app = createApp({ store, coreDb, runtimeConfigManager });
    const workspaceResponse = await app.request(
      ...operationRequest('workspace.dashboard', { workspaceId })
    );
    expect(workspaceResponse.status).toBe(200);
    expect
      .soft(await workspaceResponse.json())
      .toMatchObject({ defaultContext: { agentId: userAgent } });
    const thread = await store.createThread(workspaceId, 'No assigned Turn');
    expect(store.listThreadTurns(workspaceId, thread.id)).toEqual([]);
    const threadResponse = await app.request(
      ...operationRequest('thread.dashboard', { workspaceId, threadId: thread.id })
    );
    expect(threadResponse.status).toBe(200);
    const body = await threadResponse.json();
    expect(body.viewerUserId).toBe(FIXTURE_LOCAL_USER_ID);
    expect.soft(body).toMatchObject({
      turns: [],
      composer: { defaultAgentId: userAgent },
      workStatus: { selectedAgentId: userAgent },
    });
    expect(store.listThreadTurns(workspaceId, thread.id)).toEqual([]);
  });

  it('returns aggregate workspace status and default execution context', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-dashboard-'));
    let coreDb: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      if (coreDb?.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    for (const workspace of store.listWorkspaces()) {
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: workspace.id,
      });
    }
    const app = createApp({ store, coreDb });
    const res = await app.request(
      ...operationRequest('workspace.dashboard', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      workspace: {
        id: 'ws_00000000-0000-7000-8000-000000000001',
        name: 'Demo Workspace',
      },
      counts: {
        threadCount: 1,
        artifactCount: 0,
        knowledgeEntryCount: 1,
        providerCount: 1,
      },
      defaultContext: {
        agentId: null,
      },
      agentHealth: [],
      recentThreads: [
        {
          id: 'th_00000000-0000-7000-8000-000000000001',
        },
      ],
    });
  });

  it('counts providers from the runtime registry', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-dashboard-'));
    let coreDb: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      if (coreDb?.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const providerRegistry = new ProviderRegistry([
      {
        baseUrl: 'https://api.example.com/v1',
        displayName: 'Example',
        id: 'example',
        kind: 'direct',
        models: ['example-model'],
        secretRef: 'env:EXAMPLE_API_KEY',
      },
    ]);
    const store = await createDemoStore({ dataRoot });
    coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    for (const workspace of store.listWorkspaces()) {
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: workspace.id,
      });
    }
    const app = createApp({ providerRegistry, store, coreDb });
    const res = await app.request(
      ...operationRequest('workspace.dashboard', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.counts.providerCount).toBe(1);
  });

  it('summarizes active work, completions, and attention-needed items', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-dashboard-work-'));
    let coreDb: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      if (coreDb?.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const activeThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Active worker turn'
    );
    const activeTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      activeThread.id,
      'Run active worker turn',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      },
      null,
      { status: 'pending', agentId: 'agent_codex_host', executorKind: 'worker' }
    );
    const attentionThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Approval handoff'
    );
    const attentionTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      attentionThread.id,
      'Ask before writing',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const completedThread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Completed review'
    );
    const completedTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      completedThread.id,
      'Finish review',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const completedAt = new Date().toISOString();
    const artifactRequestId = 'artifact-create-workspace-completion';
    const artifactBody = 'Review is complete.';

    admitTestWorkerTurn(store, activeTurn, testEntityId('launch', activeTurn.id));

    const approval = store.createApproval({
      id: 'ap_workspace_attention',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: attentionThread.id,
      turnId: attentionTurn.id,
      kind: 'permission',
      status: 'pending',
      title: 'Approve file edit',
      description: 'Worker needs permission before editing files.',
      createdAt: attentionTurn.startedAt ?? completedAt,
      resolvedAt: null,
    });
    await store.createItem({
      id: 'it_00000000-0000-7820-915a-25ba0ed16670',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: attentionThread.id,
      turnId: attentionTurn.id,
      type: 'approval-request',
      status: 'completed',
      approvalRequestId: approval.id,
      title: approval.title,
      description: approval.description,
      kind: approval.kind,
      createdAt: attentionTurn.startedAt ?? completedAt,
      completedAt: attentionTurn.startedAt ?? completedAt,
    });
    await store.createArtifact({
      id: 'ar_00000000-0000-7857-9177-e94eebaad31f',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: completedThread.id,
      turnId: completedTurn.id,
      kind: 'summary',
      title: 'Review summary',
      status: 'ready',
      summary: 'Review is complete.',
      version: 1,
      content: { format: 'markdown', body: artifactBody },
      contentDigest: `sha256:${createHash('sha256').update(artifactBody, 'utf8').digest('hex')}`,
      lastMutationRequestId: artifactRequestId,
      origin: {
        kind: 'turn-output',
        threadId: completedThread.id,
        turnId: completedTurn.id,
        requestId: artifactRequestId,
      },
      createdAt: completedAt,
      updatedAt: completedAt,
    });
    await store.updateTurn(completedTurn.id, { status: 'completed', completedAt });
    coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    for (const workspace of store.listWorkspaces()) {
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: workspace.id,
      });
    }
    const app = createApp({ store, coreDb });
    const res = await app.request(
      ...operationRequest('workspace.dashboard', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    );

    expect(res.status).toBe(200);
    const dashboard = await res.json();
    expect(dashboard.activeWork).toHaveLength(2);
    expect(dashboard.activeWork).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          threadId: activeThread.id,
          title: 'Active worker turn',
          status: 'running',
          agentId: 'agent_codex_host',
        }),
        expect.objectContaining({
          threadId: attentionThread.id,
          title: 'Approval handoff',
          status: 'running',
          agentId: null,
        }),
      ])
    );
    for (const row of dashboard.activeWork) expect(row).not.toHaveProperty('mode');
    expect(dashboard).toMatchObject({
      recentCompletions: [
        {
          threadId: completedThread.id,
          turnId: completedTurn.id,
          artifactCount: 1,
        },
      ],
      attentionNeeded: [
        {
          threadId: attentionThread.id,
          turnId: attentionTurn.id,
          kind: 'approval',
          itemId: 'it_00000000-0000-7820-915a-25ba0ed16670',
          summary: 'Approve file edit',
        },
      ],
    });
  });

  it.each([
    {
      name: 'first newest exact-Turn output ahead of a newer Thread output',
      artifacts: [
        ['ar_00000000-0000-7b23-9848-63d3724f90d8', 'exact', 0, 'Old exact summary'],
        ['ar_00000000-0000-72bf-b345-fe18766828bb', 'exact', 2, 'First newest exact summary'],
        ['ar_00000000-0000-7712-9c75-5be99f3b4575', 'exact', 2, 'Second newest exact summary'],
        ['ar_00000000-0000-76d7-aef5-ff5634adaa8b', 'other', 3, 'Newer Thread summary'],
      ],
      summary: 'First newest exact summary',
      count: 3,
    },
    {
      name: 'first newest Thread output when the completed Turn has none',
      artifacts: [
        ['ar_00000000-0000-79d3-a354-4465791ffe5f', 'other', 0, 'Old Thread summary'],
        ['ar_00000000-0000-7a7a-bc25-bdab6591bcb1', 'other', 2, 'First newest Thread summary'],
        ['ar_00000000-0000-7c6d-bb47-5eae545b3a52', 'other', 2, 'Second newest Thread summary'],
      ],
      summary: 'First newest Thread summary',
      count: 0,
    },
    {
      name: 'Thread preview for an empty inventory',
      artifacts: [],
      summary: 'Thread preview',
      count: 0,
    },
    {
      name: 'Thread preview for a null exact summary rather than another Artifact',
      artifacts: [
        ['ar_00000000-0000-738f-a8f0-275edcf7e48b', 'exact', 0, null],
        ['ar_00000000-0000-7232-95be-4bb6040144c3', 'other', 3, 'Do not use this summary'],
      ],
      summary: 'Thread preview',
      count: 1,
    },
    {
      name: 'empty exact summary without falling back to Thread output or preview',
      artifacts: [
        ['ar_00000000-0000-78d5-8978-dba0fe6d4350', 'exact', 0, ''],
        ['ar_00000000-0000-7232-95be-4bb6040144c3', 'other', 3, 'Do not use this summary'],
      ],
      summary: '',
      count: 1,
    },
    {
      name: 'Thread preview for the newest null Thread summary rather than older output',
      artifacts: [
        ['ar_00000000-0000-79d3-a354-4465791ffe5f', 'other', 0, 'Do not use this summary'],
        ['ar_00000000-0000-704f-bdd3-e1428984a4ac', 'other', 3, null],
      ],
      summary: 'Thread preview',
      count: 0,
    },
  ] as const)('preserves completion selection: $name', async ({ artifacts, summary, count }) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-dashboard-completion-'));
    let coreDb: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      if (coreDb?.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Completion selection'
    );
    const completedTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Thread preview',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const completedAt = '2026-07-19T00:04:00.000Z';
    // Fresh Artifact references need a live producer; finish exact outputs before the next Turn.
    for (const scope of ['exact', 'other'] as const) {
      if (scope === 'other') {
        await store.updateTurn(completedTurn.id, { status: 'completed', completedAt });
      }
      const turn =
        scope === 'exact'
          ? completedTurn
          : await store.createTurn(
              'ws_00000000-0000-7000-8000-000000000001',
              thread.id,
              'Thread preview',
              {
                kind: 'user',
                id: 'usr_00000000-0000-7000-8000-000000000001',
              }
            );
      for (const [id, artifactScope, minute, artifactSummary] of artifacts) {
        if (artifactScope !== scope) continue;
        const turnId = turn.id;
        await store.createArtifact({
          id,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: thread.id,
          turnId,
          kind: 'summary',
          title: id,
          status: 'ready',
          summary: artifactSummary,
          version: 1,
          content: { format: 'markdown', body: id },
          contentDigest: `sha256:${createHash('sha256').update(id, 'utf8').digest('hex')}`,
          lastMutationRequestId: id,
          origin: { kind: 'turn-output', threadId: thread.id, turnId, requestId: id },
          createdAt: '2026-07-19T00:00:00.000Z',
          updatedAt: `2026-07-19T00:0${minute}:00.000Z`,
        });
      }
    }
    coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    for (const workspace of store.listWorkspaces()) {
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: workspace.id,
      });
    }
    const app = createApp({ store, coreDb });
    const res = await app.request(
      ...operationRequest('workspace.dashboard', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.recentCompletions).toEqual([
      {
        threadId: thread.id,
        title: 'Completion selection',
        turnId: completedTurn.id,
        completedAt,
        artifactCount: count,
        summary,
      },
    ]);
  });

  it('does not surface secret pending decision items as actionable', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-dashboard-secret-'));
    let coreDb: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      if (coreDb?.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Invalid dashboard attention'
    );
    const timestamp = '2026-07-19T00:00:00.000Z';
    const secretTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Secret question',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    await store.createItem({
      id: 'it_00000000-0000-7aa3-b54b-e32a25a56598',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: thread.id,
      turnId: secretTurn.id,
      type: 'user-input-request',
      status: 'completed',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      userInputRequestId: 'ui_workspace_secret',
      prompt: 'Enter a secret.',
      questions: [
        {
          id: 'secret',
          header: 'Secret',
          question: 'What is the secret?',
          options: null,
          isOther: true,
          isSecret: true,
        },
      ],
      createdAt: timestamp,
      completedAt: timestamp,
    });
    coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    for (const workspace of store.listWorkspaces()) {
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: FIXTURE_LOCAL_USER_ID,
        workspaceId: workspace.id,
      });
    }
    const app = createApp({ store, coreDb });

    const response = await app.request(
      ...operationRequest('workspace.dashboard', {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ attentionNeeded: [] });
  });

  it('hides exact decision rows from readonly actors while preserving shared failures', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-dashboard-readonly-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const thread = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Readonly attention'
    );
    const timestamp = '2026-07-19T00:00:00.000Z';
    const failedTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Shared failure',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    await store.updateTurn(failedTurn.id, {
      completedAt: timestamp,
      error: { code: 'worker_failed', message: 'Shared worker failure.' },
      status: 'failed',
    });
    const approvalTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      thread.id,
      'Request approval',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      const approval = await raiseRecordedPendingRequest(store, workspaceDb.sqlite, {
        requestId: 'ap_workspace_readonly',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: thread.id,
        raisingTurnId: approvalTurn.id,
        requestItemId: 'it_00000000-0000-73b2-97a8-ad8ddcd0adb2',
        kind: 'approval',
        requesterKind: 'person',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        // The projection needs real Pending authority; this fixture intent executes no command.
        governedIntent: { operation: 'fixture', scenario: 'workspace-dashboard-readonly' },
        approval: {
          kind: 'permission',
          title: 'Readonly approval',
          description: 'Readonly actors cannot respond.',
        },
        now: timestamp,
      });
      expect(readPendingRequest(workspaceDb.sqlite, approval.requestId)).toEqual(approval);
      expect(
        validateCanonicalLoad(
          approval,
          store.listThreadTurns('ws_00000000-0000-7000-8000-000000000001', thread.id)
        )
      ).toBeNull();
      const readonlyToken = createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2999-01-01T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        scope: 'workspace-readonly',
        workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      });
      const app = createApp({
        auth: {
          api: { getSession: async () => null },
          handler: async () => new Response(null, { status: 404 }),
        },
        coreDb,
        dataRoot,
        mode: 'server',
        store,
      });

      const response = await app.request(
        ...operationRequest(
          'workspace.dashboard',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {
            headers: { authorization: `Bearer ${readonlyToken.secret}` },
          }
        )
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        attentionNeeded: [
          {
            threadId: thread.id,
            turnId: failedTurn.id,
            kind: 'failed',
            itemId: null,
            summary: 'Shared worker failure.',
          },
        ],
      });
      expect(readPendingRequest(workspaceDb.sqlite, approval.requestId)).toEqual(approval);
    } finally {
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
    }
  });

  it('MT-05: folds multi-page (>128) private/public visibility and preserves list vs viewer counts with zero Main page prepares', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-mt05-multipage-'));
    let coreDb: ReturnType<typeof openCoreDb> | undefined;
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(dataRoot);
      if (coreDb?.sqlite.open) coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot });
    coreDb = openCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const otherUserId = testEntityId('usr', 905);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: FIXTURE_LOCAL_USER_ID, workspaceId });

    const baselineThreads = store.listThreads(workspaceId).length;
    const publicCount = 70;
    const ownPrivateCount = 35;
    const otherPrivateCount = 30;
    // Total > 128 forces multi-page folding across 128-row readNativeProductPages cuts in the read worker.
    for (let i = 0; i < publicCount; i += 1) {
      await store.createThread(
        workspaceId,
        `Public thread ${String(i).padStart(3, '0')}`,
        undefined,
        'conversation',
        { visibility: 'workspace' }
      );
    }
    for (let i = 0; i < ownPrivateCount; i += 1) {
      await store.createThread(
        workspaceId,
        `Own private ${String(i).padStart(3, '0')}`,
        undefined,
        i === 0 ? 'conversation' : 'administration',
        { visibility: 'private', privateOwnerUserId: FIXTURE_LOCAL_USER_ID }
      );
    }
    for (let i = 0; i < otherPrivateCount; i += 1) {
      await store.createThread(
        workspaceId,
        `Other private ${String(i).padStart(3, '0')}`,
        undefined,
        i === 0 ? 'conversation' : 'administration',
        { visibility: 'private', privateOwnerUserId: otherUserId }
      );
    }
    const expectedTotalThreads =
      baselineThreads + publicCount + ownPrivateCount + otherPrivateCount;
    const expectedVisibleThreads = baselineThreads + publicCount + ownPrivateCount;
    expect(expectedTotalThreads).toBeGreaterThan(128);

    const app = createApp({
      auth: {
        api: { getSession: async () => ({ user: { id: FIXTURE_LOCAL_USER_ID } }) },
        handler: async () => new Response(null, { status: 404 }),
      },
      coreDb,
      dataRoot,
      mode: 'server',
      store,
    });
    // Let one-time createApp startup boot settle before observing serving requests.
    const warmup = await app.request(...operationRequest('workspace.list', {}));
    expect(warmup.status).toBe(200);

    const pagesSpy = vi.spyOn(workspaceFileRecords, 'readNativeProductPages');
    const productSpy = vi.spyOn(workspaceFileRecords, 'readNativeProduct');
    const openWsDbSpy = vi.spyOn(dbModule, 'openAdmittedWorkspaceReadDb');
    const getWorkspaceSpy = vi.spyOn(store, 'getWorkspace');
    const listThreadsSpy = vi.spyOn(store, 'listThreads');
    const listTurnsSpy = vi.spyOn(store, 'listThreadTurns');

    const listResponse = await app.request(...operationRequest('workspace.list', {}));
    expect(listResponse.status).toBe(200);
    const listBody = (await listResponse.json()) as {
      items: Array<{ workspace: { id: string; counts: { threadCount: number } } }>;
    };
    const listedWorkspace = listBody.items.find((item) => item.workspace.id === workspaceId);
    expect(listedWorkspace?.workspace.counts.threadCount).toBe(expectedTotalThreads);

    const readResponse = await app.request(...operationRequest('workspace.read', { workspaceId }));
    expect(readResponse.status).toBe(200);
    const readBody = (await readResponse.json()) as { counts: { threadCount: number } };
    expect(readBody.counts.threadCount).toBe(expectedVisibleThreads);

    const dashboardResponse = await app.request(
      ...operationRequest('workspace.dashboard', { workspaceId })
    );
    expect(dashboardResponse.status).toBe(200);
    const dashboardBody = (await dashboardResponse.json()) as {
      counts: { threadCount: number };
      workspace: { counts: { threadCount: number } };
      recentThreads: Array<{
        id: string;
        updatedAt: string;
        visibility: string;
        privateOwnerUserId?: string;
      }>;
    };
    expect(dashboardBody.counts.threadCount).toBe(expectedVisibleThreads);
    expect(dashboardBody.workspace.counts.threadCount).toBe(expectedVisibleThreads);
    expect(dashboardBody.recentThreads).toHaveLength(10);
    for (const thread of dashboardBody.recentThreads) {
      expect(
        thread.visibility === 'workspace' || thread.privateOwnerUserId === FIXTURE_LOCAL_USER_ID
      ).toBe(true);
    }
    for (let i = 1; i < dashboardBody.recentThreads.length; i += 1) {
      expect(
        dashboardBody.recentThreads[i - 1]!.updatedAt >= dashboardBody.recentThreads[i]!.updatedAt
      ).toBe(true);
    }

    const resourcesResponse = await app.request(
      ...operationRequest('workspace.resources', { workspaceId })
    );
    expect(resourcesResponse.status).toBe(200);

    expect(pagesSpy).not.toHaveBeenCalled();
    expect(productSpy).not.toHaveBeenCalled();
    expect(openWsDbSpy).not.toHaveBeenCalled();
    expect(getWorkspaceSpy).not.toHaveBeenCalled();
    expect(listThreadsSpy).not.toHaveBeenCalled();
    expect(listTurnsSpy).not.toHaveBeenCalled();
  });
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
