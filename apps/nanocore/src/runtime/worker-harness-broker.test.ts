import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import type { GatewayModule } from '../composition/gateway.js';
import type { RuntimeConfigManager } from '../config/runtime-config.js';
import { besideResult } from '../test-support/outside-host.js';
import {
  type ArrivedHarnessResult,
  createWorkerHarnessBroker,
  HarnessCommandUnsentError,
  type RecordHarnessResult,
} from './worker-harness-broker.js';

/*
 * Core and the Harness of one Sandbox pass commands and results over a connection that can lose each
 * request and each answer. The anchor is A-FLT-60 in docs/core/fault-tolerance.md.
 */

const REPORT = {
  contract: 'openkit-worker-v2',
  adapters: [{ kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] }],
};
const CLOSED = { childState: 'absent', privateState: 'absent', state: 'closed' };

interface Command {
  readonly harnessInstanceId: string;
  readonly operationId: string;
  readonly sequence: number;
}

/** One registered Harness: what Core sends to it, and what the Harness posts. */
function openHarness() {
  const broker = createWorkerHarnessBroker({
    // The commands of a Harness live in memory, so nothing here reads or stores anything.
    dataRoot: '/nonexistent',
    gateway: {} as GatewayModule,
    runtimeConfig: {} as RuntimeConfigManager,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  const routes = new Hono();
  broker.mountRoutes(routes as never);
  const harnessInstanceId = 'hinst_1';
  const sandboxBindingRef = 'sbind_1';
  const sandboxIntegrationBindingRef = 'sibind_1';
  broker.registerHarness({
    ...{ harnessInstanceId, sandboxBindingRef, sandboxIntegrationBindingRef },
    requiredAdapterKind: 'codex',
  });
  const headers = {
    'content-type': 'application/json',
    'x-openkit-sandbox-binding': sandboxBindingRef,
    'x-openkit-integration-binding': sandboxIntegrationBindingRef,
  };
  const post = (route: 'poll' | 'result', body: object) =>
    routes.request(`http://local/worker-control/harness/${route}`, {
      method: 'POST',
      headers: route === 'poll' ? headers : besideResult(headers),
      body: JSON.stringify({ schemaVersion: 2, ...body }),
    });
  return {
    broker,
    harnessInstanceId,
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    /** Sends one command that the Harness can always carry out. */
    close: (
      harnessHandleId: string,
      { signal, record }: { signal?: AbortSignal; record?: RecordHarnessResult } = {}
    ) =>
      broker.sendHarnessCommand(
        sandboxBindingRef,
        'session.close',
        { launchId: allocateEntityId('launch'), harnessHandleId },
        signal,
        { harnessInstanceId, ...(record ? { record } : {}) }
      ),
    /**
     * The Harness asks for its next command, and gets null when there is none.
     *
     * @param nextSequence The number that it expects; without it the Harness names no open work.
     */
    async poll(nextSequence?: number) {
      const harnesses = nextSequence === undefined ? [] : [{ harnessInstanceId, nextSequence }];
      const reply = await post('poll', { report: REPORT, harnesses });
      if (reply.status === 204) return null;
      expect(reply.status).toBe(200);
      return (await reply.json()) as Command & { readonly body: Record<string, unknown> };
    },
    /** The Harness reports what became of a command, and gets the status of the answer. */
    async report(
      { harnessInstanceId, operationId, sequence }: Command,
      body: object = CLOSED,
      disposition: 'succeeded' | 'refused' = 'succeeded'
    ) {
      const result = { harnessInstanceId, operationId, sequence, disposition, body };
      return (await post('result', result)).status;
    },
  };
}

it('confirms a result only after its owner stored exactly this result', async () => {
  const { broker, harnessInstanceId, sandboxBindingRef, close, poll, report } = openHarness();
  let store = () => {};
  const isStored = new Promise<void>((resolve) => {
    store = resolve;
  });
  const record = vi.fn(({ fingerprint }: ArrivedHarnessResult) => isStored.then(() => fingerprint));
  const sent = close('hnd_1', { record });
  const command = (await poll())!;
  const answers: number[] = [];
  const deliveries = [command, command].map(async (each) => {
    answers.push(await report(each));
  });
  await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(answers).toEqual([]);
  store();
  await Promise.all(deliveries);
  expect(answers).toEqual([204, 204]);
  expect(await sent).toMatchObject({ disposition: 'succeeded' });
  expect(await report(command)).toBe(204);
  expect(record).toHaveBeenCalledOnce();

  // Nobody waits any more and the first attempt to store fails: the same result still gets stored.
  const patience = new AbortController();
  const storeLate = vi.fn(async ({ fingerprint }: ArrivedHarnessResult) => fingerprint);
  storeLate.mockRejectedValueOnce(new Error('database is locked'));
  const late = close('hnd_2', { record: storeLate, signal: patience.signal });
  const lateCommand = (await poll(1))!;
  patience.abort();
  await expect(late).rejects.toThrow('Aborted');
  const isBusy = () => broker.isWorkingOn(sandboxBindingRef, 'session.close', harnessInstanceId);
  expect(await report(lateCommand)).toBe(503);
  expect(isBusy()).toBe(true);
  expect(await report(lateCommand)).toBe(204);
  expect(isBusy()).toBe(false);
  expect(storeLate).toHaveBeenCalledTimes(2);

  // The owner knows another end (either null or a different stored fingerprint), so the Harness is not confirmed and gets nothing else.
  const contradictedByNull = close('hnd_3', { record: async () => null });
  contradictedByNull.catch(() => {});
  expect(await report((await poll(2))!)).toBe(409);
  await expect(contradictedByNull).rejects.toThrow('refused');
  close('hnd_4', { record }).catch(() => {});
  expect(await poll(3)).toBeNull();
  broker.unregisterHarness(sandboxBindingRef);

  const otherHarness = openHarness();
  const contradictedByDifferent = otherHarness.close('hnd_5', {
    record: async () => 'different-stored-fingerprint',
  });
  contradictedByDifferent.catch(() => {});
  expect(await otherHarness.report((await otherHarness.poll())!)).toBe(409);
  await expect(contradictedByDifferent).rejects.toThrow('refused');
  otherHarness.close('hnd_6', { record }).catch(() => {});
  expect(await otherHarness.poll(1)).toBeNull();
  otherHarness.broker.unregisterHarness(otherHarness.sandboxBindingRef);
});

it('sends no instruction when nobody records what becomes of it', async () => {
  const { broker, harnessInstanceId, sandboxBindingRef } = openHarness();
  const body = vi.fn();
  await expect(
    broker.sendHarnessCommand(sandboxBindingRef, 'turn.steer', body, undefined, {
      harnessInstanceId,
    })
  ).rejects.toBeInstanceOf(HarnessCommandUnsentError);
  expect(body).not.toHaveBeenCalled();
});

it('holds the first and repeated delivery at the same number while a sibling Harness can work', async () => {
  const {
    broker,
    harnessInstanceId,
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    poll,
    report,
  } = openHarness();
  const sibling = 'hinst_2';
  broker.registerHarness({
    harnessInstanceId: sibling,
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });
  let allowed = false;
  const held = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_held' },
    undefined,
    { harnessInstanceId, mayDeliver: () => allowed }
  );
  const ready = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_ready' },
    undefined,
    { harnessInstanceId: sibling }
  );
  const other = (await poll(0))!;
  expect(other).toMatchObject({
    harnessInstanceId: sibling,
    sequence: 0,
    body: { harnessHandleId: 'hnd_ready' },
  });
  expect(await report(other)).toBe(204);
  await expect(ready).resolves.toMatchObject({ disposition: 'succeeded' });
  expect(await poll(0)).toBeNull();

  allowed = true;
  const first = (await poll(0))!;
  expect(first).toMatchObject({
    harnessInstanceId,
    sequence: 0,
    body: { harnessHandleId: 'hnd_held' },
  });
  // The reply was lost. A new hold applies even to the same number.
  allowed = false;
  expect(await poll(0)).toBeNull();
  allowed = true;
  expect(await poll(0)).toEqual(first);
  expect(await report(first)).toBe(204);
  await expect(held).resolves.toMatchObject({ disposition: 'succeeded' });
  expect(await poll(1)).toBeNull();
  broker.unregisterHarness(sandboxBindingRef);
});

