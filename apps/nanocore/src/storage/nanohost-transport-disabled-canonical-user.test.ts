// openkit-test-platform: posix

/**
 * A user.disable of the canonical user, held before COMMIT on Host 0, is already
 * admitted when nanohost.token-issue runs. The issue runs as that user's session
 * actor and must surface the administrator refusal, with no transport token row
 * and no slot secret.
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NANOHOST_TRANSPORT_ADMIN_REFUSAL } from '../auth/nanohost-transport-codecs.js';
import { observedWorkerCommand } from '../test-support/control-worker-observation.js';
import {
  openNanoHostTransportOrderFixture,
  releaseNanoHostTransportOrderFixtures,
  transportOrderAdministratorId,
  transportOrderExpiresAt,
  transportSlotSecretsAbsent,
  transportTokenRows,
} from '../test-support/nanohost-transport-order-fixture.js';

const interception = vi.hoisted(() => ({
  workers: [] as NativeWorker[],
  gate: undefined as SharedArrayBuffer | undefined,
}));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      override postMessage(value: unknown, transferList?: readonly object[]): void {
        const command = observedWorkerCommand(value);
        const mutation = command?.mutation as { readonly kind?: string } | undefined;
        if (
          interception.gate &&
          (command?.operation === 'nanohost-transport' ||
            (command?.operation === 'nanohost-owner' && mutation?.kind === 'transport'))
        )
          Atomics.add(new Int32Array(interception.gate), 6, 1);
        super.postMessage(value, transferList as never);
      }
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const require = createRequire(import.meta.url);
        const prelude = `
          const {workerData} = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const originalExec = Database.prototype.exec;
          const gate = workerData.gate;
          function hold(point, ordinal) {
            if (Atomics.load(gate, 3) === point && Atomics.load(gate, 4) === ordinal &&
                Atomics.compareExchange(gate, 0, 0, 1) === 0)
              Atomics.wait(gate, 1, 0);
          }
          Database.prototype.exec = function(sql) {
            const ordinal = Atomics.load(gate, 2) + 1;
            if (/^COMMIT$/i.test(sql)) hold(1, ordinal);
            const result = originalExec.call(this, sql);
            if (/^COMMIT$/i.test(sql)) {
              Atomics.add(gate, 2, 1);
              hold(2, ordinal);
            }
            return result;
          };
        `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            databaseModule: require.resolve('better-sqlite3'),
            gate: new Int32Array(interception.gate!),
          },
        });
        interception.workers.push(this);
      }
    },
  };
});

function release(gate: Int32Array): void {
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
}

afterEach(async () => {
  try {
    if (interception.gate) release(new Int32Array(interception.gate));
    await releaseNanoHostTransportOrderFixtures();
  } finally {
    for (const worker of interception.workers.splice(0)) await worker.terminate();
    vi.restoreAllMocks();
    interception.gate = undefined;
  }
});

function arm(gate: Int32Array, ordinal: number): void {
  Atomics.store(gate, 0, 0);
  Atomics.store(gate, 1, 0);
  Atomics.store(gate, 3, 1);
  Atomics.store(gate, 4, ordinal);
}

async function waitHeld(gate: Int32Array): Promise<void> {
  for (let spins = 0; spins < 20_000; spins++) {
    if (Atomics.load(gate, 0) === 1) return;
    await nextTurn();
  }
  throw new Error('The armed worker hold never fired.');
}

/** Closes when the held disable is still uncommitted and the transport stage was not posted. */
async function waitTransportStagePost(gate: Int32Array, maxMs: number): Promise<boolean> {
  Atomics.store(gate, 6, 0);
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (Atomics.load(gate, 6) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return false;
}

describe('NanoHost transport disabled canonical user', () => {
  it('refuses token issue when that user disable is held before COMMIT on Host 0', async () => {
    const f = await openNanoHostTransportOrderFixture({
      beforeAdmit() {
        interception.gate = new SharedArrayBuffer(36);
      },
    });
    const gate = new Int32Array(interception.gate!);
    arm(gate, Atomics.load(gate, 2) + 1);
    const disabling = f
      .op('user.disable', {
        targetUserId: transportOrderAdministratorId,
        requestId: randomUUID(),
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
    f.track(disabling);
    await waitHeld(gate);
    const issuing = f
      .op(
        'nanohost.token-issue',
        { targetSlot: 'A', expiresAt: transportOrderExpiresAt },
        {
          kind: 'session',
          userId: transportOrderAdministratorId,
          adminTokenId: f.admin.tokenId,
        }
      )
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
    f.track(issuing);
    await waitTransportStagePost(gate, 3_000);
    release(gate);
    const disabled = await disabling;
    expect(disabled).toMatchObject({ ok: true });
    const issued = await issuing;
    expect(issued).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        code: NANOHOST_TRANSPORT_ADMIN_REFUSAL.code,
        message: NANOHOST_TRANSPORT_ADMIN_REFUSAL.message,
        status: NANOHOST_TRANSPORT_ADMIN_REFUSAL.status,
      }),
    });
    expect(transportTokenRows(f.nativeDb.sqlite)).toEqual([]);
    expect(transportSlotSecretsAbsent(f.slots)).toBe(true);
  });
});
