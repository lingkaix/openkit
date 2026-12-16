// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import type { HostSandboxObjectSpec } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { createDemoStore, DEMO_WORKSPACE_ID as workspaceId } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import { type CoreWriteEntryObservation, observeCoreWriteEntry } from './core-write-test-points.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, inventory, physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import {
  abortPending,
  arm,
  journal,
  observe,
  observeAcknowledgedNativeFrames,
  watchDecision,
  within,
} from './core-write-witness-journal.fixture.js';
import { transport } from './core-write-witness-transport.fixture.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { createTargetPublicationBarrier } from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

function observeEntries() {
  const events: CoreWriteEntryObservation[] = [];
  onTestFinished(
    observeCoreWriteEntry((e) => {
      events.push(e);
    })
  );
  const posted = (id: string) =>
    events.filter(
      (e) => e.kind === 'post' && e.originalKey.key === id && e.originalKey.scope === targetId
    );
  return { events, posted };
}

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  const f = journal(h, randomUUID());
  // The journal session is a distinct connection. The writer admits it only after the slot is registered.
  h.storage.publicationBarrier?.registerActiveConnection(
    f.admission('session').options.expectedTenure
  );
  await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  const owner = h.storage.v2?.coreOpening;
  if (!owner) throw new Error('Core opening is not admitted.');
  return { client, f, h, owner };
}

it('RA01 snapshot entry refuses a request class with an accessor before reading it', async () => {
  const { f, client, owner } = await setup();
  let calls = 0;
  class Request {
    readonly commandClass = 'read' as const;
    get databaseKey() {
      calls++;
      return f.database;
    }
    readonly expectedOpeningGeneration = owner.openingGeneration as OpeningGeneration;
    readonly queryName = 'nanohost.desired-object' as const;
    readonly params = { targetId, objectKey: 'missing' };
    readonly deadline = deadlineFromTimeoutMs(5000);
  }
  await observe(client.reader.readSnapshot(new Request()));
  expect(calls).toBe(0);
});

it('RA02 readback never evaluates caller getters on the evidence request', async () => {
  const { f, client } = await setup();
  let calls = 0;
  await observe(
    client.reconciler.readbackByOriginalKey({
      databaseKey: f.database,
      originalKey: f.target('evidence').originalKey,
      get inputDigest() {
        calls++;
        return 'd'.repeat(64);
      },
    })
  );
  expect(calls).toBe(0);
});

it('RA03 overlapping command IDs cannot strand an earlier caller beyond its deadline', async () => {
  const { f, client } = await setup();
  const wire = observeEntries();
  const submit = () => {
    const { input, options } = f.admission('overlap', undefined, 900);
    return client.coreJournalClassified(f.database, input, options);
  };
  const release = await f.pause();
  const a = submit();
  const b = submit();
  release();
  const bounded = async (pending: Promise<unknown>) =>
    Promise.race([pending.then(() => 'settled'), delay(2000, 'stranded')]);
  const results = await Promise.all([bounded(a), bounded(b)]);
  expect(results).toEqual(['settled', 'settled']);
  const attempts = wire.events.filter((e) => e.kind === 'post' && e.originalKey.key === 'overlap');
  expect(attempts).toHaveLength(2);
  expect(new Set(attempts.map((e) => e.kind !== 'readback' && e.attemptId)).size).toBe(2);
}, 10000);

async function sqlSetup(large = false) {
  const context = await setup();
  const { client, f, h } = context;
  await client.write(f.database, [
    { mode: 'run', sql: 'CREATE TABLE replay_probe (n INTEGER)', parameters: [] },
  ]);
  const originalKey = { kind: 'receipt' as const, scope: f.database, key: 'replay-probe' };
  const { events } = observeEntries();
  const posts = () =>
    events.filter(
      (e) => e.kind === 'post' && e.operation === 'write' && e.originalKey.key === originalKey.key
    );
  const insert = (signal?: AbortSignal) =>
    client.write(
      f.database,
      [
        { mode: 'run', sql: 'INSERT INTO replay_probe VALUES (1)', parameters: [] },
        {
          mode: 'get',
          sql: large ? "SELECT printf('%070000d',1) AS n" : 'SELECT 1 AS n',
          parameters: [],
        },
      ],
      undefined,
      { originalKey, signal, deadline: deadlineFromTimeoutMs(5000) }
    );
  const count = () => h.core.sqlite.prepare('SELECT COUNT(*) FROM replay_probe').pluck().get();
  return { ...context, originalKey, insert, count, posts };
}