it('never repeats a withdrawn command and leaves its outcome unknown after delivery', async () => {
  const { broker, sandboxBindingRef, close, poll } = openHarness();
  const stop = new AbortController();
  const sent = close('hnd_stopped', { signal: stop.signal });
  expect(await poll(0)).toMatchObject({ sequence: 0, body: { harnessHandleId: 'hnd_stopped' } });
  stop.abort();
  await expect(sent).rejects.not.toBeInstanceOf(HarnessCommandUnsentError);
  expect(await poll(0)).toBeNull();
  broker.unregisterHarness(sandboxBindingRef);
});

it('gives the number of an abandoned command that never arrived to the next one, and never sends the abandoned one again', async () => {
  const { broker, sandboxBindingRef, close, poll } = openHarness();
  const patience = new AbortController();
  const abandoned = close('hnd_abandoned', { signal: patience.signal });
  // The answer to this poll is lost, and then the caller stops waiting.
  expect(await poll()).toMatchObject({ sequence: 0, body: { harnessHandleId: 'hnd_abandoned' } });
  patience.abort();
  await expect(abandoned).rejects.not.toBeInstanceOf(HarnessCommandUnsentError);

  close('hnd_next').catch(() => {});
  // The Harness that did get it is still busy with it, so nothing follows.
  expect(await poll(1)).toBeNull();
  expect(await poll()).toMatchObject({ sequence: 0, body: { harnessHandleId: 'hnd_next' } });
  broker.unregisterHarness(sandboxBindingRef);
});

it('repeats the same command until its result arrives, takes a repeated result, and sends nothing after a contradiction', async () => {
  const { broker, sandboxBindingRef, close, poll, report } = openHarness();
  const first = close('hnd_1');
  const command = (await poll())!;
  expect(command.sequence).toBe(0);
  // The answer with the command was lost, before or after the Harness knew its own number.
  expect(await poll()).toEqual(command);
  expect(await poll(0)).toEqual(command);
  expect(await report(command)).toBe(204);
  expect(await first).toMatchObject({ disposition: 'succeeded' });
  expect(await report(command)).toBe(204);

  const second = close('hnd_2');
  second.catch(() => {});
  const next = (await poll(1))!;
  expect(next.sequence).toBe(1);
  expect(await poll(1)).toEqual(next);
  // This Harness holds a result that Core did not take, so it names no number and gets no command.
  expect(await poll()).toBeNull();

  expect(await report(command, { reasonCode: 'stale' }, 'refused')).toBe(409);
  expect(await poll(1)).toBeNull();
  broker.unregisterHarness(sandboxBindingRef);
  await expect(second).rejects.toThrow();
});

