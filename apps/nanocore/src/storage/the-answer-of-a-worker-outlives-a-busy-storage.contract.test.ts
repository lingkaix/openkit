// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { copyFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  dailyBackupIsMade,
  endOfTask,
  eventually,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';
import { workspaceGenerationPath } from './fs-layout.js';

/*
 * A Worker that reported its end is gone soon, and only Core has its answer then. A storage that
 * refuses the write for a while delays the end of the Turn. It does not lose the answer (A-FLT-1).
 */
describe('a Worker that ends while the storage of its Workspace is busy', () => {
  let provider: ModelProvider;
  let seed: WorkerSeed;
  beforeAll(async () => {
    provider = await startModelProvider();
    seed = await seedWorkers(provider);
  });
  afterAll(async () => {
    await disposeCores();
    await provider?.close();
  });

  function databaseOf(core: Core): string {
    const { workspaceId } = seed.team;
    return workspaceGenerationPath(join(core.dataRoot, 'workspaces', workspaceId), workspaceId, 1);
  }

  /** Takes the only write lock of the Workspace database until the returned call gives it back. */
  function occupy(core: Core): () => void {
    const database = new Database(databaseOf(core));
    database.pragma('busy_timeout = 5000');
    database.exec('BEGIN IMMEDIATE');
    return () => {
      database.exec('ROLLBACK');
      database.close();
    };
  }

  const answersIn = async (core: Core, { workspaceId, threadId, turnId }: WorkerTask) =>
    ok(await core.call('thread.items', { workspaceId, threadId }, seed.team.owner.session))
      .items.filter(
        (item: { readonly turnId: string; readonly type: string }) =>
          item.turnId === turnId && item.type === 'assistant-message'
      )
      .map(({ text }: { readonly text: string }) => text);

  const transcriptOf = async (core: Core, { workspaceId, turnId }: WorkerTask) =>
    ok(
      await core.call('evidence.runtime-list', { workspaceId }, seed.team.owner.session)
    ).runtimeEvidence.find(
      (record: { readonly turnId: string; readonly phase: string }) =>
        record.turnId === turnId && record.phase === 'transcript-collection'
    ).transcriptSummary;

  it.each([
    ['its transcript arrives', 'transcript'],
    ['its Sandbox ends', 'sandbox'],
  ])(
    'shows the answer and keeps the transcript when the refusal begins as %s',
    async (_when, at) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      let isFree: Promise<unknown> | undefined;
      // Core waits 5 s for the lock before one attempt fails.
      const occupyForAWhile = () => {
        const free = occupy(core);
        isFree = new Promise((resolve) => setTimeout(resolve, 12_000)).then(free);
      };
      const deliver = host.exported;
      host.exported = async (path, turn) => {
        const bytes = await deliver(path, turn);
        if (at === 'transcript' && path.endsWith('items.jsonl') && !isFree) occupyForAWhile();
        return bytes;
      };
      host.answer = ({ operation }) => {
        if (at === 'sandbox' && operation === 'session.close' && !isFree) occupyForAWhile();
        return undefined;
      };
      host.worker = async (turn) => {
        await turn.start();
        turn.say('The answer.');
        accepted(await turn.finish());
      };
      const task = await startTask(core, workspaceId, owner);
      await workerTurn(host, task);
      const ended = await endOfTask(core, host, task, owner);
      expect(isFree).toBeDefined();
      await isFree;
      expect(ended).toMatchObject({ status: 'completed', error: null });
      expect(await answersIn(core, task)).toEqual(['The answer.']);
      expect(await transcriptOf(core, task)).toMatch(/^events\.jsonl: kept\. items\.jsonl: kept\./);

      const next = await startTask(core, workspaceId, owner, task.threadId);
      expect((await endOfTask(core, host, next, owner)).status).toBe('completed');
      await host.disconnect();
      await core.stop();
    }
  );

  it('says that the result waits for the storage, and stores it before an ordinary stop of Core', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    let free: (() => void) | undefined;
    host.answer = ({ operation }) => {
      if (operation === 'session.close') free ??= occupy(core);
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      turn.say('The answer.');
      accepted(await turn.finish());
    };
    const storageHealth = async () =>
      ok(await core.call('diagnostics.app', {}, administrator.session)).boot.subsystems.storage;
    expect(await storageHealth()).toEqual({ state: 'ready', reasons: [] });
    const task = await startTask(core, workspaceId, owner);
    const waiting = await eventually(
      'the Turn whose result waits',
      async () => {
        const reply = await core.call('turn.read', { ...task }, owner.session);
        return reply.status === 200 && reply.body.resultStorage ? reply.body : undefined;
      },
      host
    );
    expect(waiting).toMatchObject({ status: 'running', resultStorage: { state: 'waiting' } });
    expect(await storageHealth()).toMatchObject({
      state: 'degraded',
      reasons: [{ code: 'storage.turn_results_waiting' }],
    });

    await host.disconnect();
    const stopped = core.stop();
    await new Promise((resolve) => setTimeout(resolve, 500));
    free?.();
    await stopped;
    const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await readTask(again, task, owner)).toMatchObject({ status: 'completed', error: null });
    expect(await answersIn(again, task)).toEqual(['The answer.']);
    await again.stop();
  });

  it('says that the storage refuses the result while its database is another file, and stores it when the file is back', async () => {
    const { workspaceId, owner, administrator } = seed.team;
    const { core, host } = await openWorkers(seed);
    // Not covered here: a backup while the other file is in place.
    // Core then opens that file, and refuses the original one when it is back.
    // A backup closes the connection of the Workspace database, and Core compares the file only while it is open.
    await dailyBackupIsMade(core, seed.team);
    const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    const taken = { workspaceId, backupId: newBackupId() };
    const capture = { purpose: 'backup' };
    ok(
      await core.call('workspace.backup-capture', { ...taken, ...capture }, administrator.session)
    );
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const restore = await reviewedRestore(core, workspaceId, taken.backupId, administrator.session);
    ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
    const database = databaseOf(core);
    let isReplaced = false;
    host.answer = ({ operation }) => {
      if (operation === 'session.close' && !isReplaced) {
        renameSync(database, `${database}.away`);
        copyFileSync(`${database}.away`, database);
        isReplaced = true;
      }
      return undefined;
    };
    host.worker = async (turn) => {
      await turn.start();
      turn.say('The answer.');
      accepted(await turn.finish());
    };
    const task = await startTask(core, workspaceId, owner);
    const refused = await eventually(
      'the result that the storage refuses',
      async () => {
        const { boot } = ok(await core.call('diagnostics.app', {}, administrator.session));
        const { storage } = boot.subsystems;
        return storage.reasons.length > 0 ? storage : undefined;
      },
      host
    );
    expect(refused).toMatchObject({
      state: 'degraded',
      reasons: [
        {
          code: 'storage.turn_results_refused',
          message: expect.stringContaining(workspaceId),
        },
      ],
    });
    // Each of these closes the database. None of them may make Core take the other file for the right one.
    const refusal = { status: 503, body: { code: 'recovery_required' } };
    for (const [operation, input] of [
      ['workspace.backup-capture', { workspaceId, backupId: newBackupId(), ...capture }],
      ['workspace.backup-restore', restore],
    ] as const) {
      expect(await core.call(operation, input, administrator.session)).toMatchObject(refusal);
      expect(await core.call('turn.read', { ...task }, owner.session)).toMatchObject(refusal);
    }
    renameSync(`${database}.away`, database);
    const ended = await endOfTask(core, host, task, owner);
    expect(ended).toMatchObject({ status: 'completed', error: null });
    expect(await answersIn(core, task)).toEqual(['The answer.']);
    await host.disconnect();
    await core.stop();
  });

  it.each(['events.jsonl', 'items.jsonl'])(
    'keeps the answer when Core stops while the Host still sends the %s of a finished Worker',
    async (file) => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = await openWorkers(seed);
      const deliver = host.exported;
      const asked = new Promise<void>((resolve) => {
        host.exported = async (path, turn) => {
          const bytes = await deliver(path, turn);
          if (path.endsWith(file)) {
            resolve();
            await new Promise((sent) => setTimeout(sent, 300));
          }
          return bytes;
        };
      });
      host.worker = async (turn) => {
        await turn.start();
        turn.say('The answer.');
        accepted(await turn.finish());
      };
      const task = await startTask(core, workspaceId, owner);
      await asked;
      await core.stop();
      await host.disconnect();
      const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      expect(await answersIn(again, task)).toEqual(['The answer.']);
      expect(await readTask(again, task, owner)).toMatchObject({
        status: 'completed',
        error: null,
      });
      await again.stop();
    }
  );

  it('does not wait at a stop of Core for a Host that sends nothing more', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    let released = false;
    let releaseExport = () => {
      released = true;
    };
    const asked = new Promise<void>((resolve) => {
      host.exported = async () => {
        resolve();
        if (released) return null;
        await new Promise<void>((release) => {
          releaseExport = () => {
            released = true;
            release();
          };
        });
        return null;
      };
    });
    try {
      host.worker = async (turn) => {
        await turn.start();
        turn.say('The answer.');
        accepted(await turn.finish());
      };
      await startTask(core, workspaceId, owner);
      await asked;
      const begin = Date.now();
      await core.stop();
      // The stop ends by itself. The container runtime ends Core after 10 s.
      // `a-worker-report-survives-a-loss.test.ts` shows how this Turn then ends without its Host.
      expect(Date.now() - begin).toBeLessThan(9_000);
    } finally {
      releaseExport();
    }
  });

  it('keeps the answer when Core stops while the Sandbox of the Worker still closes', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    let letClose = () => {};
    const closing = new Promise<void>((begun) => {
      host.answer = async ({ operation }) => {
        if (operation === 'session.close') {
          begun();
          await new Promise<void>((resolve) => {
            letClose = resolve;
          });
        }
        return undefined;
      };
    });
    host.worker = async (turn) => {
      await turn.start();
      turn.say('The answer.');
      accepted(await turn.finish());
    };
    const task = await startTask(core, workspaceId, owner);
    await closing;
    await core.stop();
    letClose();
    await host.disconnect();
    const again = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await readTask(again, task, owner)).toMatchObject({ status: 'completed', error: null });
    expect(await answersIn(again, task)).toEqual(['The answer.']);
    await again.stop();
  });
});
