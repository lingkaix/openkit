import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import { openCoreDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { createTestAgentSetup } from './test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from './test-support/app.js';
import { createDemoStore } from './test-support/demo-store.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

/** Navigation must project current activity rather than creation order or terminal success. */
describe('conversation navigation', () => {
  it('orders working and recently replied conversations, hides foreign private and archived Threads for an ordinary member, and preserves unknown activity', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'navigation-member-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    onTestFinished(() => disposeTestStore(dataRoot, coreDb));
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }).secret;
    await store.archiveThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001'
    );
    const older = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Older conversation'
    );
    const newer = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Newer conversation'
    );
    const working = await store.createThread('ws_00000000-0000-7000-8000-000000000001', 'Working');
    await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Private outsider',
      undefined,
      'conversation',
      {
        visibility: 'private',
        privateOwnerUserId: 'usr_00000000-0000-76a2-91eb-629d90835e80',
      }
    );
    const archived = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Archived'
    );
    await store.archiveThread('ws_00000000-0000-7000-8000-000000000001', archived.id);
    const olderTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      older.id,
      'Earlier input',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      { startedAt: '2026-09-15T00:00:00.000Z' }
    );
    await store.updateTurn(olderTurn.id, { agentId: 'quick-chat' });
    await store.createItem({
      id: 'it_00000000-0000-76ec-a4bd-a0ffd301133c',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: older.id,
      turnId: olderTurn.id,
      type: 'assistant-message',
      status: 'completed',
      actor: { kind: 'agent', id: 'assistant' },
      text: 'Later reply',
      createdAt: '2026-09-15T04:00:00.000Z',
      completedAt: '2026-09-15T04:00:00.000Z',
    });
    await store.updateTurn(olderTurn.id, {
      status: 'completed',
      completedAt: '2026-09-15T01:00:00.000Z',
    });
    const newerTurn = await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      newer.id,
      'Newer input',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      { startedAt: '2026-09-15T02:00:00.000Z' }
    );
    await store.updateTurn(newerTurn.id, { agentId: 'agent_codex_host' });
    await store.updateTurn(newerTurn.id, {
      status: 'completed',
      completedAt: '2026-09-15T03:00:00.000Z',
    });
    await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      working.id,
      'Unassigned work',
      {
        kind: 'user',
        id: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const app = createAppWithWorkspaceAuthority({
      mode: 'server',
      coreDb,
      store,
      agentManifests: [createTestAgentSetup().manifest],
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });
    const response = await app.request(
      ...operationRequest(
        'conversation.navigation',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { headers: { authorization: `Bearer ${token}` } }
      )
    );
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.items.map((row: { thread: { id: string } }) => row.thread.id)).toEqual([
      working.id,
      older.id,
      newer.id,
    ]);
    expect(result.nextCursor).toBeNull();
    expect(result.items[0]).toMatchObject({ activity: 'unknown', state: 'working' });
    expect(result.items[2]).toMatchObject({ activity: 'task', state: 'idle' });
    expect(result.items[1]).toMatchObject({
      activity: 'chat',
      state: 'idle',
      lastActivityAt: '2026-09-15T04:00:00.000Z',
    });

    const firstPage = await (
      await app.request(
        ...operationRequest(
          'conversation.navigation',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', limit: 1 },
          { headers: { authorization: `Bearer ${token}` } }
        )
      )
    ).json();
    expect(firstPage.items.map((row: { thread: { id: string } }) => row.thread.id)).toEqual([
      working.id,
    ]);
    expect(typeof firstPage.nextCursor).toBe('string');

    const secondPage = await (
      await app.request(
        ...operationRequest(
          'conversation.navigation',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            limit: 1,
            cursor: firstPage.nextCursor,
          },
          { headers: { authorization: `Bearer ${token}` } }
        )
      )
    ).json();
    expect(secondPage.items.map((row: { thread: { id: string } }) => row.thread.id)).toEqual([
      older.id,
    ]);
    expect(typeof secondPage.nextCursor).toBe('string');

    const thirdPage = await (
      await app.request(
        ...operationRequest(
          'conversation.navigation',
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            cursor: secondPage.nextCursor,
          },
          { headers: { authorization: `Bearer ${token}` } }
        )
      )
    ).json();
    expect(thirdPage.items.map((row: { thread: { id: string } }) => row.thread.id)).toEqual([
      newer.id,
    ]);
    expect(thirdPage.nextCursor).toBeNull();

    const invalidCursor = await app.request(
      ...operationRequest(
        'conversation.navigation',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          cursor: 'not-a-cursor',
        },
        { headers: { authorization: `Bearer ${token}` } }
      )
    );
    expect(invalidCursor.status).toBe(400);
    expect(await invalidCursor.json()).toMatchObject({ code: 'invalid_request' });

    const secondWorkspace = await store.createWorkspace('Second Workspace');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: secondWorkspace.id,
    });
    const bothToken = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: ['ws_00000000-0000-7000-8000-000000000001', secondWorkspace.id],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }).secret;
    const crossWorkspaceCursor = await app.request(
      ...operationRequest(
        'conversation.navigation',
        {
          workspaceId: secondWorkspace.id,
          cursor: firstPage.nextCursor,
        },
        { headers: { authorization: `Bearer ${bothToken}` } }
      )
    );
    expect(crossWorkspaceCursor.status).toBe(400);
    expect(await crossWorkspaceCursor.json()).toMatchObject({ code: 'invalid_request' });
  });

  it('shows a foreign private Thread to a current administrator', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'navigation-admin-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    onTestFinished(() => disposeTestStore(dataRoot, coreDb));
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const outsider = await store.createThread(
      'ws_00000000-0000-7000-8000-000000000001',
      'Private outsider',
      undefined,
      'conversation',
      {
        visibility: 'private',
        privateOwnerUserId: 'usr_00000000-0000-76a2-91eb-629d90835e80',
      }
    );
    const app = createAppWithWorkspaceAuthority({
      mode: 'server',
      coreDb,
      store,
      agentManifests: [createTestAgentSetup().manifest],
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });
    const admin = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }).secret;
    const adminResponse = await app.request(
      ...operationRequest(
        'conversation.navigation',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { headers: { authorization: `Bearer ${admin}` } }
      )
    );
    expect(adminResponse.status).toBe(200);
    expect(
      (await adminResponse.json()).items.map((row: { thread: { id: string } }) => row.thread.id)
    ).toContain(outsider.id);
  });

  it('walks equal-lastActivityAt idle Threads with limit 1 in exact descending Thread-id order', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'navigation-tie-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    onTestFinished(() => disposeTestStore(dataRoot, coreDb));
    const store = await createDemoStore({ dataRoot });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId,
    });
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: [workspaceId],
      expiresAt: '2099-01-01T00:00:00.000Z',
    }).secret;
    await store.archiveThread(workspaceId, 'th_00000000-0000-7000-8000-000000000001');

    const tieLeft = await store.createThread(workspaceId, 'Tie left');
    const tieRight = await store.createThread(workspaceId, 'Tie right');
    for (const thread of [tieLeft, tieRight]) {
      const turn = await store.createTurn(
        workspaceId,
        thread.id,
        'Tied activity input',
        { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        null,
        { startedAt: '2026-09-15T05:00:00.000Z' }
      );
      await store.updateTurn(turn.id, {
        agentId: 'quick-chat',
        status: 'completed',
        completedAt: '2026-09-15T05:00:00.000Z',
      });
    }

    const expectedOrder = [tieLeft.id, tieRight.id].sort((a, b) => compareCodeUnits(b, a));
    const app = createAppWithWorkspaceAuthority({
      mode: 'server',
      coreDb,
      store,
      agentManifests: [createTestAgentSetup().manifest],
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    const page1 = await (
      await app.request(
        ...operationRequest(
          'conversation.navigation',
          { workspaceId, limit: 1 },
          { headers: { authorization: `Bearer ${token}` } }
        )
      )
    ).json();
    expect(page1.items.map((row: { thread: { id: string } }) => row.thread.id)).toEqual([
      expectedOrder[0],
    ]);
    expect(page1.items[0]?.lastActivityAt).toBe('2026-09-15T05:00:00.000Z');
    expect(typeof page1.nextCursor).toBe('string');

    const page2 = await (
      await app.request(
        ...operationRequest(
          'conversation.navigation',
          { workspaceId, limit: 1, cursor: page1.nextCursor },
          { headers: { authorization: `Bearer ${token}` } }
        )
      )
    ).json();
    expect(page2.items.map((row: { thread: { id: string } }) => row.thread.id)).toEqual([
      expectedOrder[1],
    ]);
    expect(page2.items[0]?.lastActivityAt).toBe('2026-09-15T05:00:00.000Z');
    expect(page2.nextCursor).toBeNull();
  });
});
