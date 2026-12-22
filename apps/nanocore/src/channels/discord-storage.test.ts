import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { attentionStorage } from '../notifications/attention.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { coreTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { discordDigest } from './discord-interaction.js';
import { discordStorage } from './discord-storage.js';

const userId = allocateEntityId('usr');
const otherId = allocateEntityId('usr');
const caller = { kind: 'user' as const, userId, isDeploymentAdministrator: false };
const externalAccountId = '4100';
const ops = discordStorage.ops;
const notifications = attentionStorage.ops;
let fixture: StorageFixture;
const client = () => getCoreStorageClient(fixture.dataRoot);
const target = () => coreTarget(fixture.dataRoot);

beforeEach(() => {
  fixture = createStorageFixture([userId, otherId]);
  for (const id of [userId, otherId])
    fixture.core
      .prepare('INSERT INTO users(id,display_name,email) VALUES (?,?,?)')
      .run(id, id, `${id}@example.invalid`);
});
afterEach(() => fixture.close());

async function pair() {
  const digest = discordDigest(randomUUID());
  await client().write(target(), ops.challenge, { caller, digest });
  const requestId = randomUUID();
  const bind = () => client().write(target(), ops.pair, { digest, externalAccountId, requestId });
  expect((await bind()).value).toBe(true);
  expect((await bind()).value).toBe(false);
  const binding = await client().read(target(), ops.mine, { caller });
  return binding!.revision;
}

it('A-IDN-13: a signed occurrence is reserved once across restart, not once per principal', async () => {
  const input = {
    applicationId: '910',
    eventId: '11',
    payloadDigest: discordDigest('signed bytes'),
    requestId: randomUUID(),
  };
  expect((await client().write(target(), ops.inbound, input)).replayed).toBe(false);
  expect(
    fixture.core
      .prepare("SELECT expires_at FROM idempotency_requests WHERE command_name='channel.inbound'")
      .pluck()
      .get()
  ).toBeNull();
  fixture.core.close();
  await shutdownAllCoreStorageClients();
  expect((await client().write(target(), ops.inbound, input)).replayed).toBe(true);
  await expect(
    client().write(target(), ops.inbound, {
      ...input,
      payloadDigest: discordDigest('changed principal'),
    })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
});

it('A-IDN-13: a disclosure names the exact request, content, live binding and expiry', async () => {
  const revision = await pair();
  const input = {
    revision,
    userId,
    externalAccountId,
    workspaceId: fixture.workspaceId,
    threadId: allocateEntityId('th'),
    requestId: allocateEntityId('ar'),
    kind: 'approval' as const,
    contentDigest: discordDigest('effect'),
    tokenDigest: discordDigest(randomUUID()),
  };
  await client().write(target(), ops.disclose, input);
  const check = (proof = input) => client().read(target(), ops.check, proof);
  expect(await check()).toBe(true);
  expect(await check({ ...input, requestId: allocateEntityId('ar') })).toBe(false);
  expect(await check({ ...input, contentDigest: discordDigest('another effect') })).toBe(false);
  fixture.core.exec('UPDATE channel_disclosures SET expires_at=0');
  expect(await check()).toBe(false);
  await client().write(target(), ops.revoke, { caller, revision });
  expect(await pair()).not.toBe(revision);
  await expect(check()).rejects.toMatchObject({ code: 'forbidden' });
});

it('A-IDN-13: only a proved no-send may be retried, an interrupted claim stays unknown', async () => {
  const revision = await pair();
  const source = {
    workspaceId: fixture.workspaceId,
    threadId: allocateEntityId('th'),
    requestId: allocateEntityId('ar'),
    kind: 'approval-request' as const,
  };
  const enqueue = () => client().write(target(), notifications.enqueue, { caller, source });
  const { value: row } = await enqueue();
  expect((await enqueue()).value).toEqual(row);
  const deliveryId = row.id;
  await expect(
    client().read(target(), notifications.get, {
      deliveryId,
      caller: { ...caller, userId: otherId },
    })
  ).rejects.toMatchObject({ code: 'not_found' });
  const claim = (expectedAttemptId: number | null) =>
    client().write(target(), notifications.claim, {
      caller,
      deliveryId,
      revision,
      expectedAttemptId,
    });
  const first = (await claim(null)).value.attempt!.id;
  await expect(claim(null)).rejects.toMatchObject({ code: 'conflict' });
  await client().write(target(), notifications.complete, {
    deliveryId,
    attemptId: first,
    outcome: 'transport-refused',
  });
  await expect(claim(null)).rejects.toMatchObject({ code: 'conflict' });
  const second = (await claim(first)).value.attempt!.id;
  fixture.core.close();
  await shutdownAllCoreStorageClients();
  expect((await client().write(target(), notifications.reconcile, null)).value).toBe(1);
  expect(
    (await client().read(target(), notifications.list, { caller, cursor: null, limit: 1 }))[0]
  ).toMatchObject({ status: 'delivery-unknown', attempt: { id: second, failureCode: 'restart' } });
  await expect(claim(second)).rejects.toMatchObject({ code: 'conflict' });
  await expect(
    client().write(target(), notifications.complete, {
      deliveryId,
      attemptId: second,
      outcome: 'sent',
    })
  ).rejects.toMatchObject({ code: 'conflict' });
});
