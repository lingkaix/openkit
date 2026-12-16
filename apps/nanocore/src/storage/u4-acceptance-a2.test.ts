// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { prepareAuditEvent } from '../audit-events.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  postTestNativeWorkerHeartbeat,
  readTestNanoHostWorkerLease,
  submitTestNanoHostWorkerLease,
} from '../test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput as fixtureSchedulerInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { CONTROL_WORKER_VERSION } from './control-store-worker-protocol.js';
import type { CommandFinalAck } from './core-write-decision-word.js';
import {
  deriveDesiredObjectOriginalKey,
  formatCloseOccurrenceKey,
} from './core-write-operation-table.js';
import { readbackNanoHostNativeByOriginalKey } from './core-write-readback-worker.js';
import { armFrozenPayloadRetention, isFrozenPayloadRetained } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, targetId } from './core-write-witness-host.fixture.js';
import {
  arm,
  journal,
  observe,
  observeAcknowledgedNativeFrames,
  whilePayloadIsLive,
  within,
} from './core-write-witness-journal.fixture.js';
import { openCoreDb, serverStoragePath } from './db.js';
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
  await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  return { h, client, f };
}

async function submit(
  f: ReturnType<typeof journal>,
  request: ReturnType<ReturnType<typeof journal>['admission']>
) {
  return getControlStoreWorkerClient().coreJournalClassified(
    f.database,
    request.input,
    request.options
  );
}

async function closeSetup() {
  const { h, client, f } = await setup();
  const publicationBarrier = createTargetPublicationBarrier({
    revokeConnectionCommands: (id) => client.revokeConnectionCommands(id),
  });
  const result = await client.bindAdmittedNanoHostOwnerV2({
    dataRoot: h.core.dataRoot,
    publicationBarrier,
  });
  if (result.state !== 'ready') throw new Error('opening unavailable');
  const owner = result.value;
  const closeIdentity = {
    entry: 'session-close' as const,
    originalOccurrenceKey: `session-close:${targetId}:1:${randomUUID()}`,
    closedGeneration: 1,
    observedAuthorityGeneration: null,
  };
  const originalKey = {
    kind: 'transport-occurrence' as const,
    scope: targetId,
    key: closeIdentity.originalOccurrenceKey,
  };
  const inspect = () => {
    const db = new Database(serverStoragePath(h.core.dataRoot, 'nanohost'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      return readbackNanoHostNativeByOriginalKey(db, originalKey);
    } finally {
      db.close();
    }
  };
  return { client, owner, originalKey, closeIdentity, inspect, publicationBarrier, f, h };
}

it('D1 revoking the session still allows its exact close to commit', async () => {
  const { f, owner, publicationBarrier, h } = await closeSetup();
  const expectedTenure = f.admission('closing').options.expectedTenure;
  publicationBarrier.registerActiveConnection(expectedTenure);
  const originalOccurrenceKey = formatCloseOccurrenceKey({
    form: 'session-close',
    targetId: expectedTenure.targetId,
    generation: expectedTenure.connectionGeneration,
    id: expectedTenure.connectionId,
  });
  const closeIdentity = {
    entry: 'session-close' as const,
    originalOccurrenceKey,
    closedGeneration: expectedTenure.connectionGeneration,
    observedAuthorityGeneration: null,
  };
  publicationBarrier.revokeSessionSynchronously(expectedTenure, closeIdentity);
  const pending = owner.submitTargetClose({
    targetId,
    closeIdentity,
    expectedTenure: null,
    deadline: deadlineFromTimeoutMs(5000),
  });
  expect(publicationBarrier.isOriginalConnectionCurrent(expectedTenure)).toBe(false);
  const reply = await pending;
  const inspect = () => {
    const db = new Database(serverStoragePath(h.core.dataRoot, 'nanohost'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      return readbackNanoHostNativeByOriginalKey(db, {
        kind: 'transport-occurrence',
        scope: targetId,
        key: originalOccurrenceKey,
      });
    } finally {
      db.close();
    }
  };
  expect({ ok: reply.ok, durable: inspect().kind }).toEqual({ ok: true, durable: 'committed' });
});

it('D2 a waiting backup does not reinstall a released predecessor after both resume', async () => {
  const { f } = await setup();
  const resume1 = await f.pause();
  const second = f.pause();
  resume1();
  const resume2 = await within(second);
  resume2();
  const result = await within(f.submit('released', undefined, 600));
  expect({ ok: result.ok, stored: f.object('released')?.want }).toEqual({
    ok: true,
    stored: 'run',
  });
}, 12000);

it('D3 readback cannot prove absence while the original writer can still commit', async () => {
  const { f } = await setup();
  const c = f.admission('in-flight');
  const posts = f.observePosts();
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('in-flight')));
  const pending = submit(f, c);
  try {
    await within(pause.reached);
    expect(posts.posted('in-flight')).toHaveLength(1);
    const evidence = await within(
      getCoreWriteTestSeams().readbackByOriginalKey({
        databaseKey: f.database,
        originalKey: c.options.originalKey,
        inputDigest: posts.posted('in-flight')[0]!.inputDigest,
      }),
      3500
    );
    pause.release();
    expect((await within(pending)).result.ok).toBe(true);
    expect(f.object('in-flight')?.want).toBe('run');
    expect(evidence.kind).toBe('still-unknown');
  } finally {
    pause.disarm();
    await within(pending);
  }
}, 12000);

