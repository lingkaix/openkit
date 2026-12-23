// openkit-test-platform: posix
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/** The fields of the standard OTLP/JSON trace format that the case reads. */
interface Span {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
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

/** The timing records that Core wrote below its own logs, in the order in which they began. */
function spansBelow(dataRoot: string): Span[] {
  const logs = join(dataRoot, 'server', 'logs', 'telemetry');
  return readdirSync(logs, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.jsonl') && name.includes('traces'))
    .flatMap((name) => readFileSync(join(logs, name), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .flatMap((line) => JSON.parse(line).resourceSpans)
    .flatMap(({ scopeSpans }) => scopeSpans)
    .flatMap(({ spans }) => spans)
    .sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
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
  const textOf = ({ attributes }: Span, name: string) =>
    attributes.find(({ key }) => key === name)?.value.stringValue;
  const stagesOf = ({ turnId }: { turnId: string }) => {
    const own = spans.filter((span) => textOf(span, 'openkit.turn.id') === turnId);
    const [dispatch, ...stages] = own;
    expect(dispatch?.name).toBe('worker.turn.dispatch');
    for (const { traceId, parentSpanId } of stages)
      expect({ traceId, parentSpanId }).toEqual({
        traceId: dispatch?.traceId,
        parentSpanId: dispatch?.spanId,
      });
    return stages.map((span) => [span.name, textOf(span, 'openkit.outcome.class')]);
  };
  const beforeTheStart = [
    ['worker.preparation', 'success'],
    ['worker.validation', 'success'],
    ['worker.materialization', 'success'],
    ['worker.session.open.inspect', 'success'],
  ];
  expect(stagesOf(good)).toEqual([
    ...beforeTheStart,
    ['worker.turn.start.delivery', 'success'],
    ['worker.native.run', 'success'],
    ['worker.collection', 'success'],
    ['worker.collection', 'success'],
    ['worker.cleanup.release', 'success'],
  ]);
  expect(stagesOf(refused)).toEqual([
    ...beforeTheStart,
    ['worker.turn.start.delivery', 'rejected'],
    ['worker.cleanup.release', 'success'],
  ]);
  expect(JSON.stringify(spans)).not.toContain('The work is done.');
}, 120_000);
