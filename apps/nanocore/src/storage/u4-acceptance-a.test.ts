// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { HostObjectInventorySchema } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { createDemoStore, DEMO_WORKSPACE_ID as workspaceId } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { CONTROL_WORKER_VERSION } from './control-store-worker-protocol.js';
import { freezeCoreWriteCommand } from './core-write-command.js';
import {
  type CommandFinalAck,
  createCommandDecisionCell,
  readDecisionWord,
} from './core-write-decision-word.js';
import type { CaptureGeneration, OpeningGeneration } from './core-write-lifecycle.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { host, inventory, targetId } from './core-write-witness-host.fixture.js';
import { arm, journal, observe, within } from './core-write-witness-journal.fixture.js';
import { openCoreDb, openWorkspaceReadDb, serverStoragePath } from './db.js';
import { readNanoHostDesiredObject } from './nanohost-desired-objects-native.js';
import { readbackNanoHostNativeByOriginalKey } from './nanohost-epoch-invalidation-native.js';
import { createTargetPublicationBarrier } from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

async function setup() {
  const h = await host();
  const client = getControlStoreWorkerClient();
  const f = journal(h, randomUUID());
  const inspect = () => client.runtimePolicyPublication(h.core, { kind: 'inspect' });
  const state = await inspect();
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
  return { h, client, f, inspect, state, owner, command, barrier };
}

it('A1 refuses an original command after close and reopen of the same Core file', async () => {
  const { client, f, command, inspect, owner } = await setup();
  const original = command('old-opening');
  await client.close(f.database);
  await inspect();
  expect(client.getOpeningRef(f.database)?.openingGeneration).toBeGreaterThan(
    owner.openingGeneration
  );
  const reply = await client.submitWrite(original);
  expect({ ok: reply.ok, persisted: f.object('old-opening')?.want }).toEqual({
    ok: false,
    persisted: undefined,
  });
});

it('A2 returns the final ACK for the command that the worker actually settled', async () => {
  const { client, command, f } = await setup();
  // Two issuers have independent sequences. A collision may be refused or remapped.
  const first = command('first');
  const original = command('ack', first.commandId);
  const acks: CommandFinalAck[] = [];
  const stop = arm((s) =>
    s.observeAck((a) => {
      if (a.originalKey.key === 'ack') acks.push(a);
    })
  );
  try {
    const resume = await f.pause();
    const prior = client.submitWrite(first);
    const pending = client.submitWrite(original);
    resume();
    expect((await within(prior)).ok).toBe(true);
    const result = await within(pending);
    if (!result.ok) {
      expect(f.object('ack')).toBeNull();
      return;
    }
    expect(f.object('ack')?.want).toBe('run');
    expect(acks).toHaveLength(1);
    expect(result.ack.commandId).toEqual(acks[0]?.commandId);
  } finally {
    stop();
  }
});

it('A3 a stale opening cannot consume the live backup pause token', async () => {
  const initial = await setup();
  const { client, h, f, inspect } = initial;
  const staleGeneration = initial.owner.openingGeneration as OpeningGeneration;
  await client.close(f.database);
  await inspect();
  const currentGeneration = client.getOpeningRef(f.database)?.openingGeneration;
  if (!currentGeneration || currentGeneration === staleGeneration)
    throw new Error('Core did not reopen');
  const barrier = () => ({
    ...initial.barrier(),
    openingGeneration: currentGeneration as OpeningGeneration,
  });
  const common = { pauseTokenId: randomUUID(), rootScope: h.core.dataRoot };
  const paused = await client.submitBarrier({
    ...barrier(),
    ...common,
    barrierKind: 'backup-pause',
  });
  expect(paused.ok).toBe(true);
  const resume = () => ({
    ...barrier(),
    ...common,
    reason: 'completed' as const,
    barrierKind: 'backup-resume' as const,
  });
  const stale = await client.submitBarrier({ ...resume(), openingGeneration: staleGeneration });
  const current = await client.submitBarrier(resume());
  expect([stale.ok, current.ok]).toEqual([false, true]);
});

