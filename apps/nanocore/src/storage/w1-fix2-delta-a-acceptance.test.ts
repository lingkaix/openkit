// openkit-test-platform: posix
// Copy into apps/nanocore/src/storage and run with the NanoCore Vitest config.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { prepareAuditEvent } from '../audit-events.js';
import { createDemoStore, DEMO_WORKSPACE_ID as workspaceId } from '../test-support/demo-store.js';
import { communicationOwner } from './communication-owner.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreWriteEntryObservation, observeCoreWriteEntry } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, targetId } from './core-write-witness-host.fixture.js';
import {
  abortPending,
  arm,
  journal,
  observe,
  observeAcknowledgedNativeFrames,
  watchDecision,
  within,
} from './core-write-witness-journal.fixture.js';
import { openCoreDb } from './db.js';
import { createTargetPublicationBarrier } from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  const f = journal(h, randomUUID());
  // The journal session is a distinct connection. The writer admits it only after the slot is registered.
  h.storage.publicationBarrier?.registerActiveConnection(
    f.admission('session').options.expectedTenure
  );
  const inspect = () => client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  await inspect();
  const owner = h.storage.v2?.coreOpening;
  if (!owner || owner.databaseKey !== f.database) throw new Error('Core opening unavailable');
  return { client, f, h, owner, inspect };
}

it('DA01 a journal body cannot commit under another frozen payload digest', async () => {
  const { f, client } = await setup();
  const wire = f.observePosts();
  const { input, options } = f.admission('mixed');
  const originalSpec = structuredClone(input.mutation.object.spec);
  const second = f.admission('mixed', undefined, 5000, 'b');
  const resume = await f.pause();
  const pending = client.coreJournalClassified(f.database, input, options);
  input.mutation.object.spec = second.input.mutation.object.spec;
  resume();
  const { result, inputDigest } = await pending;
  expect(result.ok).toBe(true);
  const secondAttempt = f.admission('mixed');
  expect(secondAttempt.input.mutation.object.spec).toEqual(originalSpec);
  const replay = await client.coreJournalClassified(
    f.database,
    secondAttempt.input,
    secondAttempt.options
  );
  expect(replay.inputDigest).toBe(inputDigest);
  const evidence = await wire.readback('mixed', replay.inputDigest);
  expect({ stored: f.object('mixed')?.spec, certified: evidence.kind }).toEqual({
    stored: f.admission('mixed').input.mutation.object.spec,
    certified: 'committed',
  });
});

it('DA02 identical input over a new connection replays with the original digest', async () => {
  const { f, client } = await setup();
  const wire = f.observePosts();
  const { input, options } = f.admission('reconnect');
  await client.coreJournal(f.database, input, options);
  const replay = await observe(
    client.coreJournal(f.database, input, {
      ...options,
      expectedTenure: { ...options.expectedTenure, connectionId: randomUUID() },
    })
  );
  const [first, second] = wire.posted('reconnect');
  expect(first && second).toBeDefined();
  const evidence = await wire.readback('reconnect', second!.inputDigest);
  expect({ accepted: replay.ok, digest: second!.inputDigest, evidence: evidence.kind }).toEqual({
    accepted: true,
    digest: first!.inputDigest,
    evidence: 'committed',
  });
});

it('DA03 the public snapshot port refuses caller accessors without evaluating them', async () => {
  const { h } = await setup();
  let calls = 0;
  const read = await observe(
    h.storage.v2!.readCoreSnapshot(
      'nanohost.desired-object',
      {
        get targetId() {
          calls++;
          return targetId;
        },
        objectKey: 'missing',
      },
      deadlineFromTimeoutMs(5000)
    )
  );
  expect({ calls, served: read.ok && read.value.state === 'value' }).toEqual({
    calls: 0,
    served: false,
  });
});

// DA04 and DA05 cannot select a retired writer or checkpoint generation.
// See PriorCommand, PriorHost and OldCheckpoint in w1-u3-entry-contract.
it('DA06 revoking close before entry cannot retire the live opening', async () => {
  const { client, f, owner } = await setup();
  const frames = observeAcknowledgedNativeFrames();
  const controller = new AbortController();
  controller.abort();
  const result = await observe(
    client.close(f.database, undefined, undefined, { signal: controller.signal })
  );
  await abortPending(f, f.database, 'close', (signal) =>
    client.close(f.database, undefined, undefined, { signal })
  );
  expect({
    ok: result.ok,
    retired: frames.liveGeneration(f.database, owner.openingGeneration) !== owner.openingGeneration,
  }).toEqual({
    ok: false,
    retired: false,
  });
});