// SUP-W1-RECEIPT-WRITERS-1214: even a proved absence at Main cannot authorize an effect.
it('the worker rechecks idempotency_requests after a competing commit overtakes Main’s absent read', async () => {
  const { client, f, h, originalKey, posts, count, insert } = await sqlSetup();
  const databaseKey = f.database;
  const receipts = () =>
    h.core.sqlite
      .prepare(
        "SELECT input_hash FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=?"
      )
      .pluck()
      .all(originalKey.key);
  const verify = watchDecision(databaseKey, 'write');
  const caller = new AbortController();
  const pause = arm((s) =>
    s.pauseWorkerAt('before-deciding-cas', { databaseKey, operation: 'write', originalKey })
  );
  const aborted = observe(insert(caller.signal));
  try {
    await within(pause.reached);
    caller.abort();
  } finally {
    pause.release();
    pause.disarm();
    await within(aborted);
  }
  expect(await aborted).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
  expect(posts()).toHaveLength(1);
  const post = posts()[0]!;
  if (post.kind !== 'post') throw new Error('missing original attempt');
  await verify(post.attemptId);
  const inputDigest = post.inputDigest;
  const read = () =>
    client.reconciler.readbackByOriginalKey({ databaseKey, originalKey, inputDigest });
  const resume = Promise.withResolvers<void>();
  const absent = read();
  const retry = (async () => {
    const observed = await absent;
    await resume.promise;
    if (observed.kind !== 'proved-not-committed') throw new Error('missing absence proof');
    return insert();
  })();
  try {
    expect(await absent).toMatchObject({ kind: 'proved-not-committed', originalKey, inputDigest });
    expect(count()).toBe(0);
    expect(receipts()).toEqual([]);
    const winner = await insert();
    expect(winner.disposition).toBe('committed');
    expect(count()).toBe(1);
    expect(receipts()).toEqual([inputDigest]);
    resume.resolve();
    const replay = await retry;
    expect(replay.disposition).toBe('exact-replay');
    expect(replay.results).toEqual(winner.results);
  } finally {
    resume.resolve();
    await Promise.allSettled([retry]);
  }
  expect(posts().map((e) => e.inputDigest)).toEqual([inputDigest, inputDigest, inputDigest]);
  expect(count()).toBe(1);
  expect(receipts()).toEqual([inputDigest]);
  expect(await read()).toMatchObject({ kind: 'committed', originalKey, inputDigest });
}, 15000);

it('the worker rechecks lifecycle_original_commits after a competing commit overtakes Main’s absent read', async () => {
  const { h, client, native } = await closeSetup();
  const path = serverStoragePath(h.core.dataRoot, 'nanohost');
  const databaseKey = 'server-owner:' + path;
  const db = new Database(path, { fileMustExist: true });
  onTestFinished(() => {
    db.close();
  });
  db.exec(`CREATE TABLE race_probe(ready INTEGER);
 CREATE TRIGGER count_close AFTER UPDATE OF ready ON nanohost_runtime_targets BEGIN
 INSERT INTO race_probe VALUES (NEW.ready); END;`);
  const occurrenceKey = 'close-disconnected:' + targetId + ':1:' + randomUUID();
  const originalKey = {
    kind: 'transport-occurrence' as const,
    scope: targetId,
    key: occurrenceKey,
  };
  const receipts = () =>
    db
      .prepare(
        "SELECT receipt_digest FROM lifecycle_original_commits WHERE object_name='CoreWriteReceipt' AND request_id=?"
      )
      .pluck()
      .all(occurrenceKey);
  const effects = () => db.prepare('SELECT ready FROM race_probe').pluck().all();
  const { events } = observeEntries();
  const posts = () =>
    events.filter(
      (e) =>
        e.kind === 'post' && e.databaseKey === databaseKey && e.originalKey.key === occurrenceKey
    );
  const submit = (
    owner: typeof native,
    signal?: AbortSignal,
    observedAuthorityGeneration: number | null = null
  ) =>
    owner.submitTargetClose({
      targetId,
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5000),
      liveControl: { signal },
      closeIdentity: {
        entry: 'close-disconnected',
        originalOccurrenceKey: occurrenceKey,
        closedGeneration: 1,
        observedAuthorityGeneration,
      },
    });
  const verify = watchDecision(databaseKey, 'nanohost-owner');
  const caller = new AbortController();
  const pause = arm((s) =>
    s.pauseWorkerAt('before-deciding-cas', {
      databaseKey,
      operation: 'nanohost-owner',
      originalKey,
    })
  );
  const aborted = submit(native, caller.signal);
  try {
    await within(pause.reached);
    caller.abort();
  } finally {
    pause.release();
    pause.disarm();
    await within(aborted);
  }
  expect(await aborted).toMatchObject({ ok: false });
  expect(posts()).toHaveLength(1);
  const post = posts()[0]!;
  if (post.kind !== 'post') throw new Error('no Native post');
  await verify(post.attemptId);
  const inputDigest = post.inputDigest;
  const read = () =>
    client.reconciler.readbackByOriginalKey({ databaseKey, originalKey, inputDigest });
  const bound = await client.bindAdmittedNanoHostOwnerV2({
    dataRoot: h.core.dataRoot,
    publicationBarrier: createTargetPublicationBarrier({
      revokeConnectionCommands: (id) => client.revokeConnectionCommands(id),
    }),
  });
  if (bound.state !== 'ready') throw new Error('Native reopen failed');
  const absent = read();
  const resume = Promise.withResolvers<void>();
  const retry = (async () => {
    const observed = await absent;
    await resume.promise;
    if (observed.kind !== 'proved-not-committed') throw new Error('missing absence proof');
    return submit(bound.value);
  })();
  try {
    expect(await absent).toMatchObject({ kind: 'proved-not-committed', originalKey, inputDigest });
    expect(receipts()).toEqual([]);
    expect(effects()).toEqual([]);
    // The competing caller observed authority at generation 1. The pending caller had no authority observation.
    const winner = await submit(bound.value, undefined, 1);
    expect(winner).toMatchObject({ ok: true, writeDisposition: 'committed' });
    expect(effects()).toEqual([0]);
    const committedDigest = posts()[1]!.inputDigest;
    expect(receipts()).toEqual([committedDigest]);
    resume.resolve();
    const replay = await retry;
    expect(replay).toMatchObject({
      ok: false,
      outcome: { outcomeClass: 'refused', domainCode: 'input-conflict', productWritten: false },
    });
  } finally {
    resume.resolve();
    await Promise.allSettled([retry]);
  }
  expect(posts()).toHaveLength(3);
  const committedDigest = posts()[1]!.inputDigest;
  expect(posts()[2]!.inputDigest).not.toBe(committedDigest);
  expect(effects()).toEqual([0]);
  expect(receipts()).toEqual([committedDigest]);
  expect(
    await client.reconciler.readbackByOriginalKey({
      databaseKey,
      originalKey,
      inputDigest: committedDigest,
    })
  ).toMatchObject({ kind: 'committed', originalKey, inputDigest: committedDigest });
}, 15000);

