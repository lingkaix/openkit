import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import type { CommandFinalAck } from './core-write-decision-word.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { host, physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';

const unknown = { ok: false, error: { commit: 'unknown' } };

it('X6 W8 worker exit after COMMIT recovers the original key without ending the physical Host session', async () => {
  const owner = await transport();
  const peer = await owner.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  await peer.ready(1);
  const connectionId = owner.authority.connectionId?.(peer.physical);
  expect(connectionId).toBeTruthy();
  if (!connectionId) throw new Error('Ready peer lacks an authenticated connection ID.');
  const f = journal(owner, connectionId);
  const wire = f.observePosts();
  const id = 'exit-after-commit';
  const kill = arm((seams) => seams.armKillAfterCommitBeforeReply(f.target(id)));
  const pending = f.submit(id);
  try {
    const lost = await within(kill.killed);
    expect(lost).toMatchObject({ databaseKey: f.database, originalKey: f.target(id).originalKey });
    expect(await within(pending)).toMatchObject(unknown);
    expect(f.object(id)?.want).toBe('run');
    await vi.waitFor(() => expect(wire.writer(id).threadId).toBe(-1));
    const [posted] = wire.posted(id);
    expect(posted).toMatchObject({ hostIncarnation: lost.hostIncarnation, id: lost.commandId });
    await vi.waitFor(
      async () => {
        expect(await wire.readback(id)).toMatchObject({
          kind: 'committed',
          historyComplete: true,
          originalKey: lost.originalKey,
          inputDigest: posted!.inputDigest,
        });
      },
      { timeout: 5000 }
    );
    expect(owner.authority.mayCarryWork(peer.physical)).toBe(true);
    expect(owner.target()).toMatchObject({ ready: true, connectionGeneration: 1, physicalEpoch });
    await peer.close();
    const successor = await owner.connectPeer();
    expect(await successor.admit()).toMatchObject({ ok: true, connectionGeneration: 2 });
    await successor.ready(2);
    expect(owner.target()).toMatchObject({ ready: true, connectionGeneration: 2, physicalEpoch });
    const successorConnectionId = owner.authority.connectionId?.(successor.physical);
    expect(successorConnectionId).toBeTruthy();
    if (!successorConnectionId)
      throw new Error('Successor peer lacks an authenticated connection ID.');
    const recovered = journal(
      {
        ...owner,
        tenure: {
          ...owner.tenure,
          connectionGeneration: 2,
          connectionId: successorConnectionId,
        },
      },
      successorConnectionId
    );
    expect(await recovered.submit('after-recovery')).toMatchObject({ ok: true });
    expect(wire.writer('after-recovery').threadId).toBeGreaterThan(0);
    expect(wire.posted('after-recovery')[0]!.hostIncarnation).not.toBe(lost.hostIncarnation);
    expect(f.object('after-recovery')?.want).toBe('run');
    expect(wire.posted(id)).toHaveLength(1);
  } finally {
    kill.disarm();
    await within(pending);
  }
});

it('X6 D1-W8 a missing reply from a live host ends the wait but not the physical hold, then one late ACK drains it', async () => {
  const f = journal(await host());
  const id = 'live-lost';
  const wire = f.observePosts();
  const loss = arm((seams) => seams.armDropReplyKeepWorkerAlive(f.target(id)));
  const acks: CommandFinalAck[] = [];
  const stop = arm((seams) =>
    seams.observeAck((ack) => {
      if (ack.originalKey.key === id) acks.push(ack);
    })
  );
  const pending = f.submit(id, undefined, 400);
  try {
    const dropped = await within(loss.dropped);
    expect(f.object(id)?.want).toBe('run');
    expect(await within(pending, 1000)).toMatchObject(unknown);
    const alive = wire.writer(id).threadId;
    expect(alive).toBeGreaterThan(0);
    expect(acks).toEqual([]);
    expect(await within(wire.readback(id))).toMatchObject({
      kind: 'committed',
      historyComplete: true,
      originalKey: dropped.originalKey,
    });
    const conflict = f.submit(id, undefined, 200, 'b');
    expect(await within(conflict)).toMatchObject({ ok: false });
    expect(wire.posted(id)).toHaveLength(1);
    const drain = observe(f.pause());
    const result = await Promise.race([drain, delay(100, 'waiting' as const)]);
    if (result !== 'waiting' && result.ok) result.value();
    expect(result === 'waiting' || !result.ok).toBe(true);
    loss.deliverLateReply();
    await vi.waitFor(() => expect(acks).toHaveLength(1));
    expect(acks[0]).toMatchObject({
      hostIncarnation: dropped.hostIncarnation,
      commandId: dropped.commandId,
      originalKey: dropped.originalKey,
      productWritten: true,
    });
    const resumed = await within(drain);
    if (resumed.ok) resumed.value();
    (await within(f.pause()))();
    expect(acks).toHaveLength(1);
    expect(wire.writer(id).threadId).toBe(alive);
    expect(await wire.readback(id)).toMatchObject({ kind: 'committed', historyComplete: true });
  } finally {
    stop();
    loss.disarm();
    await within(pending);
  }
});