function auditCommand({ h, f, client }: Awaited<ReturnType<typeof setup>>) {
  const bootId = randomUUID();
  const now = new Date();
  const input = prepareAuditEvent({
    action: 'boot.shutdown',
    auditEventId: allocateEntityId('aud'),
    category: 'system',
    workspaceId: null,
    errorCode: null,
    outcome: 'succeeded',
    resource: 'server:boot:' + bootId,
    severity: 'info',
    summary: 'NanoCore shutdown completed.',
    now,
    occurredAt: now,
    kernelEvidence: {
      kind: 'boot.shutdown',
      bootId,
      reason: 'stop',
      stepsCompleted: [],
      deadlineForcedExit: false,
    },
  });
  const originalKey = { kind: 'receipt' as const, scope: f.database, key: input.id };
  const { events, stop } = observeAudit(input.id);
  return {
    databaseKey: f.database,
    originalKey,
    operation: 'boot-audit' as const,
    send: () =>
      observe(
        client.coreBootAudit(h.core, input, { originalKey, deadline: deadlineFromTimeoutMs(5000) })
      ),
    events,
    stop,
    digest: () => {
      const post = events.filter((e) => e.kind === 'post');
      expect(post).toHaveLength(1);
      const inputDigest = post[0]!.inputDigest;
      expect
        .soft(events.filter((e) => e.kind === 'readback'))
        .toMatchObject([{ databaseKey: f.database, originalKey, inputDigest }]);
      return inputDigest;
    },
  };
}

function observeAudit(id: string) {
  const events: CoreWriteEntryObservation[] = [];
  const stop = observeCoreWriteEntry((e) => {
    if (e.originalKey.key === id) events.push(e);
  });
  return { events, stop };
}

it('DA07 losing just the final ACK cannot turn Audit-only into a product write', async () => {
  const cmd = auditCommand(await setup());
  const emit = Worker.prototype.emit;
  let removed = 0;
  const fault = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
    this: Worker,
    event,
    ...args
  ) {
    const message = args[0] as {
      kind?: string;
      reply?: { id?: number };
      ack?: { productWritten: boolean; auditWritten: boolean };
    };
    const post = cmd.events.find((e) => e.kind === 'post' && e.operation === 'boot-audit');
    const attemptId = post?.kind === 'post' ? post.attemptId : undefined;
    if (
      event === 'message' &&
      message?.kind === 'core-write-reply' &&
      attemptId !== undefined &&
      message.reply?.id === attemptId &&
      message.ack?.productWritten === false &&
      message.ack.auditWritten === true
    ) {
      removed++;
      args[0] = message.reply;
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  try {
    const result = await cmd.send();
    expect(removed).toBe(1);
    cmd.digest();
    expect({ ok: result.ok, product: result.ok && result.value.productWritten }).not.toEqual({
      ok: true,
      product: true,
    });
    expect(result).toMatchObject({ ok: false, error: { commit: 'unknown' } });
  } finally {
    cmd.stop();
    fault.mockRestore();
  }
});

it('DA08 two late ACKs for different attempts cannot be merged after ID reuse', async () => {
  const { f, client } = await setup();
  const id = 'twice';
  const acks: number[] = [];
  const stop = arm((s) =>
    s.observeAck((a) => {
      if (a.originalKey.key === id) acks.push(a.commandId);
    })
  );
  try {
    for (let i = 0; i < 2; i++) {
      const { input, options } = f.admission(id, undefined, 500);
      const loss = arm((s) => s.armDropReplyKeepWorkerAlive(f.target(id)));
      try {
        const pending = client
          .coreJournalClassified(f.database, input, options)
          .then((out) => out.result);
        const dropped = await within(loss.dropped);
        expect(await pending).toMatchObject({ ok: false, outcome: { outcomeClass: 'unknown' } });
        expect(dropped.originalKey.key).toBe(id);
      } finally {
        loss.deliverLateReply();
        await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false));
        loss.disarm();
      }
    }
    expect(acks).toHaveLength(2);
  } finally {
    stop();
  }
});