it('RA06 an exact replay has its own outcome and does not claim a new product write', async () => {
  const { insert, count } = await sqlSetup();
  const first = await insert();
  expect(first.disposition).toBe('committed');
  const replay = await insert();
  expect(count()).toBe(1);
  expect(replay.disposition).toBe('exact-replay');
  expect(replay.results).toEqual(first.results);
});

it('a lost SQL ACK replays the same original key without another insert', async () => {
  const { client, f, originalKey, insert, count, posts } = await sqlSetup();
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey: f.database, operation: 'write', originalKey })
  );
  try {
    const pending = observe(insert());
    const ended = await within(kill.killed);
    kill.disarm();
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    expect(count()).toBe(1);
    expect(await observe(insert())).toMatchObject({
      ok: true,
      value: { disposition: 'exact-replay', replyNotRetained: false },
    });
    expect(count()).toBe(1);
    expect(posts().map((e) => e.originalKey)).toEqual([originalKey, originalKey]);
    expect(posts()[1]!.inputDigest).toBe(posts()[0]!.inputDigest);
  } finally {
    kill.disarm();
  }
}, 15000);

it('a keyless SQL write with a lost ACK stays unknown after COMMITTED', async () => {
  const { client, f, h, count } = await sqlSetup();
  const { events } = observeEntries();
  const receipts = () =>
    h.core.sqlite
      .prepare(
        "SELECT request_key FROM idempotency_requests WHERE command_name='core-write.receipt' ORDER BY request_key"
      )
      .pluck()
      .all();
  const before = receipts();
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey: f.database, operation: 'write' })
  );
  try {
    const pending = observe(
      client.write(f.database, [
        { mode: 'run', sql: 'INSERT INTO replay_probe VALUES (1)', parameters: [] },
      ])
    );
    const ended = await within(kill.killed);
    kill.disarm();
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    expect(count()).toBe(1);
    expect.soft(receipts()).toEqual(before);
    const posts = events.filter(
      (e) => e.kind === 'post' && e.operation === 'write' && e.databaseKey === f.database
    );
    expect(posts).toHaveLength(1);
    const { originalKey, inputDigest } = posts[0]!;
    expect(originalKey).toEqual(ended.originalKey);
    expect(
      await client.reconciler.readbackByOriginalKey({
        databaseKey: f.database,
        originalKey,
        inputDigest,
      })
    ).toMatchObject({
      kind: 'still-unknown',
      reason: 'decided-without-receipt',
      originalKey,
    });
    expect(count()).toBe(1);
  } finally {
    kill.disarm();
  }
}, 15000);

it('RA07 an oversized cached SQL reply cannot cause the mutation to run twice', async () => {
  const { insert, count, posts } = await sqlSetup(true);
  const first = await insert();
  expect(first.disposition).toBe('committed');
  const selected = first.results?.[1];
  if (selected?.mode !== 'get') throw new Error('Missing oversized result');
  expect(selected.row?.n).toHaveLength(70_000);
  expect(count()).toBe(1);
  const replay = await insert();
  expect(posts()).toHaveLength(2);
  expect(posts()[0]!.inputDigest).toBe(posts()[1]!.inputDigest);
  expect(count()).toBe(1);
  expect(replay).toMatchObject({
    disposition: 'exact-replay',
    replyNotRetained: true,
    results: null,
  });
});

it('RA10 an advance under an admission key must not bypass digest conflict', async () => {
  const { client, f } = await setup();
  const id = 'same-key';
  const first = f.admission(id);
  expect((await first.send()).ok).toBe(true);
  const { options } = f.admission(id);
  expect(options.originalKey).toEqual(first.options.originalKey);
  const result = await observe(
    client.coreJournal(
      f.database,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'advance-want',
          advanceRequestId: 'advance-same-key',
          targetId,
          objectId: id,
          want: 'absent',
        },
      },
      options
    )
  );
  expect({ ok: result.ok, want: f.object(id)?.want }).toEqual({ ok: false, want: 'run' });
});

it('RA13 a second stage plan cannot replace the revoked decision of a journal submission', async () => {
  const { f, client } = await setup();
  const { input, options } = f.admission('revoked-primary');
  const abort = new AbortController();
  abort.abort();
  const result = await observe(
    client.coreJournal(f.database, input, { ...options, signal: abort.signal })
  );
  await abortPending(f, f.database, 'core-journal', (signal) =>
    client.coreJournal(f.database, input, { ...options, signal })
  );
  expect({
    ok: result.ok,
    revoked: abort.signal.aborted,
    row: f.object('revoked-primary')?.want,
  }).toEqual({ ok: false, revoked: true, row: undefined });
});

