// openkit-test-platform: posix

/**
 * The Native transport head waits for Core writes already admitted and still
 * preparing. Pausing user.disable at before-dequeue leaves that command in
 * core.pending with its settlement open. Token issue must not insert a row
 * until that settlement, and must then refuse because the user is disabled.
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { NANOHOST_TRANSPORT_ADMIN_REFUSAL } from '../auth/nanohost-transport-codecs.js';
import {
  openNanoHostTransportOrderFixture,
  releaseNanoHostTransportOrderFixtures,
  transportOrderAdministratorId,
  transportOrderExpiresAt,
  transportSlotSecretsAbsent,
  transportTokenRows,
} from '../test-support/nanohost-transport-order-fixture.js';
import { CoreWriteTestSeamNotBoundError, getCoreWriteTestSeams } from './core-write-test-seams.js';

afterEach(async () => {
  await releaseNanoHostTransportOrderFixtures();
});

function armCoreSharingPause() {
  try {
    return getCoreWriteTestSeams().pauseWorkerAt('before-dequeue', {
      operation: 'core-sharing',
    });
  } catch (error) {
    if (error instanceof CoreWriteTestSeamNotBoundError)
      expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
    throw error;
  }
}

async function staysPending(work: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false;
  void work.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (done) return false;
    await delay(10);
  }
  return !done;
}

describe('NanoHost transport core preparation order', () => {
  it('does not apply a transport token while the admitted user disable is still preparing', {
    timeout: 60_000,
  }, async () => {
    const f = await openNanoHostTransportOrderFixture();
    const pause = armCoreSharingPause();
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
    try {
      await Promise.race([
        pause.reached,
        delay(8_000).then(() => {
          throw new Error('The core-sharing before-dequeue pause never fired.');
        }),
      ]);
      const issuing = f
        .op('nanohost.token-issue', { targetSlot: 'A', expiresAt: transportOrderExpiresAt })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        );
      f.track(issuing);
      expect(await staysPending(issuing, 1_000)).toBe(true);
      expect(transportTokenRows(f.nativeDb.sqlite)).toEqual([]);
      pause.release();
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
    } finally {
      pause.release();
      pause.disarm();
    }
  });
});
