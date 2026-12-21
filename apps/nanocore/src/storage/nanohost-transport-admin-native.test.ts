// openkit-test-platform: posix
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  type ControlNanoHostTransportInput,
  NANOHOST_TRANSPORT_ADMIN_REFUSAL,
} from '../auth/nanohost-transport-codecs.js';
import {
  getNanoHostTransportTokenRecord,
  isNanoHostTransportIdentityActive,
} from '../auth/nanohost-transport-token-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { disposeTestStore } from '../test-support/store.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import {
  nanoHostReaders,
  nanoHostTarget,
  nanoHostWorkerFixture,
} from './test-support/nanohost-worker-client.fixture.js';
import { nativeProductScope } from './workspace-file-records.js';

// Retains the A10 storage-owner observation of the actual writer connection's synchronous=FULL pragma.
const writerSyncProbe = vi.hoisted(() => ({
  active: undefined as { path: string; values: Int32Array } | undefined,
}));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class ObservedWorker extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        if (
          writerSyncProbe.active !== undefined &&
          typeof options?.workerData?.hostIndex === 'number'
        ) {
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          const prelude = `
            const {workerData} = require('node:worker_threads');
            const Database = require(workerData.databaseModule);
            const exec = Database.prototype.exec;
            Database.prototype.exec = function(sql) {
              const result = exec.call(this, sql);
              if (/^COMMIT$/i.test(sql) && this.name === workerData.syncTargetPath) {
                let synchronous = -1;
                try { synchronous = Number(this.pragma('synchronous', { simple: true })); } catch {}
                Atomics.store(workerData.syncValues, 0, synchronous);
              }
              return result;
            };
          `;
          super(prelude + entry, {
            ...options,
            eval: true,
            workerData: {
              ...options.workerData,
              databaseModule: createRequire(import.meta.url).resolve('better-sqlite3'),
              syncTargetPath: writerSyncProbe.active.path,
              syncValues: writerSyncProbe.active.values,
            },
          });
          return;
        }
        super(filename, options);
      }
    },
  };
});

