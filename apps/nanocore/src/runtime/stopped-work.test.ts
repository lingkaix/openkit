// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { coreDbPath } from '../storage/fs-layout.js';
import { nanohostTarget } from '../storage/workspace-target.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { createStoppedWorkOperations } from './stopped-work.js';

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

it('takes the decision, and shows it again, only for a person who administers Core at that moment', async () => {
  // A-FLT-80
  const { workspaceId, owner, administrator } = seed.team;
  const { core: lost, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  host.stops = false;
  const task = await startTask(lost, workspaceId, owner);
  await workerTurn(host, task);
  await lost.kill();
  await host.disconnect();
  const core = await startCore({ dataRoot: lost.dataRoot, mode: 'server', identified: true });
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, { timeout: 30_000 })
    .toBe('interrupted');
  const { items } = ok(await core.call('administration.cleanup-read', {}, administrator.session));
  const { target, abandonment } = items.find(
    ({ source }: { source: string }) => source === 'execution-attempt'
  );
  const { expectedRevision, scopes } = abandonment;
  await core.stop();

  // The request passed its admission, and the authority of the person ends before the decision.
  const { dataRoot } = core;
  await getCoreStorageClient(dataRoot).openDb(nanohostTarget(dataRoot));
  const { operations } = createStoppedWorkOperations(dataRoot, () => null);
  const database = new Database(coreDbPath(dataRoot));
  const [token] = database
    .prepare("SELECT token_id AS id FROM openkit_access_tokens WHERE scope = 'server-admin'")
    .all() as { id: string }[];
  const { userId } = administrator;
  const abandon = (publicRequestId: string) =>
    operations['administration.attempt-abandon'](
      { attemptId: target.attemptId, expectedRevision, scopes },
      {
        kind: 'app-api',
        actor: { kind: 'session', userId, adminTokenId: token!.id },
        actorRef: { kind: 'user', id: userId },
        caller: { kind: 'user', userId, isDeploymentAdministrator: true },
        scope: { kind: 'server' },
        publicRequestId,
        // biome-ignore lint/suspicious/noExplicitAny: Only these members decide.
      } as any
    );
  const setToken = (status: 'active' | 'revoked') =>
    database.prepare('UPDATE openkit_access_tokens SET status = ?').run(status);
  try {
    const requestId = randomUUID();
    setToken('revoked');
    await expect(abandon(requestId)).rejects.toMatchObject({ code: 'forbidden' });
    setToken('active');
    const done = await abandon(requestId);
    expect(await abandon(requestId)).toEqual(done);
    setToken('revoked');
    await expect(abandon(requestId)).rejects.toMatchObject({ code: 'forbidden' });
  } finally {
    database.close();
    await shutdownAllCoreStorageClients();
  }
}, 120_000);