it('A4 revoked policy close cannot publish after a backup resumes', async () => {
  const { client, f, inspect, state, barrier } = await setup();
  const resume = await f.pause();
  const controller = new AbortController();
  const b = barrier();
  const pending = client.submitBarrier(
    {
      ...b,
      barrierKind: 'policy-publication',
      input: {
        kind: 'close',
        openingId: state.openingId,
        expectedTransitionId: state.transitionId,
        transitionId: randomUUID(),
        publisherId: randomUUID(),
      },
    },
    { signal: controller.signal }
  );
  controller.abort();
  const word = readDecisionWord(b.decisionCell);
  resume();
  const result = await within(pending);
  const after = await inspect();
  expect({ word: word.state, ok: result.ok, after }).toEqual({
    word: 'REVOKED',
    ok: false,
    after: state,
  });
});

it('A5 readback does not certify a different input for the same object', async () => {
  const { client, command, f, owner } = await setup();
  const first = command('same');
  expect((await client.submitWrite(first)).ok).toBe(true);
  const { input, options } = f.admission('same', undefined, 5000, 'b');
  const second = freezeCoreWriteCommand({
    family: 'host-desired-objects',
    operation: 'core-journal',
    commandId: 987652,
    owner,
    ...options,
    payload: { database: f.database, operation: 'core-journal' as const, input },
  });
  expect(first.inputDigest).not.toEqual(second.inputDigest);
  const evidence = await client.reconciler.readbackByOriginalKey({
    databaseKey: f.database,
    originalKey: second.originalKey,
    inputDigest: second.inputDigest,
  });
  expect(evidence.kind).not.toBe('committed');
});

it('A6 readback returns control to Main before waiting for SQLite', async () => {
  const { client, h, command } = await setup();
  const original = command('read-timing');
  expect((await client.submitWrite(original)).ok).toBe(true);
  const path = h.core.sqlite.name;
  await client.close(original.databaseKey);
  h.core.sqlite.close();
  const lock = new Database(path, { fileMustExist: true });
  try {
    lock.pragma('journal_mode=WAL');
    lock.pragma('locking_mode=EXCLUSIVE');
    lock.exec('BEGIN EXCLUSIVE');
    // Measure only the synchronous prefix. Release SQLite before awaiting the evidence.
    const start = performance.now();
    const result = client.reconciler.readbackByOriginalKey({
      databaseKey: `core:${path}`,
      originalKey: original.originalKey,
      inputDigest: original.inputDigest,
    });
    const elapsed = performance.now() - start;
    lock.exec('ROLLBACK');
    lock.close();
    await result;
    expect(elapsed).toBeLessThan(100);
  } finally {
    if (lock.open) lock.close();
  }
}, 15000);

it('A7 a normal SQL write with a missing reply ends its wait at the default budget', async () => {
  const { f, client, h } = await setup();
  const loss = arm((s) =>
    s.armDropReplyKeepWorkerAlive({ databaseKey: f.database, operation: 'write' })
  );
  const pending = observe(
    client.write(f.database, [
      { mode: 'run', sql: 'CREATE TABLE missing_reply (id TEXT PRIMARY KEY)', parameters: [] },
    ])
  );
  try {
    await within(loss.dropped);
    expect(
      h.core.sqlite.prepare("SELECT name FROM sqlite_schema WHERE name='missing_reply'").get()
    ).toBeTruthy();
    const outcome = await Promise.race([pending, delay(31500, 'still waiting')]);
    expect(outcome).toMatchObject({ ok: false, error: { commit: 'unknown' } });
  } finally {
    loss.deliverLateReply();
    await within(pending);
    await vi.waitFor(() => expect(client.reconciler.isHostIsolated(0)).toBe(false), {
      timeout: 5000,
    });
    loss.disarm();
  }
}, 50000);

it('A8 a Host write without the original connection cannot borrow current Ready', async () => {
  const { client, f } = await setup();
  const { input } = f.admission('unbound');
  const result = await observe(client.coreJournal(f.database, input));
  expect({ accepted: result.ok, persisted: f.object('unbound')?.want }).toEqual({
    accepted: false,
    persisted: undefined,
  });
});

