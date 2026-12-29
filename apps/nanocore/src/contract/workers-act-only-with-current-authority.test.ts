// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, removeMember } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  COMPLETED,
  endOfTask,
  openBeforeTheHost,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  toolResult,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';

const REPORT = '# The report of the Worker\n';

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

/** The Worker submits its finished report, which Core then collects from the Sandbox. */
const submitReport = (turn: WorkerTurn, requestId: string, path = 'report.md') =>
  turn.tool('openkit-work', 'work_artifact_submit', {
    requestId,
    path: `/openkit/sessions/${turn.lineage.launchId}/outputs/${path}`,
    kind: 'report',
    title: 'Report',
    mediaType: 'text/markdown',
  });

async function openReporters() {
  const { core, host } = await openWorkers(seed);
  host.exported = (path, turn) =>
    path.endsWith('report.md') ? Buffer.from(REPORT) : turn.transcript(path);
  host.worker = (turn) => turn.start();
  return { core, host };
}

/** How often one question reached the model provider. */
const timesAsked = (question: string) =>
  provider.requests.filter((request) => JSON.stringify(request).includes(question)).length;

const artifacts = async (core: Core) =>
  ok(
    await core.call(
      'artifact.list',
      { workspaceId: seed.team.workspaceId },
      seed.team.owner.session
    )
  ).items as { id: string; turnId: string }[];

it('publishes both short and nested report paths for the same running Worker', async () => {
  const { workspaceId, member, owner } = seed.team;
  const { core, host } = await openReporters();
  const task = await startTask(core, workspaceId, member);
  const worker = await workerTurn(host, task);
  const short = toolResult(await submitReport(worker, 'short'));
  const directories = Array(6).fill('a'.repeat(80)).join('/');
  const nested = toolResult(await submitReport(worker, 'nested', `${directories}/report.md`));
  const published = (await artifacts(core)).map(({ id }) => id);
  expect(published.sort()).toEqual([short.artifactId, nested.artifactId].sort());
  await worker.finish();
  await endOfTask(core, host, task, owner);
});

describe('a running Worker of a person who loses access', () => {
  it.each([
    [
      'was removed from the Workspace',
      async (core: Core) => {
        const { workspaceId, owner, member } = seed.team;
        await removeMember(core, workspaceId, owner, member);
      },
    ],
    [
      'was disabled',
      async (core: Core) => {
        const { administrator, member } = seed.team;
        ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));
      },
    ],
  ])('publishes nothing and asks no model after that person %s', async (_how, lose) => {
    // A-POL-117, A-POL-26, A-VLT-19
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openReporters();
    const task = await startTask(core, workspaceId, member);
    const worker = await workerTurn(host, task);
    accepted(await submitReport(worker, 'before'));
    expect(await artifacts(core)).toHaveLength(1);
    const [before, after] = [`Before ${randomUUID()}`, `After ${randomUUID()}`];
    accepted(await worker.infer(before));
    expect(timesAsked(before)).toBe(1);

    await lose(core);
    await submitReport(worker, 'after');
    expect(await artifacts(core)).toHaveLength(1);
    expect((await worker.infer(after)).status).toBeGreaterThanOrEqual(400);
    expect(timesAsked(after)).toBe(0);
    // What the Worker did stays on record for the others.
    await worker.finish();
    expect((await endOfTask(core, host, task, owner)).completedAt).not.toBeNull();
    expect(await artifacts(core)).toHaveLength(1);
  });
});

describe('a waiting Task of a person who loses access', () => {
  it('ends without a Worker, and its entry stays denied until a person cancels it', async () => {
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openBeforeTheHost(seed);
    const task = await startTask(core, workspaceId, member);
    await removeMember(core, workspaceId, owner, member);
    await host.connect();
    expect(await endOfTask(core, host, task, owner)).toMatchObject({
      ...{ status: 'failed', error: { code: 'workspace_access_denied' } },
    });
    const entries = async () =>
      ok(await core.call('scheduler.list', { workspaceId }, owner.session)).items;
    const refused = await entries();
    expect(refused).toMatchObject([
      { turnId: task.turnId, status: 'denied', denialReason: 'authority-denied' },
    ]);
    expect(host.turns).toEqual([]);
    // An ended Turn never runs again, so the entry only waits for a person: cancel releases it.
    const [{ queueEntryId }] = refused;
    ok(await core.call('scheduler.cancel', { workspaceId, queueEntryId }, owner.session));
    expect(await entries()).toEqual([]);
    expect(host.turns).toEqual([]);
  });
});

describe('the credential of a Worker', () => {
  it('ends with its Turn, and never reaches the Turn of another Worker', async () => {
    // A-SBX-19, A-FLT-14, A-VLT-19
    const { workspaceId, owner } = seed.team;
    const { core, host } = await openReporters();
    const first = await startTask(core, workspaceId, owner);
    const ended = await workerTurn(host, first);
    accepted(await ended.finish());
    const end = await endOfTask(core, host, first, owner);

    const second = await startTask(core, workspaceId, owner);
    const running = await workerTurn(host, second);
    for (const report of [
      await submitReport(ended, 'late'),
      await ended.finish(COMPLETED, running.lineage),
    ])
      expect([401, 403]).toContain(report.status);
    // A Worker that lost the answer to its final report can learn that Core has it already.
    expect([401, 403, 409]).toContain((await ended.finish()).status);
    expect((await ended.infer('Late?')).status).toBeGreaterThanOrEqual(400);
    expect(timesAsked('Late?')).toBe(0);
    expect(await artifacts(core)).toHaveLength(0);
    expect(await readTask(core, first, owner)).toEqual(end);
    expect((await readTask(core, second, owner)).completedAt).toBeNull();

    // A live credential does not speak for another Turn either.
    expect((await running.finish(COMPLETED, ended.lineage)).status).toBeGreaterThanOrEqual(400);
    expect((await readTask(core, second, owner)).completedAt).toBeNull();
    accepted(await running.finish());
    expect((await endOfTask(core, host, second, owner)).status).toBe('completed');
  });
});
