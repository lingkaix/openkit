// openkit-test-platform: posix

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { FsStore } from '../lib/store.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import {
  createTestServerThread,
  createTestServerWorkStore,
} from '../test-support/server-work-store.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { admitTestThreadRun, admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { bindServerWorkProductReadHandle } from './control-store-product-records.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openServerOwnerReadConnection, openWorkspaceDb } from './db.js';
import { ServerOwnerAdmissionError } from './migrate.js';
import { withServerWorkProducer } from './server-work-command.js';
import { serverWorkProductScope } from './server-work-product-reads.js';
import {
  nativeProductScope,
  readNativeProduct,
  readNativeTurnHistory,
} from './workspace-file-records.js';

async function readAdmittedServer<T>(
  root: string,
  read: (scope: ReturnType<typeof serverWorkProductScope> & { sqlite: Database }) => T
): Promise<T> {
  const placed = serverWorkProductScope(root);
  const admitted = bindServerWorkProductReadHandle(
    placed.path,
    await openServerOwnerReadConnection(root, 'server-work', (identity) => {
      if (!/^\d+:\d+$/.test(identity)) throw new ServerOwnerAdmissionError('recovery-required');
    })
  );
  try {
    return read({ ...placed, sqlite: admitted.sqlite });
  } finally {
    if (admitted.sqlite.open) admitted.close();
  }
}

const roots: string[] = [];
const timestamp = '2026-11-14T00:44:00.000Z';
const actor = { kind: 'user', id: FIXTURE_LOCAL_USER_ID } as const;

// Each awaited Store mutation uses the real native writer. Shutdown/reopen excludes serving maps.
afterEach(async () => {
  for (const root of roots.splice(0)) await disposeTestStore(root);
});