it('D4 overlapping conflicting submissions keep the committed command digest', async () => {
  const { f } = await setup();
  const primary = f.admission('same-key');
  const second = f.admission('same-key', undefined, 5000, 'b');
  const resume = await f.pause();
  const earlier = submit(f, primary);
  const later = submit(f, second);
  resume();
  const first = await within(earlier);
  expect(first.result.ok).toBe(true);
  expect((await within(later)).result.ok).toBe(false);
  const result = await getCoreWriteTestSeams().readbackByOriginalKey({
    databaseKey: f.database,
    originalKey: primary.options.originalKey,
    inputDigest: first.inputDigest,
  });
  expect(result).toMatchObject({ kind: 'committed', inputDigest: first.inputDigest });
}, 12000);

it('D5 direct journal releases confirmed commands while the database stays open', async () => {
  const { f, client, h } = await setup();
  const bound = h.storage.v2?.coreOpening;
  const frames = observeAcknowledgedNativeFrames();
  const disarm = armFrozenPayloadRetention();
  try {
    async function one(key: string) {
      const { input, options } = f.admission(key);
      await whilePayloadIsLive(f, key, () => client.coreJournal(f.database, input, options));
      expect(f.object(key)?.want).toBe('run');
      return options.originalKey;
    }
    const keys = [];
    for (let i = 0; i < 8; i++) keys.push(await one(`retention-${i}`));
    const witness = new WeakRef({});
    await delay(0);
    const session = new Session();
    session.connect();
    try {
      await session.post('HeapProfiler.collectGarbage');
    } finally {
      session.disconnect();
    }
    expect(witness.deref()).toBeUndefined();
    expect(keys.filter(isFrozenPayloadRetained)).toHaveLength(0);
    expect(
      bound?.databaseKey === f.database &&
        frames.liveGeneration(f.database, bound.openingGeneration) === bound.openingGeneration
        ? bound
        : undefined
    ).toBeDefined();
  } finally {
    disarm();
  }
}, 15000);

