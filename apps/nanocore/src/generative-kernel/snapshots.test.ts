import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { LightAppAdmittedSchemaSchema, type LightAppSchemaInput } from '@openkit/protocol/retained';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lightAppDbPath, lightAppRoot } from '../storage/app-db.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { controlWorkerRequest } from '../test-support/control-native-transport.js';
import { createDemoStore } from '../test-support/demo-store.js';
import {
  boundedKernelResponse,
  createLightApp,
  createRecord,
  getLightApp,
  getRecord,
  type KernelCommandContext,
  listLightAppSnapshots,
  listRecords,
  retireLightApp,
  rollbackLightAppSnapshot,
  updateLightAppSchema,
  upgradeLightAppFormat,
} from './commands.js';
import { collectionTableName, fieldColumnName } from './native.js';
import { admitLightAppDefinition } from './schema.js';
import { readLightAppSnapshots } from './snapshots.js';

const roots: string[] = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Creates one isolated Core caller. */
async function context(): Promise<KernelCommandContext> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'light-app-migrations-'));
  roots.push(dataRoot);
  return {
    dataRoot,
    store: await createDemoStore({ dataRoot }),
    inflightCommands: new WeakMap(),
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    requestId: randomUUID(),
  };
}

/** Supplies fresh command lineage in the same authorized Workspace. */
function request(current: KernelCommandContext): KernelCommandContext {
  return { ...current, requestId: randomUUID() };
}

const schema: LightAppSchemaInput = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Contacts',
  purpose: 'Local annotations.',
  collections: [
    {
      name: 'contacts',
      type: 'base',
      description: 'Contacts.',
      fields: [
        { name: 'name', type: 'text', required: true, description: 'Name.' },
        { name: 'note', type: 'text', required: false, description: 'Recoverable annotation.' },
      ],
      indexes: [
        { unique: true, fields: ['name'] },
        { unique: false, fields: ['note'] },
      ],
    },
  ],
};

/** Retains stable IDs in an editable schema proposal. */
function proposal(app: Awaited<ReturnType<typeof createLightApp>>): LightAppSchemaInput {
  const { appId: _appId, schemaRevision: _revision, ...input } = app.schema!;
  return structuredClone(input);
}