it('RA14 generated and explicit SQL keys share a digest for the same key and body', async () => {
  const { f, client, h } = await setup();
  const { events } = observeEntries();
  const statements = [
    {
      mode: 'run' as const,
      sql: 'CREATE TABLE IF NOT EXISTS cross_entry (n INTEGER)',
      parameters: [],
    },
  ];
  await client.write(f.database, statements);
  const first = events.find(
    (e) => e.kind === 'post' && e.operation === 'write' && e.databaseKey === f.database
  );
  if (!first) throw new Error('Missing first SQL post');
  // Ruling 4: a generated attempt key leaves no receipt. Its first explicit use
  // becomes replayable, and all three submissions must digest the same SQL.
  const receipts = () =>
    h.core.sqlite
      .prepare(
        "SELECT input_hash FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=?"
      )
      .pluck()
      .all(first.originalKey.key);
  expect(receipts()).toEqual([]);
  const keyed = () =>
    client.write(f.database, statements, undefined, { originalKey: first.originalKey });
  expect((await keyed()).disposition).toBe('committed');
  expect(receipts()).toEqual([first.inputDigest]);
  const result = await keyed();
  expect(receipts()).toEqual([first.inputDigest]);
  const attempts = events.filter(
    (e) => e.kind === 'post' && e.operation === 'write' && e.databaseKey === f.database
  );
  expect(attempts).toHaveLength(3);
  for (const event of attempts.slice(1)) {
    expect(event.originalKey).toEqual(first.originalKey);
    expect(event.inputDigest).toBe(first.inputDigest);
  }
  expect(
    h.core.sqlite
      .prepare("SELECT count(*) FROM sqlite_schema WHERE name='cross_entry'")
      .pluck()
      .get()
  ).toBe(1);
  expect(result.disposition).toBe('exact-replay');
});

const imageDigest = `sha256:${'d'.repeat(64)}`;