it('refuses a command and a result that do not fit the contract, fails the caller as unknown, and never runs the command twice', async () => {
  const { broker, harnessInstanceId, sandboxBindingRef, close, poll, report } = openHarness();
  const invalid = { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_1' };
  await expect(
    broker.sendHarnessCommand(sandboxBindingRef, 'session.open', invalid as never, undefined, {
      harnessInstanceId,
    })
  ).rejects.toBeInstanceOf(HarnessCommandUnsentError);

  const sent = close('hnd_1');
  const command = (await poll())!;
  expect(command.sequence).toBe(0);
  expect(await report(command, { state: 'not a state' })).toBe(400);
  await expect(sent).rejects.toThrow(/invalid result body/u);
  await expect(sent).rejects.not.toBeInstanceOf(HarnessCommandUnsentError);
  // Core holds the faulted Harness: it never redelivers sequence 0 or accepts a late replacement.
  expect(await poll(0)).toBeNull();
  expect(await report(command)).toBe(409);
  await expect(close('hnd_2')).rejects.toBeInstanceOf(HarnessCommandUnsentError);
  broker.unregisterHarness(sandboxBindingRef);
});

it('isolates a 400 bad result to the faulted Harness so its caller gets a definite answer and a sibling finishes two more commands', async () => {
  const MULTI_REPORT = {
    contract: 'openkit-worker-v2',
    adapters: [
      { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
      { kind: 'pi', nativeVersion: '1.11.0', features: [] },
    ],
  };
  const broker = createWorkerHarnessBroker({
    dataRoot: '/nonexistent',
    gateway: {} as GatewayModule,
    runtimeConfig: {} as RuntimeConfigManager,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  const routes = new Hono();
  broker.mountRoutes(routes as never);
  const sandboxBindingRef = 'sbind_fault_iso';
  const sandboxIntegrationBindingRef = 'sibind_fault_iso';
  const headers = {
    'content-type': 'application/json',
    'x-openkit-sandbox-binding': sandboxBindingRef,
    'x-openkit-integration-binding': sandboxIntegrationBindingRef,
  };
  const post = (route: 'poll' | 'result', body: object) =>
    routes.request(`http://local/worker-control/harness/${route}`, {
      method: 'POST',
      headers: route === 'poll' ? headers : besideResult(headers),
      body: JSON.stringify({ schemaVersion: 2, ...body }),
    });
  const poll = async (
    harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>
  ) => {
    const reply = await post('poll', { report: MULTI_REPORT, harnesses });
    if (reply.status === 204) return null;
    expect(reply.status).toBe(200);
    return (await reply.json()) as Command & { readonly body: Record<string, unknown> };
  };

  broker.registerHarness({
    harnessInstanceId: 'hinst_a',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });
  broker.registerHarness({
    harnessInstanceId: 'hinst_b',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'pi',
  });
  broker.registerHarness({
    harnessInstanceId: 'hinst_c',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });

  const callerA = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_a0' },
    undefined,
    { harnessInstanceId: 'hinst_a' }
  );
  const cmdA = (await poll([]))!;
  expect(cmdA).toMatchObject({ harnessInstanceId: 'hinst_a', sequence: 0 });
  // Harness A posts an invalid result body (400): caller A gets an explicit unknown/failed error,
  // and A's command is never dispatched again.
  const badBodyReply = await post('result', {
    ...cmdA,
    disposition: 'succeeded',
    body: { state: 'bogus' },
  });
  expect(badBodyReply.status).toBe(400);
  await expect(callerA).rejects.toThrow(/invalid result body/u);
  await expect(callerA).rejects.not.toBeInstanceOf(HarnessCommandUnsentError);
  expect(await poll([{ harnessInstanceId: 'hinst_a', nextSequence: 0 }])).toBeNull();

  // Harness C posts an invalid result envelope (400): caller C also gets an explicit failure.
  const callerC = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_c0' },
    undefined,
    { harnessInstanceId: 'hinst_c' }
  );
  const cmdC = (await poll([]))!;
  expect(cmdC).toMatchObject({ harnessInstanceId: 'hinst_c', sequence: 0 });
  const badEnvelopeReply = await post('result', {
    harnessInstanceId: 'hinst_c',
    disposition: 'not-a-disposition',
  });
  expect(badEnvelopeReply.status).toBe(400);
  await expect(callerC).rejects.toThrow(/invalid result envelope/u);
  await expect(callerC).rejects.not.toBeInstanceOf(HarnessCommandUnsentError);
  expect(await poll([{ harnessInstanceId: 'hinst_c', nextSequence: 0 }])).toBeNull();

  // Sibling Harness B is untouched and finishes two consecutive commands cleanly.
  const callerB0 = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b0' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  const cmdB0 = (await poll([]))!;
  expect(cmdB0).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 0 });
  expect((await post('result', { ...cmdB0, disposition: 'succeeded', body: CLOSED })).status).toBe(
    204
  );
  expect(await callerB0).toEqual({ disposition: 'succeeded', body: CLOSED });

  const callerB1 = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b1' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  const cmdB1 = (await poll([{ harnessInstanceId: 'hinst_b', nextSequence: 1 }]))!;
  expect(cmdB1).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 1 });
  expect((await post('result', { ...cmdB1, disposition: 'succeeded', body: CLOSED })).status).toBe(
    204
  );
  expect(await callerB1).toEqual({ disposition: 'succeeded', body: CLOSED });

  broker.unregisterHarness(sandboxBindingRef);
});

