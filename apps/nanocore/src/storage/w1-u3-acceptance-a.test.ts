// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import type { HostSandboxObjectSpec } from '@openkit/worker-protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import type { OpeningGeneration } from './core-write-lifecycle.js';
import { type CoreWriteEntryObservation, observeCoreWriteEntry } from './core-write-test-points.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, inventory, physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
import {
  abortPending,
  arm,
  journal,
  observe,
  within,
} from './core-write-witness-journal.fixture.js';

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
  await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  const owner = client.getOpeningRef(f.database)!;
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
  const insert = () =>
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
      { originalKey, deadline: deadlineFromTimeoutMs(5000) }
    );
  const count = () => h.core.sqlite.prepare('SELECT COUNT(*) FROM replay_probe').pluck().get();
  return { ...context, originalKey, insert, count, posts };
}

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
          targetId,
          objectId: id,
          want: 'absent',
          observedAt: new Date().toISOString(),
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
    { mode: 'run' as const, sql: 'CREATE TABLE cross_entry (n INTEGER)', parameters: [] },
  ];
  await client.write(f.database, statements);
  const first = events.find(
    (e) => e.kind === 'post' && e.operation === 'write' && e.databaseKey === f.database
  );
  if (!first) throw new Error('Missing first SQL post');
  const result = await client.write(f.database, statements, undefined, {
    originalKey: first.originalKey,
  });
  const attempts = events.filter(
    (e) => e.kind === 'post' && e.operation === 'write' && e.databaseKey === f.database
  );
  expect(attempts).toHaveLength(2);
  expect(attempts[1]!.originalKey).toEqual(first.originalKey);
  expect(
    h.core.sqlite
      .prepare("SELECT count(*) FROM sqlite_schema WHERE name='cross_entry'")
      .pluck()
      .get()
  ).toBe(1);
  expect(result.disposition).toBe('exact-replay');
  expect(attempts[1]!.inputDigest).toBe(first.inputDigest);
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
    // Hold the writer until both callers have read the absent object and entered the journal.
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
          observedAt: new Date().toISOString(),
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
