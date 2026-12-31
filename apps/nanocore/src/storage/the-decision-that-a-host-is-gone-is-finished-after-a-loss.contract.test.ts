// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { cp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createHostFenceOperations } from '../hosts/host-fence.js';
import { settleHostFencesOffMain } from '../hosts/host-fence-storage.js';
import { HOST_SILENCE_MS } from '../hosts/nanohost-calls.js';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  MOVABLE_CLOCK,
  ok,
  type Person,
  type Reply,
  startCore,
  unknownErrorOf,
} from '../test-support/core-process.js';
import {
  declareShutdownRejection,
  finishDeclaredShutdown,
} from '../test-support/declared-shutdown.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  configureNewHost,
  endOfTask,
  enrollHost,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import * as files from '../test-support/worker-files.js';
import { crash, PATIENCE } from '../test-support/worker-files.js';
import { shutdownAllCoreStorageClients, shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, serverStoragePath, workspaceGenerationPath } from './fs-layout.js';
import { fenceHost, requestHostFence } from './test-support/fenced-host.js';
import { withReadOnlySqliteCopy } from './test-support/read-sqlite-copy.js';

/*
 * The decision that a Host never comes back is a request in the Core store, the decision in the store of
 * the Host, and an outcome in the Core store (A-FLT-63). Core can end between two of them. What happened
 * then stays true, everything that belongs to it follows, and the record names who decided.
 */

const HOST = 'stand-in-host';

let provider: ModelProvider;
let seed: WorkerSeed;
/** The credential of the Host as the deployments of all cases find it. The decision removes it. */
let credentials: string;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  credentials = join(await fixtureRoot(), 'credentials');
  await cp(seed.place.slots, credentials, { recursive: true });
});

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  await rm(seed.place.slots, { recursive: true, force: true });
  await cp(credentials, seed.place.slots, { recursive: true });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const start = ({ dataRoot }: Core) =>
  startCore({ dataRoot, mode: 'server', identified: true, ...MOVABLE_CLOCK });

/** Closes the test's storage client on a root whose Core was SIGKILLed and will recover on next start. */
async function closeAfterCrash(dataRoot: string): Promise<void> {
  declareShutdownRejection(dataRoot);
  await finishDeclaredShutdown(dataRoot, [() => shutdownCoreStorageClient(dataRoot)]);
}