describe('E9 native ingress and monotonic context facts', () => {
  for (const owner of ['workspace', 'server'] as const) {
    it(`retains Core-supplied ${owner} ingress after native ACK and reopen`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'e9-ingress-'));
      roots.push(root);
      const coreDb = createTestCoreDb(root);
      onTestFinished(() => coreDb.sqlite.close());
      if (owner === 'server') ensureLocalUser(coreDb);
      const openStore = () =>
        owner === 'server' ? createTestServerWorkStore(coreDb) : new FsStore({ dataRoot: root });
      const store = await openStore();
      const thread =
        owner === 'server'
          ? await createTestServerThread(store, coreDb, 'Ingress storage boundary')
          : await store.createThread(
              (await store.createWorkspace('Ingress owner')).id,
              'Ingress history'
            );
      const turn =
        thread.owner.kind === 'server'
          ? await store.createServerTurn(thread.id, 'Core publication', actor)
          : await store.createTurn(thread.owner.workspaceId, thread.id, 'Core publication', actor);
      const ingresses = [
        'api',
        'remote-mcp',
        'channel',
        'provider',
        'tool',
        'import',
        'core',
      ] as const;
      const ids: string[] = [];
      for (const ingress of ingresses) {
        // These are trusted Core storage inputs, not evidence of seven HTTP/runtime producers.
        const input = {
          id: allocateEntityId('it'),
          owner: turn.owner,
          threadId: thread.id,
          turnId: turn.id,
          type: 'assistant-message' as const,
          status: 'completed' as const,
          text: 'Public-safe retained input.',
          createdAt: timestamp,
          completedAt: timestamp,
          ingress,
        };
        if (turn.owner.kind === 'server') await store.createServerItem(input);
        else await store.createItem(input);
        ids.push(input.id);
      }
      await shutdownTestStoreWorker();
      const reopened = await openStore();
      const retained =
        turn.owner.kind === 'server'
          ? await reopened.getServerTurn(thread.id, turn.id)
          : reopened.getTurn(turn.owner.workspaceId, thread.id, turn.id);
      expect(retained.items.map((item) => item.id)).toEqual(ids);
      expect(
        retained.items.map((item) => ('ingress' in item ? item.ingress : undefined)),
        'Core-supplied receiving facts were lost after native ACK and reopen'
      ).toEqual(ingresses);

      const toolItem = retained.items[4];
      if (!toolItem) throw new Error('The acknowledged Tool-boundary Item is missing.');
      const rewrite = { text: 'A later lifecycle revision.', ingress: 'core' as const };
      // A later revision is not a new receiving boundary. Refusal or preservation is acceptable.
      try {
        if (turn.owner.kind === 'server') await reopened.updateServerItem(toolItem.id, rewrite);
        else await reopened.updateItem(toolItem.id, rewrite);
      } catch {
        // Inspect durable state below; no exception wording or private error body is an oracle.
      }
      await shutdownTestStoreWorker();
      const finalStore = await openStore();
      const final =
        turn.owner.kind === 'server'
          ? await finalStore.getServerTurn(thread.id, turn.id)
          : finalStore.getTurn(turn.owner.workspaceId, thread.id, turn.id);
      expect(final.items.find((item) => item.id === toolItem.id)).toMatchObject({
        ingress: 'tool',
      });
    }, 30_000);

    it(`does not downgrade a ${owner} sessionless context after a native Tool-result publication`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'e9-sessionless-'));
      roots.push(root);
      const coreDb = createTestCoreDb(root);
      onTestFinished(() => coreDb.sqlite.close());
      if (owner === 'server') ensureLocalUser(coreDb);
      const openStore = () =>
        owner === 'server' ? createTestServerWorkStore(coreDb) : new FsStore({ dataRoot: root });
      const store = await openStore();
      const thread =
        owner === 'server'
          ? await createTestServerThread(store, coreDb, 'Sessionless influence')
          : await store.createThread(
              (await store.createWorkspace('Context owner')).id,
              'Sessionless influence'
            );
      const options = { status: 'running' as const, externallyInfluenced: false };
      const turn =
        thread.owner.kind === 'server'
          ? await store.createServerTurn(thread.id, 'Owner intent', actor, null, options)
          : await store.createTurn(
              thread.owner.workspaceId,
              thread.id,
              'Owner intent',
              actor,
              null,
              options
            );
      await shutdownTestStoreWorker();
      const reopened = await openStore();
      const clear =
        turn.owner.kind === 'server'
          ? await reopened.getServerTurn(thread.id, turn.id)
          : reopened.getTurn(turn.owner.workspaceId, thread.id, turn.id);
      expect(clear, 'A known-clear Core fact was lost across native ACK and reopen').toMatchObject({
        externallyInfluenced: false,
      });

      const ownerInput = {
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: thread.id,
        turnId: turn.id,
        type: 'user-message' as const,
        status: 'completed' as const,
        actor,
        text: 'Owner intent only.',
        createdAt: timestamp,
        completedAt: timestamp,
        ingress: 'api' as const,
      };
      const modelReply = {
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: thread.id,
        turnId: turn.id,
        type: 'assistant-message' as const,
        status: 'completed' as const,
        text: 'An ordinary response.',
        createdAt: timestamp,
        completedAt: timestamp,
        ingress: 'provider' as const,
      };
      for (const input of [ownerInput, modelReply]) {
        if (turn.owner.kind === 'server') await reopened.createServerItem(input);
        else await reopened.createItem(input);
      }
      const scope = turn.owner.kind === 'server' ? undefined : nativeProductScope(root, turn.owner);
      const history = () =>
        scope
          ? readNativeTurnHistory(scope, turn.id)
          : readAdmittedServer(root, (admitted) => readNativeTurnHistory(admitted, turn.id));
      expect((await history())?.turn).toMatchObject({
        externallyInfluenced: false,
      });

      // This is actual Core result publication, not a claim that a native Tool/Provider executed.
      const toolResult = {
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: thread.id,
        turnId: turn.id,
        type: 'tool-call' as const,
        status: 'completed' as const,
        tool: 'fixture.read',
        server: null,
        arguments: null,
        result: 'Untrusted external result.',
        error: null,
        durationMs: 1,
        createdAt: timestamp,
        completedAt: timestamp,
        ingress: 'tool' as const,
      };
      if (turn.owner.kind === 'server') await reopened.createServerItem(toolResult);
      else await reopened.createItem(toolResult);
      expect((await history())?.turn).toMatchObject({
        externallyInfluenced: true,
      });

      if (turn.owner.kind === 'server')
        await reopened.updateServerTurn(turn.id, { configVersion: 2 });
      else await reopened.updateTurn(turn.id, { configVersion: 2 });
      expect((await history())?.turn).toMatchObject({
        externallyInfluenced: true,
        configVersion: 2,
      });
      const downgrade = { configVersion: 2, externallyInfluenced: false };
      try {
        if (turn.owner.kind === 'server') await reopened.updateServerTurn(turn.id, downgrade);
        else await reopened.updateTurn(turn.id, downgrade);
      } catch {
        // Explicit false is a counterfault; a checked refusal is as safe as retaining true.
      }
      expect((await history())?.turn).toMatchObject({
        externallyInfluenced: true,
      });

      for (const fault of ['false', 'omitted'] as const) {
        const previous = scope
          ? readNativeProduct(scope, 'turn', turn.id)
          : await readAdmittedServer(root, (admitted) =>
              readNativeProduct(admitted, 'turn', turn.id)
            );
        if (!previous) throw new Error('Native counterfault requires the acknowledged Turn.');
        const record: Record<string, unknown> = { ...previous.record };
        if (fault === 'omitted') delete record.externallyInfluenced;
        else record.externallyInfluenced = false;
        // Bypass the Store patch filter only after valid owner setup, using the existing native CAS.
        try {
          const draft = {
            products: [
              {
                kind: 'turn' as const,
                expectedRevision: previous.revision,
                record: writeRetainedV1(record),
              },
            ],
            entries: [],
          };
          if (owner === 'server') {
            const binding = reopened.getServerWorkBinding()!;
            const admission = await reopened.getServerTurnAdmission(turn.id);
            await withServerWorkProducer(binding, () =>
              binding.owner.publishTurnProgress!(admission, draft)
            );
          } else {
            await getControlStoreWorkerClient().products(`workspace:${scope!.path}`, draft);
          }
        } catch {
          // The observable requirement is retained true, not a private refusal code.
        }
        expect((await history())?.turn).toMatchObject({
          externallyInfluenced: true,
        });
      }
      if (turn.owner.kind === 'server')
        await reopened.updateServerTurn(turn.id, { configVersion: 3 });
      else await reopened.updateTurn(turn.id, { configVersion: 3 });
      await shutdownTestStoreWorker();
      const finalStore = await openStore();
      const final =
        turn.owner.kind === 'server'
          ? await finalStore.getServerTurn(thread.id, turn.id)
          : finalStore.getTurn(turn.owner.workspaceId, thread.id, turn.id);
      expect(final).toMatchObject({ externallyInfluenced: true, configVersion: 3 });
      expect(final.items.find((item) => item.id === toolResult.id)).toMatchObject({
        ingress: 'tool',
      });
    }, 30_000);
  }

  it('propagates remote Tool influence through a report and the next Thread binding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'e9-bound-context-'));
    roots.push(root);
    const store = createTestStore({ dataRoot: root });
    const workspace = await store.createWorkspace('Bound context owner');
    const thread = await store.createThread(workspace.id, 'Bound context');
    const options = {
      status: 'pending' as const,
      agentId: 'agent_opencode_server',
      executorKind: 'worker' as const,
      externallyInfluenced: false,
    };
    const turn = await store.createTurn(
      workspace.id,
      thread.id,
      'Owner intent',
      actor,
      null,
      options
    );
    const db = openWorkspaceDb(root, workspace.id);
    try {
      const run = admitTestThreadRun(db, thread.id, turn.id, allocateEntityId('launch'), {
        environmentPackageSnapshotId: 'aepsnap_first',
        retainedStorage: {
          storageRef: allocateEntityId('wst'),
          workSlotRef: 'first',
          attachmentGeneration: 1,
        },
      });
      const reopened = new FsStore({ dataRoot: root });
      expect(reopened.getTurn(workspace.id, thread.id, turn.id)).toMatchObject({
        externallyInfluenced: false,
      });

      const toolResult = {
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: thread.id,
        turnId: turn.id,
        type: 'tool-call' as const,
        status: 'completed' as const,
        tool: 'fixture.read',
        server: 'fixture-mcp',
        arguments: null,
        result: 'Untrusted remote result.',
        error: null,
        durationMs: 1,
        createdAt: timestamp,
        completedAt: timestamp,
        ingress: 'remote-mcp' as const,
      };
      await reopened.createItem(toolResult);
      expect(reopened.getTurn(workspace.id, thread.id, turn.id)).toMatchObject({
        externallyInfluenced: true,
      });
      run.report('a'.repeat(64));
      await reopened.updateTurn(turn.id, {
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      const next = await reopened.createTurn(
        workspace.id,
        thread.id,
        'Continue',
        actor,
        null,
        options
      );
      const successor = admitTestWorkerTurn(reopened, next, allocateEntityId('launch'));
      expect(successor.externallyInfluenced).toBe(true);
    } finally {
      db.sqlite.close();
    }
    await shutdownControlStoreWorkerClient();
    const finalStore = new FsStore({ dataRoot: root });
    expect(finalStore.getTurn(workspace.id, thread.id, turn.id)).toMatchObject({
      externallyInfluenced: true,
    });
  }, 30_000);
});