it('D6 after restart recover Native close with the original posted command digest', async () => {
  const { f, owner, originalKey, closeIdentity, inspect } = await closeSetup();
  const databaseKey = owner.nanoHostOpening.databaseKey;
  // Pass-through observation of Worker.postMessage captures the actual submitted digest.
  const wire = f.observePosts();
  const stop = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey, operation: 'nanohost-owner', originalKey })
  );
  const pending = owner.submitTargetClose({
    targetId,
    closeIdentity,
    expectedTenure: null,
    deadline: deadlineFromTimeoutMs(5000),
  });
  try {
    const ended = await within(stop.killed);
    expect(await within(pending)).toMatchObject({
      ok: false,
      outcome: { outcomeClass: 'unknown' },
    });
    await within(getCoreWriteTestSeams().awaitWorkerExit(ended.hostIncarnation));
    await vi.waitFor(() => expect(getCoreWriteTestSeams().isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    expect(inspect().kind).toBe('committed');
    const [sent] = wire.posted(originalKey.key);
    if (!sent || sent.id !== ended.commandId) throw new Error('missing posted close');
    const result = await getCoreWriteTestSeams().readbackByOriginalKey({
      databaseKey,
      originalKey,
      inputDigest: sent.inputDigest,
    });
    expect(result).toMatchObject({
      kind: 'committed',
      originalKey,
      historyComplete: true,
      inputDigest: sent.inputDigest,
    });
  } finally {
    stop.disarm();
    await within(pending);
  }
}, 15000);
// D7. Capture has no authorized-open input. CaptureOpen and RawBarrier in
// test-support/w1-u3-entry-contract.ts reject the unrelated create request.
it('D8 an expired backup waiter must not cancel the previous drain', async () => {
  const { client, f } = await setup();
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('draining')));
  const write = f.submit('draining');
  try {
    await within(pause.reached);
    const first = observe(
      client.pauseForDataRootBackup(f.database, { deadline: deadlineFromTimeoutMs(1400) })
    );
    await delay(40);
    const later = await observe(
      client.pauseForDataRootBackup(f.database, { deadline: deadlineFromTimeoutMs(150) })
    );
    if (later.ok) later.value();
    expect(later.ok).toBe(false);
    pause.release();
    expect((await within(write)).ok).toBe(true);
    const outcome = await within(first);
    if (outcome.ok) outcome.value();
    expect(outcome.ok).toBe(true);
  } finally {
    pause.disarm();
    await within(write);
  }
}, 10000);

it('D9 backup keeps the original pause token across drain', async () => {
  const { f } = await setup();
  const resume = await f.pause();
  resume();
  const next = await f.pause();
  try {
    resume();
    expect((await f.submit('second-pause', undefined, 150)).ok).toBe(false);
  } finally {
    next();
  }
  expect((await f.submit('after-resume')).ok).toBe(true);
});

