// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, type Person } from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
} from '../test-support/outside-host.js';

/* A-POL-54: a record of the environment of a run belongs to the Thread of the run. */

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

interface EnvironmentRecord {
  readonly snapshotId: string;
  readonly launchId: string;
  readonly turnId: string;
}

/** Opens a deployment in which a Worker does what it is asked at once. */
async function opened() {
  const { core, host } = await openWorkers(seed);
  host.worker = async (turn) => {
    await turn.start();
    turn.say('Done.');
    accepted(await turn.finish());
  };
  return { core, host };
}

const list = (core: Core, { session }: Person) =>
  core.call('environment.snapshot-list', { workspaceId: seed.team.workspaceId }, session);

const listOfTurn = (core: Core, turnId: string, { session }: Person) =>
  core.call('environment.snapshot-list', { workspaceId: seed.team.workspaceId, turnId }, session);

const read = (core: Core, snapshotId: string, { session }: Person) =>
  core.call(
    'environment.snapshot-read',
    { workspaceId: seed.team.workspaceId, snapshotId },
    session
  );

const turnsIn = async (core: Core, person: Person): Promise<string[]> =>
  ok(await list(core, person)).items.map(({ turnId }: EnvironmentRecord) => turnId);

/** The owner lets a Worker run in one Thread, and reads the record of its environment. */
async function run(core: Core, host: OutsideHost, start: Promise<WorkerTask>) {
  const { owner } = seed.team;
  const task = await start;
  expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
  const { items } = ok(await list(core, owner));
  const record: EnvironmentRecord = items.find(
    ({ turnId }: EnvironmentRecord) => turnId === task.turnId
  );
  return { ...task, record };
}

async function startPrivateTurn(core: Core): Promise<WorkerTask> {
  const { workspaceId, owner } = seed.team;
  const { id: threadId } = ok(
    await core.call('thread.create', { workspaceId, name: 'Private work' }, owner.session)
  );
  const input = { workspaceId, threadId, input: 'Do the work.', agentId: WORKER_AGENT };
  const { id: turnId } = ok(await core.call('turn.start', input, owner.session));
  return { workspaceId, threadId, turnId };
}

/** One answer without what differs between two equal requests. */
const answerOf = async (reply: ReturnType<typeof read>, snapshotId: string) => {
  const { status, body } = await reply;
  const { requestId: _requestId, ...rest } = body;
  return { status, body: JSON.parse(JSON.stringify(rest).replaceAll(snapshotId, 'record')) };
};

const recordPath = ({ dataRoot }: Core, { launchId, snapshotId }: EnvironmentRecord) =>
  join(
    ...[dataRoot, 'workspaces', seed.team.workspaceId, 'runtime', 'launches', launchId],
    ...['aep-snapshots', `${snapshotId}.json`]
  );

async function expectMissing(core: Core, { snapshotId }: EnvironmentRecord, person: Person) {
  const missing = `aepsnap_${randomUUID()}`;
  expect(await answerOf(read(core, snapshotId, person), snapshotId)).toEqual(
    await answerOf(read(core, missing, person), missing)
  );
  expect((await read(core, snapshotId, person)).status).toBe(403);
}

it('gives the environment records of the Threads that a person may read now', async () => {
  const { workspaceId, owner, member, administrator } = seed.team;
  const { core, host } = await opened();
  const shared = await run(core, host, startTask(core, workspaceId, owner));
  const own = await run(core, host, startPrivateTurn(core));

  expect(await turnsIn(core, owner)).toEqual([shared.turnId, own.turnId]);
  expect(await turnsIn(core, member)).toEqual([shared.turnId]);
  // An administrator reads each Thread, as everywhere.
  expect(await turnsIn(core, administrator)).toEqual([shared.turnId, own.turnId]);
  expect(ok(await read(core, own.record.snapshotId, owner))).toEqual(own.record);
  expect(ok(await read(core, shared.record.snapshotId, member))).toEqual(shared.record);
  await expectMissing(core, own.record, member);

  // Policy closes the shared Thread to everybody whom it does not name, also to an administrator.
  await restrictThread(core, workspaceId, owner, { target: shared.threadId, readers: [owner] });
  expect(await turnsIn(core, owner)).toEqual([shared.turnId, own.turnId]);
  expect(await turnsIn(core, member)).toEqual([]);
  expect(await turnsIn(core, administrator)).toEqual([own.turnId]);
  for (const person of [member, administrator]) await expectMissing(core, shared.record, person);
});

it('keeps a damaged environment record to the people who may read its Thread', async () => {
  const { workspaceId, owner, member } = seed.team;
  const { core, host } = await opened();
  const shared = await run(core, host, startTask(core, workspaceId, owner));
  const own = await run(core, host, startPrivateTurn(core));
  const { snapshotId } = own.record;
  const path = recordPath(core, own.record);
  const { agentId: _agentId, ...damaged } = JSON.parse(await readFile(path, 'utf8'));

  await writeFile(path, JSON.stringify(damaged));
  expect(await turnsIn(core, member)).toEqual([shared.turnId]);
  await expectMissing(core, own.record, member);
  expect((await read(core, snapshotId, owner)).status).toBe(404);

  // A record that names no Thread belongs to nobody who asks.
  await writeFile(path, '{');
  for (const person of [owner, member]) {
    expect(await turnsIn(core, person)).toEqual([shared.turnId]);
    await expectMissing(core, own.record, person);
  }
});

it('gives the environment records of one run, whatever is wrong with the record of another', async () => {
  const { workspaceId, owner, member } = seed.team;
  const { core, host } = await opened();
  const shared = await run(core, host, startTask(core, workspaceId, owner));
  const other = await run(core, host, startTask(core, workspaceId, owner));
  const own = await run(core, host, startPrivateTurn(core));

  for (const person of [owner, member]) {
    expect(ok(await listOfTurn(core, shared.turnId, person)).items).toEqual([shared.record]);
  }
  expect(ok(await listOfTurn(core, own.turnId, owner)).items).toEqual([own.record]);
  // A run that a person may not see and a run that does not exist give one same answer.
  for (const turnId of [own.turnId, allocateEntityId('tu')]) {
    expect(ok(await listOfTurn(core, turnId, member))).toEqual({ items: [] });
  }

  const path = recordPath(core, other.record);
  const { agentId: _agentId, ...damaged } = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify(damaged));
  expect((await list(core, member)).status).toBe(404);
  expect(ok(await listOfTurn(core, shared.turnId, member)).items).toEqual([shared.record]);
  // The damaged run itself says that its record cannot be read, never that there is none.
  expect((await listOfTurn(core, other.turnId, member)).status).toBe(404);
});
