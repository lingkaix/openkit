// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disposeCores, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';

/*
 * A Turn that was stored, and whose scheduler admission was not, fails when Core starts again.
 * No Worker starts for that Turn. A later Task runs alone (A-FLT-1, A-FLT-2).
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

  it('fails when Core restarts, and a later Task runs alone', async () => {
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openWorkers(seed);
    await host.disconnect();

    const unowned = await startTask(core, workspaceId, owner);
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
    const ended = await readTask(restarted, unowned, owner);
    expect(ended.status).toBe('failed');
    expect(ended.error).toMatchObject({ code: 'core_restarted_before_launch' });

    await host.connect();
    const later = await startTask(restarted, workspaceId, owner);
    expect((await endOfTask(restarted, host, later, owner)).status).toBe('completed');
    expect(host.turns.map(({ lineage }) => lineage.turnId)).toEqual([later.turnId]);

    await host.disconnect();
    await restarted.stop();
  });
});