it('D10 an unframed open cannot commit Core migrations', async () => {
  const { h } = await setup();
  const dataRoot = join(h.core.dataRoot, 'fresh');
  const core = openCoreDb(dataRoot);
  const scope = nativeProductScope(dataRoot, { kind: 'server' });
  const count = () =>
    core.sqlite.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table'").pluck().get();
  const prior = count();
  const worker = new Worker(
    join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'control-store-worker.mjs'),
    { workerData: { hostIndex: 0, hostIncarnation: 'host-0#1' } }
  );
  try {
    const reply = once(worker, 'message');
    worker.postMessage({
      version: CONTROL_WORKER_VERSION,
      id: 111,
      operation: 'open',
      path: scope.path,
      database: `core:${scope.path}`,
      create: false,
      initialize: 'core',
      dataRoot,
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    const [value] = await within(reply, 5000);
    expect({ accepted: value.status === 'ok', tables: count() }).toEqual({
      accepted: false,
      tables: prior,
    });
  } finally {
    await worker.terminate();
    core.sqlite.close();
  }
}, 10000);

it('D11 the admitted owner capture read remains independent of a pending Core write', async () => {
  const { client, h, f } = await setup();
  const read = () =>
    h.storage.owner.verifyCaptureAtGate({ sandboxBindingRef: 'no-resident-or-hint' });
  expect(await within(read())).toEqual([]);
  const originalKey = { kind: 'receipt' as const, scope: f.database, key: 'hold' };
  const pause = arm((s) =>
    s.pauseWorkerAt('before-deciding-cas', {
      databaseKey: f.database,
      operation: 'write',
      originalKey,
    })
  );
  const write = client.write(
    f.database,
    [{ mode: 'get', sql: 'SELECT 1 AS n', parameters: [] }],
    undefined,
    { originalKey, deadline: deadlineFromTimeoutMs(10000) }
  );
  try {
    await within(pause.reached);
    const pending = read();
    const observed = await Promise.race([pending, delay(2500, 'waiting')]);
    pause.release();
    expect(await within(pending)).toEqual([]);
    expect(observed).toEqual([]);
  } finally {
    pause.release();
    pause.disarm();
    await within(write);
  }
}, 15000);

it('D12 a Ready owner can publish the next heartbeat for its admitted worker', async () => {
  const { h } = await setup();
  const coreDb = h.core;
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  const suffix = 'fixed';
  const admission = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    queueEntryId: `queue_${suffix}`,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: testEntityId('th', `thread_${suffix}`),
    turnId: testEntityId('tu', `turn_${suffix}`),
    inputRef: fixtureSchedulerInput(
      'ws_00000000-0000-7000-8000-000000000001',
      testEntityId('tu', `turn_${suffix}`),
      `Run Native attempt ${suffix}`
    ),
    requestedAgentId: 'agent_worker',
    now: () => '2026-07-05T00:00:00.000Z',
  });
  const attemptId = testEntityId('attempt', 'lease_fixed');
  const sandboxBindingRef = `lease-binding:${attemptId}`;
  const tokenHash = 'a'.repeat(64);
  const launchId = testEntityId('launch', 'session_fixed');
  const packageSnapshotId = 'pkg_demo';
  const readyTarget = h.target();
  if (!readyTarget?.ready) throw new Error('not ready');
  await submitTestNanoHostWorkerLease(
    coreDb,
    admission,
    sandboxBindingRef,
    {
      launchId,
      packageSnapshotId,
      workerControlTokenHash: tokenHash,
      workerInferenceTokenHash: 'b'.repeat(64),
      workerCapabilityTokenHash: 'c'.repeat(64),
    },
    {
      attemptId,
      readyTarget,
      observedAt: '2026-07-05T00:00:02.000Z',
      exclusionRefs: [`thread:${admission.threadId}`, `turn:${admission.turnId}`],
    }
  );
  const lineage = {
    workspaceId: admission.workspaceId,
    threadId: admission.threadId,
    turnId: admission.turnId,
    launchId,
    packageSnapshotId,
  };
  const observedAt = '2026-07-05T00:00:10.000Z';
  const ack = await postTestNativeWorkerHeartbeat(h.storage.owner, {
    sandboxBindingRef,
    lineage,
    tokenHash,
    sequence: 4,
    observedAt,
  });
  expect(ack.duplicate).toBe(false);
  expect(await readTestNanoHostWorkerLease(coreDb, attemptId)).toMatchObject({
    lastAcceptedHeartbeatAt: observedAt,
    lastWorkerSequence: 4,
  });
});

it('D13 Vault metadata does not evaluate a caller getter to obtain the original key', async () => {
  const { client, h } = await setup();
  let calls = 0;
  const referenceId = allocateEntityId('vault');
  const originalKey = {
    kind: 'receipt' as const,
    scope: 'vault',
    get key() {
      calls++;
      return referenceId;
    },
  };
  const result = await observe(
    client.vault(
      h.core,
      'reference-create',
      {
        ownerScope: 'server',
        referenceId,
        displayName: 'Test reference',
        secretKind: 'repository-token',
        backendKind: 'encrypted-file',
      },
      { originalKey, deadline: deadlineFromTimeoutMs(5000) }
    )
  );
  expect({ calls, accepted: result.ok }).toEqual({ calls: 0, accepted: false });
});

