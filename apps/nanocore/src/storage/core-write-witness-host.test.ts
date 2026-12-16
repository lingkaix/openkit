import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  readAdmittedNanoHostNamed,
  readTestEvidence,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { host, inventory, targetId } from './core-write-witness-host.fixture.js';
import { observe } from './core-write-witness-journal.fixture.js';
import { channel, transport } from './core-write-witness-transport.fixture.js';
import { readNanoHostObjectBlob } from './nanohost-desired-objects-native.js';

// Intercept delivery on Main, not execution on the writer. A worker-side pause after COMMIT
// would also prevent the co-located Core handler from checking tenure (D1-W5).
type RuntimeTargetAck = 'runtime-target' | 'runtime-target-close';
const delivery = vi.hoisted(() => ({
  hold: undefined as
    | undefined
    | { operation: string; resultKind: RuntimeTargetAck; reached(): void; deliver?: () => void },
}));
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const held = delivery.hold;
        const reply = args[0];
        const payload =
          reply && typeof reply === 'object' && 'reply' in reply ? reply.reply : reply;
        if (
          event === 'message' &&
          held &&
          !held.deliver &&
          typeof payload === 'object' &&
          payload !== null &&
          'operation' in payload &&
          payload.operation === held.operation &&
          (held.operation === 'core-journal' ||
            ('result' in payload &&
              (payload.result as { kind?: string })?.kind === held.resultKind))
        ) {
          held.deliver = () => super.emit(event, ...args);
          held.reached();
          return true;
        }
        return super.emit(event, ...args);
      }
    },
  };
});

async function duringNativeAck<T>(
  start: () => Promise<T>,
  check: () => Promise<void>,
  operation = 'nanohost-owner',
  resultKind: RuntimeTargetAck = 'runtime-target'
) {
  const gate = Promise.withResolvers<void>();
  const hold: NonNullable<typeof delivery.hold> = { operation, resultKind, reached: gate.resolve };
  delivery.hold = hold;
  const outcome = observe(start());
  try {
    expect(
      await Promise.race([
        gate.promise.then(() => 'committed'),
        outcome,
        delay(3000, 'no Native ACK'),
      ])
    ).toBe('committed');
    await check();
  } finally {
    delivery.hold = undefined;
    hold.deliver?.();
    await outcome;
  }
  return outcome;
}

function build(body: Buffer) {
  const dockerfileDigest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  // Same prepared-image fields the product writes: operation, artifact id, version 1, content digest, input digest.
  return {
    targetId,
    objectId: '7'.repeat(64),
    operation: 'image.build' as const,
    dockerfileBody: body,
    spec: {
      operation: 'build' as const,
      contextRef: 'empty',
      contextDigest: `sha256:${'a'.repeat(64)}`,
      dockerfileDigest,
      dockerfileByteLength: body.byteLength,
      arguments: { MODE: 'original' },
      argumentsDigest: `sha256:${'b'.repeat(64)}`,
      egress: [] as { host: string; port: number }[],
      layerLimit: 8,
      outputLimitBytes: 1024 * 1024,
      timeLimitSeconds: 120,
    },
    settlementMeta: {
      operation: 'image.build' as const,
      authoredArtifactId: 'ar_00000000-0000-7ce7-b2d8-9d02176fb5b5',
      authoredArtifactVersion: 1 as const,
      authoredContentDigest: `sha256:${'c'.repeat(64)}`,
      inputDigest: `sha256:${'d'.repeat(64)}`,
    },
  };
}

