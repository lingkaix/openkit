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
import { type CoreWriteOwnerRef, freezeCoreWriteCommand } from './core-write-command.js';
import {
  createCommandDecisionCell,
  readDecisionWord,
  tryMainRevoke,
} from './core-write-decision-word.js';
import type {
  CaptureGeneration,
  OpeningGeneration,
  ReaderGeneration,
} from './core-write-lifecycle.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, targetId } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { openCoreDb } from './db.js';
import { createTargetPublicationBarrier } from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  const f = journal(h, randomUUID());
  const inspect = () => client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  await inspect();
  const owner = client.getOpeningRef(f.database)!;
  const barrier = () => ({
    commandClass: 'lifecycle-barrier' as const,
    barrierId: randomUUID(),
    databaseKey: f.database,
    openingGeneration: owner.openingGeneration as OpeningGeneration,
    deadline: deadlineFromTimeoutMs(5000),
    decisionCell: createCommandDecisionCell(),
    crossPortOrder: { causalLaneKey: f.database, barrierEpoch: 1 },
  });
  const command = (key: string, commandId = 987651) => {
    const { input, options } = f.admission(key, undefined, 10000);
    return freezeCoreWriteCommand({
      family: 'host-desired-objects',
      operation: 'core-journal',
      commandId,
      owner,
      ...options,
      payload: { database: f.database, operation: 'core-journal' as const, input },
    });
  };
  return { client, f, h, owner, barrier, command, inspect };
}

it('DA01 a journal body cannot commit under another frozen payload digest', async () => {
  const { f, client, command } = await setup();
  const wire = f.observePosts();
  const { input, options } = f.admission('mixed');
  const originalDigest = command('mixed').inputDigest;
  const second = f.admission('mixed', undefined, 5000, 'b');
  const resume = await f.pause();
  const pending = client.coreJournal(f.database, input, options);
  input.mutation.object.spec = second.input.mutation.object.spec;
  resume();
  await pending;
  const evidence = await wire.readback('mixed', originalDigest);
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
  const { f, client, owner } = await setup();
  let calls = 0;
  const read = await observe(
    client.reader.readSnapshot({
      commandClass: 'read',
      databaseKey: f.database,
      expectedOpeningGeneration: owner.openingGeneration as OpeningGeneration,
      queryName: 'nanohost.desired-object',
      params: {
        get targetId() {
          calls++;
          return targetId;
        },
        objectKey: 'missing',
      },
      deadline: deadlineFromTimeoutMs(5000),
    })
  );
  expect({ calls, served: read.ok && read.value.state === 'value' }).toEqual({
    calls: 0,
    served: false,
  });
});

it('DA04 a pre-crash frozen command cannot post to the replacement incarnation', async () => {
  const { f, client, command } = await setup();
  const old = command('prior');
  const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target('crash')));
  try {
    const pending = f.submit('crash');
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const wire = f.observePosts();
    const result = await client.submitWrite(old);
    expect({
      accepted: result.ok,
      postedTo: wire.posted('prior')[0]?.hostIncarnation,
      row: f.object('prior')?.want,
    }).toEqual({ accepted: false, postedTo: undefined, row: undefined });
  } finally {
    kill.disarm();
  }
});

it('DA05 a stale checkpoint barrier cannot operate on a reopened database', async () => {
  const { f, client, barrier, inspect } = await setup();
  const old = barrier();
  await client.close(f.database);
  await inspect();
  expect(client.getOpeningRef(f.database)!.openingGeneration).toBeGreaterThan(
    old.openingGeneration
  );
  expect(
    await client.submitBarrier({ ...old, barrierKind: 'checkpoint', mode: 'PASSIVE' })
  ).toMatchObject({ ok: false, code: 'generation-mismatch' });
});

it('DA06 a revoked close permit cannot retire the live opening', async () => {
  const { f, client, barrier } = await setup();
  const b = barrier();
  tryMainRevoke(b.decisionCell);
  expect(readDecisionWord(b.decisionCell).state).toBe('REVOKED');
  const result = await client.submitBarrier({
    ...b,
    barrierKind: 'close',
    expectedReaderGeneration: 0 as ReaderGeneration,
    drainReadersBeforeClose: true,
    childAppDatabaseKeys: [],
  });
  expect({ ok: result.ok, retired: !client.getOpeningRef(f.database) }).toEqual({
    ok: false,
    retired: false,
  });
});

function auditCommand(owner: CoreWriteOwnerRef) {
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
  return freezeCoreWriteCommand({
    family: 'audit-and-auth',
    operation: 'boot-audit',
    commandId: 999001,
    owner,
    deadline: deadlineFromTimeoutMs(5000),
    originalKey: { kind: 'receipt', scope: owner.databaseKey, key: input.id },
    payload: { operation: 'boot-audit' as const, database: owner.databaseKey, input },
  });
}

