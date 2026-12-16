import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, ItemSchema } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { createTestServerWorkStore } from '../test-support/server-work-store.js';
import { disposeTestStore, publishLocalTestWorkspace } from '../test-support/store.js';
import { FsStore } from './store.js';

const actor = { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' } as const;
const serverAuthority = { actor, credentialRef: null } as const;
const roots: string[] = [];
const pending: Promise<unknown>[] = [];

/** Observes every concurrent producer before rejection and retains cleanup ownership. */
function observe<T>(promise: Promise<T>) {
  const result = promise.then(
    (value) => ({ status: 'ok' as const, value }),
    (error: unknown) => ({ status: 'error' as const, error })
  );
  pending.push(result);
  return result;
}

/** Builds a real file-backed Store with both Workspace and Server-work native owners. */
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'store-turn-fifo-'));
  roots.push(root);
  const store = await createTestServerWorkStore(root);
  const workspace = await store.createWorkspace('Turn FIFO witness');
  publishLocalTestWorkspace(root, workspace.id);
  const thread = await store.createThread(workspace.id, 'Workspace Thread');
  const turn = await store.createTurn(workspace.id, thread.id, 'Workspace work', actor);
  return { root, store, workspace, thread, turn };
}

afterEach(async () => {
  try {
    await Promise.allSettled(pending.splice(0));
  } finally {
    for (const root of roots.splice(0)) await disposeTestStore(root);
  }
});