function makeSandboxSpec(incarnationId: string, deleteRequestId: string): HostSandboxObjectSpec {
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId: 'att_ds_1',
    leaseId: 'att_ds_1',
    packageSnapshotId: 'pkg_ds',
    backendSessionId: incarnationId,
    originPhysicalEpoch: physicalEpoch,
    createRequestId: '1'.repeat(64),
    deleteRequestId,
    imageDigest: imageDigest,
    sandboxBindingRef: `bind-${incarnationId}`,
    sandboxIntegrationBindingRef: `int-${incarnationId}`,
    policyIntent: { additionalNetworkEndpoints: [], additionalFilesystemGrants: [] },
    storage: {
      attachmentGeneration: 1,
      layoutDigest: imageDigest,
      scopeDigest: imageDigest,
      storageRef: `wst_${incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `vol_${incarnationId}` }],
    },
  };
}

async function allocationData(core: Awaited<ReturnType<typeof host>>['core']) {
  const store = createTestStore({ dataRoot: core.dataRoot });
  const ownerUserId = ensureLocalUser(core);
  const triggerActor = { kind: 'user' as const, id: ownerUserId };
  const { id: workspaceId } = await store.createWorkspace('Idle resident');
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Cleanup');
  const turnId = allocateEntityId('tu');
  const launchId = 'launch_01950000-0000-7000-8000-000000000015';
  const lineage = { workspaceId, threadId, turnId };
  const admission = createSchedulerAdmissionEntry(core, {
    ...lineage,
    queueEntryId: 'queue-witness',
    backendId: 'nanohost',
    triggerActor,
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: 'in_witness',
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(core, {
    entry: admission,
    preparationInput: {},
  });
  const sandboxId = allocateEntityId('sbxi');
  const sandboxBindingRef = `binding-${sandboxId}`;
  const packageSnapshotId = 'pkg-idle';
  bindSchedulerExecutionAttemptSession(core, { attemptId, launchId });
  finalizeSchedulerExecutionAttemptInput(core, {
    attemptId,
    inputRef: packageSnapshotId,
    bindingRef: sandboxBindingRef,
  });
  const spec = {
    ...makeSandboxSpec(sandboxId, '2'.repeat(64)),
    attemptId,
    leaseId: attemptId,
    sandboxBindingRef,
    packageSnapshotId,
  };

  const step = () =>
    core.sqlite
      .prepare(
        'SELECT phase,state FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE execution_id=?'
      )
      .get(`sandbox-allocation:${spec.createRequestId}`);
  return { spec, sandboxId, step };
}

it('RA15 concurrent retries of one Turn Sandbox allocation have one receipt digest', async () => {
  const { f, h, client } = await setup();
  const { spec, sandboxId, step } = await allocationData(h.core);
  const wire = observeEntries();
  const resume = await f.pause();
  const journalEntry = vi.spyOn(client, 'coreJournal');
  const submit = () => observe(h.exchange.admitSandboxObject({ spec }));
  const first = submit();
  let second: ReturnType<typeof submit>;
  try {
    // Hold the writer until both callers have entered the journal.
    await vi.waitFor(() => expect(journalEntry).toHaveBeenCalledTimes(1), { timeout: 4000 });
    await delay(10);
    second = submit();
    await vi.waitFor(() => expect(journalEntry).toHaveBeenCalledTimes(2), { timeout: 4000 });
  } finally {
    resume();
    journalEntry.mockRestore();
  }
  const outcomes = await Promise.all([first, second]);
  // A sequential retry observes the committed object. It must use the same deciding receipt.
  const sequential = await submit();
  expect(sequential.ok).toBe(true);
  const posted = wire.posted(sandboxId);
  expect(posted.length).toBeGreaterThan(0);
  expect(step()).toMatchObject({ phase: 'open', state: 'intent' });
  const receipt = h.core.sqlite
    .prepare(
      "SELECT input_hash FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=?"
    )
    .pluck()
    .all(sandboxId);
  expect(receipt).toEqual([posted[0]!.inputDigest]);
  expect({
    ok: outcomes.map((r) => r.ok),
    digests: new Set(posted.map((p) => p.inputDigest)).size,
    stored: h.object(sandboxId)?.want,
  }).toEqual({ ok: [true, true], digests: 1, stored: 'run' });
}, 15000);

it('RA17 a posted journal command obeys connection revocation before the deciding CAS', async () => {
  const { f, client } = await setup();
  const id = 'frozen-live';
  const { input, options } = f.admission(id);
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(id)));
  const pending = client.coreJournalClassified(f.database, input, options);
  try {
    await within(pause.reached);
    const revoked = client.revokeConnectionCommands(options.expectedTenure.connectionId);
    pause.release();
    const { result } = await pending;
    expect({ revoked, ok: result.ok, row: f.object(id)?.want }).toEqual({
      revoked: 1,
      ok: false,
      row: undefined,
    });
  } finally {
    pause.release();
    pause.disarm();
    await pending;
  }
});

it('RA18 checkpoint cannot execute with an expired stage permit', async () => {
  const { f, client } = await setup();
  const { events } = observeEntries();
  const deadline = deadlineFromTimeoutMs(1);
  await delay(15);
  const result = await observe(client.checkpoint(f.database, { deadline }));
  const cut = events.length;
  await client.checkpoint(f.database);
  const isCheckpoint = (e: CoreWriteEntryObservation) =>
    e.kind === 'post' && e.operation === 'checkpoint';
  expect(events.slice(cut).some(isCheckpoint)).toBe(true);
  expect({ ok: result.ok, posted: events.slice(0, cut).some(isCheckpoint) }).toEqual({
    ok: false,
    posted: false,
  });
});

it('RA25 the first exposing Sync cannot write under an existing key for another body', async () => {
  const { client, f } = await setup();
  const key = '7'.repeat(64);
  const admission = f.admission(key);
  expect((await admission.send()).ok).toBe(true);
  expect(f.object(key)?.everContacted).toBe(false);
  const sync = await observe(
    client.coreJournal(
      f.database,
      {
        kind: 'host-desired-objects',
        mutation: {
          kind: 'apply-sync',
          targetId,
          inventory: JSON.parse(inventory().toString()),
        },
      },
      admission.options
    )
  );
  expect({ ok: sync.ok, exposed: f.object(key)?.everContacted }).toEqual({
    ok: false,
    exposed: false,
  });
});

it('RA26 checkpoint cannot invoke an accessor on a nested caller stage permit', async () => {
  const { client, f } = await setup();
  let reads = 0;
  const options = {
    deadline: deadlineFromTimeoutMs(5000),
    stagePermit: {
      get decisionCell() {
        reads++;
        throw new Error('nested control accessor ran');
      },
    },
  };
  await observe(client.checkpoint(f.database, options));
  expect(reads).toBe(0);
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

it('RA04 a stale session occurrence cannot close the current generation', async () => {
  const { h, f, native, publicationBarrier } = await closeSetup();
  expect(await h.allocate()).toMatchObject({ state: 'ready' });
  expect(await h.ready(2)).toMatchObject({ state: 'ready' });
  const expectedTenure = { ...f.admission('gen2').options.expectedTenure, connectionGeneration: 2 };
  publicationBarrier.registerActiveConnection(expectedTenure);
  expect(h.target()).toMatchObject({ ready: true, connectionGeneration: 2 });
  const result = await native.submitTargetClose({
    targetId,
    expectedTenure,
    deadline: deadlineFromTimeoutMs(5000),
    closeIdentity: {
      entry: 'session-close',
      originalOccurrenceKey: `session-close:${targetId}:1:${randomUUID()}`,
      closedGeneration: 2,
      observedAuthorityGeneration: null,
    },
  });
  expect({ ok: result.ok, current: h.target()?.ready }).toEqual({ ok: false, current: true });
});

it('RA05 a revoked waiting backup barrier cannot acquire a hold on release', async () => {
  const { f, client } = await setup();
  const release = await f.pause();
  const caller = new AbortController();
  const pending = observe(client.pauseForDataRootBackup(f.database, { signal: caller.signal }));
  caller.abort();
  release();
  const result = await within(pending);
  if (result.ok) result.value();
  expect(caller.signal.aborted).toBe(true);
  expect(result).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
  (await within(f.pause()))();
});

it('RA12 a command minted by a retired client cannot run on a later opening with a reused generation', async () => {
  const { h, f } = await setup();
  const frames = observeAcknowledgedNativeFrames();
  const start = async () => {
    await shutdownControlStoreWorkerClient();
    const c = getControlStoreWorkerClient();
    await c.runtimePolicyPublication(h.core, { kind: 'inspect' });
    return c;
  };
  const old = await start();
  const initialOpens = frames.acknowledgedOpens(f.database);
  const ownerGeneration = initialOpens.at(-1)?.openingGeneration;
  if (typeof ownerGeneration !== 'number') throw new Error('Opening generation unavailable');
  // PriorCommand rules out shipping a frozen command to another client.
  // Retain the original public operation with its original receiver instead.
  const write = old.write.bind(
    old,
    f.database,
    [{ mode: 'run', sql: 'CREATE TABLE stale_owner(n INTEGER)', parameters: [] }],
    undefined,
    { originalKey: { kind: 'receipt', scope: f.database, key: 'old-opening' } }
  );
  const current = await start();
  expect(current).not.toBe(old);
  const reopenedOpens = frames.acknowledgedOpens(f.database);
  expect(
    reopenedOpens.length > initialOpens.length ? reopenedOpens.at(-1)?.openingGeneration : undefined
  ).toBe(ownerGeneration);
  const result = await observe(write());
  const rows = h.core.sqlite
    .prepare("SELECT count(*) FROM sqlite_schema WHERE name='stale_owner'")
    .pluck()
    .get();
  expect({ ok: result.ok, rows }).toEqual({ ok: false, rows: 0 });
});

it('RA16 a worker stalled before the deciding CAS stays supervised after expiry', async () => {
  const { f } = await setup();
  const wire = f.observePosts();
  const id = 'expired-before-cas';
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(id)));
  const pending = f.submit(id, undefined, 800);
  try {
    await within(pause.reached);
    const writer = wire.writer(id);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
    await vi.waitFor(() => expect(writer.threadId).toBe(-1), { timeout: 3500 });
  } finally {
    pause.release();
    pause.disarm();
  }
}, 10000);

it('RA19 an active connection cannot be closed by a different connection in the same generation', async () => {
  const { h, f, publicationBarrier, native } = await closeSetup();
  const current = f.admission('active').options.expectedTenure;
  publicationBarrier.registerActiveConnection(current);
  const different = { ...current, connectionId: randomUUID() };
  expect(publicationBarrier.isOriginalConnectionCurrent(different)).toBe(false);
  const result = await native.submitTargetClose({
    targetId,
    expectedTenure: different,
    deadline: deadlineFromTimeoutMs(5000),
    closeIdentity: {
      entry: 'session-close',
      originalOccurrenceKey: `session-close:${targetId}:1:${different.connectionId}`,
      closedGeneration: 1,
      observedAuthorityGeneration: null,
    },
  });
  expect({ ok: result.ok, current: h.target()?.ready }).toEqual({ ok: false, current: true });
});

it('RA21 a root waiter cannot prevent a capture on a different database', async () => {
  const { client, h, f } = await setup();
  const dataRoot = join(h.core.dataRoot, 'other-capture');
  await createDemoStore({ dataRoot, knowledge: [] });
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
  const database = `workspace:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const release = await f.pause();
  const caller = new AbortController();
  const before = client.tryPauseForWorkspaceCapture(database);
  expect(before).not.toBeNull();
  (await before!)();
  // The backup adapter releases posting and ends capture reads separately.
  await client.finishCaptureReads(database);
  const root = observe(
    client.pauseForDataRootBackup(undefined, {
      signal: caller.signal,
      deadline: deadlineFromTimeoutMs(5000),
    })
  );
  try {
    const capture = client.tryPauseForWorkspaceCapture(database, undefined, {
      deadline: deadlineFromTimeoutMs(1000),
    });
    if (capture) (await capture)();
    expect(capture).not.toBeNull();
  } finally {
    caller.abort();
    await client.finishCaptureReads(database);
    release();
    const result = await root;
    if (result.ok) result.value();
  }
});