it('joins current Core administrator authority to the redacted Native Token lifecycle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-transport-admin-native-'));
  const core = openCoreDb(root);
  onTestFinished(() => disposeTestStore(root, core));
  applyMigrations(core);
  const userId = ensureLocalUser(core);
  const owner = openNanoHostTestOwner();
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const Database = require(workerData.database);
    const loaded = Promise.all(workerData.modules.map(url => import(url)));
    parentPort.on('message', async (input) => {
      const [native, db] = await loaded;
      const sqlite = new Database(workerData.path, { fileMustExist: true });
      const audit = input.kind === 'lifecycle-audit';
      const coreDb = audit ? db.openCoreDb(workerData.root) : db.openCoreReadDb(workerData.root);
      sqlite.pragma('foreign_keys = ON');
      sqlite.pragma('synchronous = FULL');
      try {
        const value = coreDb.sqlite.transaction(() =>
          audit
            ? native.applyControlNanoHostTransport(
                coreDb, input, input.admitNative ? { sqlite } : undefined
              )
            : sqlite.transaction(() =>
                native.applyNanoHostAdministratorTransport(sqlite, coreDb, input)
              ).immediate()
        )();
        parentPort.postMessage({ ok: true, value });
      } catch (error) {
        parentPort.postMessage({ ok: false, message: error.message, code: error.code });
      } finally {
        coreDb.sqlite.close();
        sqlite.close();
      }
    });
    `,
    {
      eval: true,
      workerData: {
        root,
        path: owner.sqlite.name,
        database: createRequire(import.meta.url).resolve('better-sqlite3'),
        modules: [
          new URL('../../dist/auth/nanohost-transport-native.js', import.meta.url).href,
          new URL('../../dist/storage/db.js', import.meta.url).href,
        ],
      },
    }
  );
  onTestFinished(async () => {
    await worker.terminate();
  });
  const publish = async (input: object) => {
    const reply = once(worker, 'message');
    worker.postMessage(input);
    const [result] = await reply;
    if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
    return result.value;
  };
  const actor = { kind: 'local', userId } as const;
  const deploymentId = testEntityId('dep', 'transport-admin-owner');
  const identityId = 'transport-admin-owner';
  const first = testEntityId('nhtok', 'transport-admin-first');
  const issued = testEntityId('nhtok', 'transport-admin-issued');
  const rotated = testEntityId('nhtok', 'transport-admin-rotated');
  const replacement = testEntityId('nhtok', 'transport-admin-replacement');
  const now = new Date('2026-11-21T00:00:00.000Z');
  const issuance = (tokenId: string, digit: string) => ({
    tokenId,
    tokenHash: `sha256:${digit.repeat(64)}`,
    ownerNanoHostIdentityId: identityId,
    deploymentId,
    responsibleServerAdminActorId: userId,
    expiresAt: '2030-11-21T00:00:00.000Z',
    now,
  });

  await expect(
    publish({ kind: 'enroll', actor, record: issuance(first, 'a') })
  ).resolves.toMatchObject({
    kind: 'record',
    record: { tokenId: first, status: 'active' },
  });
  await expect(
    publish({
      kind: 'issue',
      actor: { ...actor, userId: testEntityId('usr', 'transport-admin-denied') },
      record: issuance(issued, 'b'),
    })
  ).rejects.toMatchObject({ code: NANOHOST_TRANSPORT_ADMIN_REFUSAL.code });
  expect(getNanoHostTransportTokenRecord(owner, issued)).toBeNull();
  const original = await publish({ kind: 'issue', actor, record: issuance(issued, 'b') });
  expect(original).toMatchObject({ kind: 'record', record: { tokenId: issued, status: 'active' } });
  expect(original.record).not.toHaveProperty('tokenHash');

  const rotate = (tokenId: string) =>
    publish({
      kind: 'rotate',
      actor,
      tokenId,
      successorTokenId: rotated,
      successorTokenHash: issuance(rotated, 'c').tokenHash,
      overlapSeconds: 60,
      now,
    });
  await expect(rotate(rotated)).resolves.toEqual({ kind: 'rotation', result: null });
  await expect(rotate(issued)).resolves.toMatchObject({
    kind: 'rotation',
    result: {
      record: { tokenId: rotated, predecessorTokenId: issued },
      rotatedRecord: { status: 'rotated' },
    },
  });
  const decommission = (deploymentId: string) =>
    publish({
      kind: 'decommission',
      actor,
      identityId,
      deploymentId,
      now,
    });
  await expect(decommission(testEntityId('dep', 'transport-admin-foreign'))).rejects.toThrow(
    'exact active identity'
  );
  expect(getNanoHostTransportTokenRecord(owner, rotated)).toMatchObject({ status: 'active' });
  await expect(publish({ kind: 'revoke', actor, tokenId: first, now })).resolves.toMatchObject({
    kind: 'record',
    record: { tokenId: first, status: 'revoked' },
  });
  await expect(decommission(deploymentId)).resolves.toMatchObject({ kind: 'decommission' });
  expect(isNanoHostTransportIdentityActive(owner, identityId, deploymentId)).toBe(false);
  await expect(
    publish({ kind: 'enroll', actor, record: issuance(replacement, 'd') })
  ).resolves.toMatchObject({
    kind: 'record',
    record: { tokenId: replacement, status: 'active' },
  });
  await owner.reopen();
  const rotatedRecord = getNanoHostTransportTokenRecord(owner, rotated);
  expect(rotatedRecord).toMatchObject({ status: 'revoked' });
  expect(isNanoHostTransportIdentityActive(owner, identityId, deploymentId)).toBe(true);
  const audit = {
    kind: 'lifecycle-audit',
    action: 'nanohost.transport.rotate',
    record: rotatedRecord,
    actorUserId: userId,
  };
  await expect(publish(audit)).rejects.toMatchObject({
    code: 'nanohost_transport_storage_unavailable',
  });
  await expect(publish({ ...audit, admitNative: true })).resolves.toEqual({ kind: 'audit' });
  const auditRow = core.sqlite
    .prepare("SELECT outcome, summary FROM audit_events WHERE action = 'nanohost.transport.rotate'")
    .get();
  expect(auditRow).toEqual({
    outcome: 'failed',
    summary: expect.stringContaining(`predecessor ${issued} status=revoked`),
  });
});

it('rechecks the current Core administrator before each administrator Token stage', async () => {
  const f = await nanoHostWorkerFixture();
  const core = openCoreDb(f.root);
  onTestFinished(() => {
    if (core.sqlite.open) core.sqlite.close();
  });
  const administrator = ensureLocalUser(core);
  const tokenId = allocateEntityId('nhtok');
  await f.owner.enrollTransport({
    kind: 'enroll',
    actor: { kind: 'local', userId: administrator },
    record: {
      tokenId,
      tokenHash: `sha256:${'b'.repeat(64)}`,
      ownerNanoHostIdentityId: nanoHostTarget.identityId,
      deploymentId: readDataRootLayoutMarker(f.root).deploymentId,
      responsibleServerAdminActorId: administrator,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
  const revoke = (actor?: { kind: 'local'; userId: string }) =>
    f.owner.administerTransport({ kind: 'revoke', tokenId, ...(actor ? { actor } : {}) });
  await expect(revoke({ kind: 'local', userId: allocateEntityId('usr') })).rejects.toMatchObject({
    code: 'deployment_admin_required',
    status: 403,
  });
  await expect(revoke()).rejects.toMatchObject({
    code: 'precondition',
    commit: 'not-committed',
  });
  await expect(f.owner.listTransportTokens()).resolves.toMatchObject({
    state: 'ready',
    value: [{ tokenId, status: 'active' }],
  });
  await expect(revoke({ kind: 'local', userId: administrator })).resolves.toMatchObject({
    kind: 'record',
    record: { tokenId, status: 'revoked' },
  });
});

it('ACKs local transport at FULL and leaves deciding administrator authority and both Audit tuples on Core', async () => {
  const f = await nanoHostWorkerFixture();
  const syncValues = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(syncValues, 0, -1);
  writerSyncProbe.active = { path: f.path, values: syncValues };
  onTestFinished(() => {
    writerSyncProbe.active = undefined;
  });
  await shutdownControlStoreWorkerClient();
  const writer = getControlStoreWorkerClient();
  const serverScope = nativeProductScope(f.root, { kind: 'server' });
  await writer.open({
    database: f.coreKey,
    path: f.corePath,
    create: false,
    initialize: 'core',
    productOwner: serverScope.owner,
    contentMount: serverScope.contentMount,
    dataRoot: f.root,
  });
  const bound = await writer.bindNanoHostOwner(f.root, nanoHostReaders, f.serving);
  if (bound.state !== 'ready') throw new Error('Expected NanoHost owner to rebind.');
  const owner = bound.value;

  const input: Extract<ControlNanoHostTransportInput, { kind: 'enroll' }> = {
    kind: 'enroll',
    record: {
      tokenId: 'fixture-token',
      tokenHash: `sha256:${'b'.repeat(64)}`,
      ownerNanoHostIdentityId: nanoHostTarget.identityId,
      deploymentId: nanoHostTarget.deploymentId,
      responsibleServerAdminActorId: 'fixture-admin',
      expiresAt: '2026-12-01T00:00:00.000Z',
      now: new Date(nanoHostTarget.observedAt),
    },
  };
  const precondition = { code: 'precondition', commit: 'not-committed' };
  await expect(
    owner.transport({ ...input, actor: { kind: 'local', userId: 'fixture-admin' } })
  ).rejects.toMatchObject(precondition);
  await expect(owner.listTransportTokens()).resolves.toEqual({ state: 'ready', value: [] });

  const pause = getCoreWriteTestSeams().pauseWorkerAt('after-commit-before-reply', {
    databaseKey: f.database,
    operation: 'nanohost-owner',
  });
  onTestFinished(() => pause.disarm());
  let acknowledged = false;
  const enrollment = owner.transport(input).then((outcome) => {
    acknowledged = true;
    return outcome;
  });
  const drain = await (async () => {
    try {
      await pause.reached;
      expect(Atomics.load(syncValues, 0)).toBe(2);
      expect(acknowledged).toBe(false);
      await expect(owner.listTransportTokens()).resolves.toMatchObject({
        state: 'ready',
        value: [{ tokenId: input.record.tokenId, status: 'active' }],
      });
      let drained = false;
      const captured = writer.pauseForDataRootBackup(f.database).then((resume) => {
        drained = true;
        return resume;
      });
      const checkpoint = writer.checkpoint(f.coreKey);
      await nextTurn();
      expect(drained).toBe(false);
      expect(acknowledged).toBe(false);
      return { captured, checkpoint };
    } finally {
      pause.release();
      pause.disarm();
    }
  })();
  await expect(drain.checkpoint).resolves.toBeDefined();
  const resume = await drain.captured;
  resume();
  const enrolled = await enrollment;
  if (enrolled.kind !== 'record' || !enrolled.record)
    throw new Error('Expected a committed NanoHost enrollment.');
  expect(enrolled.record).toMatchObject({ tokenId: input.record.tokenId, status: 'active' });
  expect(enrolled.record).not.toHaveProperty('tokenHash');
  await expect(owner.listTransportTokens()).resolves.toEqual({
    state: 'ready',
    value: [enrolled.record],
  });

  await expect(
    owner.transport({
      kind: 'lifecycle-audit',
      action: 'nanohost.transport.enroll',
      record: enrolled.record,
      actorUserId: null,
    })
  ).rejects.toMatchObject(precondition);
  await expect(
    owner.transport({
      kind: 'decommission-audit',
      identityId: nanoHostTarget.identityId,
      deploymentId: nanoHostTarget.deploymentId,
      actorUserId: 'fixture-admin',
      newlyRevokedCount: 0,
      retainedTokenCount: 1,
      tokenLineage: '',
    })
  ).rejects.toMatchObject(precondition);
  await expect(writer.runtimeTarget(f.database, nanoHostTarget)).rejects.toMatchObject(
    precondition
  );

  const core = new Database(f.corePath, { readonly: true, fileMustExist: true });
  try {
    const table = core.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?");
    for (const name of ['nanohost_transport_tokens', 'nanohost_integration_identities']) {
      if (table.pluck().get(name) === undefined) continue;
      expect(core.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get(), name).toBe(0);
    }
    expect(core.prepare('SELECT count(*) FROM audit_events').pluck().get()).toBe(0);
  } finally {
    core.close();
  }
});

it('keeps the current Core administrator check ordered through the Native enrollment ACK', async () => {
  const f = await nanoHostWorkerFixture();
  const core = openCoreDb(f.root);
  onTestFinished(() => {
    if (core.sqlite.open) core.sqlite.close();
  });
  const administrator = ensureLocalUser(core);
  const enrollment = (userId: string) =>
    f.owner.enrollTransport({
      kind: 'enroll',
      actor: { kind: 'local', userId },
      record: {
        tokenId: allocateEntityId('nhtok'),
        tokenHash: `sha256:${'b'.repeat(64)}`,
        ownerNanoHostIdentityId: nanoHostTarget.identityId,
        deploymentId: readDataRootLayoutMarker(f.root).deploymentId,
        responsibleServerAdminActorId: userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
  await expect(enrollment(allocateEntityId('usr'))).rejects.toMatchObject({
    code: 'deployment_admin_required',
    status: 403,
  });
  expect(await f.owner.listTransportTokens()).toEqual({ state: 'ready', value: [] });

  const pause = getCoreWriteTestSeams().pauseWorkerAt('after-commit-before-reply', {
    databaseKey: f.database,
    operation: 'nanohost-owner',
  });
  onTestFinished(() => pause.disarm());
  const committed = enrollment(administrator);
  let checkpoint: ReturnType<typeof f.writer.checkpoint> | undefined;
  try {
    await pause.reached;
    let checkpointAcked = false;
    checkpoint = f.writer.checkpoint(f.coreKey).then((result) => {
      checkpointAcked = true;
      return result;
    });
    const controller = new AbortController();
    const blocked = expect(
      f.writer.pauseForDataRootBackup(undefined, { signal: controller.signal })
    ).rejects.toMatchObject({ commit: 'not-committed' });
    try {
      await nextTurn();
      await expect(f.writer.pauseForDataRootBackup()).rejects.toMatchObject({
        code: 'busy',
        commit: 'not-committed',
      });
      expect(checkpointAcked).toBe(false);
    } finally {
      controller.abort();
      await blocked;
    }
  } finally {
    pause.release();
    pause.disarm();
  }
  await expect(committed).resolves.toMatchObject({
    kind: 'record',
    record: { responsibleServerAdminActorId: administrator, status: 'active' },
  });
  await expect(checkpoint).resolves.toBeDefined();
});