it('A9 capture cannot confirm an authorized open of a missing file with create false', async () => {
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
    const path = join(dataRoot, 'absent.sqlite');
    const result = await client.submitBarrier({
      ...barrier(),
      ...cut,
      barrierKind: 'capture-cut-action',
      action: 'authorized-open',
      bypassesOwnPause: true,
      openInput: { database: `app:${path}`, operation: 'open', path, create: false },
    });
    expect(result.ok).toBe(false);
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

it('A10 statement entry refuses accessors without executing caller code', async () => {
  const { client, h, f } = await setup();
  let calls = 0;
  const result = await observe(
    client.write(f.database, [
      {
        mode: 'run',
        parameters: [],
        get sql() {
          calls++;
          return 'CREATE TABLE accessor_check (id INTEGER)';
        },
      },
    ])
  );
  const row = h.core.sqlite
    .prepare("SELECT name FROM sqlite_schema WHERE name='accessor_check'")
    .get();
  expect({ calls, ok: result.ok, row }).toEqual({ calls: 0, ok: false, row: undefined });
});

it('A11 close drains an admitted snapshot or ends it before retiring that opening', async () => {
  const { client, f, owner } = await setup();
  expect((await f.submit('drain')).ok).toBe(true);
  let settled = false;
  const pending = client.reader
    .readSnapshot({
      commandClass: 'read',
      databaseKey: f.database,
      expectedOpeningGeneration: owner.openingGeneration as OpeningGeneration,
      queryName: 'nanohost.desired-object',
      params: { targetId, objectKey: 'drain' },
      deadline: deadlineFromTimeoutMs(5000),
    })
    .finally(() => {
      settled = true;
    });
  await client.close(f.database);
  const drained = settled;
  const result = await pending;
  expect({ drained, lateValue: !drained && result.state === 'value' }).toEqual({
    drained: true,
    lateValue: false,
  });
}, 12000);

it('A12 the transaction checks Ready for the target of the actual mutation', async () => {
  const { client, f, h } = await setup();
  const { input, options } = f.admission('other-target');
  const changed = { ...input, mutation: { ...input.mutation, targetId: 'host-2' } };
  const result = await observe(
    client.coreJournal(f.database, changed, {
      ...options,
      originalKey: { ...options.originalKey, scope: 'host-2' },
    })
  );
  const row = readNanoHostDesiredObject(h.core.sqlite, 'host-2', 'other-target');
  expect({ accepted: result.ok, persisted: row?.want }).toEqual({
    accepted: false,
    persisted: undefined,
  });
});

it('A13 a command frozen before connection end cannot start after synchronous revocation', async () => {
  const { client, h, command, f } = await setup();
  const publicationBarrier = createTargetPublicationBarrier({
    revokeConnectionCommands: (id) => client.revokeConnectionCommands(id),
  });
  const bound = await client.bindAdmittedNanoHostOwnerV2({
    dataRoot: h.core.dataRoot,
    publicationBarrier,
  });
  if (bound.state !== 'ready') throw new Error('owner unavailable');
  const original = command('ended');
  const tenure = original.expectedTenure;
  if (!tenure) throw new Error('tenure missing');
  publicationBarrier.registerActiveConnection(tenure);
  expect(publicationBarrier.isOriginalConnectionCurrent(tenure)).toBe(true);
  publicationBarrier.revokeSessionSynchronously(tenure, {
    entry: 'session-close',
    originalOccurrenceKey: randomUUID(),
    closedGeneration: 1,
    observedAuthorityGeneration: null,
  });
  expect(publicationBarrier.isOriginalConnectionCurrent(tenure)).toBe(false);
  const result = await bound.value.client.submitWrite(original);
  expect({ accepted: result.ok, persisted: f.object('ended')?.want }).toEqual({
    accepted: false,
    persisted: undefined,
  });
});

it('A14 a no-change Sync retains the worker no-write disposition', async () => {
  const { client, f, owner } = await setup();
  const { options } = f.admission('sync');
  const payload = {
    database: f.database,
    operation: 'core-journal' as const,
    input: {
      kind: 'host-desired-objects' as const,
      mutation: {
        kind: 'apply-sync' as const,
        targetId,
        inventory: HostObjectInventorySchema.parse(JSON.parse(inventory().toString())),
        observedAt: new Date().toISOString(),
      },
    },
  };
  const make = (commandId: number) =>
    freezeCoreWriteCommand({
      family: 'host-desired-objects',
      operation: 'core-journal',
      commandId,
      owner,
      ...options,
      originalKey: { ...options.originalKey, key: `sync-${commandId}` },
      payload,
    });
  expect((await client.submitWrite(make(81))).ok).toBe(true);
  const again = make(82);
  const result = await client.submitWrite(again);
  expect(readDecisionWord(again.decisionCell).state).toBe('NOT_COMMITTED');
  expect(result).toMatchObject({
    ok: true,
    writeDisposition: 'no-write-verified',
    ack: { decisionState: 'NOT_COMMITTED', productWritten: false },
  });
});

it('A15 empty capture read is independent of an in-flight Core writer', async () => {
  const { client, f, h } = await setup();
  const bound = await client.bindAdmittedNanoHostOwnerV2({
    dataRoot: h.core.dataRoot,
    publicationBarrier: createTargetPublicationBarrier(),
  });
  if (bound.state !== 'ready') throw new Error('owner unavailable');
  const owner = bound.value.nanoHostOpening;
  const read = () =>
    client.reader.readCaptureGate({
      commandClass: 'read',
      databaseKey: owner.databaseKey,
      expectedOpeningGeneration: owner.openingGeneration as OpeningGeneration,
      input: { sandboxBindingRef: 'no-resident-or-hint' },
      deadline: deadlineFromTimeoutMs(1800),
    });
  expect(await read()).toMatchObject({ state: 'value', value: [] });
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('hold')));
  const pending = f.submit('hold');
  try {
    await within(pause.reached);
    expect(await within(read())).toMatchObject({ state: 'value', value: [] });
  } finally {
    pause.release();
    pause.disarm();
    await within(pending);
  }
}, 12000);