/** Changes one database of a running deployment. The change is undone before the next start. */
function change(path: string, sql: string): void {
  const database = new Database(path);
  database.pragma('busy_timeout = 5000');
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

/** Waits until nothing speaks against the decision, and sends it. */
async function decide(
  core: Core,
  requestId?: string,
  ask = (request: () => Promise<Reply>) => request()
) {
  const { session } = seed.team.administrator;
  const read = async () => ok(await core.call('nanohost.fence-read', { hostId: HOST }, session));
  await expect
    .poll(async () => {
      const { refusal } = await read();
      // Core can see the end of a connection only after a first jump, and it counts as a sign of the Host.
      if (refusal !== null) await core.passTime(HOST_SILENCE_MS);
      return refusal;
    }, PATIENCE)
    .toBeNull();
  const view = await read();
  const { expectedRevision } = view;
  const input = { hostId: HOST, expectedRevision, machineCannotRunAgain: true };
  const send = () => core.call('nanohost.fence', input, session, requestId);
  return { view, send, reply: await ask(send) };
}

/** Every request of the decision and every outcome, the oldest first, with the name that it gives its counts. */
async function records(core: Core) {
  const { auditEvents } = ok(
    await core.call('audit.server-list', { limit: 200 }, seed.team.administrator.session)
  );
  interface Event {
    readonly action: string;
    readonly outcome: string;
    readonly errorCode: string | null;
    readonly summary: string;
    readonly actor: { readonly id: string };
  }
  return (auditEvents as Event[])
    .filter(({ action }) => action.startsWith('nanohost.fence'))
    .map(({ action, outcome, errorCode, summary, actor }) => {
      const counts = Object.keys(JSON.parse(summary)).filter((name) => /^end(s|ed)$/.test(name));
      return [action, outcome, errorCode, counts.join() || 'no counts', actor.id];
    })
    .reverse();
}
const requested = ({ userId }: Person) => [
  ...['nanohost.fence-request', 'unknown', null, 'ends', userId],
];
const fenced = ({ userId }: Person) => ['nanohost.fence', 'succeeded', null, 'no counts', userId];
const notDone = ({ userId }: Person, why: string) => [
  ...['nanohost.fence', 'failed', why, 'no counts', userId],
];

it('finishes a decision once when Core ended before it wrote the outcome', async () => {
  const { owner } = seed.team;
  const work = await files.taskWithFiles(seed, (turn) => turn.start());
  work.begin();
  await crash(work);
  // Another person decided than the one who reads it later.
  await fenceHost(work.core.dataRoot, HOST, owner.userId);
  await closeAfterCrash(work.core.dataRoot);

  const core = await start(work.core);
  await files.released(core, seed);
  expect(await records(core)).toEqual([requested(owner), fenced(owner)]);
  expect(await files.fileRecords(core, seed)).toMatchObject([
    { action: 'files.capture.unavailable', turnId: work.task.turnId },
  ]);
  await core.kill();
  expect(await records(await start(core))).toEqual([requested(owner), fenced(owner)]);
}, 180_000);

it('names the person who fenced the Host, when another one sends a request before the outcome is written', async () => {
  const { owner, administrator } = seed.team;
  const { core: before, host } = await openWorkers(seed);
  await crash({ core: before, host });
  await fenceHost(before.dataRoot, HOST, owner.userId);
  await closeAfterCrash(before.dataRoot);
  const core = await start(before);
  // The start of Core adds the outcome. Here it is as if the store had refused that.
  await expect.poll(async () => (await records(core)).length, PATIENCE).toBe(2);
  change(coreDbPath(core.dataRoot), `DELETE FROM audit_events WHERE action = 'nanohost.fence'`);
  const reply = await core.call(
    'nanohost.fence',
    { hostId: HOST, expectedRevision: 1, machineCannotRunAgain: true },
    administrator.session
  );
  expect(reply).toMatchObject({ status: 409, body: { code: 'nanohost_fenced' } });
  expect(await records(core)).toEqual([requested(owner), fenced(owner)]);
});

it('keeps only the places of its own Host when another release wrote the outcome', async () => {
  const { owner, administrator, workspaceId } = seed.team;
  const work = await files.taskWithFiles(seed, (turn) => turn.start());
  work.begin();
  await crash(work);
  const { dataRoot } = work.core;
  await fenceHost(dataRoot, HOST, owner.userId);
  await settleHostFencesOffMain(dataRoot, { hostId: HOST, notDoneBecause: null });
  await closeAfterCrash(dataRoot);
  const version = (value: number) =>
    change(
      coreDbPath(dataRoot),
      `UPDATE audit_events SET schema_version = ${value} WHERE action = 'nanohost.fence'`
    );
  version(2);

  const { core, host } = await configureNewHost(work.core, 'new-host');
  await enrollHost(core, administrator);
  await host.connect();
  const task = await startTask(core, workspaceId, owner);
  expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  // The place of the new Host is free again, and that of the lost one waits for a record that Core can read.
  const places = async () =>
    (await files.heldSandboxes(core, seed)).map(({ target }) => target.runtimeTargetId);
  await expect.poll(places, PATIENCE).toEqual([HOST]);
  const ofTheLost = async () =>
    (await files.fileRecords(core, seed)).filter(({ turnId }) => turnId === work.task.turnId);
  expect(await ofTheLost()).toEqual([]);
  version(1);
  await files.released(core, seed);
  expect(await ofTheLost()).toMatchObject([{ action: 'files.capture.unavailable' }]);
}, 180_000);

it('records that nothing came of a request when Core ended before the decision', async () => {
  const { owner, administrator } = seed.team;
  const { core: before, host } = await openWorkers(seed);
  await crash({ core: before, host });
  await requestHostFence(before.dataRoot, HOST, owner.userId);
  await closeAfterCrash(before.dataRoot);

  const core = await start(before);
  const interrupted = [requested(owner), notDone(owner, 'nanohost_fence_interrupted')];
  await expect.poll(() => records(core), PATIENCE).toEqual(interrupted);
  ok((await decide(core)).reply);
  expect(await records(core)).toEqual([
    ...interrupted,
    requested(administrator),
    fenced(administrator),
  ]);
}, 180_000);

it('carries out the same request when the store of the Host refused it, and closes it when a new one comes', async () => {
  const { administrator } = seed.team;
  const { core: before, host } = await openWorkers(seed);
  await crash({ core: before, host });
  const core = await start(before);
  const places = serverStoragePath(core.dataRoot, 'nanohost');
  change(
    places,
    `CREATE TRIGGER refuse_fence BEFORE UPDATE ON nanohost_runtime_targets
     WHEN NEW.lifecycle_state = 'Fenced' BEGIN SELECT RAISE(ABORT, 'full'); END;`
  );
  const refusedByStore = (request: () => Promise<Reply>) => unknownErrorOf(core, request);
  await decide(core, randomUUID(), refusedByStore);
  const { send } = await decide(core, randomUUID(), refusedByStore);
  // The new request and the end of the older one have the same time, because one commit writes both.
  const sorted = (events: readonly unknown[][]) => events.map((event) => event.join()).sort();
  const superseded = [
    requested(administrator),
    notDone(administrator, 'nanohost_fence_superseded'),
    requested(administrator),
  ];
  expect(sorted(await records(core))).toEqual(sorted(superseded));

  change(places, 'DROP TRIGGER refuse_fence');
  const done = ok(await send());
  expect(ok(await send())).toEqual(done);

  // A later release can add a count to the record. It does not reach the answer of this one.
  const rewrite = (path: string, value: string) =>
    change(
      coreDbPath(core.dataRoot),
      `UPDATE audit_events SET summary = json_set(summary, '${path}', ${value})
       WHERE action = 'nanohost.fence-request'`
    );
  rewrite('$.ends.later', '3');
  expect(ok(await send())).toEqual(done);
  // It can also give the record another meaning, and says so with the version.
  rewrite('$.schemaVersion', '2');
  expect((await send()).body).toMatchObject({ code: 'recovery_required' });
  rewrite('$.schemaVersion', '1');
  const actor = (json: string) =>
    change(
      coreDbPath(core.dataRoot),
      `UPDATE audit_events SET actor_json = ${json} WHERE action = 'nanohost.fence-request'`
    );
  actor(`'{"kind":'`);
  expect((await send()).body).toMatchObject({ code: 'recovery_required' });
  actor(`json_object('kind', 'user', 'id', '${administrator.userId}')`);
  expect(sorted(await records(core))).toEqual(sorted([...superseded, fenced(administrator)]));
}, 240_000);

it('stores the files that the Host sent before it was lost, also when their storage works only after the decision', async () => {
  // A-FLT-50
  const { workspaceId, owner } = seed.team;
  const { core, host, task, begin } = await files.taskWithFiles(seed, undefined, MOVABLE_CLOCK);
  const workspace = workspaceGenerationPath(
    join(core.dataRoot, 'workspaces', workspaceId),
    workspaceId,
    1
  );
  change(
    workspace,
    `CREATE TRIGGER refuse_files BEFORE INSERT ON workspace_snapshot_collections
     BEGIN SELECT RAISE(ABORT, 'full'); END;`
  );
  begin();
  expect(await endOfTask(core, host, task, owner)).toMatchObject({
    error: { code: 'workspace_publication_failed' },
  });
  await host.disconnect();
  const { view, reply } = await decide(core);
  expect(view.ends.sandboxes).toMatchObject({ count: 1, items: [{ filesNotCollected: [] }] });
  ok(reply);
  expect(await files.heldSandboxes(core, seed)).toHaveLength(1);
  expect(await files.fileRecords(core, seed)).toEqual([]);

  change(workspace, 'DROP TRIGGER refuse_files');
  await files.released(core, seed);
  expect(await files.fileRecords(core, seed)).toMatchObject([
    { action: 'files.capture.published', turnId: task.turnId },
  ]);
  expect(await files.timesTaken(core, seed)).toBe(1);
}, 180_000);

it('records why nothing came of a request when the Host calls before the decision, and leaves the request of another person open', async () => {
  const { owner, administrator } = seed.team;
  const { core: before, host } = await openWorkers(seed);
  await crash({ core: before, host });
  const { dataRoot } = before;
  const count = (action: string) =>
    withReadOnlySqliteCopy(
      coreDbPath(dataRoot),
      (database) =>
        database.prepare('SELECT 1 FROM audit_events WHERE action = ?').all(action).length
    );
  /** Another person sends the same request at that moment. */
  const alsoAsks = () =>
    change(
      coreDbPath(dataRoot),
      `CREATE TEMP TABLE other AS SELECT * FROM audit_events WHERE action = 'nanohost.fence-request';
       UPDATE other SET audit_event_id = '${allocateEntityId('aud')}', request_id = '${randomUUID()}',
         actor_json = json_object('kind', 'user', 'id', '${owner.userId}');
       INSERT INTO audit_events SELECT * FROM other;`
    );
  // The Host calls as soon as the request is stored. No test can hit that moment from outside.
  const operations = createHostFenceOperations({
    ...{ dataRoot, mode: 'server', releaseSandboxes() {} },
    hosts: {
      configured: undefined,
      sessionAuthority: { authoritativeConnection: () => undefined, fenceAuthoritative() {} },
      calls: {
        of: () => {
          const requests = count('nanohost.fence-request');
          if (requests === 1) alsoAsks();
          return { lastAt: null, isRecent: requests > 0 };
        },
        hasListened: () => true,
      },
    } as never,
  });
  const context = {
    kind: 'public',
    actor: { kind: 'local', userId: administrator.userId },
    actorRef: { kind: 'user', id: administrator.userId },
    publicRequestId: randomUUID(),
  } as never;
  const { expectedRevision } = await operations['nanohost.fence-read']({ hostId: HOST }, context);
  const input = { hostId: HOST, expectedRevision, machineCannotRunAgain: true } as const;
  await expect(operations['nanohost.fence'](input, context)).rejects.toMatchObject({
    code: 'nanohost_not_silent',
  });
  // The same request does not decide it later either.
  await expect(operations['nanohost.fence'](input, context)).rejects.toMatchObject({
    code: 'nanohost_not_silent',
  });
  await closeAfterCrash(dataRoot);
  const core = await start(before);
  // Only the start of Core ended the request of the other person.
  const told = await records(core);
  expect(told).toHaveLength(4);
  expect(told).toEqual(
    expect.arrayContaining([
      requested(administrator),
      notDone(administrator, 'nanohost_not_silent'),
      requested(owner),
      notDone(owner, 'nanohost_fence_interrupted'),
    ])
  );
});