describe('Light App migration recovery', () => {
  it('preserves exact UTF-8 response bytes at the limit and refuses one byte more', () => {
    const maximum = 2 * 1024 * 1024;
    const overhead = Buffer.byteLength(JSON.stringify({ text: '' }), 'utf8');
    const response = { text: `${'x'.repeat(maximum - overhead - 2)}é` };
    expect(Buffer.byteLength(JSON.stringify(response), 'utf8')).toBe(maximum);
    expect(boundedKernelResponse(response)).toBe(response);
    const oversized = { text: `${response.text}x` };
    expect(Buffer.byteLength(JSON.stringify(oversized), 'utf8')).toBe(maximum + 1);
    expect(() => boundedKernelResponse(oversized)).toThrowError(
      expect.objectContaining({ code: 'limit_exceeded', maximum })
    );
    expect(response.text.endsWith('é')).toBe(true);
  });

  it('never reuses inspected schema revisions after restoring an older snapshot and restarting', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const record = await createRecord(request(ctx), app.appId, 'contacts', 1, {
      name: 'Ada',
      note: 'Keep the exact prior value.',
    });
    const second = await updateLightAppSchema(request(ctx), app.appId, 1, 1, {
      ...proposal(app),
      title: 'Second definition',
    });
    const third = await updateLightAppSchema(request(ctx), app.appId, 2, 2, {
      ...proposal(second),
      title: 'Third definition',
    });
    const selected = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots.find(
      (snapshot) => snapshot.schemaRevision === 1
    )!;
    const restored = await rollbackLightAppSnapshot(
      request(ctx),
      app.appId,
      3,
      selected.snapshotId
    );
    expect(restored.schemaRevision).toBe(1);
    const restarted = {
      ...ctx,
      store: await createDemoStore({ dataRoot: ctx.dataRoot }),
      inflightCommands: new WeakMap(),
    };
    const activated = await updateLightAppSchema(
      request(restarted),
      app.appId,
      restored.appRevision,
      1,
      {
        ...proposal(restored),
        title: 'Different definition after recovery',
      }
    );

    expect(activated.schemaRevision).toBeGreaterThan(third.schemaRevision);
    for (const stale of [second.schemaRevision, third.schemaRevision]) {
      expect(() =>
        listRecords(ctx.dataRoot, ctx.workspaceId, app.appId, 'contacts', { schemaRevision: stale })
      ).toThrowError(expect.objectContaining({ code: 'schema_stale' }));
      await expect(
        createRecord(request(restarted), app.appId, 'contacts', stale, { name: 'Refused' })
      ).rejects.toMatchObject({ code: 'schema_stale' });
    }
    const current = listRecords(ctx.dataRoot, ctx.workspaceId, app.appId, 'contacts', {
      schemaRevision: activated.schemaRevision,
    });
    expect(current.items).toHaveLength(1);
    expect(current.items[0]).toMatchObject({
      id: record.id,
      data: { name: 'Ada', note: 'Keep the exact prior value.' },
    });
  });

  it('refuses schema publication when a retained historical definition no longer matches its digest', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const second = await updateLightAppSchema(request(ctx), app.appId, 1, 1, {
      ...proposal(app),
      title: 'Second definition',
    });
    const path = join(
      lightAppRoot(ctx.dataRoot, ctx.workspaceId, app.appId),
      'definitions',
      `${app.schemaDigest.slice('sha256:'.length)}.json`
    );
    const bytes = readFileSync(path, 'utf8');
    writeFileSync(path, `${bytes}\n`);
    await expect(
      updateLightAppSchema(request(ctx), app.appId, 2, 2, {
        ...proposal(second),
        title: 'Must not publish',
      })
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(getLightApp(ctx.dataRoot, ctx.workspaceId, app.appId)).toMatchObject({
      appRevision: 2,
      schemaRevision: 2,
      schemaDigest: second.schemaDigest,
    });
    expect(readFileSync(path, 'utf8')).toBe(`${bytes}\n`);
  });

  it('refuses missing or unknown recovery metadata versions before decoding core fields', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const next = proposal(app);
    next.title = 'Updated title';
    await updateLightAppSchema(request(ctx), app.appId, 1, 1, next);
    const selected = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots[0]!;
    const path = join(
      lightAppRoot(ctx.dataRoot, ctx.workspaceId, app.appId),
      'snapshots',
      `${selected.snapshotId}.json`
    );
    for (const marker of [{}, { schemaVersion: 2 }]) {
      const invalid = JSON.stringify({ ...marker, snapshotId: 42 });
      writeFileSync(path, invalid);
      expect(() => readLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId)).toThrow(
        'Unsupported retained record format.'
      );
      expect(readFileSync(path, 'utf8')).toBe(invalid);
    }
  });

  it('admits reusable definitions once and preserves their stable identities across app instances and template renames', () => {
    const definition = admitLightAppDefinition(schema);
    const first = LightAppAdmittedSchemaSchema.parse({
      ...definition,
      appId: randomUUID(),
      schemaRevision: 1,
    });
    const second = LightAppAdmittedSchemaSchema.parse({
      ...definition,
      appId: randomUUID(),
      schemaRevision: 1,
    });
    expect(first.collections).toEqual(second.collections);
    expect(definition).not.toHaveProperty('appId');
    expect(definition).not.toHaveProperty('schemaRevision');
    const next = structuredClone(definition);
    next.collections[0]!.name = 'people';
    next.collections[0]!.fields[0]!.name = 'display_name';
    expect(admitLightAppDefinition(next, definition).collections[0]!.fields[0]!.id).toBe(
      first.collections[0]!.fields[0]!.id
    );
  });

  it('binds catalog request replay to the raw selector and direct replay to the effective source', async () => {
    const ctx = await context();
    const definition = admitLightAppDefinition(schema);
    const source = { entryId: 'contacts-template', digest: `sha256:${'a'.repeat(64)}` };
    const changedSource = { ...source, digest: `sha256:${'b'.repeat(64)}` };
    const requested = { entryId: source.entryId };
    const app = await createLightApp(ctx, definition, source, requested);
    expect(
      await createLightApp(
        ctx,
        { ...definition, title: 'Changed pointer' },
        changedSource,
        requested
      )
    ).toEqual(app);
    await expect(
      createLightApp(ctx, definition, changedSource, changedSource)
    ).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
    const update = request(ctx);
    const next = proposal(app);
    next.title = 'Admitted update';
    const updated = await updateLightAppSchema(update, app.appId, 1, 1, next, source, requested);
    expect(
      await updateLightAppSchema(
        update,
        app.appId,
        1,
        1,
        { ...next, title: 'New pointer' },
        changedSource,
        requested
      )
    ).toEqual(updated);
    expect(listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots).toHaveLength(
      1
    );
    const direct = request(ctx);
    await createLightApp(direct, definition, source);
    await expect(createLightApp(direct, definition, changedSource)).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
  });

  it('adds collections and optional fields, renames and removes fields, then restores snapshot data after restart', async () => {
    const ctx = await context();
    const definition = admitLightAppDefinition(schema);
    const app = await createLightApp(ctx, definition, {
      entryId: 'contacts-template',
      digest: `sha256:${'a'.repeat(64)}`,
    });
    const record = await createRecord(request(ctx), app.appId, 'contacts', 1, {
      name: 'Ada',
      note: 'retain me',
    });
    const next = proposal(app);
    next.collections[0]!.name = 'people';
    next.collections[0]!.fields = [
      { ...next.collections[0]!.fields[0]!, name: 'display_name' },
      { name: 'optional', type: 'bool', required: false, description: 'Optional flag.' },
    ];
    next.collections[0]!.indexes = [next.collections[0]!.indexes[0]!];
    next.collections.push({
      name: 'groups',
      type: 'base',
      description: 'Groups.',
      fields: [
        { name: 'label', type: 'text', required: true, description: 'Label.' },
        {
          name: 'contact',
          type: 'relation',
          required: false,
          description: 'Owner.',
          options: { collection: 'people' },
        },
      ],
      indexes: [{ unique: true, fields: ['label'] }],
    });
    const migrate = request(ctx);
    const updated = await updateLightAppSchema(migrate, app.appId, 1, 1, next);
    expect(updated).toMatchObject({
      kernelFormatVersion: 1,
      definitionVersion: updated.schemaDigest,
      definitionSource: null,
    });
    expect(await updateLightAppSchema(migrate, app.appId, 1, 1, next)).toEqual(updated);
    const surviving = getRecord(ctx.dataRoot, ctx.workspaceId, app.appId, 'people', record.id, 2);
    expect(surviving.data).toEqual({ display_name: 'Ada', optional: null });
    const db = new Database(lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId));
    const columns = db.pragma(
      `table_info(${collectionTableName(app.schema!.collections[0]!.id)})`
    ) as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain(
      fieldColumnName(app.schema!.collections[0]!.fields[1]!.id)
    );
    db.close();
    await expect(
      createRecord(request(ctx), app.appId, 'people', 2, { display_name: 'Ada' })
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      createRecord(request(ctx), app.appId, 'groups', 2, { label: 'team', contact: randomUUID() })
    ).rejects.toMatchObject({ code: 'validation_failed' });
    await createRecord(request(ctx), app.appId, 'groups', 2, { label: 'team', contact: record.id });
    const snapshots = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots;
    expect(snapshots).toHaveLength(1);
    const selected = snapshots[0]!;
    const metadataPath = join(
      lightAppRoot(ctx.dataRoot, ctx.workspaceId, app.appId),
      'snapshots',
      `${selected.snapshotId}.json`
    );
    const retained = JSON.parse(readFileSync(metadataPath, 'utf8'));
    expect(retained.schemaVersion).toBe(1);
    const annotated = { ...retained, publicNote: 'Retain this description.' };
    writeFileSync(metadataPath, JSON.stringify(annotated));
    expect(readLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId)).toEqual(snapshots);
    expect(JSON.parse(readFileSync(metadataPath, 'utf8'))).toEqual(annotated);
    await expect(
      rollbackLightAppSnapshot(request(ctx), app.appId, 1, selected.snapshotId)
    ).rejects.toMatchObject({ code: 'conflict' });
    const rollback = request(ctx);
    const restored = await rollbackLightAppSnapshot(rollback, app.appId, 2, selected.snapshotId);
    expect(restored).toMatchObject({
      appRevision: 3,
      schemaRevision: 1,
      kernelFormatVersion: 1,
      definitionVersion: app.schemaDigest,
      definitionSource: app.definitionSource,
    });
    const restarted = {
      ...ctx,
      store: await createDemoStore({ dataRoot: ctx.dataRoot }),
      inflightCommands: new WeakMap(),
    };
    expect(
      await rollbackLightAppSnapshot(
        { ...restarted, requestId: rollback.requestId },
        app.appId,
        2,
        selected.snapshotId
      )
    ).toEqual(restored);
    expect(
      getRecord(ctx.dataRoot, ctx.workspaceId, app.appId, 'contacts', record.id, 1).data.note
    ).toBe('retain me');
    expect(getLightApp(ctx.dataRoot, ctx.workspaceId, app.appId).schema!.collections).toHaveLength(
      1
    );
    await expect(updateLightAppSchema(request(ctx), app.appId, 2, 1, next)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('preserves inbound and surviving outbound relations when a field removal rebuilds its table', async () => {
    const ctx = await context();
    const related: LightAppSchemaInput = structuredClone(schema);
    related.collections[0]!.fields.push({
      name: 'peer',
      type: 'relation',
      required: false,
      description: 'Peer.',
      options: { collection: 'contacts' },
    });
    related.collections.push({
      name: 'links',
      type: 'base',
      description: 'Inbound links.',
      fields: [
        {
          name: 'contact',
          type: 'relation',
          required: true,
          description: 'Contact.',
          options: { collection: 'contacts' },
        },
      ],
      indexes: [],
    });
    const app = await createLightApp(ctx, related);
    const parent = await createRecord(request(ctx), app.appId, 'contacts', 1, {
      name: 'Ada',
      note: 'remove',
    });
    const peer = await createRecord(request(ctx), app.appId, 'contacts', 1, {
      name: 'Grace',
      peer: parent.id,
    });
    await createRecord(request(ctx), app.appId, 'links', 1, { contact: parent.id });
    const next = proposal(app);
    next.collections[0]!.fields.splice(1, 1);
    next.collections[0]!.indexes.splice(1, 1);
    const migrated = await updateLightAppSchema(request(ctx), app.appId, 1, 1, next);
    expect(
      getRecord(ctx.dataRoot, ctx.workspaceId, app.appId, 'contacts', peer.id, 2).data.peer
    ).toBe(parent.id);
    const removeRelation = proposal(migrated);
    removeRelation.collections[0]!.fields.splice(1, 1);
    await updateLightAppSchema(request(ctx), app.appId, 2, 2, removeRelation);
    expect(
      listRecords(ctx.dataRoot, ctx.workspaceId, app.appId, 'links', { schemaRevision: 3 })
        .items[0]!.data.contact
    ).toBe(parent.id);
    const db = new Database(lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId));
    db.pragma('foreign_keys = ON');
    expect(() =>
      db
        .prepare(
          `DELETE FROM "${collectionTableName(app.schema!.collections[0]!.id)}" WHERE id = ?`
        )
        .run(parent.id)
    ).toThrow();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });

  it('closes committed command handles before a restore can replace the app file', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const next = proposal(app);
    next.title = 'Renamed';
    await updateLightAppSchema(request(ctx), app.appId, 1, 1, next);
    const selected = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots[0]!;
    const database = `app:${lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId)}`;
    const resume = await getControlStoreWorkerClient().pauseForDataRootBackup(database);
    let writeSettled = false;
    let restoreSettled = false;
    const pending = createRecord(request(ctx), app.appId, 'contacts', 2, {
      name: 'Later data',
    }).then((result) => {
      writeSettled = true;
      return result;
    });
    const restoring = rollbackLightAppSnapshot(
      request(ctx),
      app.appId,
      2,
      selected.snapshotId
    ).then((result) => {
      restoreSettled = true;
      return result;
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect.soft(writeSettled).toBe(false);
      expect.soft(restoreSettled).toBe(false);
      expect(getLightApp(ctx.dataRoot, ctx.workspaceId, app.appId).schemaRevision).toBe(2);
    } finally {
      resume();
    }
    await pending;
    await restoring;
    expect(getLightApp(ctx.dataRoot, ctx.workspaceId, app.appId).schemaRevision).toBe(1);
    expect(
      listRecords(ctx.dataRoot, ctx.workspaceId, app.appId, 'contacts', { schemaRevision: 1 }).items
    ).toEqual([]);
  });

  it('refuses a rollback candidate whose inode changes after native admission', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const next = proposal(app);
    next.title = 'Changed before inode refusal';
    await updateLightAppSchema(request(ctx), app.appId, 1, 1, next);
    const selected = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots[0]!;
    const canonicalPath = lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId);
    const canonicalBefore = readFileSync(canonicalPath);
    const canonicalInode = lstatSync(canonicalPath).ino;
    const rollback = request(ctx);
    const post = Worker.prototype.postMessage;
    let substituted = false;
    const intercepted = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      ...args: Parameters<Worker['postMessage']>
    ) {
      const message = controlWorkerRequest(args[0]);
      if (
        !substituted &&
        message?.operation === 'app-kernel' &&
        message.input?.kind === 'rollback' &&
        message.content instanceof ArrayBuffer
      ) {
        const input = JSON.parse(Buffer.from(message.content).toString('utf8')) as {
          change?: { kind?: string; candidate?: { path?: string; ino?: string } };
        };
        const candidate = input.change?.candidate;
        if (input.change?.kind === 'rollback' && candidate?.path && candidate.ino) {
          const original = `${candidate.path}.original`;
          renameSync(candidate.path, original);
          copyFileSync(original, candidate.path);
          expect(String(lstatSync(candidate.path).ino)).not.toBe(candidate.ino);
          substituted = true;
        }
      }
      return post.apply(this, args);
    });
    try {
      await expect(
        rollbackLightAppSnapshot(rollback, app.appId, 2, selected.snapshotId)
      ).rejects.toMatchObject({
        code: 'unavailable',
        message: 'App rollback candidate identity changed.',
      });
    } finally {
      intercepted.mockRestore();
    }
    expect(substituted).toBe(true);
    expect(lstatSync(canonicalPath).ino).toBe(canonicalInode);
    expect(readFileSync(canonicalPath)).toEqual(canonicalBefore);
    const inspect = new Database(canonicalPath, { fileMustExist: true, readonly: true });
    try {
      expect(
        inspect
          .prepare('SELECT COUNT(*) FROM idempotency_requests WHERE request_id = ?')
          .pluck()
          .get(rollback.requestId)
      ).toBe(0);
    } finally {
      inspect.close();
    }
    const restored = await rollbackLightAppSnapshot(
      request(ctx),
      app.appId,
      2,
      selected.snapshotId
    );
    expect(restored.schemaRevision).toBe(1);
  });

  it('refuses fresh snapshot restore and format upgrade after retirement while preserving completed restore replay', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const next = proposal(app);
    next.title = 'Updated contacts';
    const updated = await updateLightAppSchema(request(ctx), app.appId, 1, 1, next);
    const snapshot = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId).snapshots[0]!;
    const restore = request(ctx);
    const restored = await rollbackLightAppSnapshot(
      restore,
      app.appId,
      updated.appRevision,
      snapshot.snapshotId
    );
    const retired = await retireLightApp(request(ctx), app.appId, restored.appRevision);
    const path = lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId);
    /** Reads the actual file and local mutation authority without changing them. */
    const inspect = () => {
      const sqlite = new Database(path, { fileMustExist: true, readonly: true });
      try {
        return {
          file: readFileSync(path),
          metadata: sqlite.prepare('SELECT * FROM app_metadata').all(),
          receipts: sqlite.prepare('SELECT * FROM idempotency_requests ORDER BY request_key').all(),
          audit: sqlite.prepare('SELECT * FROM audit_events ORDER BY audit_event_id').all(),
        };
      } finally {
        sqlite.close();
      }
    };
    const before = inspect();
    await expect(
      rollbackLightAppSnapshot(request(ctx), app.appId, retired.appRevision, snapshot.snapshotId)
    ).rejects.toMatchObject({
      code: 'unsupported_operation',
      message: 'Retired apps reject writes.',
    });
    expect(inspect()).toEqual(before);
    await expect(
      upgradeLightAppFormat(request(ctx), app.appId, retired.appRevision)
    ).rejects.toMatchObject({
      code: 'unsupported_operation',
      message: 'Retired apps reject writes.',
    });
    expect(inspect()).toEqual(before);
    expect(
      await rollbackLightAppSnapshot(restore, app.appId, updated.appRevision, snapshot.snapshotId)
    ).toEqual(retired);
    expect(inspect()).toEqual(before);
  });

  it('rejects unsupported changes and dangling references, and a snapshot publication failure preserves original data', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const bad = proposal(app);
    bad.collections[0]!.fields[0]!.required = false;
    await expect(updateLightAppSchema(request(ctx), app.appId, 1, 1, bad)).rejects.toMatchObject({
      code: 'unsupported_operation',
    });
    const dangling = proposal(app);
    dangling.collections[0]!.fields.splice(1, 1);
    await expect(
      updateLightAppSchema(request(ctx), app.appId, 1, 1, dangling)
    ).rejects.toMatchObject({ code: 'validation_failed' });
    const valid = proposal(app);
    valid.collections[0]!.fields.push({
      name: 'extra',
      type: 'text',
      required: false,
      description: 'Extra.',
    });
    const snapshotRoot = join(lightAppRoot(ctx.dataRoot, ctx.workspaceId, app.appId), 'snapshots');
    mkdirSync(snapshotRoot);
    rmSync(snapshotRoot, { recursive: true });
    // A file at the publication directory gives a deterministic local I/O failure.
    writeFileSync(snapshotRoot, 'blocked');
    await expect(updateLightAppSchema(request(ctx), app.appId, 1, 1, valid)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(getLightApp(ctx.dataRoot, ctx.workspaceId, app.appId).schemaDigest).toBe(
      app.schemaDigest
    );
  });

  it('captures a pending post-reset native migration and restores its journal without silent re-upgrade', async () => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const path = lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId);
    await shutdownControlStoreWorkerClient();
    const cwd = process.cwd();
    const fixture = mkdtempSync(join(tmpdir(), 'light-app-journal-'));
    roots.push(fixture);
    const journalRoot = join(fixture, 'drizzle', 'app');
    mkdirSync(join(journalRoot, 'meta'), { recursive: true });
    const source = new URL('../../drizzle/app/', import.meta.url);
    const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', source), 'utf8'));
    const next = {
      ...journal.entries[0],
      idx: 1,
      when: journal.entries[0].when + 1,
      tag: '0001_app_migration_fixture',
    };
    copyFileSync(new URL('0000_baseline.sql', source), join(journalRoot, '0000_baseline.sql'));
    writeFileSync(
      join(journalRoot, `${next.tag}.sql`),
      'ALTER TABLE audit_events ADD COLUMN app_migration_fixture text;'
    );
    writeFileSync(
      join(journalRoot, 'meta', '_journal.json'),
      JSON.stringify({ ...journal, entries: [...journal.entries, next] })
    );
    process.chdir(fixture);
    try {
      await getControlStoreWorkerClient().openExistingAppForRead(
        ctx.dataRoot,
        ctx.workspaceId,
        app.appId
      );
      expect(getLightApp(ctx.dataRoot, ctx.workspaceId, app.appId).kernelFormatVersion).toBe(1);
      const snapshotDirectory = join(
        lightAppRoot(ctx.dataRoot, ctx.workspaceId, app.appId),
        'snapshots'
      );
      writeFileSync(snapshotDirectory, 'blocked');
      await expect(upgradeLightAppFormat(request(ctx), app.appId, 1)).rejects.toMatchObject({
        code: 'EEXIST',
      });
      const unchanged = new Database(path);
      expect(
        unchanged
          .prepare('SELECT COUNT(*) FROM __drizzle_migrations WHERE created_at = ?')
          .pluck()
          .get(next.when)
      ).toBe(0);
      unchanged.close();
      rmSync(snapshotDirectory);
      const upgrade = request(ctx);
      const client = getControlStoreWorkerClient();
      const appKernel = client.appKernel.bind(client);
      let journalCommitted = false;
      const interrupted = vi.spyOn(client, 'appKernel').mockImplementation(async (...args) => {
        if (args[1].change.kind !== 'format-complete') return appKernel(...args);
        const journal = new Database(path, { fileMustExist: true, readonly: true });
        try {
          journalCommitted =
            journal
              .prepare('SELECT COUNT(*) FROM __drizzle_migrations WHERE created_at = ?')
              .pluck()
              .get(next.when) === 1;
        } finally {
          journal.close();
        }
        throw new Error('Simulated interruption after native journal commit.');
      });
      try {
        await expect(upgradeLightAppFormat(upgrade, app.appId, 1)).rejects.toThrow(
          'Simulated interruption'
        );
      } finally {
        interrupted.mockRestore();
      }
      expect(journalCommitted).toBe(true);
      const restarted = {
        ...upgrade,
        store: await createDemoStore({ dataRoot: ctx.dataRoot }),
        inflightCommands: new WeakMap(),
      };
      const upgraded = await upgradeLightAppFormat(restarted, app.appId, 1);
      expect(upgraded.kernelFormatVersion).toBe(1);
      expect(await upgradeLightAppFormat(upgrade, app.appId, 1)).toEqual(upgraded);
      const selected = listLightAppSnapshots(ctx.dataRoot, ctx.workspaceId, app.appId)
        .snapshots[0]!;
      expect(selected).toMatchObject({ reason: 'kernel-format-migration', kernelFormatVersion: 1 });
      const restored = await rollbackLightAppSnapshot(
        request(ctx),
        app.appId,
        2,
        selected.snapshotId
      );
      expect(restored).toMatchObject({
        lifecycle: 'active',
        appRevision: 3,
        kernelFormatVersion: 1,
        definitionVersion: app.schemaDigest,
      });
      expect(getLightApp(ctx.dataRoot, ctx.workspaceId, app.appId)).toMatchObject({
        lifecycle: 'active',
        appRevision: 3,
        kernelFormatVersion: 1,
      });
      const raw = new Database(path);
      expect(
        (raw.pragma('table_info(audit_events)') as Array<{ name: string }>).map(
          (column) => column.name
        )
      ).not.toContain('app_migration_fixture');
      raw.close();
      expect((await upgradeLightAppFormat(request(ctx), app.appId, 3)).kernelFormatVersion).toBe(1);
    } finally {
      try {
        await shutdownControlStoreWorkerClient();
      } finally {
        process.chdir(cwd);
      }
    }
  });

  it.each(['missing', 2, 999])('refuses App format %s before native upgrade', async (marker) => {
    const ctx = await context();
    const app = await createLightApp(ctx, schema);
    const path = lightAppDbPath(ctx.dataRoot, ctx.workspaceId, app.appId);
    const db = new Database(path);
    if (marker === 'missing') {
      db.exec('ALTER TABLE app_metadata DROP COLUMN kernel_format_version');
    } else {
      db.pragma('ignore_check_constraints = ON');
      db.prepare('UPDATE app_metadata SET kernel_format_version = ?').run(marker);
    }
    const ledger = db.prepare('SELECT * FROM __drizzle_migrations').all();
    db.close();
    await expect(upgradeLightAppFormat(request(ctx), app.appId, 1)).rejects.toMatchObject({
      code: 'unavailable',
    });
    const unchanged = new Database(path, { readonly: true });
    try {
      expect(unchanged.prepare('SELECT * FROM __drizzle_migrations').all()).toEqual(ledger);
      expect(unchanged.prepare('SELECT app_revision FROM app_metadata').pluck().get()).toBe(1);
    } finally {
      unchanged.close();
    }
  });
});
