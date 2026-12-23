// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';

/*
 * A Turn that was stored, and whose scheduler admission was not, fails when Core starts again.
 * No Worker starts, and Core does not store an admission for that Turn.
 */

describe('a queued Turn with no scheduler admission', () => {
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

  async function startWorkerTask(
    core: Core,
    workspaceId: string,
    person: Person,
    input: string
  ): Promise<WorkerTask> {
    const thread = ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Worker run', visibility: 'workspace' },
        person.session
      )
    ).id;
    const { turn } = ok(
      await core.call(
        'task.start',
        { workspaceId, threadId: thread, input, agentId: WORKER_AGENT },
        person.session
      )
    );
    return { workspaceId, threadId: thread, turnId: turn.id };
  }

  it('fails when Core restarts, and no Worker starts', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    await host.disconnect();

    const unowned = await startWorkerTask(core, workspaceId, owner, 'Missing core admission.');
    const dataRoot = core.dataRoot;
    await core.stop();
    await shutdownAllCoreStorageClients();

    // The Turn was stored. The crash fell before its scheduler admission was stored.
    const coreDb = new Database(coreDbPath(dataRoot));
    try {
      coreDb
        .prepare('DELETE FROM scheduler_execution_attempts WHERE turn_id = ?')
        .run(unowned.turnId);
      coreDb
        .prepare('DELETE FROM scheduler_admission_entries WHERE turn_id = ?')
        .run(unowned.turnId);
    } finally {
      coreDb.close();
    }

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    const ended = ok(
      await restarted.call(
        'turn.read',
        { workspaceId, threadId: unowned.threadId, turnId: unowned.turnId },
        owner.session
      )
    );
    expect(ended.status).toBe('failed');
    expect(ended.error).toMatchObject({ code: 'core_restarted_before_launch' });

    await host.connect();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(host.turns).toHaveLength(0);

    await host.disconnect();
    await restarted.stop();
    await shutdownAllCoreStorageClients();
    const verifyCore = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const fabricated = verifyCore
        .prepare('SELECT COUNT(*) AS count FROM scheduler_admission_entries WHERE turn_id = ?')
        .get(unowned.turnId) as { count: number };
      expect(fabricated.count).toBe(0);
    } finally {
      verifyCore.close();
    }
  });
});
