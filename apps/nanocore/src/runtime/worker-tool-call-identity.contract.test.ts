// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { deriveEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed, type WorkerTurn } from '../test-support/outside-host.js';
import {
  reportOf,
  restrictTool,
  runWorker,
  SUBMIT,
  useTool,
} from '../test-support/worker-tools.js';

/*
 * Contract of `A-PRT-104` and `A-FLT-60` for the Tools of every server that a Worker calls. The cases
 * here use the Tools that Core itself serves; `team-tools.contract.test.ts` has those for a server of
 * the team.
 *
 * The id of a call is a UUID derived from the name
 *   ["mcp", packageSnapshotId, serverId, "tools/call", protocolRequestId, contentDigest]
 * where `protocolRequestId` keeps its type and `contentDigest` is the canonical digest of
 * `{ toolName, input }`. A client that starts again counts from the start, so its number alone would
 * give another call the record of an earlier one. A call that came through `mcp.call-tool` of the
 * server `_discovery` has the list ["_discovery", protocolRequestId] in that place, because a client
 * counts its requests to each server alone. A call that a person approved is named
 * ["pending", requestId] instead. Only the call that stored its start has an effect.
 */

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

type Input = Readonly<Record<string, unknown>>;
const idOf = ({ lineage }: WorkerTurn, protocolId: string | number, input: Input) =>
  deriveEntityId('cap', [
    'mcp',
    lineage.packageSnapshotId,
    'openkit-work',
    'tools/call',
    protocolId,
    sha256CanonicalJson({ toolName: SUBMIT, input }),
  ]);

type Running = Awaited<ReturnType<typeof runWorker>>;
/** The status of each recorded call by its id, as the owner of the Workspace reads it. */
const callsOf = async ({ read }: Pick<Running, 'read'>): Promise<Record<string, string>> =>
  Object.fromEntries(
    (await read('usage.read')).capabilityCalls.map(
      ({ id, status }: { id: string; status: string }) => [id, status]
    )
  );

const reversed = (input: Input) => Object.fromEntries(Object.entries(input).reverse());

it('A-PRT-104: the number, its type and the content name a call, and the order of the arguments does not', async () => {
  const running = await runWorker(seed);
  const { files, worker } = running;
  files.set('report.md', Buffer.from('# First'));
  const first = reportOf(worker);
  const stored = await useTool(worker, SUBMIT, first, 5);
  expect(stored).toEqual({ artifactId: expect.any(String) });
  expect(await useTool(worker, SUBMIT, reversed(first), 5)).toEqual(stored);
  expect(await callsOf(running)).toEqual({ [idOf(worker, 5, first)]: 'succeeded' });

  expect(await useTool(worker, SUBMIT, first, '5')).toEqual(stored);
  const second = reportOf(worker, { requestId: 'second', title: 'Second' });
  expect(await useTool(worker, SUBMIT, second, 5)).not.toEqual(stored);
  expect(await callsOf(running)).toEqual({
    [idOf(worker, 5, first)]: 'succeeded',
    [idOf(worker, '5', first)]: 'succeeded',
    [idOf(worker, 5, second)]: 'succeeded',
  });
});

it('A-FLT-60: a repeat of a call that has not ended reports an unknown outcome and has no effect', async () => {
  const running = await runWorker(seed);
  const { host, worker } = running;
  let copies = 0;
  let copy = (_bytes: Buffer) => {};
  const copied = new Promise<Buffer>((resolve) => {
    copy = resolve;
  });
  let isAsked = () => {};
  const asked = new Promise<void>((resolve) => {
    isAsked = resolve;
  });
  host.exported = (path, turn) => {
    if (!path.includes('/outputs/')) return turn.transcript(path);
    copies += 1;
    isAsked();
    return copied;
  };
  const input = reportOf(worker);
  const first = useTool(worker, SUBMIT, input, 5);
  await asked;
  // [C-P3, C-PM8, C-G2, C-D5]
  expect(await useTool(worker, SUBMIT, reversed(input), 5)).toMatchObject({
    code: 'outcome_unknown',
  });
  expect(await callsOf(running)).toEqual({ [idOf(worker, 5, input)]: 'running' });
  copy(Buffer.from('# First'));
  const stored = await first;
  expect(stored).toEqual({ artifactId: expect.any(String) });
  expect(await useTool(worker, SUBMIT, input, 5)).toEqual(stored);
  expect(await callsOf(running)).toEqual({ [idOf(worker, 5, input)]: 'succeeded' });
  expect(copies).toBe(1);
});

it('A-PRT-104: a call that a person approved is named by its request alone', async () => {
  const running = await runWorker(await restrictTool(seed, SUBMIT, 'require_approval'));
  const { core, files, worker, owner, workspaceId } = running;
  files.set('report.md', Buffer.from('# First'));
  const input = reportOf(worker);
  const { requestId: approvalRequestId } = await useTool(worker, SUBMIT, input, 5);
  const { threadId, turnId } = worker.lineage;
  const requestId = randomUUID();
  const decision = { workspaceId, threadId, turnId, approvalRequestId, requestId };
  ok(
    await core.call(
      'approval.respond',
      { ...decision, decision: 'granted' },
      owner.session,
      requestId
    )
  );
  expect(await callsOf(running)).toEqual({
    [idOf(worker, 5, input)]: 'denied',
    [deriveEntityId('cap', ['pending', approvalRequestId])]: 'succeeded',
  });
});