it('dispatches and settles multiple Harnesses concurrently on one Sandbox without blocking on a busy sibling', async () => {
  const MULTI_REPORT = {
    contract: 'openkit-worker-v2',
    adapters: [
      { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
      { kind: 'pi', nativeVersion: '1.11.0', features: [] },
    ],
  };
  const broker = createWorkerHarnessBroker({
    dataRoot: '/nonexistent',
    gateway: {} as GatewayModule,
    runtimeConfig: {} as RuntimeConfigManager,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  const routes = new Hono();
  broker.mountRoutes(routes as never);
  const sandboxBindingRef = 'sbind_shared';
  const sandboxIntegrationBindingRef = 'sibind_shared';
  const headers = {
    'content-type': 'application/json',
    'x-openkit-sandbox-binding': sandboxBindingRef,
    'x-openkit-integration-binding': sandboxIntegrationBindingRef,
  };
  const post = (route: 'poll' | 'result', body: object) =>
    routes.request(`http://local/worker-control/harness/${route}`, {
      method: 'POST',
      headers: route === 'poll' ? headers : besideResult(headers),
      body: JSON.stringify({ schemaVersion: 2, ...body }),
    });
  const poll = async (
    harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>,
    reportPayload: object = MULTI_REPORT
  ) => {
    const reply = await post('poll', { report: reportPayload, harnesses });
    if (reply.status === 204) return null;
    expect(reply.status).toBe(200);
    return (await reply.json()) as Command & { readonly body: Record<string, unknown> };
  };
  const report = async (
    cmd: Command,
    body: object = CLOSED,
    disposition: 'succeeded' | 'refused' = 'succeeded'
  ) => (await post('result', { ...cmd, disposition, body })).status;

  broker.registerHarness({
    harnessInstanceId: 'hinst_a',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });
  broker.registerHarness({
    harnessInstanceId: 'hinst_b',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'pi',
  });

  // Unknown Harness instances fail closed even when other Harnesses are registered for the Sandbox.
  await expect(
    broker.sendHarnessCommand(sandboxBindingRef, 'harness.drain', {}, undefined, {
      harnessInstanceId: 'hinst_unknown',
    })
  ).rejects.toBeInstanceOf(HarnessCommandUnsentError);
  await expect(
    broker.waitForCompatiblePoll(sandboxBindingRef, undefined, {
      harnessInstanceId: 'hinst_unknown',
    })
  ).rejects.toThrow(/not registered/u);
  expect(broker.hasFeature(sandboxBindingRef, 'turn.steer', 'hinst_unknown')).toBe(false);

  const waitA = broker.waitForCompatiblePoll(sandboxBindingRef, undefined, {
    harnessInstanceId: 'hinst_a',
  });
  const waitB = broker.waitForCompatiblePoll(sandboxBindingRef, undefined, {
    harnessInstanceId: 'hinst_b',
  });

  const cmdAPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_a0' },
    undefined,
    { harnessInstanceId: 'hinst_a' }
  );
  const cmdB0Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b0' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );

  // First poll delivers Harness A seq 0 and resolves compatibility for both A and B.
  const cmdA = (await poll([]))!;
  await Promise.all([waitA, waitB]);
  expect(cmdA).toMatchObject({ harnessInstanceId: 'hinst_a', sequence: 0 });
  expect(broker.hasFeature(sandboxBindingRef, 'turn.steer', 'hinst_a')).toBe(true);
  expect(broker.hasFeature(sandboxBindingRef, 'turn.steer', 'hinst_b')).toBe(false);
  expect(broker.isWorkingOn(sandboxBindingRef, 'session.close', 'hinst_a')).toBe(true);
  expect(broker.isWorkingOn(sandboxBindingRef, 'session.close', 'hinst_b')).toBe(false);

  // While A advertises busy: true on seq 0, Core MUST NOT redeliver A and MUST serve B immediately.
  const cmdB0 = (await poll([{ harnessInstanceId: 'hinst_a', nextSequence: 0, busy: true }]))!;
  expect(cmdB0).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 0 });

  // While A stays busy, B completes seq 0 and runs seq 1 cleanly.
  expect(await report(cmdB0)).toBe(204);
  expect(await cmdB0Promise).toEqual({ disposition: 'succeeded', body: CLOSED });

  const cmdB1Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b1' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  const cmdB1 = (await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0, busy: true },
    { harnessInstanceId: 'hinst_b', nextSequence: 1 },
  ]))!;
  expect(cmdB1).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 1 });
  expect(await report(cmdB1)).toBe(204);
  expect(await cmdB1Promise).toEqual({ disposition: 'succeeded', body: CLOSED });

  // If A's seq 0 was genuinely lost on the wire (A absent from harnesses, not busy), Core still redelivers A seq 0.
  const redeliveredA = (await poll([{ harnessInstanceId: 'hinst_b', nextSequence: 2 }]))!;
  expect(redeliveredA).toEqual(cmdA);
  expect(await report(redeliveredA)).toBe(204);
  expect(await cmdAPromise).toEqual({ disposition: 'succeeded', body: CLOSED });

  // A 409 result conflict on A holds only A; B continues receiving and settling commands.
  const conflictA = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_a1' },
    undefined,
    { harnessInstanceId: 'hinst_a', record: async () => null }
  );
  conflictA.catch(() => {});
  const cmdA1 = (await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 1 },
    { harnessInstanceId: 'hinst_b', nextSequence: 2 },
  ]))!;
  expect(cmdA1).toMatchObject({ harnessInstanceId: 'hinst_a', sequence: 1 });
  expect(await report(cmdA1)).toBe(409);
  await expect(conflictA).rejects.toThrow('refused');

  const cmdB2Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b2' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  const cmdB2 = (await poll([{ harnessInstanceId: 'hinst_b', nextSequence: 2 }]))!;
  expect(cmdB2).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 2 });
  expect(await report(cmdB2)).toBe(204);
  expect(await cmdB2Promise).toEqual({ disposition: 'succeeded', body: CLOSED });

  // Registering an incompatible third adapter rejects only that instance without killing B.
  broker.registerHarness({
    harnessInstanceId: 'hinst_bad',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'opencode',
  });
  const waitBad = broker.waitForCompatiblePoll(sandboxBindingRef, undefined, {
    harnessInstanceId: 'hinst_bad',
  });
  expect(await poll([{ harnessInstanceId: 'hinst_b', nextSequence: 3 }])).toBeNull();
  await expect(waitBad).rejects.toThrow(/opencode/u);

  // Unregistering A and bad leaves B fully operational; unregistering B closes the Sandbox binding.
  broker.unregisterHarnessInstance(sandboxBindingRef, 'hinst_a');
  broker.unregisterHarnessInstance(sandboxBindingRef, 'hinst_bad');
  const cmdB3Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b3' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  const cmdB3 = (await poll([{ harnessInstanceId: 'hinst_b', nextSequence: 3 }]))!;
  expect(cmdB3).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 3 });
  expect(await report(cmdB3)).toBe(204);
  expect(await cmdB3Promise).toEqual({ disposition: 'succeeded', body: CLOSED });

  // Report drift across polls rejects the whole Sandbox (A-SBX-48).
  const drifted = await post('poll', {
    report: {
      contract: 'openkit-worker-v2',
      adapters: [{ kind: 'codex', nativeVersion: '0.180.0', features: [] }],
    },
    harnesses: [{ harnessInstanceId: 'hinst_b', nextSequence: 4 }],
  });
  expect(drifted.status).toBe(409);

  broker.unregisterHarnessInstance(sandboxBindingRef, 'hinst_b');
  const afterClose = await post('poll', { report: MULTI_REPORT, harnesses: [] });
  expect(afterClose.status).toBe(401);
});