it('DA07 losing just the final ACK cannot turn Audit-only into a product write', async () => {
  const { client, owner } = await setup();
  const cmd = auditCommand(owner);
  const emit = Worker.prototype.emit;
  let removed = 0;
  let attemptId: number | undefined;
  const stop = observeCoreWriteEntry((event) => {
    if (
      event.kind === 'post' &&
      event.operation === 'boot-audit' &&
      event.originalKey.key === cmd.originalKey.key
    )
      attemptId = event.attemptId;
  });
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
    const result = await client.submitWrite(cmd);
    expect(attemptId).toBeDefined();
    expect(removed).toBe(1);
    expect({ ok: result.ok, product: result.ack?.productWritten }).not.toEqual({
      ok: true,
      product: true,
    });
  } finally {
    stop();
    fault.mockRestore();
  }
});

it('DA08 two late ACKs for different attempts cannot be merged after ID reuse', async () => {
  const { f, client, owner } = await setup();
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
      const cmd = freezeCoreWriteCommand({
        family: 'host-desired-objects',
        operation: 'core-journal',
        commandId: 987654,
        owner,
        ...options,
        payload: { database: f.database, operation: 'core-journal' as const, input },
      });
      const loss = arm((s) => s.armDropReplyKeepWorkerAlive(f.target(id)));
      try {
        const pending = client.submitWrite(cmd);
        const dropped = await within(loss.dropped);
        expect(await pending).toMatchObject({ ok: false, outcome: { outcomeClass: 'unknown' } });
        expect(dropped.originalKey.key).toBe(id);
      } finally {
        loss.deliverLateReply();
        await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false));
        loss.disarm();
      }
    }
    expect(acks).toHaveLength(2);
  } finally {
    stop();
  }
});

it('DA09 a permanently missing ACK leads to actual writer exit without caller intervention', async () => {
  const { f, client } = await setup();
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
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    loss.disarm();
  }
});

it('DA10 exact replay of a decided SQL command cannot apply its effect twice', async () => {
  const { client, owner, f, h } = await setup();
  await client.write(f.database, [
    { mode: 'run', sql: 'CREATE TABLE replay_check (n INTEGER)', parameters: [] },
  ]);
  const insert = (commandId: number) =>
    freezeCoreWriteCommand({
      family: 'workspace-write',
      operation: 'write',
      commandId,
      owner,
      deadline: deadlineFromTimeoutMs(5000),
      originalKey: { kind: 'receipt', scope: f.database, key: 'insert-once' },
      payload: {
        operation: 'write' as const,
        database: f.database,
        statements: [
          { mode: 'run' as const, sql: 'INSERT INTO replay_check VALUES (1)', parameters: [] },
        ],
      },
    });
  const first = insert(999002);
  const second = insert(999003);
  expect(first.inputDigest).toBe(second.inputDigest);
  expect((await client.submitWrite(first)).ok).toBe(true);
  const replay = await client.submitWrite(second);
  const rows = h.core.sqlite.prepare('SELECT COUNT(*) FROM replay_check').pluck().get();
  const receipts = h.core.sqlite
    .prepare("SELECT count(*) FROM idempotency_requests WHERE request_id='insert-once'")
    .pluck()
    .get();
  expect({ rows, receipts, replay: replay.ok }).toEqual({ rows: 1, receipts: 1, replay: true });
});

it('DA11 a fresh writer lifetime cannot reuse an unrelated SQL receipt from the previous lifetime', async () => {
  const { h, f } = await setup();
  const outcomes: boolean[] = [];
  const keys: string[] = [];
  for (const name of ['first_table', 'second_table']) {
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
            sql: 'CREATE TABLE ' + name + ' (n INTEGER)',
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
  const { client, owner, h } = await setup();
  const cmd = auditCommand(owner);
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({
      databaseKey: cmd.databaseKey,
      operation: cmd.operation,
      originalKey: cmd.originalKey,
    })
  );
  try {
    const pending = client.submitWrite(cmd);
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, outcome: { outcomeClass: 'unknown' } });
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const count = h.core.sqlite
      .prepare('SELECT count(*) FROM audit_events WHERE audit_event_id=?')
      .pluck()
      .get(cmd.originalKey.key);
    expect(count).toBe(1);
    const read = await client.reconciler.readbackByOriginalKey({
      databaseKey: cmd.databaseKey,
      originalKey: cmd.originalKey,
      inputDigest: cmd.inputDigest,
    });
    expect(read.kind).not.toBe('proved-not-committed');
  } finally {
    kill.disarm();
  }
});

