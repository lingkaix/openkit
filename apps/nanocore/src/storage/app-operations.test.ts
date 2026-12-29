import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  truncateSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { OperationInput } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  lightAppRoot,
  readVerifiedAppDefinition,
  writeDurableFile,
} from '../generative-kernel/app-db.js';
import { appSender, createKernelOperations } from '../generative-kernel/commands.js';
import { MAX_RESTORE_BYTES, snapshotRoot } from '../generative-kernel/snapshots.js';
import { allocateAppId } from '../generative-kernel/uuid.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { lightAppDbPath } from './fs-layout.js';
import { withReadOnlySqliteCopy } from './test-support/read-sqlite-copy.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { lightAppTarget, workspaceGenerationTarget } from './workspace-target.js';

const userId = allocateEntityId('usr');
let fixture: StorageFixture;
let operations: ReturnType<typeof createKernelOperations>;
let caller: AdmittedOperationContext;
let proposal: OperationInput<'kernel.apps.create'>;

beforeEach(() => {
  fixture = createStorageFixture([userId]);
  const { workspaceId, dataRoot } = fixture;
  operations = createKernelOperations(dataRoot, () => false);
  caller = {
    kind: 'public',
    modelRole: null,
    actor: { kind: 'session', userId },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: false },
    scope: { kind: 'workspace', workspaceId },
  };
  proposal = {
    workspaceId,
    requestId: randomUUID(),
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'Log',
    purpose: 'Keep entries.',
    references: [],
    collections: [
      {
        name: 'entries',
        type: 'base',
        description: 'Entries.',
        fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
        indexes: [],
      },
    ],
  };
});
afterEach(() => fixture.close());

async function log() {
  const { appId } = await operations['kernel.apps.create'](proposal, caller);
  return { workspaceId: fixture.workspaceId, appId, collection: 'entries', schemaRevision: 1 };
}