it('serves a ready sibling immediately while another Harness is preparing an async command body, preserving numbering and cancellation', async () => {
  const MULTI_REPORT = {
    contract: 'openkit-worker-v2',
    adapters: [
      { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
      { kind: 'pi', nativeVersion: '1.11.0', features: [] },
    ],
  };
  const broker = createWorkerHarnessBroker({
    dataRoot: '/nonexistent',
    gateway: {} as GatewayModule,
    runtimeConfig: {} as RuntimeConfigManager,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  const routes = new Hono();
  broker.mountRoutes(routes as never);
  const sandboxBindingRef = 'sbind_prep_iso';
  const sandboxIntegrationBindingRef = 'sibind_prep_iso';
  const headers = {
    'content-type': 'application/json',
    'x-openkit-sandbox-binding': sandboxBindingRef,
    'x-openkit-integration-binding': sandboxIntegrationBindingRef,
  };
  const post = (route: 'poll' | 'result', body: object) =>
    routes.request(`http://local/worker-control/harness/${route}`, {
      method: 'POST',
      headers: route === 'poll' ? headers : besideResult(headers),
      body: JSON.stringify({ schemaVersion: 2, ...body }),
    });
  const poll = async (
    harnesses: Array<{ harnessInstanceId: string; nextSequence: number; busy?: boolean }>
  ) => {
    const reply = await post('poll', { report: MULTI_REPORT, harnesses });
    if (reply.status === 204) return null;
    expect(reply.status).toBe(200);
    return (await reply.json()) as Command & { readonly body: Record<string, unknown> };
  };

  broker.registerHarness({
    harnessInstanceId: 'hinst_a',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });
  broker.registerHarness({
    harnessInstanceId: 'hinst_b',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'pi',
  });

  // Queue an async-body turn.steer on Harness A whose preparation waits on a gate (before A is busy).
  const workspaceA = allocateEntityId('ws');
  const threadA = allocateEntityId('th');
  const launchA = allocateEntityId('launch');
  const turnA = allocateEntityId('tu');
  const inputItemA = allocateEntityId('it');
  const inputDigestA = 'a'.repeat(64);
  let enteredBodyA!: () => void;
  const bodyAStarted = new Promise<void>((resolve) => {
    enteredBodyA = resolve;
  });
  let releaseBodyA!: () => void;
  const bodyAGate = new Promise<void>((resolve) => {
    releaseBodyA = resolve;
  });
  const prepareBodyA = vi.fn(async () => {
    enteredBodyA();
    await bodyAGate;
    return {
      workspaceId: workspaceA,
      threadId: threadA,
      launchId: launchA,
      packageSnapshotId: `aep_${turnA}`,
      harnessHandleId: 'hnd_a',
      turnId: turnA,
      turnSequence: 1,
      leaseId: 'att_a',
      inputItemId: inputItemA,
      inputDigest: inputDigestA,
      input: 'Steer A after sibling closes',
    };
  });
  const steerAPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    prepareBodyA,
    undefined,
    {
      harnessInstanceId: 'hinst_a',
      record: async ({ fingerprint }) => fingerprint,
    }
  );
  // Queue a ready session.close on sibling Harness B.
  const closeB0Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b0' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );

  // Poll 1 MUST serve B's ready plain session.close immediately without waiting on A's decision.
  const cmdB0 = await Promise.race([
    poll([]),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Poll blocked on sibling A body preparation')), 300)
    ),
  ]);
  expect(cmdB0).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 0 });
  expect((await post('result', { ...cmdB0!, disposition: 'succeeded', body: CLOSED })).status).toBe(
    204
  );
  expect(await closeB0Promise).toEqual({ disposition: 'succeeded', body: CLOSED });

  // Poll 2 waits up to 1,000 ms for A's pending decision, then answers 204 so a sibling queued
  // during the wait is served on Poll 3 well inside its 3,000 ms close limit.
  const poll2Start = Date.now();
  const poll2 = poll([{ harnessInstanceId: 'hinst_b', nextSequence: 1 }]);
  await bodyAStarted;
  expect(prepareBodyA).toHaveBeenCalledTimes(1);
  const closeB1Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b1' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  expect(await poll2).toBeNull();
  expect(Date.now() - poll2Start).toBeLessThan(2_000);

  const cmdB1 = await Promise.race([
    poll([{ harnessInstanceId: 'hinst_b', nextSequence: 1 }]),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Follow-up poll did not serve ready sibling B')), 300)
    ),
  ]);
  expect(cmdB1).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 1 });
  expect((await post('result', { ...cmdB1!, disposition: 'succeeded', body: CLOSED })).status).toBe(
    204
  );
  expect(await closeB1Promise).toEqual({ disposition: 'succeeded', body: CLOSED });

  // Releasing A's first preparation while no poll is waiting drops it; the next poll asks A again
  // at dispatch time and delivers A's turn.steer with sequence 0.
  releaseBodyA();
  await new Promise((resolve) => setImmediate(resolve));
  const cmdA = (await poll([{ harnessInstanceId: 'hinst_b', nextSequence: 2 }]))!;
  expect(cmdA).toMatchObject({ harnessInstanceId: 'hinst_a', sequence: 0 });
  expect(prepareBodyA.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(
    (
      await post('result', {
        ...cmdA,
        disposition: 'succeeded',
        body: {
          state: 'accepted',
          turnId: turnA,
          inputItemId: inputItemA,
          inputDigest: inputDigestA,
        },
      })
    ).status
  ).toBe(204);
  expect(await steerAPromise).toMatchObject({ disposition: 'succeeded' });

  // A 400 ms async decision that resolves after the poll starts goes out within the single 1,000 ms poll wait.
  const turnA400 = allocateEntityId('tu');
  const itemA400 = allocateEntityId('it');
  const steer400Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return {
        workspaceId: workspaceA,
        threadId: threadA,
        launchId: launchA,
        packageSnapshotId: `aep_${turnA400}`,
        harnessHandleId: 'hnd_a',
        turnId: turnA400,
        turnSequence: 2,
        leaseId: 'att_a',
        inputItemId: itemA400,
        inputDigest: inputDigestA,
        input: 'Steer taking 400ms',
      };
    },
    undefined,
    {
      harnessInstanceId: 'hinst_a',
      record: async ({ fingerprint }) => fingerprint,
    }
  );
  const cmdA400 = (await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 1 },
    { harnessInstanceId: 'hinst_b', nextSequence: 2 },
  ]))!;
  expect(cmdA400).toMatchObject({ harnessInstanceId: 'hinst_a', sequence: 1 });
  expect(
    (
      await post('result', {
        ...cmdA400,
        disposition: 'succeeded',
        body: {
          state: 'accepted',
          turnId: turnA400,
          inputItemId: itemA400,
          inputDigest: inputDigestA,
        },
      })
    ).status
  ).toBe(204);
  expect(await steer400Promise).toMatchObject({ disposition: 'succeeded' });

  // Cancelling an async-body command while it prepares rejects cleanly with HarnessCommandUnsentError
  // and returns 204 immediately.
  const cancelA = new AbortController();
  const neverResolves = new Promise<never>(() => {});
  let enteredCancelA!: () => void;
  const cancelAStarted = new Promise<void>((resolve) => {
    enteredCancelA = resolve;
  });
  const cancelledA = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    () => {
      enteredCancelA();
      return neverResolves;
    },
    undefined,
    {
      harnessInstanceId: 'hinst_a',
      whileQueued: cancelA.signal,
      record: async ({ fingerprint }) => fingerprint,
    }
  );
  const poll3 = poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 2 },
    { harnessInstanceId: 'hinst_b', nextSequence: 2 },
  ]);
  await cancelAStarted;
  cancelA.abort();
  await expect(cancelledA).rejects.toBeInstanceOf(HarnessCommandUnsentError);
  expect(await poll3).toBeNull();

  broker.unregisterHarness(sandboxBindingRef);
});