it('A16 the worker refuses a Policy transition outside the decision protocol', async () => {
  const { client, h, f } = await setup();
  await client.close(f.database);
  const dataRoot = h.core.dataRoot;
  const scope = nativeProductScope(dataRoot, { kind: 'server' });
  const database = f.database;
  const hostIncarnation = 'host-0#1';
  const worker = new Worker(
    join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'control-store-worker.mjs'),
    { workerData: { hostIndex: 0, hostIncarnation } }
  );
  try {
    async function send(message: unknown) {
      const reply = once(worker, 'message');
      worker.postMessage(message);
      return (await within(reply))[0];
    }
    const base = { protocolVersion: CONTROL_WORKER_VERSION, hostIncarnation };
    const opened = await send({
      ...base,
      kind: 'core-write-barrier',
      barrier: {
        commandClass: 'lifecycle-barrier',
        barrierKind: 'open',
        barrierId: 'open-1',
        databaseKey: database,
        openingGeneration: 1,
        crossPortOrder: { barrierEpoch: 0 },
        deadline: deadlineFromTimeoutMs(5000),
        decisionCell: createCommandDecisionCell(),
        hostIndex: 0,
        openInput: {
          database,
          operation: 'open',
          path: scope.path,
          create: false,
          initialize: 'core',
          dataRoot,
          productOwner: scope.owner,
          contentMount: scope.contentMount,
        },
        readOnlyProbeOnRefusal: false,
        forbidSyntheticReplacement: true,
      },
    });
    expect(opened.reply.ok).toBe(true);
    const inspect = (id: number) =>
      send({
        ...base,
        kind: 'core-write-command',
        id,
        operation: 'runtime-policy-publication',
        portKind: 'ordinary',
        crossPortOrder: { causalLaneKey: database, barrierEpoch: 0 },
        originalKey: { kind: 'receipt', scope: database, key: `inspect-${id}` },
        inputDigest: 'sha256:inspect',
        expectedTenure: null,
        deadline: deadlineFromTimeoutMs(5000),
        decisionCell: createCommandDecisionCell(),
        stagePlan: null,
        command: { operation: 'runtime-policy-publication', database, input: { kind: 'inspect' } },
      });
    const state = (await inspect(17)).reply.result;
    expect(state.state).toBe('unavailable');
    const reply = await send({
      version: CONTROL_WORKER_VERSION,
      id: 18,
      operation: 'runtime-policy-publication',
      database,
      input: {
        kind: 'close',
        openingId: state.openingId,
        expectedTransitionId: state.transitionId,
        publisherId: randomUUID(),
        transitionId: randomUUID(),
      },
    });
    const after = (await inspect(19)).reply.result;
    expect({ accepted: reply.status === 'ok', after }).toEqual({ accepted: false, after: state });
  } finally {
    await worker.terminate();
  }
}, 12000);

