// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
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
import { createDemoStore, DEMO_WORKSPACE_ID as workspaceId } from '../test-support/demo-store.js';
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
import { freezeCoreWriteCommand } from './core-write-command.js';
import { createCommandDecisionCell } from './core-write-decision-word.js';
import type { CaptureGeneration, OpeningGeneration } from './core-write-lifecycle.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, targetId } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { openCoreDb, serverStoragePath } from './db.js';
import { readbackNanoHostNativeByOriginalKey } from './nanohost-epoch-invalidation-native.js';
import { createTargetPublicationBarrier } from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  const f = journal(h, randomUUID());
  await client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  const owner = client.getOpeningRef(f.database);
  if (!owner) throw new Error('Core opening unavailable');
  let seq = 987650;
  const command = (key: string, commandId = ++seq) => {
    const { input, options } = f.admission(key);
    return freezeCoreWriteCommand({
      family: 'host-desired-objects',
      operation: 'core-journal',
      commandId,
      owner,
      ...options,
      payload: { database: f.database, operation: 'core-journal' as const, input },
    });
  };
  const barrier = () => ({
    commandClass: 'lifecycle-barrier' as const,
    barrierId: randomUUID(),
    databaseKey: f.database,
    openingGeneration: owner.openingGeneration as OpeningGeneration,
    deadline: deadlineFromTimeoutMs(5000),
    decisionCell: createCommandDecisionCell(),
    crossPortOrder: { causalLaneKey: f.database, barrierEpoch: 1 },
  });
  return { h, client, f, owner, command, barrier };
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
  return { client, owner, originalKey, closeIdentity, inspect, publicationBarrier, f };
}

it('D1 revoking the session still allows its exact close to commit', async () => {
  const { f, owner, closeIdentity, publicationBarrier, inspect } = await closeSetup();
  const expectedTenure = f.admission('closing').options.expectedTenure;
  publicationBarrier.registerActiveConnection(expectedTenure);
  const pending = owner.submitTargetClose({
    targetId,
    closeIdentity,
    expectedTenure,
    deadline: deadlineFromTimeoutMs(5000),
  });
  expect(publicationBarrier.isOriginalConnectionCurrent(expectedTenure)).toBe(false);
  const reply = await pending;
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
  const { command, client, f } = await setup();
  const c = command('in-flight');
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('in-flight')));
  const pending = client.submitWrite(c);
  try {
    await within(pause.reached);
    const evidence = await within(
      client.reconciler.readbackByOriginalKey({
        databaseKey: f.database,
        originalKey: c.originalKey,
        inputDigest: c.inputDigest,
      }),
      3500
    );
    pause.release();
    expect((await within(pending)).ok).toBe(true);
    expect(f.object('in-flight')?.want).toBe('run');
    expect(evidence.kind).toBe('still-unknown');
  } finally {
    pause.disarm();
    await within(pending);
  }
}, 12000);

it('D4 overlapping conflicting submissions keep the committed command digest', async () => {
  const { f, client, owner, command } = await setup();
  const first = command('same-key');
  const { input, options } = f.admission('same-key', undefined, 5000, 'b');
  const second = freezeCoreWriteCommand({
    family: 'host-desired-objects',
    operation: 'core-journal',
    commandId: 987653,
    owner,
    ...options,
    payload: { database: f.database, operation: 'core-journal' as const, input },
  });
  const resume = await f.pause();
  const earlier = client.submitWrite(first);
  const later = client.submitWrite(second);
  resume();
  expect((await within(earlier)).ok).toBe(true);
  expect((await within(later)).ok).toBe(false);
  const result = await client.reconciler.readbackByOriginalKey({
    databaseKey: f.database,
    originalKey: first.originalKey,
    inputDigest: first.inputDigest,
  });
  expect(result).toMatchObject({ kind: 'committed', inputDigest: first.inputDigest });
}, 12000);