it('RA23 revoking a close during drain leaves the original opening usable', async () => {
  const { client, f, owner } = await setup();
  const frames = observeAcknowledgedNativeFrames();
  const caller = new AbortController();
  const pending = observe(
    client.close(f.database, undefined, undefined, { signal: caller.signal })
  );
  caller.abort();
  expect(caller.signal.aborted).toBe(true);
  const result = await pending;
  expect(result).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
  const followup = await f.submit('after-revoked-close');
  expect({
    ok: result.ok,
    followup: followup.ok,
    original: frames.liveGeneration(f.database, owner.openingGeneration),
  }).toEqual({ ok: false, followup: true, original: owner.openingGeneration });
}, 15000);

it('RA24 reusing a pause token on another database cannot lose the original hold', async () => {
  const { client, f, h } = await setup();
  const dataRoot = join(h.core.dataRoot, 'another');
  const core = openCoreDb(dataRoot);
  try {
    const scope = nativeProductScope(dataRoot, { kind: 'server' });
    const otherKey = `core:${scope.path}`;
    await client.open({
      database: otherKey,
      path: scope.path,
      dataRoot,
      create: false,
      initialize: 'core',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    // PauseId excludes caller-selected tokens. Reusing the first release
    // capability must not resume the database held by the other capability.
    const release = await f.pause();
    try {
      const second = await within(client.pauseForDataRootBackup(otherKey));
      try {
        release();
        release();
        expect((await within(f.submit('first-resumed'))).ok).toBe(true);
        const blocked = await observe(
          client.pauseForDataRootBackup(otherKey, {
            deadline: deadlineFromTimeoutMs(200),
          })
        );
        if (blocked.ok) blocked.value();
        expect(blocked).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
      } finally {
        second();
      }
    } finally {
      release();
    }
    (await within(client.pauseForDataRootBackup(otherKey)))();
  } finally {
    core.sqlite.close();
  }
}, 10000);

it('RA08 maintenance cannot discard a receipt whose original ACK was lost', async () => {
  const { client, f, h, originalKey, insert, count, posts } = await sqlSetup();
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({
      databaseKey: f.database,
      operation: 'write',
      originalKey,
    })
  );
  try {
    const pending = observe(insert());
    const ended = await within(kill.killed);
    expect(await pending).toMatchObject({ ok: false, error: { commit: 'unknown' } });
    expect(posts()).toHaveLength(1);
    const cmd = posts()[0]!;
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    expect(count()).toBe(1);
    const receiptCount = () =>
      h.core.sqlite
        .prepare("SELECT count(*) FROM idempotency_requests WHERE request_id='replay-probe'")
        .pluck()
        .get();
    expect(receiptCount()).toBe(1);
    expect(
      h.core.sqlite
        .prepare(
          "SELECT acknowledged_at,expires_at FROM idempotency_requests WHERE request_id='replay-probe'"
        )
        .get()
    ).toEqual({ acknowledged_at: null, expires_at: null });
    await client.transition(f.database, {
      kind: 'command-receipt',
      stage: 'maintenance',
      scope: { coreId: 'server' },
      referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
    });
    const evidence = await client.reconciler.readbackByOriginalKey({
      databaseKey: f.database,
      originalKey: cmd.originalKey,
      inputDigest: cmd.inputDigest,
    });
    expect({ rows: count(), receipts: receiptCount(), evidence: evidence.kind }).toEqual({
      rows: 1,
      receipts: 1,
      evidence: 'committed',
    });
  } finally {
    kill.disarm();
  }
});

it('RA09 a maintenance-pruned acknowledged SQL write is not proof of non-commit', async () => {
  const { client, f, h, insert, count, posts } = await sqlSetup();
  expect((await insert()).disposition).toBe('committed');
  expect(posts()).toHaveLength(1);
  const cmd = posts()[0]!;
  const rows = () =>
    h.core.sqlite
      .prepare("SELECT count(*) FROM idempotency_requests WHERE request_id='replay-probe'")
      .pluck()
      .get();
  expect(rows()).toBe(1);
  await client.transition(f.database, {
    kind: 'command-receipt',
    stage: 'maintenance',
    scope: { coreId: 'server' },
    referenceTime: new Date(Date.now() + 90 * 86400000).toISOString(),
  });
  expect.soft(rows()).toBe(0);
  expect
    .soft(
      h.core.sqlite
        .prepare('SELECT count(*) FROM receipt_prune_horizon WHERE prune_generation>0')
        .pluck()
        .get()
    )
    .toBe(1);
  const kill = arm((s) => s.armKillAfterCommitBeforeReply(f.target('later')));
  try {
    const pending = f.submit('later');
    const ended = await within(kill.killed);
    await pending;
    await client.reconciler.awaitWorkerExit(ended.hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    const evidence = await client.reconciler.readbackByOriginalKey({
      databaseKey: f.database,
      originalKey: cmd.originalKey,
      inputDigest: cmd.inputDigest,
    });
    expect({ rows: count(), evidence: evidence.kind }).toEqual({
      rows: 1,
      evidence: 'still-unknown',
    });
    expect(evidence).toMatchObject({ kind: 'still-unknown', reason: 'pruned-history' });
  } finally {
    kill.disarm();
  }
});

it('RA22 a committed receipt answers readback while the original caller still needs its own ACK', async () => {
  const { f, client } = await setup();
  const wire = f.observePosts();
  const id = 'before-deadline';
  const loss = arm((s) => s.armDropReplyKeepWorkerAlive(f.target(id)));
  const acks: number[] = [];
  const stop = arm((s) =>
    s.observeAck((ack) => {
      if (ack.originalKey.key === id) acks.push(ack.commandId);
    })
  );
  let delivered = false;
  const pending = f.submit(id, undefined, 10000);
  try {
    const dropped = await within(loss.dropped);
    expect(await Promise.race([pending, delay(20, 'waiting')])).toBe('waiting');
    expect(wire.posted(id)).toHaveLength(1);
    const evidence = await client.reconciler.readbackByOriginalKey({
      databaseKey: f.database,
      originalKey: f.target(id).originalKey,
      inputDigest: wire.posted(id)[0]!.inputDigest,
    });
    expect(wire.writer(id).threadId).toBeGreaterThan(0);
    // SUP-W1-READBACK-1214. A receipt proves the commit but cannot settle this caller.
    expect.soft(evidence).toMatchObject({
      kind: 'committed',
      originalKey: dropped.originalKey,
      inputDigest: wire.posted(id)[0]!.inputDigest,
    });
    expect(await Promise.race([pending, delay(20, 'waiting')])).toBe('waiting');
    expect(acks).toEqual([]);
    loss.deliverLateReply();
    delivered = true;
    expect(await within(pending)).toMatchObject({
      ok: true,
      value: { disposition: 'product-committed', productWritten: true },
    });
    expect(acks).toEqual([dropped.commandId]);
    expect(wire.posted(id)).toHaveLength(1);
  } finally {
    if (!delivered) loss.deliverLateReply();
    stop();
    loss.disarm();
    await within(pending);
  }
}, 15000);

it('receipt/readback matrix uses the original attempt, receipt and connection tenure', async () => {
  const { f, client, publicationBarrier } = await closeSetup();
  const saved = 'model-saved';
  const rolledBack = 'model-rolled-back';
  const tenure = f.admission(saved).options.expectedTenure;
  publicationBarrier.registerActiveConnection(tenure);
  const wire = observeEntries();
  // Capture the actual digest. Only the conflict column uses a different input.
  async function check(id: string, live: boolean, expected: readonly [string, string]) {
    expect(publicationBarrier.isOriginalConnectionCurrent(tenure)).toBe(live);
    const posts = wire.events.filter(
      (e) => e.kind === 'post' && e.databaseKey === f.database && e.originalKey.key === id
    );
    expect(posts).toHaveLength(1);
    const { originalKey, inputDigest } = posts[0]!;
    const other = inputDigest.replace(/[a-f0-9]$/, (c) => (c === 'a' ? 'b' : 'a'));
    expect(other).not.toBe(inputDigest);
    const kinds = [];
    for (const digest of [inputDigest, other]) {
      const evidence = await client.reconciler.readbackByOriginalKey({
        databaseKey: f.database,
        originalKey,
        inputDigest: digest,
      });
      kinds.push(evidence.kind);
    }
    expect.soft(kinds, id + ' / live=' + live).toEqual(expected);
  }
  const pending = ['still-unknown', 'still-unknown'] as const;
  const committed = ['committed', 'input-conflict'] as const;
  const drop = arm((s) => s.armDropReplyKeepWorkerAlive(f.target(saved)));
  const write = f.submit(saved, undefined, 12000);
  try {
    await within(drop.dropped);
    expect(f.object(saved)?.want).toBe('run');
    await check(saved, true, committed);
  } finally {
    drop.deliverLateReply();
    await within(write);
    drop.disarm();
  }
  expect((await write).ok).toBe(true);
  await check(saved, true, committed);

  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(rolledBack)));
  const verifyJournal = watchDecision(f.database, 'core-journal');
  const revoked = f.submit(rolledBack, undefined, 12000);
  try {
    await within(pause.reached);
    await check(rolledBack, true, pending);
    publicationBarrier.revokeSessionSynchronously(tenure, {
      entry: 'session-close',
      originalOccurrenceKey: randomUUID(),
      closedGeneration: 1,
      observedAuthorityGeneration: null,
    });
  } finally {
    pause.release();
    pause.disarm();
    await within(revoked);
  }
  expect((await revoked).ok).toBe(false);
  expect(f.object(rolledBack)).toBeNull();
  await check(saved, false, committed);

  const journalPost = wire.posted(rolledBack)[0];
  if (journalPost?.kind !== 'post') throw new Error('missing journal post');
  await verifyJournal(journalPost.attemptId);
  const absent = ['proved-not-committed', 'still-unknown'] as const;
  await check(rolledBack, false, absent);

  // An unpruned SQL operation has no target revision or retained domain row.
  const sqlKey = { kind: 'receipt' as const, scope: f.database, key: 'model-abort' };
  const beforeCommit = arm((s) =>
    s.pauseWorkerAt('before-deciding-cas', {
      databaseKey: f.database,
      operation: 'write',
      originalKey: sqlKey,
    })
  );
  const caller = new AbortController();
  const verifySql = watchDecision(f.database, 'write');
  const sql = observe(
    client.write(
      f.database,
      [{ mode: 'run', sql: 'CREATE TABLE model_abort (n INTEGER)', parameters: [] }],
      undefined,
      { originalKey: sqlKey, signal: caller.signal }
    )
  );
  try {
    await within(beforeCommit.reached);
    caller.abort();
  } finally {
    beforeCommit.release();
    beforeCommit.disarm();
    await within(sql);
  }
  expect(await sql).toMatchObject({ ok: false, error: { commit: 'not-committed' } });
  const sqlPost = wire.events.find((e) => e.kind === 'post' && e.originalKey.key === sqlKey.key);
  if (sqlPost?.kind !== 'post') throw new Error('missing SQL post');
  await verifySql(sqlPost.attemptId);
  await check(sqlKey.key, false, absent);

  // End the original writer without issuing another request under the revoked tenure.
  const originalKey = { kind: 'receipt' as const, scope: f.database, key: 'model-exit' };
  const kill = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey: f.database, operation: 'write', originalKey })
  );
  const ending = observe(
    client.write(
      f.database,
      [{ mode: 'run', sql: 'CREATE TABLE model_exit (n INTEGER)', parameters: [] }],
      undefined,
      { originalKey }
    )
  );
  try {
    const { hostIncarnation } = await within(kill.killed);
    await within(ending);
    await client.reconciler.awaitWorkerExit(hostIncarnation);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    await check(saved, false, committed);
    // Only the original digest binds this missing receipt to the writer that ended.
    await check(sqlKey.key, false, absent);
    await check(rolledBack, false, absent);
  } finally {
    kill.disarm();
    await ending;
  }
}, 20000);