it('DA09 a permanently missing ACK leads to actual writer exit without caller intervention', async () => {
  const { f } = await setup();
  const wire = f.observePosts();
  const id = 'no-late-ack';
  const loss = arm((s) => s.armDropReplyKeepWorkerAlive(f.target(id)));
  const pending = f.submit(id, undefined, 500);
  try {
    await within(loss.dropped);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    await vi.waitFor(() => expect(wire.writer(id).threadId).toBe(-1), { timeout: 3000 });
  } finally {
    loss.deliverLateReply();
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    loss.disarm();
  }
});

it('DA10 exact replay of a decided SQL command cannot apply its effect twice', async () => {
  const { client, f, h } = await setup();
  await client.write(f.database, [
    { mode: 'run', sql: 'CREATE TABLE replay_check (n INTEGER)', parameters: [] },
  ]);
  const digests: string[] = [];
  const stop = observeCoreWriteEntry((e) => {
    if (e.kind === 'post' && e.operation === 'write' && e.originalKey.key === 'insert-once')
      digests.push(e.inputDigest);
  });
  const insert = () =>
    client.write(
      f.database,
      [{ mode: 'run', sql: 'INSERT INTO replay_check VALUES (1)', parameters: [] }],
      undefined,
      { originalKey: { kind: 'receipt', scope: f.database, key: 'insert-once' } }
    );
  try {
    expect((await insert()).disposition).toBe('committed');
    const replay = await insert();
    expect(digests).toHaveLength(2);
    expect(digests[0]).toBe(digests[1]);
    const rows = h.core.sqlite.prepare('SELECT COUNT(*) FROM replay_check').pluck().get();
    const receipts = h.core.sqlite
      .prepare("SELECT count(*) FROM idempotency_requests WHERE request_id='insert-once'")
      .pluck()
      .get();
    expect({ rows, receipts, replay: replay.disposition }).toEqual({
      rows: 1,
      receipts: 1,
      replay: 'exact-replay',
    });
  } finally {
    stop();
  }
});

it('DA11 a fresh writer lifetime cannot reuse an unrelated SQL receipt from the previous lifetime', async () => {
  const { h, f } = await setup();
  const outcomes: boolean[] = [];
  const keys: string[] = [];
  for (const sql of [
    'CREATE TABLE first_table (n INTEGER)',
    'CREATE TABLE second_table (n INTEGER)',
  ]) {
    await shutdownControlStoreWorkerClient();
    const client = getControlStoreWorkerClient();
    await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
    const stop = arm((s) =>
      s.observeAck((a) => {
        if (a.operation === 'write') keys.push(a.originalKey.key);
      })
    );
    try {
      const result = await observe(
        client.write(f.database, [
          {
            mode: 'run',
            sql,
            parameters: [],
          },
        ])
      );
      outcomes.push(result.ok);
    } finally {
      stop();
    }
  }
  const count = h.core.sqlite
    .prepare("SELECT count(*) FROM sqlite_schema WHERE name IN ('first_table', 'second_table')")
    .pluck()
    .get();
  expect({ outcomes, count, distinctKeys: new Set(keys).size }).toEqual({
    outcomes: [true, true],
    count: 2,
    distinctKeys: 2,
  });
});

it('DA12 a committed boot audit with lost reply cannot read back as proved absent', async () => {
  const context = await setup();
  const { h } = context;
  const cmd = auditCommand(context);
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({
      databaseKey: cmd.databaseKey,
      operation: cmd.operation,
      originalKey: cmd.originalKey,
    })
  );
  try {
    const pending = cmd.send();
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    const inputDigest = cmd.digest();
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const count = h.core.sqlite
      .prepare('SELECT count(*) FROM audit_events WHERE audit_event_id=?')
      .pluck()
      .get(cmd.originalKey.key);
    expect(count).toBe(1);
    const read = await getCoreWriteTestSeams().readbackByOriginalKey({
      databaseKey: cmd.databaseKey,
      originalKey: cmd.originalKey,
      inputDigest,
    });
    expect(read.kind).not.toBe('proved-not-committed');
  } finally {
    cmd.stop();
    kill.disarm();
  }
});

