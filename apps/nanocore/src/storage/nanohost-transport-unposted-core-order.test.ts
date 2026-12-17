// openkit-test-platform: posix

/**
 * Main holds a NanoHost transport that names a Core identity while a posted
 * result-port journal on that Core is still unsettled. The private receiver
 * posts idle-delete-scope first. Pausing that command at before-dequeue leaves
 * it posted and unacknowledged. Token issue must stay unposted through the
 * pause, then post once the journal settles. Settlement is the administrator
 * refusal because the canonical user is absent.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { NANOHOST_TRANSPORT_ADMIN_REFUSAL } from '../auth/nanohost-transport-codecs.js';
import { observedWorkerCommand } from '../test-support/control-worker-observation.js';
import {
  transportOrderAdministratorId,
  transportOrderExpiresAt,
} from '../test-support/nanohost-transport-order-fixture.js';
import { CoreWriteTestSeamNotBoundError, getCoreWriteTestSeams } from './core-write-test-seams.js';
import { physicalEpoch, receiptStoreId, targetId } from './core-write-witness-host.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';

function watchTransportPosts() {
  let transportPosts = 0;
  const original = Worker.prototype.postMessage;
  const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args: Parameters<Worker['postMessage']>
  ) {
    const command = observedWorkerCommand(args[0]);
    const mutation = command?.mutation;
    if (
      command?.operation === 'nanohost-owner' &&
      typeof mutation === 'object' &&
      mutation !== null &&
      'kind' in mutation &&
      mutation.kind === 'transport'
    ) {
      transportPosts += 1;
    }
    return original.apply(this, args);
  });
  return {
    count: () => transportPosts,
    reset: () => {
      transportPosts = 0;
    },
    restore: () => {
      spy.mockRestore();
    },
  };
}

function armResultJournalPause(databaseKey: string) {
  try {
    return getCoreWriteTestSeams().pauseWorkerAt('before-dequeue', {
      operation: 'core-journal',
      databaseKey,
    });
  } catch (error) {
    if (error instanceof CoreWriteTestSeamNotBoundError)
      expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
    throw error;
  }
}

function settled<T>(work: Promise<T>) {
  return work.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

function settlementText(value: unknown): string {
  if (value instanceof Error) {
    const extra = value as Error & { code?: unknown; status?: unknown };
    return `${extra.name} ${String(extra.code ?? '')} ${String(extra.status ?? '')} ${extra.message}`.trim();
  }
  if (value && typeof value === 'object' && 'error' in value)
    return settlementText((value as { error: unknown }).error);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

describe('NanoHost transport unposted core order', () => {
  it('does not post the transport while the result-port core journal is still unsettled', {
    timeout: 60_000,
  }, async () => {
    const posts = watchTransportPosts();
    try {
      const owner = await transport();
      const peer = await owner.connectPeer();
      expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
      await peer.ready(1);
      const receive = owner.storage.owner.receiveEffectResult;
      if (!receive) throw new Error('The private result port is not bound.');
      const pause = armResultJournalPause(`core:${owner.core.sqlite.name}`);
      const requestId = 'ab'.repeat(32);
      const receiving = settled(
        receive(
          peer.physical,
          owner.authority,
          {
            kind: 'idle-delete-result',
            receiptStoreId,
            resultOnly: false,
            receipt: {
              observer: {
                targetId,
                identityId: targetId,
                deploymentId: owner.deploymentId,
                connectionGeneration: 1,
                physicalEpoch,
              },
              result: { requestId, failureCode: 'effect_failed' },
            },
          },
          () => {
            expect(owner.authority.mayCarryWork(peer.physical)).toBe(true);
          }
        )
      );
      try {
        await Promise.race([
          pause.reached,
          delay(8_000).then(() => {
            throw new Error('The result-port core journal never paused before dequeue.');
          }),
        ]);
        posts.reset();
        const issuing = settled(
          owner.storage.owner.administerTransport({
            kind: 'issue',
            record: {
              tokenId: allocateEntityId('nhtok'),
              tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
              ownerNanoHostIdentityId: targetId,
              deploymentId: owner.deploymentId,
              responsibleServerAdminActorId: transportOrderAdministratorId,
              expiresAt: transportOrderExpiresAt,
            },
            actor: {
              kind: 'token',
              userId: transportOrderAdministratorId,
              tokenId: 'tok_00000000-0000-7000-8000-000000000001',
              tokenScope: 'server-admin',
            },
          })
        );
        let issueDone = false;
        void issuing.then(() => {
          issueDone = true;
        });
        const windowDeadline = Date.now() + 300;
        while (Date.now() < windowDeadline && !issueDone && posts.count() === 0) await delay(10);
        if (issueDone || posts.count() !== 0) {
          throw new Error(
            `Transport ordering window failed: posts=${posts.count()} issued=${settlementText(issueDone ? await issuing : 'pending')}`
          );
        }
        pause.release();
        const postDeadline = Date.now() + 5_000;
        while (Date.now() < postDeadline && posts.count() === 0) await delay(10);
        if (posts.count() === 0) {
          throw new Error(
            `Transport stayed unposted after the result journal resumed: received=${settlementText(await Promise.race([receiving, delay(500).then(() => 'receiving-open')]))} issued=${settlementText(issueDone ? await issuing : 'issue-open')}`
          );
        }
        const issued = await issuing;
        expect(issued).toMatchObject({
          ok: false,
          error: expect.objectContaining({
            code: NANOHOST_TRANSPORT_ADMIN_REFUSAL.code,
            message: NANOHOST_TRANSPORT_ADMIN_REFUSAL.message,
            status: NANOHOST_TRANSPORT_ADMIN_REFUSAL.status,
          }),
        });
        await receiving;
      } finally {
        pause.release();
        pause.disarm();
      }
    } finally {
      posts.restore();
    }
  });
});