it('RA11 Core journal containment resolves its workspace off Main', async () => {
  const { f, client, h } = await setup();
  const sql = vi.spyOn(Database.prototype, 'prepare');
  try {
    h.core.sqlite.prepare('SELECT 1');
    expect(sql).toHaveBeenCalledWith('SELECT 1');
    sql.mockClear();
    await observe(
      client.coreJournal(f.database, {
        kind: 'containment-check',
        policy: { schemaVersion: 1, statements: [] },
        ref: {
          execution: { owner: { kind: 'server' }, executionId: 'absent-original' },
          stepId: 'quarantine',
        },
      })
    );
    const reads = sql.mock.calls
      .map(([query]) => String(query))
      .filter((q) => /control_execution_steps/i.test(q));
    expect(reads).toEqual([]);
  } finally {
    sql.mockRestore();
  }
});

it('RA20 physical readiness never prepares a RuntimeTarget query on Main', async () => {
  const t = await transport();
  t.authority.bindPublicationBarrier!(
    t.storage.v2?.publicationBarrier ?? t.storage.publicationBarrier!
  );
  const peer = await t.connectPeer();
  expect(await peer.admit()).toMatchObject({ ok: true, connectionGeneration: 1 });
  const sql = vi.spyOn(Database.prototype, 'prepare');
  try {
    t.core.sqlite.prepare('SELECT 1');
    expect(sql).toHaveBeenCalledWith('SELECT 1');
    sql.mockClear();
    await peer.ready(1);
    const reads = sql.mock.calls.filter(([query]) =>
      /SELECT[\s\S]*nanohost_runtime_targets/i.test(String(query))
    );
    expect(reads).toHaveLength(0);
  } finally {
    sql.mockRestore();
  }
});