it('DA13 an open execution does not prove a different receipt and digest committed', async () => {
  const { f, h } = await setup();
  h.core.sqlite
    .prepare(`INSERT INTO control_executions
    (id, schema_version, owner_json, work_id, definition_version, input_fingerprint,
     phase, revision, terminal_cause, exclusion_refs_json, span_json)
    VALUES ('existing',1,'{"kind":"server"}','existing-work','1','original','open',1,
            NULL,'[]','{"startTimeUnixNano":"1","endTimeUnixNano":null}')`)
    .run();
  const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target('trigger-exit')));
  try {
    const pending = f.submit('trigger-exit');
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false });
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const read = await getCoreWriteTestSeams().readbackByOriginalKey({
      databaseKey: f.database,
      originalKey: { kind: 'receipt', scope: f.database, key: 'existing' },
      inputDigest: 'f'.repeat(64),
    });
    expect(read).not.toMatchObject({ kind: 'committed', historyComplete: true });
  } finally {
    kill.disarm();
  }
});

async function closeSetup() {
  const context = await setup();
  const { client, h } = context;
  const publicationBarrier = createTargetPublicationBarrier({
    revokeConnectionCommands: (id) => client.revokeConnectionCommands(id),
  });
  const result = await client.bindAdmittedNanoHostOwnerV2({
    dataRoot: h.core.dataRoot,
    publicationBarrier,
  });
  if (result.state !== 'ready') throw new Error('Expected ready Native opening');
  return { ...context, publicationBarrier, native: result.value };
}

it('DA14 the session from generation 1 cannot close its generation 2 successor', async () => {
  const { h, f, publicationBarrier, native } = await closeSetup();
  const expectedTenure = f.admission('gen1').options.expectedTenure;
  publicationBarrier.registerActiveConnection(expectedTenure);
  expect(await h.allocate()).toMatchObject({ state: 'ready' });
  expect(await h.ready(2)).toMatchObject({ state: 'ready' });
  expect(h.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
  publicationBarrier.registerActiveConnection({
    ...expectedTenure,
    connectionId: randomUUID(),
    connectionGeneration: 2,
  });
  const result = await native.submitTargetClose({
    targetId,
    expectedTenure,
    deadline: deadlineFromTimeoutMs(5000),
    closeIdentity: {
      entry: 'session-close',
      originalOccurrenceKey: 'session-close:host-1:1:' + randomUUID(),
      closedGeneration: 2,
      observedAuthorityGeneration: null,
    },
  });
  expect({ ok: result.ok, current: h.target()?.ready }).toEqual({ ok: false, current: true });
});

it('DA15 admitted close preparation does not query Native SQLite on Main', async () => {
  const { native } = await closeSetup();
  const sql = vi.spyOn(Database.prototype, 'prepare');
  try {
    const result = await native.submitTargetClose({
      targetId,
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5000),
      closeIdentity: {
        entry: 'session-close',
        originalOccurrenceKey: 'session-close:host-1:1:' + randomUUID(),
        closedGeneration: 1,
        observedAuthorityGeneration: null,
      },
    });
    expect(result.ok).toBe(true);
    expect(
      sql.mock.calls.filter(([query]) => /nanohost_runtime_targets/i.test(String(query)))
    ).toHaveLength(0);
  } finally {
    sql.mockRestore();
  }
});