it('bounds dynamic decision wait so a sibling going busy to ready gets its close inside its deadline in every order', async () => {
  const broker = createWorkerHarnessBroker({
    dataRoot: '/nonexistent',
    gateway: {} as GatewayModule,
    runtimeConfig: {} as RuntimeConfigManager,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  const routes = new Hono();
  broker.mountRoutes(routes as never);
  const sandboxBindingRef = 'sbind_stale_busy';
  const sandboxIntegrationBindingRef = 'sibind_stale_busy';
  const headers = {
    'content-type': 'application/json',
    'x-openkit-sandbox-binding': sandboxBindingRef,
    'x-openkit-integration-binding': sandboxIntegrationBindingRef,
  };
  const post = (route: 'poll' | 'result', body: object) =>
    routes.request(`http://local/worker-control/harness/${route}`, {
      method: 'POST',
      headers: route === 'poll' ? headers : besideResult(headers),
      body: JSON.stringify({ schemaVersion: 2, ...body }),
    });
  const poll = async (
    harnesses: readonly {
      readonly harnessInstanceId: string;
      readonly nextSequence: number;
      readonly busy?: boolean;
    }[]
  ): Promise<Command | null> => {
    const response = await post('poll', {
      report: {
        contract: 'openkit-worker-v2',
        adapters: [
          { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
          { kind: 'pi', nativeVersion: '1.11.0', features: [] },
        ],
      },
      harnesses,
    });
    expect([200, 204]).toContain(response.status);
    return response.status === 200 ? ((await response.json()) as Command) : null;
  };

  broker.registerHarness({
    harnessInstanceId: 'hinst_a',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });
  broker.registerHarness({
    harnessInstanceId: 'hinst_b',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'pi',
  });

  // Start a command on B so B is genuinely busy at sequence 0.
  const bCmd0Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b0' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  const bCmd0 = (await poll([]))!;
  expect(bCmd0).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 0 });

  // Queue a slow async-body turn.steer on A.
  const neverResolves = new Promise<never>(() => {});
  let enteredPrepareA!: () => void;
  const prepareAStarted = new Promise<void>((resolve) => {
    enteredPrepareA = resolve;
  });
  const prepareA = vi.fn(() => {
    enteredPrepareA();
    return neverResolves;
  });
  const cancelA = new AbortController();
  const steerAPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    prepareA,
    undefined,
    {
      harnessInstanceId: 'hinst_a',
      whileQueued: cancelA.signal,
      record: async ({ fingerprint }) => fingerprint,
    }
  );

  // Case 1: Poll starts with B advertised busy; during the bounded 1,000 ms wait, B finishes its
  // command (204) and Core queues B's close. Poll 1 returns 204 within the bound and Poll 2 serves
  // B's close immediately, well inside B's 3,000 ms close limit.
  const t1 = Date.now();
  const pollWhileBBusy = poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0, busy: false },
    { harnessInstanceId: 'hinst_b', nextSequence: 0, busy: true },
  ]);
  await prepareAStarted;
  expect((await post('result', { ...bCmd0, disposition: 'succeeded', body: CLOSED })).status).toBe(
    204
  );
  expect(await bCmd0Promise).toEqual({ disposition: 'succeeded', body: CLOSED });
  const bCmd1Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b1' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  expect(await pollWhileBBusy).toBeNull();
  const bCmd1 = await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0, busy: false },
    { harnessInstanceId: 'hinst_b', nextSequence: 1, busy: false },
  ]);
  expect(Date.now() - t1).toBeLessThan(2_500);
  expect(bCmd1).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 1 });

  // Case 2: B's result and next close arrive BEFORE a poll that still advertises B busy.
  // The bounded 1,000 ms poll returns 204 (sharing A's single running question without calling
  // prepareA twice!) and the fresh poll serves B's sequence 2 close well inside 3,000 ms.
  expect((await post('result', { ...bCmd1!, disposition: 'succeeded', body: CLOSED })).status).toBe(
    204
  );
  expect(await bCmd1Promise).toEqual({ disposition: 'succeeded', body: CLOSED });
  const bCmd2Promise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'session.close',
    { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_b2' },
    undefined,
    { harnessInstanceId: 'hinst_b' }
  );
  const t2 = Date.now();
  expect(
    await poll([
      { harnessInstanceId: 'hinst_a', nextSequence: 0, busy: false },
      { harnessInstanceId: 'hinst_b', nextSequence: 1, busy: true },
    ])
  ).toBeNull();
  expect(prepareA).toHaveBeenCalledTimes(1);
  const bCmd2 = await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0, busy: false },
    { harnessInstanceId: 'hinst_b', nextSequence: 2, busy: false },
  ]);
  expect(Date.now() - t2).toBeLessThan(2_500);
  expect(bCmd2).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 2 });
  expect((await post('result', { ...bCmd2!, disposition: 'succeeded', body: CLOSED })).status).toBe(
    204
  );
  expect(await bCmd2Promise).toEqual({ disposition: 'succeeded', body: CLOSED });

  cancelA.abort();
  await expect(steerAPromise).rejects.toBeInstanceOf(HarnessCommandUnsentError);
  broker.unregisterHarness(sandboxBindingRef);
});

