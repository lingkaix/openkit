// openkit-test-platform: posix
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  applyOneWorkerPerSandbox,
  endOfTask,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from '../test-support/outside-host.js';

/** The fields of the standard OTLP/JSON trace format that the case reads. */
interface Span {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly {
    readonly key: string;
    readonly value: { stringValue?: string };
  }[];
}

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

/** The timing records that Core wrote to its sibling .telemetry directory, in the order in which they began. */
function spansBelow(dataRoot: string): Span[] {
  const telemetryDir = `${realpathSync(dataRoot)}.telemetry`;
  return readdirSync(telemetryDir, { encoding: 'utf8' })
    .filter((name) => name.endsWith('.jsonl.gz'))
    .sort()
    .flatMap((name) =>
      gunzipSync(readFileSync(join(telemetryDir, name)))
        .toString('utf8')
        .trim()
        .split('\n')
    )
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as { resourceSpans?: Array<{ scopeSpans: Array<{ spans: Span[] }> }> }
    )
    .flatMap((record) => record.resourceSpans ?? [])
    .flatMap(({ scopeSpans }) => scopeSpans)
    .flatMap(({ spans }) => spans)
    .sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
}

const textOf = ({ attributes }: Span, name: string) =>
  attributes.find(({ key }) => key === name)?.value.stringValue;

function stagesOf(spans: readonly Span[], { turnId }: { turnId: string }) {
  const own = spans.filter((span) => textOf(span, 'openkit.turn.id') === turnId);
  const [dispatch, ...stages] = own;
  expect(dispatch?.name).toBe('worker.turn.dispatch');
  for (const { traceId, parentSpanId } of stages)
    expect({ traceId, parentSpanId }).toEqual({
      traceId: dispatch?.traceId,
      parentSpanId: dispatch?.spanId,
    });
  return stages.map((span) => [span.name, textOf(span, 'openkit.outcome.class')]);
}

it('shows an operator each stage of a Turn, how it ended, and nothing of the work', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  const good = await startTask(core, workspaceId, owner);
  expect(await endOfTask(core, host, good, owner)).toMatchObject({ status: 'completed' });
  host.answer = ({ operation }) =>
    operation === 'turn.start'
      ? { body: { reasonCode: 'unsupported' }, disposition: 'refused' }
      : undefined;
  const refused = await startTask(core, workspaceId, owner);
  expect(await endOfTask(core, host, refused, owner)).toMatchObject({ status: 'failed' });
  await host.disconnect();
  await core.stop();

  const spans = spansBelow(core.dataRoot);
  const beforeTheStart = [
    ['worker.queue.wait', 'success'],
    ['worker.preparation', 'success'],
    ['worker.validation', 'success'],
    ['worker.materialization', 'success'],
    ['worker.session.open.inspect', 'success'],
  ];
  expect(stagesOf(spans, good)).toEqual([
    ...beforeTheStart,
    ['worker.turn.start.delivery', 'success'],
    ['worker.native.run', 'success'],
    ['worker.collection', 'success'],
    ['worker.collection', 'success'],
    ['worker.cleanup.release', 'success'],
  ]);
  expect(stagesOf(spans, refused)).toEqual([
    ...beforeTheStart,
    ['worker.turn.start.delivery', 'rejected'],
    ['worker.cleanup.release', 'success'],
  ]);
  const queueWait = spans.find(
    (span) => span.name === 'worker.queue.wait' && textOf(span, 'openkit.turn.id') === good.turnId
  );
  expect(queueWait).toBeDefined();
  expect(textOf(queueWait!, 'openkit.lifecycle.stage')).toBeUndefined();
  expect(JSON.stringify(spans)).not.toContain('The work is done.');
}, 120_000);