it('DA16 a cut whose deadline passed during drain cannot acquire the hold later', async () => {
  const { client, h } = await setup();
  const dataRoot = join(h.core.dataRoot, 'capture');
  await createDemoStore({ dataRoot, knowledge: [] });
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
  const databaseKey = 'workspace:' + scope.path;
  await client.open({
    database: databaseKey,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const pause = arm((s) =>
    s.pauseWorkerAt('before-deciding-cas', { databaseKey, operation: 'write' })
  );
  const pending = client.write(databaseKey, [
    { mode: 'run', sql: 'CREATE TABLE draining (n INTEGER)', parameters: [] },
  ]);
  try {
    await within(pause.reached);
    const request = client.tryPauseForWorkspaceCapture(databaseKey, undefined, {
      deadline: deadlineFromTimeoutMs(80),
    });
    if (!request) throw new Error('Capture did not enter drain');
    const acquire = observe(request);
    await delay(200);
    pause.release();
    const result = await within(acquire);
    if (result.ok) result.value();
    expect(result.ok).toBe(false);
  } finally {
    pause.disarm();
    await pending;
  }
});

it('DA17 revoked open barrier cannot migrate a fresh Core using another cell', async () => {
  const { client, h, f } = await setup();
  const dataRoot = join(h.core.dataRoot, 'fresh');
  const core = openCoreDb(dataRoot);
  try {
    const scope = nativeProductScope(dataRoot, { kind: 'server' });
    const databaseKey = 'core:' + scope.path;
    const tables = () =>
      core.sqlite.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table'").pluck().get();
    const prior = tables();
    const controller = new AbortController();
    controller.abort();
    const open = (signal: AbortSignal) =>
      client.open(
        {
          database: databaseKey,
          path: scope.path,
          create: false,
          initialize: 'core',
          dataRoot,
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        },
        undefined,
        { signal }
      );
    const result = await observe(open(controller.signal));
    await abortPending(f, databaseKey, 'open', open);
    expect({ ok: result.ok, tables: tables(), revoked: controller.signal.aborted }).toEqual({
      ok: false,
      tables: prior,
      revoked: true,
    });
  } finally {
    core.sqlite.close();
  }
});

it('DA18 receipt readback must compare the entire original key even across colon boundaries', async () => {
  const { client, f } = await setup();
  const originalKey = { kind: 'receipt' as const, scope: 'project:a', key: 'b' };
  let digest: string | undefined;
  const stop = observeCoreWriteEntry((e) => {
    if (
      e.kind === 'post' &&
      e.operation === 'write' &&
      e.originalKey.scope === 'project:a' &&
      e.originalKey.key === 'b'
    )
      digest = e.inputDigest;
  });
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({
      databaseKey: f.database,
      operation: 'write',
      originalKey,
    })
  );
  try {
    const pending = observe(
      client.write(
        f.database,
        [{ mode: 'run', sql: 'CREATE TABLE one_scope (n INTEGER)', parameters: [] }],
        undefined,
        { originalKey }
      )
    );
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    if (!digest) throw new Error('Missing original SQL post');
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const read = await getCoreWriteTestSeams().readbackByOriginalKey({
      databaseKey: f.database,
      originalKey: { kind: 'receipt', scope: 'project', key: 'a:b' },
      inputDigest: digest,
    });
    expect(read.kind).not.toBe('committed');
  } finally {
    stop();
    kill.disarm();
  }
});

it('DA19 one writer exit is not proof that its replacement has ended', async () => {
  const { h, f } = await setup();
  const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target('prior-exit')));
  const wire = f.observePosts();
  try {
    const lost = f.submit('prior-exit');
    const ended = await within(kill.killed);
    await lost;
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    // A-3: a replacement writer starts without Ready connections; register a fresh physical connection.
    const replacement = journal(h, randomUUID());
    h.storage.publicationBarrier?.registerActiveConnection(
      replacement.admission('session').options.expectedTenure
    );
    const pause = arm((s) =>
      s.pauseWorkerAt('before-deciding-cas', replacement.target('new-writer'))
    );
    const controller = new AbortController();
    const verify = watchDecision(f.database, 'core-journal');
    const current = replacement.submit('new-writer', controller.signal);
    try {
      const reached = await within(pause.reached);
      expect(reached.decisionWord.state).toBe('OPEN');
      expect(wire.posted('new-writer')).toHaveLength(1);
      expect(await wire.readback('new-writer')).toMatchObject({
        kind: 'still-unknown',
        reason: 'attempt-running',
      });
      controller.abort();
      expect(await current).toMatchObject({ ok: false });
    } finally {
      pause.release();
      pause.disarm();
    }
    (await within(f.pause()))();
    expect(wire.writer('new-writer').threadId).toBeGreaterThan(0);
    expect(wire.posted('new-writer')[0]?.hostIncarnation).not.toBe(ended.hostIncarnation);
    await verify(wire.posted('new-writer')[0]!.id);
    expect(await wire.readback('new-writer')).toMatchObject({
      kind: 'proved-not-committed',
      historyComplete: true,
    });
  } finally {
    kill.disarm();
  }
});

async function pruneAcknowledgedSqlWrite() {
  const { client, f, h } = await setup();
  const probe = await client.write(
    f.database,
    [{ mode: 'run', sql: 'CREATE TABLE prune_probe (n INTEGER)', parameters: [] }],
    undefined,
    { originalKey: { kind: 'receipt', scope: f.database, key: 'expired-sql' } }
  );
  expect(probe.disposition).toBe('committed');
  const read = () =>
    h.core.sqlite
      .prepare(`SELECT expires_at FROM idempotency_requests
    WHERE command_name='core-write.receipt' AND request_id='expired-sql'`)
      .pluck()
      .get();
  // The first subsequent owner transaction carries the pending ACK.
  expect(
    (
      await client.write(f.database, [
        { mode: 'run', sql: 'INSERT INTO prune_probe VALUES (1)', parameters: [] },
      ])
    ).disposition
  ).toBe('committed');
  expect(typeof read()).toBe('string');
  // Simulate the end of the replay window before the regular receipt maintenance command.
  h.core.sqlite
    .prepare(`UPDATE idempotency_requests SET created_at='2001-01-01T00:00:00.000Z',
    expires_at='2001-01-02T00:00:00.000Z',
    response_json=json_set(response_json,'$.expiresAt','2001-01-02T00:00:00.000Z') WHERE request_id='expired-sql'`)
    .run();
  await client.transition(f.database, {
    kind: 'command-receipt',
    stage: 'maintenance',
    scope: { coreId: 'server' },
    referenceTime: new Date().toISOString(),
  });
  expect(read()).toBeUndefined();
  return { f, h };
}