it('A17 Vault entry retains the original key across the asynchronous open', async () => {
  const { client, h } = await setup();
  const key = allocateEntityId('vault');
  const originalKey = { kind: 'receipt' as const, scope: 'vault', key };
  const acks: CommandFinalAck[] = [];
  const stop = arm((s) =>
    s.observeAck((a) => {
      if (a.operation === 'vault') acks.push(a);
    })
  );
  try {
    const pending = client.vault(
      h.core,
      'reference-create',
      {
        ownerScope: 'server',
        referenceId: key,
        displayName: 'Test reference',
        secretKind: 'repository-token',
        backendKind: 'encrypted-file',
      },
      { originalKey, deadline: deadlineFromTimeoutMs(5000) }
    );
    originalKey.key = allocateEntityId('vault');
    await pending;
    expect(acks).toHaveLength(1);
    expect(acks[0]?.originalKey.key).toBe(key);
  } finally {
    stop();
  }
});

it('A18 settled commands release their payloads after close', async () => {
  const { client, command, f } = await setup();
  async function write(index: number) {
    const c = command(`settled-${index}`);
    const weak = new WeakRef(c);
    const result = await client.submitWrite(c);
    if (!result.ok) throw new Error('unexpected refusal');
    return weak;
  }
  const refs: WeakRef<object>[] = [];
  for (let i = 0; i < 12; i++) refs.push(await write(i));
  await client.close(f.database);
  // A collectible control distinguishes retention by the client from a skipped GC cycle.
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

it('A19 a first tenant commit cannot authorize a second transaction after expiry', async () => {
  const { h, client } = await setup();
  const dataRoot = join(h.core.dataRoot, 'tenant');
  await createDemoStore({ dataRoot, knowledge: [] });
  const core = openCoreDb(dataRoot);
  const reader = openWorkspaceReadDb(dataRoot, workspaceId);
  try {
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId,
      ownerUserId: ensureLocalUser(core),
    });
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    await client.vault(core, 'reference-create', {
      ownerScope: 'workspace',
      workspaceId,
      referenceId,
      displayName: 'Tenant outcome',
      secretKind: 'provider-api-key',
      backendKind: 'encrypted-file',
    });
    await client.vault(core, 'grant-create', {
      allowedInjectionPaths: ['runtime-file'],
      grantId,
      lifetime: 'turn',
      ownerScope: 'workspace',
      vaultReferenceId: referenceId,
      workspaceId,
    });
    const status = () =>
      reader.sqlite
        .prepare('SELECT status FROM vault_grants WHERE grant_id=?')
        .pluck()
        .get(grantId);
    expect(status()).toBe('active');
    const pause = arm((s) =>
      s.pauseWorkerAt('after-tenant-commit-before-outer-commit', { operation: 'vault' })
    );
    const ack = Promise.withResolvers<CommandFinalAck>();
    const stop = arm((s) =>
      s.observeAck((a) => {
        if (a.operation === 'vault') ack.resolve(a);
      })
    );
    const pending = observe(
      client.vault(
        core,
        'reference-revoke',
        { referenceId },
        { deadline: deadlineFromTimeoutMs(1500) }
      )
    );
    try {
      await within(pause.reached);
      const atPause = status();
      expect(
        reader.sqlite
          .prepare('SELECT status FROM vault_references WHERE reference_id=?')
          .pluck()
          .get(referenceId)
      ).toBe('revoked');
      await delay(1650);
      pause.release();
      const result = await within(pending);
      const settled = await within(ack.promise);
      expect(result).toMatchObject({ ok: false, error: { commit: 'unknown' } });
      expect({
        status: status(),
        committed: settled.stages.filter(
          (s) => s.stage === 'vault-tenant-sql' && s.disposition === 'committed'
        ).length,
      }).toEqual({ status: atPause, committed: 1 });
    } finally {
      pause.disarm();
      stop();
      await within(pending);
    }
  } finally {
    reader.sqlite.close();
    core.sqlite.close();
  }
}, 20000);