it('records the wait in the queue until a Host place is free, and when a waiting Turn is stopped', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  await applyOneWorkerPerSandbox(core, seed.team.administrator);
  const promptCanary = 'QUEUE_WAIT_PRIVATE_PROMPT_CANARY_4242';
  let holdNextTurn = false;
  let releaseHold = () => {};
  let held = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  host.worker = async (turn) => {
    await turn.start();
    if (holdNextTurn) {
      holdNextTurn = false;
      await held;
    }
    turn.say('The work is done.');
    accepted(await turn.finish());
  };

  let waitedForPlace!: WorkerTask;
  let cancelledInQueue!: WorkerTask;
  let cancelledWaitingForPlace!: WorkerTask;
  try {
    // 1. Hold the Host's one place, queue two waiting Turns, cancel the queued one, then release.
    holdNextTurn = true;
    const first = await startTask(core, workspaceId, owner);
    await workerTurn(host, first);

    waitedForPlace = await startTask(core, workspaceId, owner, undefined, promptCanary);
    await expect
      .poll(async () => (await readTask(core, waitedForPlace, owner)).startWait?.reason, {
        timeout: 15_000,
      })
      .toBe('host_places_in_use');
    cancelledInQueue = await startTask(core, workspaceId, owner, undefined, promptCanary);
    await core.call('turn.interrupt', { ...cancelledInQueue }, owner.session);
    await endOfTask(core, host, cancelledInQueue, owner);

    releaseHold();
    expect(await endOfTask(core, host, first, owner)).toMatchObject({ status: 'completed' });
    expect(await endOfTask(core, host, waitedForPlace, owner)).toMatchObject({
      status: 'completed',
    });

    // 2. Hold the Host's one place again and stop a Turn while it waits for that place.
    held = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    holdNextTurn = true;
    const secondHolder = await startTask(core, workspaceId, owner);
    await workerTurn(host, secondHolder);

    cancelledWaitingForPlace = await startTask(core, workspaceId, owner, undefined, promptCanary);
    await expect
      .poll(async () => (await readTask(core, cancelledWaitingForPlace, owner)).startWait?.reason, {
        timeout: 15_000,
      })
      .toBe('host_places_in_use');
    await core.call('turn.interrupt', { ...cancelledWaitingForPlace }, owner.session);
    await endOfTask(core, host, cancelledWaitingForPlace, owner);
    releaseHold();
    expect(await endOfTask(core, host, secondHolder, owner)).toMatchObject({
      status: 'completed',
    });
  } finally {
    releaseHold();
  }

  await host.disconnect();
  await core.stop();

  const spans = spansBelow(core.dataRoot);
  const waitedSpans = spans.filter(
    (span) => textOf(span, 'openkit.turn.id') === waitedForPlace.turnId
  );
  const waitedQueue = waitedSpans.find((span) => span.name === 'worker.queue.wait');
  const waitedPrep = waitedSpans.find((span) => span.name === 'worker.preparation');
  const cancelledQueue = spans.find(
    (span) =>
      span.name === 'worker.queue.wait' &&
      textOf(span, 'openkit.turn.id') === cancelledInQueue.turnId
  );
  expect(stagesOf(spans, waitedForPlace)[0]).toEqual(['worker.queue.wait', 'success']);
  expect(waitedQueue).toBeDefined();
  expect(waitedPrep).toBeDefined();
  expect(cancelledQueue).toBeDefined();
  expect(textOf(waitedQueue!, 'openkit.workspace.id')).toBe(workspaceId);
  expect(textOf(waitedQueue!, 'openkit.thread.id')).toBe(waitedForPlace.threadId);
  expect(textOf(waitedQueue!, 'openkit.reporting.owner')).toBe('core');
  expect(textOf(waitedQueue!, 'openkit.lifecycle.stage')).toBeUndefined();
  expect(BigInt(waitedQueue!.endTimeUnixNano) > BigInt(waitedQueue!.startTimeUnixNano)).toBe(true);
  // waitedForPlace was queued before cancelledInQueue and released only after cancelledInQueue ended, so its queue wait must bracket cancelledInQueue.
  expect(BigInt(waitedQueue!.startTimeUnixNano) <= BigInt(cancelledQueue!.startTimeUnixNano)).toBe(
    true
  );
  expect(BigInt(waitedQueue!.endTimeUnixNano) >= BigInt(cancelledQueue!.endTimeUnixNano)).toBe(
    true
  );
  expect(BigInt(waitedQueue!.endTimeUnixNano) <= BigInt(waitedPrep!.startTimeUnixNano)).toBe(true);

  expect(stagesOf(spans, cancelledInQueue)).toEqual([['worker.queue.wait', 'cancelled']]);
  expect(stagesOf(spans, cancelledWaitingForPlace)).toEqual([['worker.queue.wait', 'cancelled']]);
  expect(JSON.stringify(spans)).not.toContain(promptCanary);
  expect(JSON.stringify(spans)).not.toContain('The work is done.');
}, 120_000);