it('DA13 an open execution does not prove a different receipt and digest committed', async () => {
  const { client, f, h } = await setup();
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
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const read = await client.reconciler.readbackByOriginalKey({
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
  const { client, h, barrier } = await setup();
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
  const cut = {
    databaseKey,
    openingGeneration: client.getOpeningRef(databaseKey)!.openingGeneration as OpeningGeneration,
    cutId: randomUUID(),
    workspaceId,
    captureGeneration: 1 as CaptureGeneration,
  };
  try {
    await within(pause.reached);
    const acquire = client.submitBarrier({
      ...barrier(),
      ...cut,
      barrierKind: 'capture-cut',
      deadline: deadlineFromTimeoutMs(80),
      enrolledChildAppIds: [],
      rawCaptureExcludesColdOpen: false,
    });
    await delay(200);
    pause.release();
    const result = await within(acquire);
    if (result.ok)
      await client.submitBarrier({
        ...barrier(),
        ...cut,
        barrierKind: 'capture-cut-release',
        bypassesOwnPause: true,
        reason: 'completed',
      });
    expect(result.ok).toBe(false);
  } finally {
    pause.disarm();
    await pending;
  }
});

it('DA17 revoked open barrier cannot migrate a fresh Core using another cell', async () => {
  const { client, h, barrier } = await setup();
  const dataRoot = join(h.core.dataRoot, 'fresh');
  const core = openCoreDb(dataRoot);
  try {
    const scope = nativeProductScope(dataRoot, { kind: 'server' });
    const databaseKey = 'core:' + scope.path;
    const tables = () =>
      core.sqlite.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table'").pluck().get();
    const prior = tables();
    const b = barrier();
    tryMainRevoke(b.decisionCell);
    const result = await client.submitBarrier({
      ...b,
      databaseKey,
      barrierKind: 'open',
      hostIndex: 0,
      crossPortOrder: { barrierEpoch: 1 },
      readOnlyProbeOnRefusal: false,
      forbidSyntheticReplacement: true,
      openInput: {
        database: databaseKey,
        operation: 'open',
        path: scope.path,
        create: false,
        initialize: 'core',
        dataRoot,
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      },
    });
    expect({
      ok: result.ok,
      tables: tables(),
      permit: readDecisionWord(b.decisionCell).state,
    }).toEqual({ ok: false, tables: prior, permit: 'REVOKED' });
  } finally {
    core.sqlite.close();
  }
});

it('DA18 receipt readback must compare the entire original key even across colon boundaries', async () => {
  const { owner, f, client } = await setup();
  const cmd = freezeCoreWriteCommand({
    family: 'workspace-write',
    operation: 'write',
    commandId: 910012,
    owner,
    deadline: deadlineFromTimeoutMs(5000),
    originalKey: { kind: 'receipt', scope: 'project:a', key: 'b' },
    payload: {
      operation: 'write' as const,
      database: f.database,
      statements: [
        { mode: 'run' as const, sql: 'CREATE TABLE one_scope (n INTEGER)', parameters: [] },
      ],
    },
  });
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({
      databaseKey: f.database,
      operation: 'write',
      originalKey: cmd.originalKey,
    })
  );
  try {
    const pending = client.submitWrite(cmd);
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, outcome: { outcomeClass: 'unknown' } });
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const read = await client.reconciler.readbackByOriginalKey({
      databaseKey: f.database,
      originalKey: { kind: 'receipt', scope: 'project', key: 'a:b' },
      inputDigest: cmd.inputDigest,
    });
    expect(read.kind).not.toBe('committed');
  } finally {
    kill.disarm();
  }
});

it('DA19 one writer exit is not proof that its replacement has ended', async () => {
  const { client, f } = await setup();
  const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target('prior-exit')));
  const wire = f.observePosts();
  try {
    const lost = f.submit('prior-exit');
    const ended = await within(kill.killed);
    await lost;
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('new-writer')));
    const controller = new AbortController();
    const current = f.submit('new-writer', controller.signal);
    try {
      await within(pause.reached);
      controller.abort();
      expect(await current).toMatchObject({ ok: false });
    } finally {
      pause.release();
      pause.disarm();
    }
    (await within(f.pause()))();
    expect(wire.writer('new-writer').threadId).toBeGreaterThan(0);
    expect(wire.posted('new-writer')[0]?.hostIncarnation).not.toBe(ended.hostIncarnation);
    const read = await wire.readback('new-writer');
    expect(read.kind).toBe('still-unknown');
  } finally {
    kill.disarm();
  }
});

it('DA20 the receipt owner prunes acknowledged SQL writes after the replay window', async () => {
  const { client, f, h } = await setup();
  const probe = freezeCoreWriteCommand({
    family: 'workspace-write',
    operation: 'write',
    commandId: 981023,
    owner: client.getOpeningRef(f.database)!,
    deadline: deadlineFromTimeoutMs(5000),
    originalKey: { kind: 'receipt', scope: f.database, key: 'expired-sql' },
    payload: {
      operation: 'write' as const,
      database: f.database,
      statements: [
        { mode: 'run' as const, sql: 'CREATE TABLE prune_probe (n INTEGER)', parameters: [] },
      ],
    },
  });
  expect((await client.submitWrite(probe)).ok).toBe(true);
  const read = () =>
    h.core.sqlite
      .prepare(`SELECT expires_at FROM idempotency_requests
    WHERE command_name='core-write.receipt' AND request_id='expired-sql'`)
      .pluck()
      .get();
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
});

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
  const { client, f } = await setup();
  const wire = f.observePosts();
  const key = 'no-digest';
  const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target(key)));
  try {
    const pending = f.submit(key);
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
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
