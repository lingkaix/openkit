import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { expect, onTestFinished, vi } from 'vitest';
import {
  controlWorkerReply,
  controlWorkerRequest,
} from '../test-support/control-native-transport.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import type { ControlCoreJournalInput } from './core-journal-codecs.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import type { HostTenureBinding } from './core-write-tenure.js';
import {
  type CoreWriteDecisionTransitionEvent,
  isFrozenPayloadRetained,
  observeCoreWriteDecisionTransitions,
} from './core-write-test-points.js';
import {
  CoreWriteTestSeamNotBoundError,
  type CoreWriteTestSeams,
  getCoreWriteTestSeams,
} from './core-write-test-seams.js';
import { type AbsoluteMonotonicDeadline, deadlineFromTimeoutMs } from './core-write-time.js';
import {
  type host,
  physicalEpoch,
  receiptStoreId,
  targetId,
} from './core-write-witness-host.fixture.js';

/**
 * Read-only OPEN, close, and worker-exit frames.
 * A binding-time opening is not a generation observed after replacement.
 */
export function observeAcknowledgedNativeFrames() {
  const post = vi.spyOn(Worker.prototype, 'postMessage');
  const emit = vi.spyOn(Worker.prototype, 'emit');
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    post.mockRestore();
    emit.mockRestore();
  };
  onTestFinished(stop);
  function snapshot() {
    const requests = post.mock.calls.flatMap((args, index) => {
      const request = controlWorkerRequest(args[0]);
      const worker = post.mock.contexts[index];
      return request && worker instanceof Worker ? [{ order: index, request, worker }] : [];
    });
    const replies: {
      reply: NonNullable<ReturnType<typeof controlWorkerReply>>;
      worker: Worker;
    }[] = [];
    const exited = new Set<Worker>();
    emit.mock.calls.forEach((args, index) => {
      const worker = emit.mock.contexts[index];
      if (!(worker instanceof Worker)) return;
      if (args[0] === 'exit') exited.add(worker);
      if (args[0] !== 'message') return;
      const reply = controlWorkerReply(args[1]);
      if (reply) replies.push({ reply, worker });
    });
    return { requests, replies, exited };
  }
  function acknowledged(database: string, operation: 'open' | 'close') {
    const { requests, replies } = snapshot();
    return requests.flatMap((row) => {
      const request = row.request;
      if (!('database' in request) || request.database !== database) return [];
      if (operation === 'open' && request.operation !== 'open') return [];
      if (operation === 'close' && request.operation !== 'close') return [];
      const ack = replies.find(
        (reply) =>
          reply.worker === row.worker &&
          reply.reply.id === request.id &&
          reply.reply.status === 'ok' &&
          reply.reply.operation === operation
      );
      if (!ack) return [];
      return [
        {
          order: row.order,
          id: request.id,
          openingGeneration: request.operation === 'open' ? request.openingGeneration : undefined,
          worker: row.worker,
        },
      ];
    });
  }
  function liveGeneration(database: string, bound: number): number | undefined {
    const opens = acknowledged(database, 'open');
    const closes = acknowledged(database, 'close');
    const { exited } = snapshot();
    const lastOpen = opens.at(-1);
    const lastClose = closes.at(-1);
    if (lastClose && (!lastOpen || lastClose.order > lastOpen.order)) return undefined;
    if (lastOpen ? exited.has(lastOpen.worker) : exited.size > 0) return undefined;
    if (typeof lastOpen?.openingGeneration === 'number') return lastOpen.openingGeneration;
    return bound;
  }
  return {
    stop,
    acknowledgedOpens(database: string) {
      return acknowledged(database, 'open');
    },
    liveGeneration,
  };
}

/** A missing C0 cutpoint is a failed entry contract, never evidence about the guarded SQL. */
export function arm<T>(install: (seams: CoreWriteTestSeams) => T): T {
  try {
    return install(getCoreWriteTestSeams());
  } catch (error) {
    if (error instanceof CoreWriteTestSeamNotBoundError)
      expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
    throw error;
  }
}