it('asks concurrent async Harnesses together, drops late positive answers, ends refusals immediately without a poll, and rechecks before redelivery', async () => {
  const broker = createWorkerHarnessBroker({
    dataRoot: '/nonexistent',
    gateway: {} as GatewayModule,
    runtimeConfig: {} as RuntimeConfigManager,
    readWorkerAdmission: async () => null,
    onRawOutputStop: async () => {},
  });
  const routes = new Hono();
  broker.mountRoutes(routes as never);
  const sandboxBindingRef = 'sbind_dyn_decisions';
  const sandboxIntegrationBindingRef = 'sibind_dyn_decisions';
  const headers = {
    'content-type': 'application/json',
    'x-openkit-sandbox-binding': sandboxBindingRef,
    'x-openkit-integration-binding': sandboxIntegrationBindingRef,
  };
  const post = (route: 'poll' | 'result', body: object) =>
    routes.request(`http://local/worker-control/harness/${route}`, {
      method: 'POST',
      headers: route === 'poll' ? headers : besideResult(headers),
      body: JSON.stringify({ schemaVersion: 2, ...body }),
    });
  const poll = async (
    harnesses: readonly {
      readonly harnessInstanceId: string;
      readonly nextSequence: number;
      readonly busy?: boolean;
    }[]
  ): Promise<Command | null> => {
    const response = await post('poll', {
      report: {
        contract: 'openkit-worker-v2',
        adapters: [
          { kind: 'codex', nativeVersion: '0.180.0', features: ['turn.steer'] },
          { kind: 'pi', nativeVersion: '1.11.0', features: [] },
        ],
      },
      harnesses,
    });
    expect([200, 204]).toContain(response.status);
    return response.status === 200 ? ((await response.json()) as Command) : null;
  };
  const steerBody = (handle: string, input: string) => {
    const turnId = allocateEntityId('tu');
    return {
      workspaceId: allocateEntityId('ws'),
      threadId: allocateEntityId('th'),
      launchId: allocateEntityId('launch'),
      packageSnapshotId: `aep_${turnId}`,
      harnessHandleId: handle,
      turnId,
      turnSequence: 1,
      leaseId: `att_${handle}`,
      inputItemId: allocateEntityId('it'),
      inputDigest: 'b'.repeat(64),
      input,
    };
  };

  broker.registerHarness({
    harnessInstanceId: 'hinst_a',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'codex',
  });
  broker.registerHarness({
    harnessInstanceId: 'hinst_b',
    sandboxBindingRef,
    sandboxIntegrationBindingRef,
    requiredAdapterKind: 'pi',
  });

  // Case 1: Both A and B need an async decision on the SAME poll; both are asked together and B
  // is served as soon as B resolves first, without waiting for A.
  let enteredA1!: () => void;
  const a1Started = new Promise<void>((resolve) => {
    enteredA1 = resolve;
  });
  let releaseA1!: () => void;
  const gateA1 = new Promise<void>((resolve) => {
    releaseA1 = resolve;
  });
  let enteredB1!: () => void;
  const b1Started = new Promise<void>((resolve) => {
    enteredB1 = resolve;
  });
  let releaseB1!: () => void;
  const gateB1 = new Promise<void>((resolve) => {
    releaseB1 = resolve;
  });
  let allowA = true;
  const bodyA = steerBody('hnd_a', 'Steer A');
  const bodyB = steerBody('hnd_b', 'Steer B');
  const prepareA = vi.fn(async () => {
    if (prepareA.mock.calls.length === 1) {
      enteredA1();
      await gateA1;
    }
    if (!allowA) throw new Error('Steer decision refused after poll');
    return bodyA;
  });
  const prepareB = vi.fn(async () => {
    enteredB1();
    await gateB1;
    return bodyB;
  });

  const steerAPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    prepareA,
    undefined,
    { harnessInstanceId: 'hinst_a', record: async ({ fingerprint }) => fingerprint }
  );
  const steerBPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    prepareB,
    undefined,
    { harnessInstanceId: 'hinst_b', record: async ({ fingerprint }) => fingerprint }
  );

  const poll1 = poll([]);
  await Promise.all([a1Started, b1Started]);
  expect(prepareA).toHaveBeenCalledTimes(1);
  expect(prepareB).toHaveBeenCalledTimes(1);

  releaseB1();
  const cmdB = await Promise.race([
    poll1,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Poll waited for A instead of serving ready B')), 300)
    ),
  ]);
  expect(cmdB).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 0 });
  expect(
    (
      await post('result', {
        ...cmdB!,
        disposition: 'succeeded',
        body: {
          state: 'accepted',
          turnId: bodyB.turnId,
          inputItemId: bodyB.inputItemId,
          inputDigest: bodyB.inputDigest,
        },
      })
    ).status
  ).toBe(204);
  expect(await steerBPromise).toMatchObject({ disposition: 'succeeded' });

  // Case 2: A's first decision resolves positive while NO poll waits -> dropped; decision flips to
  // refused before Poll 2 -> Poll 2 asks again and refuses A instead of sending the dropped body.
  releaseA1();
  await new Promise((resolve) => setImmediate(resolve));
  allowA = false;
  const poll2 = await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0 },
    { harnessInstanceId: 'hinst_b', nextSequence: 1 },
  ]);
  expect(poll2).toBeNull();
  expect(prepareA).toHaveBeenCalledTimes(2);
  await expect(steerAPromise).rejects.toBeInstanceOf(HarnessCommandUnsentError);

  // Case 3: A refusal from a running question ends the command IMMEDIATELY even when NO poll waits.
  let rejectNoPoll!: (error: Error) => void;
  const noPollGate = new Promise<never>((_resolve, reject) => {
    rejectNoPoll = reject;
  });
  const bodyB2 = steerBody('hnd_b2', 'Immediate sibling B2');
  const noPollRefused = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    () => noPollGate,
    undefined,
    { harnessInstanceId: 'hinst_a', record: async ({ fingerprint }) => fingerprint }
  );
  const immediateB2 = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    async () => bodyB2,
    undefined,
    { harnessInstanceId: 'hinst_b', record: async ({ fingerprint }) => fingerprint }
  );
  const cmdB2 = (await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0 },
    { harnessInstanceId: 'hinst_b', nextSequence: 1 },
  ]))!;
  expect(cmdB2).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 1 });
  expect(
    (
      await post('result', {
        ...cmdB2,
        disposition: 'succeeded',
        body: {
          state: 'accepted',
          turnId: bodyB2.turnId,
          inputItemId: bodyB2.inputItemId,
          inputDigest: bodyB2.inputDigest,
        },
      })
    ).status
  ).toBe(204);
  expect(await immediateB2).toMatchObject({ disposition: 'succeeded' });
  // No poll is running; rejecting A's open decision ends the command at once without another poll.
  rejectNoPoll(new Error('Refused with no waiting poll'));
  await expect(noPollRefused).rejects.toBeInstanceOf(HarnessCommandUnsentError);

  // Case 4: Lost-command redelivery shares a running question across polls and rechecks when a
  // prior positive answer settled while no poll waited.
  let allowLost = true;
  let releaseLost!: () => void;
  const gateLost = new Promise<void>((resolve) => {
    releaseLost = resolve;
  });
  const bodyA2 = steerBody('hnd_a2', 'Lost steer A');
  const prepareLost = vi.fn(async () => {
    if (prepareLost.mock.calls.length === 2) await gateLost;
    if (!allowLost) throw new Error('Lost redelivery refused');
    return bodyA2;
  });
  const lostSteerPromise = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    prepareLost,
    undefined,
    { harnessInstanceId: 'hinst_a', record: async ({ fingerprint }) => fingerprint }
  );
  const firstDelivery = (await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0 },
    { harnessInstanceId: 'hinst_b', nextSequence: 2 },
  ]))!;
  expect(firstDelivery).toMatchObject({ harnessInstanceId: 'hinst_a', sequence: 0 });
  expect(prepareLost).toHaveBeenCalledTimes(1);

  // Poll 3 starts the lost redelivery question (call #2) alongside B's dynamic decision, serving B.
  const bodyB3 = steerBody('hnd_b3', 'Sibling B3 during lost check');
  const siblingB3 = broker.sendHarnessCommand(
    sandboxBindingRef,
    'turn.steer',
    async () => bodyB3,
    undefined,
    { harnessInstanceId: 'hinst_b', record: async ({ fingerprint }) => fingerprint }
  );
  const cmdB3 = (await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0 },
    { harnessInstanceId: 'hinst_b', nextSequence: 2 },
  ]))!;
  expect(cmdB3).toMatchObject({ harnessInstanceId: 'hinst_b', sequence: 2 });
  expect(prepareLost).toHaveBeenCalledTimes(2);
  expect(
    (
      await post('result', {
        ...cmdB3,
        disposition: 'succeeded',
        body: {
          state: 'accepted',
          turnId: bodyB3.turnId,
          inputItemId: bodyB3.inputItemId,
          inputDigest: bodyB3.inputDigest,
        },
      })
    ).status
  ).toBe(204);
  expect(await siblingB3).toMatchObject({ disposition: 'succeeded' });

  // While call #2 is STILL open, Poll 4 shares the same running question (never asks twice at once).
  expect(
    await poll([
      { harnessInstanceId: 'hinst_a', nextSequence: 0 },
      { harnessInstanceId: 'hinst_b', nextSequence: 3 },
    ])
  ).toBeNull();
  expect(prepareLost).toHaveBeenCalledTimes(2);

  // Call #2 resolves positive while no poll waits -> dropped; decision flips to refused -> Poll 5
  // asks again (call #3) and refuses redelivery instead of re-sending the stale cached decision.
  releaseLost();
  await new Promise((resolve) => setImmediate(resolve));
  allowLost = false;
  const poll5 = await poll([
    { harnessInstanceId: 'hinst_a', nextSequence: 0 },
    { harnessInstanceId: 'hinst_b', nextSequence: 3 },
  ]);
  expect(poll5).toBeNull();
  expect(prepareLost).toHaveBeenCalledTimes(3);
  await expect(lostSteerPromise).rejects.toThrow(/may not be sent again/);

  broker.unregisterHarness(sandboxBindingRef);
});
