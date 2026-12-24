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
  adapters: [{ kind: 'codex', nativeVersion: '0.169.0', features: ['turn.steer'] }],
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
    sandboxBindingRef,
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
        record && { record }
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
      { operationId, sequence }: Command,
      body: object = CLOSED,
      disposition: 'succeeded' | 'refused' = 'succeeded'
    ) {
      const result = { harnessInstanceId, operationId, sequence, disposition, body };
      return (await post('result', result)).status;
    },
  };
}

it('confirms a result only after its owner stored exactly this result', async () => {
  const { broker, sandboxBindingRef, close, poll, report } = openHarness();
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
  const isBusy = () => broker.isWorkingOn(sandboxBindingRef, 'session.close');
  expect(await report(lateCommand)).toBe(503);
  expect(isBusy()).toBe(true);
  expect(await report(lateCommand)).toBe(204);
  expect(isBusy()).toBe(false);
  expect(storeLate).toHaveBeenCalledTimes(2);

  // The owner knows another end, so the Harness is not confirmed and gets nothing else.
  const contradicted = close('hnd_3', { record: async () => null });
  contradicted.catch(() => {});
  expect(await report((await poll(2))!)).toBe(409);
  await expect(contradicted).rejects.toThrow('refused');
  close('hnd_4', { record }).catch(() => {});
  expect(await poll(3)).toBeNull();
  broker.unregisterHarness(sandboxBindingRef);
});

it('sends no instruction when nobody records what becomes of it', async () => {
  const { broker, sandboxBindingRef } = openHarness();
  const body = vi.fn();
  await expect(
    broker.sendHarnessCommand(sandboxBindingRef, 'turn.steer', body)
  ).rejects.toBeInstanceOf(HarnessCommandUnsentError);
  expect(body).not.toHaveBeenCalled();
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

it('refuses a result and a command that do not fit the contract, and loses no command over it', async () => {
  const { broker, sandboxBindingRef, close, poll, report } = openHarness();
  const invalid = { launchId: allocateEntityId('launch'), harnessHandleId: 'hnd_1' };
  await expect(
    broker.sendHarnessCommand(sandboxBindingRef, 'session.open', invalid as never)
  ).rejects.toThrow();

  const sent = close('hnd_1');
  const command = (await poll())!;
  expect(command.sequence).toBe(0);
  expect(await report(command, { state: 'not a state' })).toBe(400);
  expect(await report(command)).toBe(204);
  expect(await sent).toEqual({ disposition: 'succeeded', body: CLOSED });
});