it('A20 a backup pause whose drain exceeds its budget cannot acquire the hold later', async () => {
  const { client, h, f, barrier } = await setup();
  const pause = arm((s) => s.pauseWorkerAt('before-deciding-cas', f.target('drain-pause')));
  const write = f.submit('drain-pause');
  try {
    await within(pause.reached);
    const common = { pauseTokenId: randomUUID(), rootScope: h.core.dataRoot };
    const pending = client.submitBarrier({
      ...barrier(),
      ...common,
      barrierKind: 'backup-pause',
      deadline: deadlineFromTimeoutMs(100),
    });
    const early = await Promise.race([pending, delay(350, 'waiting' as const)]);
    pause.release();
    const reply = await within(pending);
    if (reply.ok)
      await client.submitBarrier({
        ...barrier(),
        ...common,
        barrierKind: 'backup-resume',
        reason: 'completed',
      });
    expect({ early: early === 'waiting' ? 'waiting' : early.ok, final: reply.ok }).toEqual({
      early: false,
      final: false,
    });
  } finally {
    pause.disarm();
    await within(write);
  }
});

async function closeCase() {
  const { client, h } = await setup();
  const publicationBarrier = createTargetPublicationBarrier();
  const bound = await client.bindAdmittedNanoHostOwnerV2({
    dataRoot: h.core.dataRoot,
    publicationBarrier,
  });
  if (bound.state !== 'ready') throw new Error('owner unavailable');
  const owner = bound.value;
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
  const submit = () =>
    owner.submitTargetClose({
      targetId,
      closeIdentity,
      expectedTenure: null,
      deadline: deadlineFromTimeoutMs(5000),
    });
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
  return {
    client,
    submit,
    inspect,
    originalKey,
    closeIdentity,
    publicationBarrier,
    databaseKey: owner.nanoHostOpening.databaseKey,
  };
}

it('A21 recover the original Native close after writer end and successful restart', async () => {
  const { client, databaseKey, submit, inspect, originalKey } = await closeCase();
  const stop = arm((s) =>
    s.armKillAfterCommitBeforeReply({ databaseKey, operation: 'nanohost-owner', originalKey })
  );
  const pending = submit();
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
    const stored = inspect();
    if (stored.kind !== 'committed' || !stored.inputDigest)
      throw new Error('missing durable Native close');
    const result = await client.reconciler.readbackByOriginalKey({
      databaseKey,
      originalKey,
      inputDigest: stored.inputDigest,
    });
    expect(result).toMatchObject({
      kind: 'committed',
      originalKey,
      historyComplete: true,
      inputDigest: stored.inputDigest,
    });
  } finally {
    stop.disarm();
    await within(pending);
  }
}, 15000);

it('A22 the original close occurrence stays fixed while waiting for publication', async () => {
  const { publicationBarrier, submit, inspect, closeIdentity, originalKey } = await closeCase();
  const prior = publicationBarrier.beginPublication(targetId, randomUUID(), 'ready-committing');
  const pending = submit();
  closeIdentity.originalOccurrenceKey = `session-close:${targetId}:1:${randomUUID()}`;
  publicationBarrier.completePublication(prior, 1);
  const reply = await pending;
  expect(reply.ok).toBe(true);
  expect({ key: reply.ack?.originalKey.key, stored: inspect().kind }).toEqual({
    key: originalKey.key,
    stored: 'committed',
  });
});