it('X1 W1 allocate retains the caller occurrence across a held desired-object ACK', async () => {
  const f = await host();
  const prepared = await readAdmittedNanoHostNamed(
    f.core,
    'nanohost.prepare-runtime-target-transition',
    {
      input: {
        kind: 'allocate',
        targetId,
        identityId: targetId,
        deploymentId: f.deploymentId,
        observedAt: new Date().toISOString(),
      },
      occurrenceKey: randomUUID(),
    }
  );
  const request = structuredClone(prepared);
  const original = structuredClone(request);
  let allocation: ReturnType<typeof f.storage.owner.transitionRuntimeTarget> | undefined;
  const ack = await duringNativeAck(
    () => f.exchange.admitImageObject(build(Buffer.from('FROM scratch\\n'))),
    async () => {
      allocation = f.storage.owner.transitionRuntimeTarget(f.storage.kernel, request);
      request.occurrenceId = randomUUID();
    },
    'core-journal'
  );
  expect(ack).toMatchObject({ ok: true });
  expect
    .soft(await allocation)
    .toMatchObject({ state: 'ready', value: { connectionGeneration: 2 } });
  expect(
    await readAdmittedNanoHostNamed(f.core, 'nanohost.inspect-runtime-target-transition', {
      original,
    })
  ).toMatchObject({
    state: 'ready',
    value: { state: 'committed', result: { connectionGeneration: 2 } },
  });
  expect(
    (
      await readAdmittedNanoHostNamed(f.core, 'nanohost.inspect-runtime-target-transition', {
        original: request,
      })
    ).state
  ).not.toBe('ready');
});

it('X1 W1 keeps the entry key, nested spec, digest, byte slice and public result across image admission', async () => {
  const f = await host();
  const bytes = Buffer.from('!FROM scratch\n!');
  const request = build(bytes.subarray(1, -1));
  const original = build(Buffer.from('FROM scratch\n'));
  const admission = f.exchange.admitImageObject(request);
  request.targetId = 'other';
  request.objectId = '8'.repeat(64);
  request.spec.arguments.MODE = 'changed';
  request.spec.egress.push({ host: 'changed.invalid', port: 443 });
  bytes.fill(0);
  expect.soft(await admission).toMatchObject({ targetId, objectId: original.objectId });
  expect(f.object(request.objectId)).toBeNull();
  expect
    .soft(f.object(original.objectId))
    .toMatchObject({ spec: original.spec, specDigest: sha256CanonicalJson(original.spec) });
  expect(readNanoHostObjectBlob(f.core.sqlite, original.spec.dockerfileDigest)?.body).toEqual(
    original.dockerfileBody
  );
});

it('X1 D1-W1 an oversized array is refused before traversing caller elements or writing the blob', async () => {
  const f = await host();
  const request = build(Buffer.from('FROM scratch\n'));
  // One more than the Core entry maxArrayLength, not the much larger aggregate byte limit.
  request.spec.egress = Array.from({ length: 4097 }, () => ({
    host: 'oversize.invalid',
    port: 443,
  }));
  const get = vi.fn(() => ({ host: 'first.invalid', port: 443 }));
  Object.defineProperty(request.spec.egress, 0, { get, enumerable: true });
  const result = await observe(f.exchange.admitImageObject(request));
  expect.soft(get).not.toHaveBeenCalled();
  expect.soft(result.ok).toBe(false);
  expect.soft(f.object(request.objectId)).toBeNull();
  expect(readNanoHostObjectBlob(f.core.sqlite, request.spec.dockerfileDigest)).toBeNull();
});

it('X1 D1-W1 rejects a shared mutable byte view before storing an image or its blob', async () => {
  const f = await host();
  const body = Buffer.from(new SharedArrayBuffer(13));
  body.write('FROM scratch\n');
  const request = build(body);
  const outcome = await observe(f.exchange.admitImageObject(request));
  expect.soft(outcome).toMatchObject({ ok: false });
  expect.soft(f.object(request.objectId)).toBeNull();
  expect(readNanoHostObjectBlob(f.core.sqlite, request.spec.dockerfileDigest)).toBeNull();
});