it('D14 close identity rejects caller accessors before publication', async () => {
  const { owner, closeIdentity, inspect } = await closeSetup();
  let calls = 0;
  const identity = {
    ...closeIdentity,
    get originalOccurrenceKey() {
      calls++;
      return closeIdentity.originalOccurrenceKey;
    },
  };
  const result = await observe(
    owner.submitTargetClose({
      targetId,
      closeIdentity: identity,
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5000),
    })
  );
  expect({
    calls,
    ok: result.ok && result.value.ok,
    committed: inspect().kind === 'committed',
  }).toEqual({ calls: 0, ok: false, committed: false });
});

it('D15 a stored run is not evidence for an undecided advance to absent', async () => {
  const { client, f } = await setup();
  const id = 'advance';
  expect((await submit(f, f.admission(id))).result.ok).toBe(true);
  const advanceRequestId = `advance-want:${id}`;
  const mutation = {
    kind: 'advance-want' as const,
    targetId,
    objectId: id,
    advanceRequestId,
    want: 'absent' as const,
  };
  const originalKey = deriveDesiredObjectOriginalKey(mutation);
  const { options } = f.admission(advanceRequestId, undefined, 12000);
  const posts = f.observePosts();
  const pause = arm((s) =>
    s.pauseWorkerAt('before-deciding-cas', { ...f.target(advanceRequestId), originalKey })
  );
  const controller = new AbortController();
  const pending = client.coreJournalClassified(
    f.database,
    {
      kind: 'host-desired-objects',
      mutation,
    },
    { ...options, originalKey, signal: controller.signal }
  );
  try {
    await within(pause.reached);
    const [change] = posts.posted(originalKey.key);
    if (!change) throw new Error('Advance was not posted');
    const evidence = await within(
      getCoreWriteTestSeams().readbackByOriginalKey({
        databaseKey: f.database,
        originalKey: change.originalKey,
        inputDigest: change.inputDigest,
      }),
      5000
    );
    controller.abort();
    pause.release();
    expect((await within(pending)).result.ok).toBe(false);
    (await within(f.pause()))();
    expect(f.object(id)?.want).toBe('run');
    expect(evidence.kind).not.toBe('committed');
  } finally {
    pause.disarm();
    await within(pending);
  }
}, 15000);

it('D16 a durable audit-only ACK cannot enter the success variant that guarantees a product write', async () => {
  const { h, client, f } = await setup();
  const now = new Date();
  const bootId = randomUUID();
  const input = prepareAuditEvent({
    action: 'boot.shutdown',
    auditEventId: allocateEntityId('aud'),
    category: 'system',
    workspaceId: null,
    errorCode: null,
    outcome: 'succeeded',
    resource: `server:boot:${bootId}`,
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
  const acks: CommandFinalAck[] = [];
  const stop = arm((s) =>
    s.observeAck((ack) => {
      if (ack.originalKey.key === input.id) acks.push(ack);
    })
  );
  try {
    const result = await client.coreBootAudit(h.core, input, {
      originalKey,
      deadline: deadlineFromTimeoutMs(5000),
    });
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({
      decisionState: 'COMMITTED',
      productWritten: false,
      auditWritten: true,
    });
    expect(result).toMatchObject({
      disposition: 'audit-only-committed',
      productWritten: false,
      auditWritten: true,
    });
    expect(result.disposition).not.toBe('product-committed');
  } finally {
    stop();
  }
});

it('D17 a caller cannot extend a backup deadline after the wait starts', async () => {
  const { client, f } = await setup();
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('budget')));
  const writer = f.submit('budget');
  try {
    await within(pause.reached);
    const deadline = { ...deadlineFromTimeoutMs(150) };
    const pending = observe(client.pauseForDataRootBackup(f.database, { deadline }));
    Object.assign(deadline, deadlineFromTimeoutMs(5000));
    await delay(420);
    pause.release();
    const result = await within(pending);
    if (result.ok) result.value();
    expect(result.ok).toBe(false);
  } finally {
    pause.disarm();
    await within(writer);
  }
});