it('DA20 the receipt owner prunes acknowledged SQL writes after the replay window', async () => {
  await pruneAcknowledgedSqlWrite();
});

it('an older prune horizon does not hide an OPEN attempt or its later rollback', async () => {
  const { f, h } = await pruneAcknowledgedSqlWrite();
  const horizon = h.core.sqlite
    .prepare('SELECT pruned_through_ms FROM receipt_prune_horizon WHERE prune_generation>0')
    .pluck()
    .get();
  expect(horizon).toBeGreaterThan(0);
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Number(horizon)));
  const id = 'after-pruning';
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(id)));
  const verify = watchDecision(f.database, 'core-journal');
  const wire = f.observePosts();
  const caller = new AbortController();
  const pending = f.submit(id, caller.signal, 12000);
  try {
    const reached = await within(pause.reached);
    expect(reached.decisionWord.state).toBe('OPEN');
    expect(wire.posted(id)).toHaveLength(1);
    expect
      .soft(await wire.readback(id))
      .toMatchObject({ kind: 'still-unknown', reason: 'attempt-running' });
    caller.abort();
    pause.release();
    expect((await within(pending)).ok).toBe(false);
    await verify(reached.commandId);
    expect(f.object(id)).toBeNull();
    expect(await wire.readback(id)).toMatchObject({
      kind: 'proved-not-committed',
      historyComplete: true,
    });
  } finally {
    caller.abort();
    pause.release();
    pause.disarm();
    await pending;
  }
}, 15000);

it('DA21 Vault admission cannot invoke caller code after entry', async () => {
  const { client, h } = await setup();
  const callback = vi.fn(() => deadlineFromTimeoutMs(5000));
  const options = { deadline: deadlineFromTimeoutMs(5000) };
  const pending = client.vault(
    h.core,
    'reference-create',
    {
      ownerScope: 'server',
      referenceId: allocateEntityId('vault'),
      displayName: 'Admission',
      secretKind: 'repository-token',
      backendKind: 'encrypted-file',
    },
    options
  );
  Object.defineProperty(options, 'deadline', { get: callback });
  await pending;
  expect(callback).not.toHaveBeenCalled();
});

it('DA22 a missing input digest cannot certify a lost write after writer exit', async () => {
  const { f } = await setup();
  const wire = f.observePosts();
  const key = 'no-digest';
  const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target(key)));
  try {
    const pending = f.submit(key);
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    await getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    expect(await wire.readback(key)).toMatchObject({ kind: 'committed' });
    expect((await wire.readback(key, '')).kind).not.toBe('committed');
  } finally {
    kill.disarm();
  }
});

it('DA23 a waiting root backup cannot hold Communication while another ticket owns Core', async () => {
  const { client, f, h } = await setup();
  const root = h.core.dataRoot;
  expect(await client.provisionServerOwner(root, communicationOwner)).toMatchObject({
    state: 'ready',
  });
  const release = await f.pause();
  // Same Core hold, no root waiter yet. Communication has an independent owner.
  await within(client.closeServerOwner(root, 'communication'));
  expect(await client.openServerOwner(root, communicationOwner)).toMatchObject({ state: 'ready' });
  const controller = new AbortController();
  const waiting = observe(
    client.pauseForDataRootBackup(undefined, {
      signal: controller.signal,
      deadline: deadlineFromTimeoutMs(5000),
    })
  );
  try {
    const result = await within(observe(client.closeServerOwner(root, 'communication')));
    expect(result.ok ? 'closed' : (result.error as Error & { code: string }).code).toBe('closed');
  } finally {
    controller.abort();
    release();
    const rootTicket = await waiting;
    if (rootTicket.ok) rootTicket.value();
  }
});