export function observe<T>(work: Promise<T>) {
  return work.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

export async function within<T>(work: Promise<T>, ms = 3000): Promise<T> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { signal: controller.signal }).then(() => {
        throw new Error(`No result in ${ms} ms`);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

// C1's optional third argument at the existing production entry. No alternate implementation.
interface JournalOptions {
  signal?: AbortSignal | undefined;
  deadline: AbsoluteMonotonicDeadline;
  expectedTenure: HostTenureBinding;
  originalKey: CoreWriteOriginalKey;
}

type WitnessHost = Awaited<ReturnType<typeof host>>;

export function journal(
  f: Pick<WitnessHost, 'core' | 'deploymentId' | 'object'> & {
    readonly tenure?: HostTenureBinding;
  },
  connectionId?: string
) {
  const client = getControlStoreWorkerClient();
  const coreJournal: (
    database: string,
    input: ControlCoreJournalInput,
    options: JournalOptions
  ) => ReturnType<typeof client.coreJournal> = client.coreJournal.bind(client);
  const database = `core:${f.core.sqlite.name}`;
  const registered = f.tenure;
  const expectedTenure: HostTenureBinding = {
    deploymentId: registered?.deploymentId ?? f.deploymentId,
    targetId: registered?.targetId ?? targetId,
    identityId: registered?.identityId ?? targetId,
    physicalEpoch: registered?.physicalEpoch ?? physicalEpoch,
    receiptStoreId: registered?.receiptStoreId ?? receiptStoreId,
    connectionGeneration: registered?.connectionGeneration ?? 1,
    connectionId: connectionId ?? registered?.connectionId ?? 'witness-session-1',
  };
  const key = (id: string): CoreWriteOriginalKey => ({
    kind: 'host-desired-object',
    scope: targetId,
    key: id,
  });
  const target = (id: string) => ({
    databaseKey: database,
    originalKey: key(id),
    operation: 'core-journal',
  });
  function admission(id: string, signal?: AbortSignal, budget = 5000, digestDigit = 'a') {
    const input = {
      kind: 'host-desired-objects',
      mutation: {
        kind: 'upsert',
        targetId,
        object: {
          id,
          kind: 'image',
          want: 'run',
          spec: {
            operation: 'acquire',
            imageReference: `registry.invalid/image@sha256:${digestDigit.repeat(64)}`,
          },
        },
      },
    } satisfies ControlCoreJournalInput;
    const options = {
      signal,
      deadline: { ...deadlineFromTimeoutMs(budget) },
      originalKey: { ...key(id) },
      expectedTenure: { ...expectedTenure },
    };
    return { input, options, send: () => observe(coreJournal(database, input, options)) };
  }
  function submit(id: string, signal?: AbortSignal, budget = 5000, digestDigit = 'a') {
    return admission(id, signal, budget, digestDigit).send();
  }
  function lock() {
    const connection = new Database(f.core.sqlite.name, { fileMustExist: true, timeout: 1000 });
    connection.exec('BEGIN IMMEDIATE');
    return () => {
      connection.close();
    };
  }
  function observePosts() {
    const post = vi.spyOn(Worker.prototype, 'postMessage');
    onTestFinished(() => {
      post.mockRestore();
    });
    return {
      journalPosted: () =>
        post.mock.calls.some(([message]) => message.operation === 'core-journal'),
      posted(id: string) {
        const messages = post.mock.calls
          .map(([message]) => message)
          .filter(isCoreWriteWireCommandEnvelope);
        return messages.filter(
          (message) => message.originalKey.key === id && message.originalKey.scope === targetId
        );
      },
      writer(id: string) {
        const index = post.mock.calls.findIndex(
          ([message]) =>
            isCoreWriteWireCommandEnvelope(message) &&
            message.originalKey.scope === targetId &&
            message.originalKey.key === id
        );
        const writer = post.mock.contexts[index];
        if (!(writer instanceof Worker)) throw new Error('No worker received the original command');
        return writer;
      },
      readback(id: string, inputDigest?: string) {
        const message = this.posted(id)[0];
        expect(message, 'Readback needs the digest of the original posted command').toBeDefined();
        return getCoreWriteTestSeams().readbackByOriginalKey({
          databaseKey: database,
          originalKey: key(id),
          inputDigest: inputDigest ?? message!.inputDigest,
        });
      },
    };
  }
  const pause = () => client.pauseForDataRootBackup(database);
  return { pause, database, target, admission, submit, lock, observePosts, object: f.object };
}

// A false value after GC is evidence only if the same key was live before settlement.
export async function whilePayloadIsLive<T>(
  f: ReturnType<typeof journal>,
  key: string,
  write: () => Promise<T>
) {
  const target = f.target(key);
  const pause = arm((s) => s.pauseWorkerAt('before-dequeue', target));
  const pending = observe(write());
  try {
    await within(pause.reached);
    expect(isFrozenPayloadRetained(target.originalKey)).toBe(true);
  } finally {
    pause.release();
    pause.disarm();
  }
  const result = await within(pending);
  if (!result.ok) throw result.error;
  return result.value;
}

/** Observe a single owner-issued attempt. The worker may finish after the caller returns. */
export function watchDecision(databaseKey: string, operation: string) {
  const events: CoreWriteDecisionTransitionEvent[] = [];
  onTestFinished(
    observeCoreWriteDecisionTransitions((e) => {
      if (e.databaseKey === databaseKey && e.operation === operation) events.push(e);
    })
  );
  return async (attemptId: number) => {
    const states = () => events.filter((e) => e.attemptId === attemptId).map((e) => e.state);
    await vi.waitFor(() => expect(states().at(-1)).toMatch(/^(NOT_COMMITTED|COMMITTED)$/), {
      timeout: 5000,
    });
    expect.soft(states()).toEqual(['OPEN', 'REVOKED', 'NOT_COMMITTED']);
  };
}

// Hold a real earlier Core operation at the CAS. Open and close are lifecycle
// requests and do not pass through the ordinary before-dequeue pause.
export async function abortPending(
  f: ReturnType<typeof journal>,
  databaseKey: string,
  operation: string,
  submit: (signal: AbortSignal) => Promise<unknown>
) {
  const id = `hold-${operation}`;
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(id)));
  const hold = f.submit(id, undefined, 12000);
  const controller = new AbortController();
  try {
    await within(pause.reached);
    const verify = watchDecision(databaseKey, operation);
    const opened = Promise.withResolvers<number>();
    const stop = observeCoreWriteDecisionTransitions((e) => {
      if (e.databaseKey === databaseKey && e.operation === operation && e.state === 'OPEN')
        opened.resolve(e.attemptId);
    });
    const pending = observe(submit(controller.signal));
    try {
      const attempt = await within(opened.promise);
      controller.abort();
      pause.release();
      expect((await within(pending)).ok).toBe(false);
      await verify(attempt);
    } finally {
      stop();
      controller.abort();
      pause.release();
      await within(pending);
    }
  } finally {
    pause.release();
    pause.disarm();
    await within(hold);
  }
}