it('X6 D1-W8 failed reattachment leaves a visible recovery obligation and no replacement post', async () => {
  const owner = await host();
  const f = journal(owner);
  const wire = f.observePosts();
  const id = 'no-reattach';
  const fail = arm((seams) => seams.armFailNextReattach({ databaseKey: f.database }));
  const kill = arm((seams) => seams.armKillAfterCommitBeforeReply(f.target(id)));
  const pending = f.submit(id);
  try {
    const lost = await within(kill.killed);
    expect(await within(pending)).toMatchObject(unknown);
    expect(await within(fail.failed)).toMatchObject({
      failedHostIncarnation: lost.hostIncarnation,
    });
    expect(wire.writer(id).threadId).toBe(-1);
    expect(await within(wire.readback(id))).toMatchObject({
      kind: 'committed',
      originalKey: lost.originalKey,
      historyComplete: true,
    });
    expect(await within(f.submit('blocked'))).toMatchObject({ ok: false });
    expect(wire.posted('blocked')).toEqual([]);
    expect(f.object('blocked')).toBeNull();
    expect(f.object(id)?.want).toBe('run');
    expect(owner.target()).toMatchObject({ ready: true, physicalEpoch });
  } finally {
    kill.disarm();
    fail.disarm();
    await within(pending);
  }
});

it('X6 D1-W8 the same business key with a different input digest is not a replay', async () => {
  const f = journal(await host());
  const wire = f.observePosts();
  const id = 'digest-conflict';
  expect(await f.submit(id)).toMatchObject({ ok: true });
  const original = f.object(id);
  expect(await f.submit(id, undefined, 5000, 'b')).toMatchObject({ ok: false });
  expect(f.object(id)).toEqual(original);
  const messages = wire.posted(id);
  expect(messages, 'Both original and conflicting inputs must have a wire digest').toHaveLength(2);
  const [first, second] = messages;
  expect(second!.inputDigest).not.toBe(first!.inputDigest);
  expect(await wire.readback(id, second!.inputDigest)).toMatchObject({
    kind: 'input-conflict',
    originalKey: f.target(id).originalKey,
    expectedDigest: second!.inputDigest,
    observedDigest: first!.inputDigest,
  });
  expect(await wire.readback(id)).toMatchObject({
    kind: 'committed',
    historyComplete: true,
    inputDigest: first!.inputDigest,
  });
  // A new deadline must not change the receipt digest for the same business input.
  const replay = await f.submit(id, undefined, 6000);
  expect({ ok: replay.ok, inputDigest: wire.posted(id)[2]?.inputDigest }).toEqual({
    ok: true,
    inputDigest: first!.inputDigest,
  });
});

it('X6 D1-W8 deleting an object cannot undo its receipt; pruning the receipt makes the outcome unknown', async () => {
  const owner = await host();
  const f = journal(owner);
  const wire = f.observePosts();
  const id = 'missing-history';
  expect(await f.submit(id)).toMatchObject({ ok: true });
  const revision = f.object(id)!.desiredRevision;
  const client = getControlStoreWorkerClient();
  const [post] = wire.posted(id);
  expect(post).toBeDefined();
  const originalKey = f.target(id).originalKey;
  const read = () =>
    getCoreWriteTestSeams().readbackByOriginalKey({
      databaseKey: f.database,
      originalKey,
      inputDigest: post!.inputDigest,
    });
  const committed = { kind: 'committed', originalKey, inputDigest: post!.inputDigest };
  expect(await read()).toMatchObject(committed);
  // SUP-W1-READBACK-1214: corrupt the projection while retaining the receipt.
  const removed = owner.core.sqlite
    .prepare(
      'DELETE FROM host_desired_objects WHERE target_id = ? AND object_id = ? AND desired_revision = ?'
    )
    .run(targetId, id, revision);
  expect(removed.changes).toBe(1);
  expect(f.object(id)).toBeNull();
  expect(
    owner.core.sqlite
      .prepare('SELECT revision FROM host_desired_revisions WHERE target_id = ?')
      .pluck()
      .get(targetId)
  ).toBe(revision);
  expect.soft(await read()).toMatchObject(committed);
  const rows = () =>
    owner.core.sqlite
      .prepare(
        "SELECT count(*) FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=? AND input_hash=?"
      )
      .pluck()
      .get(id, post!.inputDigest);
  expect(rows()).toBe(1);
  await client.transition(f.database, {
    kind: 'command-receipt',
    stage: 'maintenance',
    scope: { coreId: 'server' },
    referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
  });
  expect(rows()).toBe(0);
  expect(await read()).toMatchObject({
    kind: 'still-unknown',
    reason: 'pruned-history',
    originalKey,
  });
  expect(f.object(id)).toBeNull();
});