// Owner: durable_execution_and_control_store, same-Turn FIFO publication order.
describe('Store FIFO per-Turn publication witnesses', () => {
  it('refuses completeTurn before any write when a Turn identity conflicts with a Server-owned Turn', async () => {
    const f = await fixture();
    expect(f.store.getServerWorkBinding()).toBeDefined();
    const serverThread = await f.store.createServerThread(
      'Server conflict witness',
      undefined,
      undefined,
      serverAuthority
    );
    const serverTurn = await f.store.createServerTurn(serverThread.id, 'Server work', actor);
    const conflictThread = await f.store.createThread(f.workspace.id, 'Conflicting Workspace');
    // A Workspace-only Store lacks the Server selector and creates the duplicate Turn ID through public APIs.
    const workspaceOnly = new FsStore({ dataRoot: f.root });
    await workspaceOnly.createTurn(
      f.workspace.id,
      conflictThread.id,
      'Conflicting Workspace work',
      actor,
      null,
      { turnId: serverTurn.id }
    );
    const terminalItem = ItemSchema.parse({
      id: allocateEntityId('it'),
      owner: { kind: 'workspace', workspaceId: f.workspace.id },
      threadId: conflictThread.id,
      turnId: serverTurn.id,
      type: 'user-message',
      actor,
      text: 'Must not be written on selector conflict',
      status: 'completed',
      createdAt: serverTurn.startedAt!,
      completedAt: serverTurn.startedAt!,
    });

    await expect(
      f.store.completeTurn(
        serverTurn.id,
        { status: 'completed', completedAt: serverTurn.startedAt! },
        { items: [terminalItem] }
      )
    ).rejects.toThrow(/Conflicting native product owner/);

    expect(await f.store.getServerTurnById(serverTurn.id)).toMatchObject({
      id: serverTurn.id,
      status: 'running',
      completedAt: null,
      items: [],
    });
    expect(await f.store.getServerTurnTranscript(serverTurn.id)).toEqual([]);
    expect(f.store.getTurn(f.workspace.id, conflictThread.id, serverTurn.id)).toMatchObject({
      id: serverTurn.id,
      status: 'running',
      completedAt: null,
      items: [],
    });
    expect(f.store.getTurnEventsForExport(serverTurn.id)).toEqual([]);

    const coldWorkspace = new FsStore({ dataRoot: f.root });
    expect(coldWorkspace.getTurn(f.workspace.id, conflictThread.id, serverTurn.id)).toMatchObject({
      id: serverTurn.id,
      status: 'running',
      completedAt: null,
      items: [],
    });
    expect(coldWorkspace.getTurnEventsForExport(serverTurn.id)).toEqual([]);

    const reopened = await createTestServerWorkStore(f.root);
    expect(await reopened.getServerTurnById(serverTurn.id)).toMatchObject({
      id: serverTurn.id,
      status: 'running',
      completedAt: null,
      items: [],
    });
    expect(await reopened.getServerTurnTranscript(serverTurn.id)).toEqual([]);
  });

  it('orders a turn-output Artifact reference Item ahead of an immediately invoked completeTurn', async () => {
    const f = await fixture();
    const body = 'Turn output produced before terminal.\n';
    const requestId = randomUUID();
    const artifactInput = {
      id: allocateEntityId('ar'),
      workspaceId: f.workspace.id,
      threadId: f.thread.id,
      turnId: f.turn.id,
      kind: 'summary' as const,
      title: 'Pre-terminal output',
      status: 'ready' as const,
      summary: 'Produced before Turn completion.',
      version: 1,
      content: { format: 'text' as const, body },
      contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
      lastMutationRequestId: requestId,
      origin: {
        kind: 'turn-output' as const,
        threadId: f.thread.id,
        turnId: f.turn.id,
        requestId,
      },
      createdAt: f.turn.startedAt!,
      updatedAt: f.turn.startedAt!,
    };

    const artifact = observe(f.store.createArtifact(artifactInput));
    const terminal = observe(
      f.store.completeTurn(f.turn.id, {
        status: 'completed',
        completedAt: f.turn.startedAt!,
      })
    );

    const artifactResult = await artifact;
    const terminalResult = await terminal;
    expect(artifactResult).toEqual({
      status: 'ok',
      value: expect.objectContaining({ id: artifactInput.id, version: 1 }),
    });
    expect(terminalResult).toEqual({
      status: 'ok',
      value: expect.objectContaining({
        id: f.turn.id,
        status: 'completed',
        items: [
          expect.objectContaining({
            type: 'artifact-reference',
            artifactId: artifactInput.id,
            artifactVersion: 1,
            turnId: f.turn.id,
          }),
        ],
      }),
    });

    const events = f.store.getTurnEventsForExport(f.turn.id);
    const terminalEvent = events.find((event) => event.event === 'turn.completed');
    expect(terminalEvent).toBeDefined();
    expect(terminalEvent?.data).toMatchObject({
      type: 'turn-completed',
      turn: {
        id: f.turn.id,
        status: 'completed',
        items: [
          expect.objectContaining({
            type: 'artifact-reference',
            artifactId: artifactInput.id,
            artifactVersion: 1,
          }),
        ],
      },
    });

    const reopened = new FsStore({ dataRoot: f.root });
    expect(reopened.getArtifact(f.workspace.id, artifactInput.id)).toMatchObject({
      id: artifactInput.id,
      version: 1,
    });
    expect(reopened.getTurnById(f.turn.id)).toMatchObject({
      id: f.turn.id,
      status: 'completed',
      items: [
        expect.objectContaining({
          type: 'artifact-reference',
          artifactId: artifactInput.id,
          artifactVersion: 1,
        }),
      ],
    });
  });

  it('admits updateServerItem as an active Server producer before its asynchronous Item lookup', async () => {
    const f = await fixture();
    const serverThread = await f.store.createServerThread(
      'Server producer admission witness',
      undefined,
      undefined,
      serverAuthority
    );
    const serverTurn = await f.store.createServerTurn(serverThread.id, 'Server work', actor);
    const initialItem = await f.store.createServerItem(
      ItemSchema.parse({
        id: allocateEntityId('it'),
        owner: { kind: 'server' },
        threadId: serverThread.id,
        turnId: serverTurn.id,
        type: 'assistant-message',
        text: 'Initial Server output',
        status: 'in_progress',
        createdAt: serverTurn.startedAt!,
        completedAt: null,
      })
    );
    const completedAt = new Date(Date.parse(serverTurn.startedAt!) + 1000).toISOString();

    const update = observe(
      f.store.updateServerItem(initialItem.id, {
        text: 'Updated inside admitted Server producer',
        status: 'completed',
        completedAt,
      })
    );
    const backup = observe(getControlStoreWorkerClient().pauseForDataRootBackup());

    const backupResult = await backup;
    if (backupResult.status === 'ok') backupResult.value();
    const updateResult = await update;
    expect(backupResult).toMatchObject({
      status: 'error',
      error: { code: 'busy', commit: 'not-committed' },
    });
    expect(updateResult).toEqual({
      status: 'ok',
      value: expect.objectContaining({
        id: initialItem.id,
        text: 'Updated inside admitted Server producer',
        status: 'completed',
        completedAt,
      }),
    });

    const resume = await getControlStoreWorkerClient().pauseForDataRootBackup();
    resume();

    const reopened = await createTestServerWorkStore(f.root);
    expect(await reopened.getServerTurnById(serverTurn.id)).toMatchObject({
      id: serverTurn.id,
      status: 'running',
      items: [
        expect.objectContaining({
          id: initialItem.id,
          text: 'Updated inside admitted Server producer',
          status: 'completed',
          completedAt,
        }),
      ],
    });
  });
});