it('the reserved kernel format upgrade fails closed without an earlier format', async () => {
  await log();
  let refusal: unknown;
  try {
    operations['kernel.format.upgrade']();
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toMatchObject({ code: 'unsupported_operation', status: 400 });
});

it('A-PRT-106: app and record receipts require the same authenticated Worker lineage', async () => {
  const workspaceId = fixture.workspaceId;
  const actor = { kind: 'agent' as const, id: 'writer', responsibleUserId: userId };
  const lineage = {
    workspaceId,
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    launchId: allocateEntityId('launch'),
    packageSnapshotId: randomUUID(),
  };
  const context = {
    ...caller,
    kind: 'worker' as const,
    actor,
    actorRef: actor,
    lineage,
    requestId: proposal.requestId,
    bindings: { workspaceId, threadId: lineage.threadId, turnId: lineage.turnId },
  };
  const { appId } = await operations['kernel.apps.create'](proposal, context);
  const record = {
    workspaceId,
    appId,
    collection: 'entries',
    schemaRevision: 1,
    requestId: randomUUID(),
    data: { note: 'once' },
  };
  await operations['kernel.records.create'](record, { ...context, requestId: record.requestId });
  for (const change of [
    { threadId: allocateEntityId('th') },
    { turnId: allocateEntityId('tu') },
    { launchId: allocateEntityId('launch') },
    { packageSnapshotId: randomUUID() },
  ]) {
    const different = { ...context, lineage: { ...lineage, ...change } };
    await expect(operations['kernel.apps.create'](proposal, different)).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
    await expect(
      operations['kernel.records.create'](record, { ...different, requestId: record.requestId })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  }
});

it('A-GEN-27/29: creates, writes and projects the same current record on replay', async () => {
  const target = await log();
  const request = { ...target, requestId: randomUUID(), data: { note: 'first' } };
  const record = await operations['kernel.records.create'](request, caller);
  expect(record).toMatchObject({ revision: 1, data: { note: 'first' } });
  const patch = {
    ...target,
    recordId: record.id,
    expectedRecordRevision: 1,
    requestId: randomUUID(),
    data: { note: 'second' },
  };
  await operations['kernel.records.update'](patch, caller);
  await expect(operations['kernel.records.create'](request, caller)).resolves.toMatchObject({
    id: record.id,
    revision: 2,
    data: { note: 'second' },
  });
  await expect(
    operations['kernel.records.create']({ ...request, data: { note: 'different' } }, caller)
  ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
  await expect(
    operations['kernel.records.list']({ ...target, filter: 'note = "second"' }, caller)
  ).resolves.toMatchObject({ totalItems: 1, items: [{ id: record.id }] });
  expect(await log()).toEqual(target);
  await expect(
    operations['kernel.apps.list']({ workspaceId: target.workspaceId }, caller)
  ).resolves.toMatchObject({ totalItems: 1, items: [{ appId: target.appId }] });
});

it('A-GEN-17/28: stale edits undo every member of the batch, including a preceding insert', async () => {
  const target = await log();
  const record = await operations['kernel.records.create'](
    { ...target, requestId: randomUUID(), data: { note: 'first' } },
    caller
  );
  const url = '/api/collections/entries/records';
  const batch = {
    workspaceId: target.workspaceId,
    appId: target.appId,
    requestId: randomUUID(),
    schemaRevision: 1,
    requests: [
      { method: 'POST' as const, url, body: { data: { note: 'new' } } },
      {
        method: 'PATCH' as const,
        url: `${url}/${record.id}`,
        body: { expectedRecordRevision: 2, data: { note: 'changed' } },
      },
    ],
  };
  await expect(operations['kernel.records.batch'](batch, caller)).rejects.toMatchObject({
    code: 'conflict',
  });
  await expect(operations['kernel.records.list'](target, caller)).resolves.toMatchObject({
    totalItems: 1,
    items: [{ data: { note: 'first' } }],
  });
  batch.requests[1]!.body.expectedRecordRevision = 1;
  const applied = await operations['kernel.records.batch'](batch, caller);
  expect(applied.items).toMatchObject([{ data: { note: 'new' } }, { id: record.id, revision: 2 }]);
  await expect(operations['kernel.records.batch'](batch, caller)).resolves.toEqual(applied);
});

it('A-GEN-18/35: retirement keeps reads, while removal refuses both reads and replay', async () => {
  const target = await log();
  const request = { ...target, requestId: randomUUID(), data: { note: 'retained' } };
  const record = await operations['kernel.records.create'](request, caller);
  const { workspaceId, appId } = target;
  await operations['kernel.apps.retire'](
    { workspaceId, appId, requestId: randomUUID(), expectedAppRevision: 1 },
    caller
  );
  await expect(
    operations['kernel.records.create']({ ...request, requestId: randomUUID() }, caller)
  ).rejects.toMatchObject({ code: 'unsupported_operation' });
  await expect(
    operations['kernel.records.get']({ ...target, recordId: record.id }, caller)
  ).resolves.toEqual(record);
  fixture.workspace.exec("UPDATE workspace_members SET status='removed',removed_at=updated_at");
  await expect(operations['kernel.records.create'](request, caller)).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
  await expect(operations['kernel.records.list'](target, caller)).rejects.toMatchObject({
    code: 'workspace_access_denied',
  });
});

it('A-GEN-20: a schema change publishes a consistent recovery copy and replays without another one', async () => {
  const target = await log();
  const { workspaceId, appId } = target;
  await operations['kernel.records.create'](
    { ...target, requestId: randomUUID(), data: { note: 'before' } },
    caller
  );
  const current = await operations['kernel.apps.get']({ workspaceId, appId }, caller);
  const { appId: _app, schemaRevision: _revision, ...baseSchema } = current.schema!;
  const schema: OperationInput<'kernel.schema.update'>['schema'] = {
    ...baseSchema,
    collections: baseSchema.collections.map((collection, index) =>
      index === 0
        ? {
            ...collection,
            fields: [
              ...collection.fields,
              {
                name: 'comment',
                description: 'Optional comment.',
                type: 'text',
                required: false,
              },
            ],
          }
        : collection
    ),
  };
  const input = {
    workspaceId,
    appId,
    requestId: randomUUID(),
    schema,
    expectedAppRevision: 1,
    expectedSchemaRevision: 1,
  };
  const changed = await operations['kernel.schema.update'](input, caller);
  expect(changed).toMatchObject({ appRevision: 2, schemaRevision: 2 });
  await expect(operations['kernel.schema.update'](input, caller)).resolves.toEqual(changed);
  const { snapshots } = await operations['kernel.snapshots.list']({ workspaceId, appId }, caller);
  expect(snapshots).toMatchObject([
    { appRevision: 1, schemaRevision: 1, definitionVersion: current.schemaDigest },
  ]);
  await expect(
    operations['kernel.records.list']({ ...target, schemaRevision: 2 }, caller)
  ).resolves.toMatchObject({ items: [{ data: { note: 'before', comment: null } }] });
});

// A-GEN-20, A-GEN-29. Stop only the child running the schema update, after one byte.
it.each(['definitions', 'snapshots'])(
  'retries the same edit after an interrupted %s write and lists the recovery copies',
  async (directory) => {
    const { workspaceId, appId } = await log();
    const key = { workspaceId, appId };
    const current = await operations['kernel.apps.get'](key, caller);
    const { appId: _app, schemaRevision: _revision, ...schema } = current.schema!;
    const input = {
      ...key,
      expectedAppRevision: 1,
      expectedSchemaRevision: 1,
      requestId: randomUUID(),
      schema: { ...schema, title: 'Revised' },
    };
    const { dataRoot } = fixture;
    const target = join(lightAppRoot(dataRoot, workspaceId, appId), directory);
    const interrupt = `
      import fs from 'node:fs';
      import { dirname } from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      const open = fs.openSync;
      fs.openSync = (path, flags, mode) => {
        const fd = open(path, flags, mode);
        if ((flags === 'wx' || flags & fs.constants.O_EXCL) && dirname(path) === ${JSON.stringify(target)}) {
          fs.writeSync(fd, '{');
          process.kill(process.pid, 'SIGKILL');
        }
        return fd;
      };
      syncBuiltinESMExports();
    `;
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        `data:text/javascript,${encodeURIComponent(interrupt)}`,
        '-e',
        `
          import { readFileSync } from 'node:fs';
          import { createKernelOperations } from './src/generative-kernel/commands.ts';
          const { dataRoot, input, caller } = JSON.parse(readFileSync(0, 'utf8'));
          await createKernelOperations(dataRoot, () => false)['kernel.schema.update'](input, caller);
        `,
      ],
      { input: JSON.stringify({ dataRoot, input, caller }), encoding: 'utf8', timeout: 20000 }
    );
    expect(child.signal, child.stderr).toBe('SIGKILL');
    await expect(operations['kernel.schema.update'](input, caller)).resolves.toMatchObject({
      schemaRevision: 2,
    });
    const { snapshots } = await operations['kernel.snapshots.list'](key, caller);
    expect(snapshots).toContainEqual(
      expect.objectContaining({ schemaRevision: 1, definitionVersion: current.schemaDigest })
    );
  },
  30000
);

it('keeps the published definition when a competing creator writes different bytes', async () => {
  const { appId, schemaDigest } = await operations['kernel.apps.create'](proposal, caller);
  const root = lightAppRoot(fixture.dataRoot, fixture.workspaceId, appId);
  const winner = readVerifiedAppDefinition(root, schemaDigest);
  const path = join(root, 'definitions', `${schemaDigest.slice('sha256:'.length)}.json`);
  expect(() => writeDurableFile(path, 'other')).toThrowError(
    expect.objectContaining({ code: 'EEXIST' })
  );
  expect(readVerifiedAppDefinition(root, schemaDigest)).toEqual(winner);
});

async function twoRevisions() {
  const target = await log();
  const { workspaceId, appId } = target;
  const key = { workspaceId, appId };
  const create = { ...target, requestId: randomUUID(), data: { note: 'saved' } };
  const record = await operations['kernel.records.create'](create, caller);
  const current = await operations['kernel.apps.get'](key, caller);
  const { appId: _app, schemaRevision: _revision, ...schema } = current.schema!;
  await operations['kernel.schema.update'](
    {
      ...key,
      requestId: randomUUID(),
      schema: { ...schema, title: 'New title' },
      expectedAppRevision: 1,
      expectedSchemaRevision: 1,
    },
    caller
  );
  const {
    snapshots: [snapshot],
  } = await operations['kernel.snapshots.list'](key, caller);
  await operations['kernel.records.update'](
    {
      ...target,
      requestId: randomUUID(),
      schemaRevision: 2,
      recordId: record.id,
      expectedRecordRevision: 1,
      data: { note: 'later' },
    },
    caller
  );
  const restore = {
    ...key,
    requestId: randomUUID(),
    snapshotId: snapshot!.snapshotId,
    expectedAppRevision: 2,
  };
  return { key, restore, target, create, record };
}

it('A-GEN-21: a new definition after rollback never reuses the abandoned revision', async () => {
  const { restore, target, key } = await twoRevisions();
  const restored = await operations['kernel.snapshots.rollback'](restore, caller);
  const { appId: _id, schemaRevision: _revision, ...schema } = restored.schema!;
  const changed = await operations['kernel.schema.update'](
    {
      ...key,
      requestId: randomUUID(),
      schema: { ...schema, title: 'Different meaning' },
      expectedSchemaRevision: 1,
      expectedAppRevision: 3,
    },
    caller
  );
  expect.soft(changed).toMatchObject({ appRevision: 4, schemaRevision: 3 });
  await expect(
    operations['kernel.records.create'](
      { ...target, schemaRevision: 2, requestId: randomUUID(), data: { note: 'stale' } },
      caller
    )
  ).rejects.toMatchObject({ code: 'schema_stale' });
  expect(
    (await operations['kernel.records.list']({ ...target, schemaRevision: 3 }, caller)).items
  ).toHaveLength(1);
}, 15000);

it('A-GEN-20/21: an uncommitted definition is not history, and missing committed history blocks migration', async () => {
  const { restore, key } = await twoRevisions();
  const restored = await operations['kernel.snapshots.rollback'](restore, caller);
  const { appId: _id, schemaRevision: _revision, ...schema } = restored.schema!;
  const next = {
    ...key,
    expectedSchemaRevision: 1,
    expectedAppRevision: 3,
    requestId: randomUUID(),
    schema: { ...schema, title: 'Aborted' },
  };
  const db = new Database(lightAppDbPath(fixture.dataRoot, key.workspaceId, key.appId), {
    fileMustExist: true,
  });
  try {
    db.exec(
      `CREATE TRIGGER fail_edit BEFORE INSERT ON audit_events WHEN NEW.action='kernel.schema.update' BEGIN SELECT RAISE(ABORT,'edit refused'); END`
    );
    await expect(operations['kernel.schema.update'](next, caller)).rejects.toThrow();
    db.exec('DROP TRIGGER fail_edit');
    const changed = await operations['kernel.schema.update'](
      { ...next, schema: { ...schema, title: 'Admitted' }, requestId: randomUUID() },
      caller
    );
    expect(changed.schemaRevision).toBe(3);
    const { snapshots } = await operations['kernel.snapshots.list'](key, caller);
    const previous = snapshots.find((s) => s.schemaRevision === 2)!;
    const root = lightAppRoot(fixture.dataRoot, key.workspaceId, key.appId);
    truncateSync(join(root, 'definitions', `${previous.definitionVersion.slice(7)}.json`), 10);
    await expect(
      operations['kernel.schema.update'](
        { ...next, requestId: randomUUID(), expectedSchemaRevision: 3, expectedAppRevision: 4 },
        caller
      )
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect((await operations['kernel.apps.get'](key, caller)).appRevision).toBe(4);
  } finally {
    db.close();
  }
}, 20000);

it('A-GEN-21: restores once, keeps receipts, and can undo a rollback', async () => {
  const { key, restore, target, create, record } = await twoRevisions();
  const result = await operations['kernel.snapshots.rollback'](restore, caller);
  expect(result).toMatchObject({ appRevision: 3, schemaRevision: 1, title: 'Log' });
  expect(await operations['kernel.snapshots.rollback'](restore, caller)).toEqual(result);
  expect(await operations['kernel.records.create'](create, caller)).toEqual(record);
  const { snapshots } = await operations['kernel.snapshots.list'](key, caller);
  expect(snapshots).toHaveLength(2);
  await operations['kernel.snapshots.rollback'](
    {
      ...key,
      requestId: randomUUID(),
      snapshotId: snapshots[1]!.snapshotId,
      expectedAppRevision: 3,
    },
    caller
  );
  expect(
    await operations['kernel.records.list']({ ...target, schemaRevision: 2 }, caller)
  ).toMatchObject({ items: [{ data: { note: 'later' } }] });
}, 15000);

it('A-GEN-21/29: a failure writing the rollback Audit also rolls back the restored tables, metadata and receipt', async () => {
  const { key, restore, target } = await twoRevisions();
  const file = join(lightAppRoot(fixture.dataRoot, key.workspaceId, key.appId), 'data.sqlite');
  const live = new Database(file, { fileMustExist: true });
  try {
    live.exec(
      `CREATE TRIGGER fail_restore BEFORE INSERT ON audit_events WHEN NEW.action='kernel.snapshots.rollback' BEGIN SELECT RAISE(ABORT,'rollback audit failed'); END`
    );
    await expect(operations['kernel.snapshots.rollback'](restore, caller)).rejects.toThrow();
    expect((await operations['kernel.apps.get'](key, caller)).appRevision).toBe(2);
    expect(
      await operations['kernel.records.list']({ ...target, schemaRevision: 2 }, caller)
    ).toMatchObject({ items: [{ data: { note: 'later' } }] });
    expect(
      live
        .prepare('SELECT count(*) FROM idempotency_requests WHERE request_id=?')
        .pluck()
        .get(restore.requestId)
    ).toBe(0);
    live.exec('DROP TRIGGER fail_restore');
    await expect(operations['kernel.snapshots.rollback'](restore, caller)).resolves.toMatchObject({
      appRevision: 3,
    });
    expect(
      live
        .prepare('SELECT count(*) FROM audit_events WHERE request_id=?')
        .pluck()
        .get(restore.requestId)
    ).toBe(1);
  } finally {
    live.close();
  }
}, 15000);

it('A-GEN-21: refuses a valid copy of a different app, a modified file and an oversized copy before publication', async () => {
  const { key, restore } = await twoRevisions();
  const { appId } = await operations['kernel.apps.create'](
    { ...proposal, requestId: randomUUID() },
    caller
  );
  const source = snapshotRoot(fixture.dataRoot, key.workspaceId, key.appId);
  const destination = snapshotRoot(fixture.dataRoot, key.workspaceId, appId);
  mkdirSync(destination, { recursive: true });
  for (const ext of ['json', 'sqlite']) {
    const file = `${restore.snapshotId}.${ext}`;
    copyFileSync(join(source, file), join(destination, file));
  }
  await expect(
    operations['kernel.snapshots.rollback']({ ...restore, appId, expectedAppRevision: 1 }, caller)
  ).rejects.toMatchObject({ code: 'recovery_required' });
  const selected = join(source, `${restore.snapshotId}.sqlite`);
  truncateSync(selected, 100);
  await expect(operations['kernel.snapshots.rollback'](restore, caller)).rejects.toMatchObject({
    code: 'recovery_required',
  });
  truncateSync(selected, MAX_RESTORE_BYTES + 1);
  await expect(operations['kernel.snapshots.rollback'](restore, caller)).rejects.toMatchObject({
    code: 'limit_exceeded',
  });
  expect((await operations['kernel.snapshots.list'](key, caller)).snapshots).toHaveLength(1);
  expect((await operations['kernel.apps.get'](key, caller)).appRevision).toBe(2);
}, 15000);

it('A-GEN-21: refuses an oversized current app before publishing an undo copy and leaves it unchanged', async () => {
  const { key, restore, target } = await twoRevisions();
  const file = join(lightAppRoot(fixture.dataRoot, key.workspaceId, key.appId), 'data.sqlite');
  const live = new Database(file, { fileMustExist: true });
  try {
    // Retain free pages: the backup must fit even when the live rows alone are small.
    live.exec(
      `CREATE TABLE padding(data BLOB); INSERT INTO padding VALUES (zeroblob(${MAX_RESTORE_BYTES})); DROP TABLE padding`
    );
    const before = live.prepare('SELECT * FROM app_metadata').get();
    await expect(operations['kernel.snapshots.rollback'](restore, caller)).rejects.toMatchObject({
      code: 'limit_exceeded',
    });
    expect(live.prepare('SELECT * FROM app_metadata').get()).toEqual(before);
    expect(
      live
        .prepare('SELECT count(*) FROM audit_events WHERE request_id=?')
        .pluck()
        .get(restore.requestId)
    ).toBe(0);
    expect(
      live
        .prepare('SELECT count(*) FROM idempotency_requests WHERE request_id=?')
        .pluck()
        .get(restore.requestId)
    ).toBe(0);
    expect((await operations['kernel.snapshots.list'](key, caller)).snapshots).toHaveLength(1);
    expect(
      await operations['kernel.records.list']({ ...target, schemaRevision: 2 }, caller)
    ).toMatchObject({ items: [{ data: { note: 'later' } }] });
  } finally {
    live.close();
  }
}, 15000);

it('A-PRT-106: concurrent creation publishes one app, one app receipt and one Audit; no Workspace creation receipt', async () => {
  const [a, b] = await Promise.all([log(), log()]);
  expect(a).toEqual(b);
  const path = lightAppDbPath(fixture.dataRoot, a.workspaceId, a.appId);
  const live = new Database(path, { fileMustExist: true });
  try {
    const count = 'SELECT count(*) FROM idempotency_requests WHERE request_id=?';
    expect(live.prepare(count).pluck().get(proposal.requestId)).toBe(1);
    expect(
      live
        .prepare('SELECT count(*) FROM audit_events WHERE request_id=?')
        .pluck()
        .get(proposal.requestId)
    ).toBe(1);
    expect(fixture.workspace.prepare(count).pluck().get(proposal.requestId)).toBe(0);
    await expect(
      operations['kernel.apps.create']({ ...proposal, title: 'Foreign request' }, caller)
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    live.prepare('DELETE FROM idempotency_requests WHERE request_id=?').run(proposal.requestId);
    await expect(log()).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    expect(live.prepare(count).pluck().get(proposal.requestId)).toBe(0);
  } finally {
    live.close();
  }
});

it.each(['before', 'after'])(
  'A-GEN-29: process exit immediately %s app publication recovers without synthesizing a receipt',
  async (when) => {
    const { dataRoot, workspaceId } = fixture;
    const appId = allocateAppId(workspaceId, proposal.requestId);
    const target = lightAppTarget(
      dataRoot,
      workspaceGenerationTarget(dataRoot, workspaceId, 1),
      appId
    );
    const root = dirname(target.dbPath);
    const stage = join(dirname(dirname(root)), `.app-create-${appId}`);
    // Stop the real registered write at the rename boundary, without a production fault hook.
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {MessageChannel} from 'node:worker_threads';
    import {wireStorageWorker} from './src/storage/storage-worker.ts';
    import {createStorageOperationRegistry} from './src/storage/core-write-operation-table.ts';
    import {appInventoryOperations} from './src/generative-kernel/app-operations.ts';
    const {root,when,dataRoot,message}=JSON.parse(fs.readFileSync(0,'utf8'));
    const rename=fs.renameSync;
    fs.renameSync=(from,to)=>{
      if(to===root&&when==='before')process.exit(71);
      rename(from,to);
      if(to===root&&when==='after')process.exit(72);
    };
    syncBuiltinESMExports();
    const {port1,port2}=new MessageChannel();
    wireStorageWorker(port2,createStorageOperationRegistry([appInventoryOperations]),{dataRoot});
    port1.once('message',()=>process.exit(73));
    port1.postMessage(message);
  `,
      ],
      {
        encoding: 'utf8',
        timeout: 15000,
        input: JSON.stringify({
          root,
          when,
          dataRoot,
          message: {
            ...target,
            id: 1,
            kind: 'write',
            op: 'kernel.apps.create',
            payload: { input: proposal, sender: appSender(caller), caller: caller.caller },
          },
        }),
      }
    );
    expect(child.status, child.stderr).toBe(when === 'before' ? 71 : 72);
    expect(existsSync(root)).toBe(when === 'after');
    const receipt = 'SELECT * FROM idempotency_requests WHERE request_id=?';
    const original = withReadOnlySqliteCopy(
      join(when === 'before' ? stage : root, 'data.sqlite'),
      (candidate) => candidate.prepare(receipt).get(proposal.requestId)
    );
    expect(original).toBeDefined();
    expect((await operations['kernel.apps.list']({ workspaceId }, caller)).totalItems).toBe(
      when === 'after' ? 1 : 0
    );
    await expect(log()).resolves.toMatchObject({ appId });
    expect(existsSync(stage)).toBe(false);
    withReadOnlySqliteCopy(target.dbPath, (actual) => {
      const committed = actual.prepare(receipt).all(proposal.requestId);
      expect(committed).toHaveLength(1);
      if (when === 'after') expect(committed[0]).toEqual(original);
    });
  },
  25000
);

it('A-GEN-19: creation cannot replace an incomplete directory', async () => {
  const { workspaceId, dataRoot } = fixture;
  const root = lightAppRoot(dataRoot, workspaceId, allocateAppId(workspaceId, proposal.requestId));
  mkdirSync(root, { recursive: true });
  await expect(log()).rejects.toMatchObject({ code: 'recovery_required' });
  expect(readdirSync(root)).toEqual([]);
});

it('A-STO-15/19 (A2.2): tracks a Light App database immediately on publication and refuses a copy on first get', async () => {
  const { workspaceId, dataRoot } = fixture;
  const { appId } = await operations['kernel.apps.create'](proposal, caller);
  const dbPath = lightAppDbPath(dataRoot, workspaceId, appId);
  renameSync(dbPath, `${dbPath}.away`);
  copyFileSync(`${dbPath}.away`, dbPath);
  await expect(operations['kernel.apps.get']({ workspaceId, appId }, caller)).rejects.toMatchObject(
    { code: 'replaced', commit: 'not-committed' }
  );
  renameSync(`${dbPath}.away`, dbPath);
  expect((await operations['kernel.apps.get']({ workspaceId, appId }, caller)).appId).toBe(appId);
});

it('A-STO-15/19 (A2.3): refuses repeating kernel.apps.create when a known Light App directory was moved outside the inventory and leaves it untouched', async () => {
  const { workspaceId, dataRoot } = fixture;
  const { appId } = await operations['kernel.apps.create'](proposal, caller);
  expect((await operations['kernel.apps.get']({ workspaceId, appId }, caller)).appId).toBe(appId);
  fixture.workspace.close();
  await getCoreStorageClient(dataRoot).withWorkspaceFreeze(workspaceId, async () => {});

  const root = lightAppRoot(dataRoot, workspaceId, appId);
  const displaced = join(dataRoot, `displaced-app-${appId}`);
  renameSync(root, displaced);
  expect(existsSync(root)).toBe(false);

  await expect(operations['kernel.apps.create'](proposal, caller)).rejects.toMatchObject({
    code: 'replaced',
    commit: 'not-committed',
  });
  expect(existsSync(root)).toBe(false);

  renameSync(displaced, root);
  await expect(operations['kernel.apps.create'](proposal, caller)).resolves.toMatchObject({
    appId,
  });
  expect((await operations['kernel.apps.get']({ workspaceId, appId }, caller)).appId).toBe(appId);
});