it('X4 D1-W5 rejects the old first empty Sync while Ready 2 ACK is held without creating a cursor', async () => {
  const f = await host();
  expect(await f.allocate()).toMatchObject({ state: 'ready' });
  const rows = () => f.core.sqlite.prepare('SELECT * FROM host_desired_revisions').all();
  expect(rows()).toEqual([]);
  const ack = await duringNativeAck(
    () => f.ready(2),
    async () => {
      expect(f.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
      const sync = observe(f.exchange.exchange(f.connection, inventory()));
      expect
        .soft(await Promise.race([sync, delay(2000, 'blocked behind Ready ACK')]))
        .toMatchObject({ ok: false, error: { status: 409 } });
      expect.soft(rows()).toEqual([]);
      expect.soft(f.renew).not.toHaveBeenCalled();
    }
  );
  expect(ack).toMatchObject({ ok: true, value: { state: 'ready' } });
  expect(f.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
  expect(f.core.sqlite.prepare('SELECT COUNT(*) FROM host_desired_objects').pluck().get()).toBe(0);
  expect(rows()).toEqual([]);
  expect(f.renew).not.toHaveBeenCalled();
});

it('X4 D1-W5 the admitted H2 exchange cannot write a stale first Sync during Ready 2 publication', async () => {
  const f = await channel();
  const before = f.renewals();
  expect(await f.allocate()).toMatchObject({ state: 'ready' });
  const cursor = () =>
    f.core.sqlite
      .prepare('SELECT last_sync_generation FROM host_desired_revisions WHERE target_id = ?')
      .get(targetId);
  expect(cursor()).toBeUndefined();
  let sync: Promise<number> | undefined;
  const result = await duringNativeAck(
    () => f.ready(2),
    async () => {
      expect(f.target()).toMatchObject({ connectionGeneration: 2, ready: true });
      const protectedChanges = () => ({
        revisions: f.core.sqlite.prepare('SELECT * FROM host_desired_revisions').all(),
        objects: f.core.sqlite.prepare('SELECT * FROM host_desired_objects').all(),
        handoffs: f.core.sqlite.prepare('SELECT * FROM host_native_handoff_outbox').all(),
        // A stale Sync must not commit its own Core replay receipt either.
        coreReceipts: f.core.sqlite.prepare('SELECT * FROM idempotency_requests').all(),
        receipts: readTestEvidence(f.core, (sqlite) =>
          sqlite.prepare('SELECT * FROM worker_image_settlements').all()
        ),
      });
      const protectedBefore = protectedChanges();
      sync = f.peer.sync(inventory());
      expect.soft(await Promise.race([sync, delay(1000, 'waiting')])).toBe(409);
      expect.soft(protectedChanges()).toEqual(protectedBefore);
    }
  );
  expect(result).toMatchObject({ ok: true, value: { state: 'ready' } });
  expect.soft(await sync).toBe(409);
  expect(f.renewals()).toBe(before);
  expect(cursor()).toBeUndefined();
  expect(f.core.sqlite.prepare('SELECT COUNT(*) FROM host_desired_objects').pluck().get()).toBe(0);
  expect(f.target()).toMatchObject({ connectionGeneration: 2, ready: true });
});

for (const entry of ['session-close', 'close-disconnected'] as const) {
  for (const first of ['successor', 'close'] as const) {
    it(`X5 D1-W7 ${entry} pins generation 1 while ${first} publishes first`, async () => {
      const f = await transport();
      const peer = await f.connectPeer();
      const successor = await f.connectPeer();
      const allocated = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const admission =
        entry === 'session-close'
          ? peer.admit()
          : peer.admit(async () => {
              allocated.resolve();
              await proceed.promise;
            });
      if (entry === 'session-close') {
        expect(await admission).toMatchObject({ ok: true, connectionGeneration: 1 });
        await peer.ready(1);
        expect(f.authority.mayCarryWork(peer.physical)).toBe(true);
      } else {
        expect(
          await Promise.race([
            allocated.promise.then(() => 'allocated'),
            admission,
            delay(3000, 'no allocation'),
          ])
        ).toBe('allocated');
        await peer.disconnect();
        expect(f.target()).toMatchObject({
          ready: false,
          connectionGeneration: 1,
          predecessorFenced: false,
        });
      }
      const close = async () => {
        if (entry === 'session-close') {
          const closing = peer.close();
          expect(f.authority.mayCarryWork(peer.physical)).toBe(false);
          expect(await closing).toMatchObject({ closedGeneration: 1 });
        } else {
          proceed.resolve();
          expect(await admission).toMatchObject({ ok: false, reason: 'rejected' });
        }
      };
      const allocate = async () => {
        expect(await successor.admit()).toMatchObject({ ok: true, connectionGeneration: 2 });
      };
      const [start, other] = first === 'close' ? [close, allocate] : [allocate, close];
      let waiting: ReturnType<typeof observe<void>> | undefined;
      try {
        const completed = await duringNativeAck(
          start,
          async () => {
            expect(f.target()).toMatchObject({
              connectionGeneration: first === 'close' ? 1 : 2,
              ready: false,
            });
            waiting = observe(other());
            expect.soft(await Promise.race([waiting, delay(100, 'waiting')])).toBe('waiting');
          },
          'nanohost-owner',
          first === 'close' ? 'runtime-target-close' : 'runtime-target'
        );
        if (!completed.ok) throw completed.error;
        const otherResult = await waiting;
        if (!otherResult?.ok) throw otherResult?.error ?? new Error('Missing second close path');
        expect(f.target()).toMatchObject({ connectionGeneration: 2, ready: false });
        expect(f.authority.mayCarryWork(successor.physical)).toBe(true);
        await successor.ready(2);
        expect(f.target()).toMatchObject({ connectionGeneration: 2, ready: true });
      } finally {
        proceed.resolve();
        await admission;
      }
    });
  }
}

it('X5 W7 the first Turn planSession waits for publication before reading its target', async () => {
  const f = await host();
  const runtime = createConfiguredWorkerLifecycleRuntime({
    coreDb: f.core,
    env: {},
    nanoHostRecovery: testNanoHostRecoveryJoins({ value: f.storage }),
  });
  // Same real backend seam as turn-executor-factory.test.ts. A fresh snapshot has no restored session.
  const { backend } = runtime.turnExecutor as unknown as {
    backend: { planSession(input: { snapshotId: string; scope: { launchId: string } }): unknown };
  };
  expect(await f.allocate()).toMatchObject({ state: 'ready' });
  const input = { snapshotId: 'pkg-first', scope: { launchId: 'launch-first' } };
  const expected = {
    runtimeTargetId: targetId,
    deploymentId: f.deploymentId,
    packageSnapshotId: input.snapshotId,
  };
  let read: ReturnType<typeof observe<unknown>> | undefined;
  const ack = await duringNativeAck(
    () => f.ready(2),
    async () => {
      expect(f.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
      read = observe(Promise.resolve().then(() => backend.planSession(input)));
      expect.soft(await Promise.race([read, delay(100, 'waiting')])).toBe('waiting');
    }
  );
  expect(ack).toMatchObject({ ok: true, value: { state: 'ready' } });
  expect(await backend.planSession(input)).toMatchObject(expected);
  expect(await read).toMatchObject({ ok: true, value: expected });
});

it('X5 W6 no resident and no hint returns empty capture anchors during a write', async () => {
  const f = await host();
  expect(await f.allocate()).toMatchObject({ state: 'ready' });
  await duringNativeAck(
    () => f.ready(2),
    async () => {
      const result = f.storage.owner.verifyCaptureAtGate({
        sandboxBindingRef: 'no-resident-or-hint',
      });
      expect(await Promise.race([result, delay(1500, 'blocked behind Ready ACK')])).toEqual([]);
    }
  );
});

it('X5 W6 an independent admitted Native snapshot completes while Ready ACK is withheld', async () => {
  const f = await host();
  expect(await f.allocate()).toMatchObject({ state: 'ready' });
  await duringNativeAck(
    () => f.ready(2),
    async () => {
      expect(f.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
      const read = f.storage.owner.readRuntimeTarget(targetId);
      expect(await Promise.race([read, delay(1500, 'blocked behind Ready ACK')])).toMatchObject({
        state: 'ready',
        value: { ready: true, connectionGeneration: 2 },
      });
    }
  );
});
