import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { discordDigest, discordView, discordViewDigest } from '../channels/discord-interaction.js';
import { discordStorage } from '../channels/discord-storage.js';
import {
  answerGate,
  createGate,
  gateDecisionRecorded,
  readGateLineage,
  watchPendingRequests,
} from '../history/gate.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createTurn } from '../history/work-history-writes.js';
import { attentionStorage } from '../notifications/attention.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

const userId = allocateEntityId('usr');
const otherId = allocateEntityId('usr');
const caller = {
  kind: 'user' as const,
  userId,
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
};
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

it('A-IDN-13: revocation after admission fences the Gate write and a previously admitted replay', async () => {
  const { dataRoot, workspaceId } = fixture;
  const actor = { kind: 'user' as const, id: userId };
  const history = workspaceHistory(dataRoot, workspaceId, {
    kind: 'user',
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  });
  const { id: threadId } = await openThread(history, {
    actor,
    authentication: null,
    userId,
    visibility: 'workspace',
    requestId: randomUUID(),
    name: 'Choose',
  });
  const { id: raisingTurnId } = await createTurn(
    workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
    {
      turn: {
        id: allocateEntityId('tu'),
        owner: { kind: 'workspace', workspaceId },
        threadId,
        triggerActor: actor,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Question',
      start: true,
    }
  );

  const workspace = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const requestId = allocateEntityId('ar');
  const revision = fixture.workspace
    .prepare('SELECT revision FROM control_turns WHERE id=?')
    .pluck()
    .get(raisingTurnId);
  if (typeof revision !== 'number') throw new Error('Missing Turn');
  let signals = 0;
  const unwatch = watchPendingRequests(dataRoot, () => {
    signals++;
    throw new Error('Test notification failure');
  });
  const gate = await createGate(dataRoot, workspace, {
    requestId,
    workspaceId,
    threadId,
    raisingTurnId,
    requestItemId: allocateEntityId('it'),
    kind: 'user-input',
    requesterKind: 'worker',
    responsibleUserId: userId,
    expectedGeneration: workspace.generation,
    expectedTurnRevision: revision,
    questions: [
      {
        id: 'q1',
        header: 'Confirm',
        question: 'Proceed with the report?',
        isSecret: false,
        isOther: false,
        options: null,
      },
    ],
  });

  unwatch();
  expect(signals).toBe(1);
  const actorAuthority = {
    isDeploymentAdministrator: false,
    policyPermits: true,
    policyVersionId: 'pol_v1',
  };
  const lineage = await readGateLineage(dataRoot, workspace, requestId, {
    actorId: userId,
    actorAuthority,
  });
  const view = discordView(gate);
  if (view.status !== 'available' || !lineage?.parentTurnRevision)
    throw new Error('Question not visible');
  const availableView = view;
  const command = {
    workspaceId,
    threadId,
    userInputRequestId: requestId,
    actorId: userId,
    actorAuthority,
    expectedUpdatedAt: lineage.updatedAt,
    expectedGeneration: workspace.generation,
    expectedTurnRevision: lineage.parentTurnRevision,
    requestId: randomUUID(),
    answers: { q1: ['yes'] as const },
  };
  async function admit() {
    const channelProof = { revision: await pair(), tokenDigest: discordDigest(randomUUID()) };
    await client().write(target(), ops.disclose, {
      ...channelProof,
      userId,
      externalAccountId,
      workspaceId,
      threadId,
      requestId,
      kind: 'user-input',
      contentDigest: discordViewDigest(availableView),
    });
    return { ...command, channelProof };
  }
  const admitted = await admit();
  const revoke = (revision: string) => client().write(target(), ops.revoke, { caller, revision });
  await revoke(admitted.channelProof.revision);
  await expect(answerGate(dataRoot, workspace, admitted)).rejects.toMatchObject({
    code: 'forbidden',
  });
  expect(
    fixture.workspace
      .prepare('SELECT state FROM pending_requests WHERE request_id=?')
      .pluck()
      .get(requestId)
  ).toBe('pending');
  expect(
    fixture.workspace
      .prepare('SELECT count(*) FROM idempotency_requests WHERE request_id=?')
      .pluck()
      .get(command.requestId)
  ).toBe(0);
  const valid = await admit();
  expect((await answerGate(dataRoot, workspace, valid)).record.resolution).toBe('answered');
  expect((await answerGate(dataRoot, workspace, valid)).replayed).toBe(true);
  await revoke(valid.channelProof.revision);
  await expect(answerGate(dataRoot, workspace, valid)).rejects.toMatchObject({ code: 'forbidden' });

  // A-PRT-109: the committed Gate remains resolved, but an expired decision receipt proves no acknowledgement.
  const recorded = () =>
    gateDecisionRecorded(dataRoot, workspace, {
      workspaceId,
      threadId,
      turnId: raisingTurnId,
      requestId,
      commandId: command.requestId,
      operation: 'question.answer',
      caller: { actorId: userId, actorAuthority },
    });
  expect(await recorded()).toBe(true);
  const expiresAt = Date.now() - 1000;
  const changed = fixture.workspace
    .prepare('UPDATE idempotency_requests SET created_at=?,expires_at=? WHERE request_id=?')
    .run(
      new Date(expiresAt - 7 * 86400000).toISOString(),
      new Date(expiresAt).toISOString(),
      command.requestId
    );
  expect(changed.changes).toBe(1);
  expect(await recorded()).toBe(false);
});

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
    origin: null,
    externalAccountId,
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

it('A-IDN-13: the permanent receipt keeps admitted origin IDs and a rebind cannot replace them', async () => {
  const revision = await pair();
  const origin = {
    operation: 'question.answer' as const,
    revision,
    userId,
    workspaceId: fixture.workspaceId,
    threadId: allocateEntityId('th'),
    requestId: allocateEntityId('ar'),
    turnId: allocateEntityId('tu'),
  };
  const event = {
    externalAccountId,
    origin,
    applicationId: '911',
    eventId: '15',
    payloadDigest: discordDigest('answer bytes'),
    requestId: randomUUID(),
  };
  await client().write(target(), ops.inbound, event);
  await client().write(target(), ops.revoke, { caller, revision });
  await expect(
    client().write(target(), ops.inbound, { ...event, eventId: '16', requestId: randomUUID() })
  ).rejects.toMatchObject({ code: 'forbidden' });
  const rebound = { ...origin, revision: await pair() };
  await expect(
    client().write(target(), ops.inbound, { ...event, origin: rebound })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  const { origin: original, ...occurrence } = event;
  expect(await client().read(target(), ops.prior, occurrence)).toEqual({ origin: original });
  await expect(
    client().read(target(), ops.prior, {
      ...occurrence,
      payloadDigest: discordDigest('changed answer'),
    })
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  const rows = fixture.core
    .prepare("SELECT scope_json FROM idempotency_requests WHERE command_name='channel.inbound'")
    .pluck()
    .all();
  expect(rows).toHaveLength(1);
  expect(JSON.parse(String(rows[0]))).toEqual({
    channel: 'discord',
    externalAccountId,
    applicationId: '911',
    eventId: '15',
    origin,
  });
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