it('D5 direct journal releases confirmed commands while the database stays open', async () => {
  const { f, client } = await setup();
  const commands = await import('./core-write-command.js');
  async function one(key: string) {
    const { input, options } = f.admission(key);
    const freeze = vi.spyOn(commands, 'freezeCoreWriteCommand');
    try {
      await client.coreJournal(f.database, input, options);
      expect(f.object(key)?.want).toBe('run');
      for (const result of freeze.mock.results) {
        if (
          result.type === 'return' &&
          result.value.operation === 'core-journal' &&
          result.value.originalKey.key === key
        ) {
          return new WeakRef(result.value);
        }
      }
      throw new Error(`No frozen journal command for ${key}`);
    } finally {
      // Release the spy's strong references before forcing collection.
      freeze.mockRestore();
    }
  }
  const refs: WeakRef<object>[] = [];
  for (let i = 0; i < 8; i++) refs.push(await one(`retention-${i}`));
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
  expect(refs.filter((r) => r.deref() !== undefined).length).toBe(0);
}, 15000);

it('D6 after restart recover Native close with the original posted command digest', async () => {
  const { client, f, owner, originalKey, closeIdentity, inspect } = await closeSetup();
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
    await within(client.reconciler.awaitWorkerExit(ended.hostIncarnation));
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    expect(inspect().kind).toBe('committed');
    const [sent] = wire.posted(originalKey.key);
    if (!sent || sent.id !== ended.commandId) throw new Error('missing posted close');
    const result = await client.reconciler.readbackByOriginalKey({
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
it('D7 a workspace cut cannot create an unrelated database outside its enrollment', async () => {
  const { h, client, barrier } = await setup();
  const dataRoot = join(h.core.dataRoot, 'capture');
  await createDemoStore({ dataRoot, knowledge: [] });
  const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
  const databaseKey = `workspace:${scope.path}`;
  await client.open({
    database: databaseKey,
    path: scope.path,
    dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const opening = client.getOpeningRef(databaseKey);
  if (!opening) throw new Error('workspace not open');
  const cut = {
    databaseKey,
    openingGeneration: opening.openingGeneration as OpeningGeneration,
    cutId: randomUUID(),
    workspaceId,
    captureGeneration: 1 as CaptureGeneration,
  };
  const paused = await client.submitBarrier({
    ...barrier(),
    ...cut,
    barrierKind: 'capture-cut',
    enrolledChildAppIds: [],
    rawCaptureExcludesColdOpen: false,
  });
  expect(paused.ok).toBe(true);
  try {
    const path = join(h.core.dataRoot, 'outside.sqlite');
    const result = await client.submitBarrier({
      ...barrier(),
      ...cut,
      barrierKind: 'capture-cut-action',
      action: 'authorized-open',
      bypassesOwnPause: true,
      openInput: { database: 'outside', operation: 'open', path, create: true },
    });
    expect({ ok: result.ok, created: existsSync(path) }).toEqual({ ok: false, created: false });
  } finally {
    await client.submitBarrier({
      ...barrier(),
      ...cut,
      barrierKind: 'capture-cut-release',
      bypassesOwnPause: true,
      reason: 'completed',
    });
  }
});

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
  const { client, h, barrier } = await setup();
  const common = { pauseTokenId: randomUUID(), rootScope: h.core.dataRoot };
  const original = { ...barrier(), ...common, barrierKind: 'backup-pause' as const };
  const pending = client.submitBarrier(original);
  original.pauseTokenId = randomUUID();
  expect((await pending).ok).toBe(true);
  const resumed = await client.submitBarrier({
    ...barrier(),
    ...common,
    barrierKind: 'backup-resume',
    reason: 'completed',
  });
  if (!resumed.ok)
    await client.submitBarrier({
      ...barrier(),
      ...common,
      pauseTokenId: original.pauseTokenId,
      barrierKind: 'backup-resume',
      reason: 'failed',
    });
  expect(resumed.ok).toBe(true);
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
  const { h, f } = await setup();
  const read = () =>
    h.storage.owner.verifyCaptureAtGate({ sandboxBindingRef: 'no-resident-or-hint' });
  expect(await within(read())).toEqual([]);
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('hold')));
  const write = f.submit('hold', undefined, 10000);
  try {
    await within(pause.reached);
    const pending = read();
    const observed = await Promise.race([pending, delay(2500, 'waiting')]);
    pause.release();
    expect(await within(pending)).toEqual([]);
    expect(observed).toEqual([]);
  } finally {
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
  submitTestNanoHostWorkerLease(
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
  expect(readTestNanoHostWorkerLease(coreDb, attemptId)).toMatchObject({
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
  const { client, f, owner, command } = await setup();
  const id = 'advance';
  expect((await client.submitWrite(command(id))).ok).toBe(true);
  const advanceRequestId = `advance-want:${id}`;
  const { options } = f.admission(advanceRequestId, undefined, 12000);
  const change = freezeCoreWriteCommand({
    family: 'host-desired-objects',
    operation: 'core-journal',
    commandId: 987654,
    owner,
    ...options,
    payload: {
      database: f.database,
      operation: 'core-journal' as const,
      input: {
        kind: 'host-desired-objects' as const,
        mutation: {
          kind: 'advance-want' as const,
          targetId,
          objectId: id,
          advanceRequestId,
          want: 'absent' as const,
          observedAt: new Date().toISOString(),
        },
      },
    },
  });
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target(advanceRequestId)));
  const controller = new AbortController();
  const pending = client.submitWrite(change, { signal: controller.signal });
  try {
    await within(pause.reached);
    const evidence = await within(
      client.reconciler.readbackByOriginalKey({
        databaseKey: f.database,
        originalKey: change.originalKey,
        inputDigest: change.inputDigest,
      }),
      5000
    );
    controller.abort();
    pause.release();
    expect((await within(pending)).ok).toBe(false);
    (await within(f.pause()))();
    expect(f.object(id)?.want).toBe('run');
    expect(evidence.kind).not.toBe('committed');
  } finally {
    pause.disarm();
    await within(pending);
  }
}, 15000);

it('D16 a durable audit-only ACK cannot enter the success variant that guarantees a product write', async () => {
  const { owner, client, f } = await setup();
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
  const command = freezeCoreWriteCommand({
    family: 'audit-and-auth',
    operation: 'boot-audit',
    commandId: 999001,
    owner,
    deadline: deadlineFromTimeoutMs(5000),
    originalKey: { kind: 'receipt', scope: f.database, key: input.id },
    payload: { operation: 'boot-audit' as const, database: f.database, input },
  });
  const result = await client.submitWrite(command);
  if (!result.ok) throw new Error('Audit not accepted');
  expect(result.ack).toMatchObject({
    decisionState: 'COMMITTED',
    productWritten: false,
    auditWritten: true,
  });
  // CoreWriteSubmitResult narrows productWritten to true in its committed variant.
  expect(result.writeDisposition).not.toBe('committed');
});

it('D17 a caller cannot extend a backup deadline after the wait starts', async () => {
  const { client, f, h, barrier } = await setup();
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('budget')));
  const writer = f.submit('budget');
  try {
    await within(pause.reached);
    const common = { pauseTokenId: randomUUID(), rootScope: h.core.dataRoot };
    const deadline = { ...deadlineFromTimeoutMs(150) };
    const pending = client.submitBarrier({
      ...barrier(),
      ...common,
      barrierKind: 'backup-pause',
      deadline,
    });
    Object.assign(deadline, deadlineFromTimeoutMs(5000));
    await delay(420);
    pause.release();
    const result = await within(pending);
    if (result.ok)
      await client.submitBarrier({
        ...barrier(),
        ...common,
        barrierKind: 'backup-resume',
        reason: 'failed',
      });
    expect(result.ok).toBe(false);
  } finally {
    pause.disarm();
    await within(writer);
  }
});
