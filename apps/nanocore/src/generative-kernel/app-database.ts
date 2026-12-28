import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ActorRef } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { LightAppAdmittedSchema, LightAppDefinitionSource } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { changeTables, configureOwnedSqlite } from '../storage/control-store.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  StorageOperationRefusalError,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { applyAppMigrations } from '../storage/migrate.js';
import { encodePrincipalColumns } from '../storage/retained-format-codec.js';
import { lightAppRoot, openAppDbReadOnly, writeDurableFile } from './app-db.js';
import {
  type AppMetadataRow,
  METADATA_SQL,
  parseSchema,
  type RawAppMetadataRow,
  verifyMetadata,
} from './app-model.js';
import { collectionTableName, createSchemaDdl, fieldColumnName, quoteIdent } from './native.js';
import { findChangedExports } from './schema.js';
import {
  MAX_RESTORE_BYTES,
  publishSnapshot,
  type SnapshotProof,
  snapshotStage,
} from './snapshots.js';

function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The single worker runs this synchronously under the owning Workspace view. Only a complete app is visible. */
export function withAppPublication<T>(
  path: string,
  appId: string,
  existing: () => T,
  create: (sqlite: Database.Database, stage: string) => T,
  onPublished?: (fileIdentity: string) => void
): T {
  const root = dirname(path);
  const inventory = dirname(root);
  const workspace = dirname(inventory);
  if (realpathSync(workspace) !== workspace)
    throw new StorageOperationRefusalError('recovery_required');
  const directory = lstatSync(inventory, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory())
    throw new StorageOperationRefusalError('recovery_required');
  const present = lstatSync(root, { throwIfNoEntry: false });
  if (present) {
    if (!present.isDirectory() || !lstatSync(path, { throwIfNoEntry: false })?.isFile())
      throw new StorageOperationRefusalError('recovery_required');
    return existing();
  }
  // The Data Root lock excludes a second Core. Only this serial worker can own this exact
  // deterministic sibling; it is outside the inventory and cannot be a published app.
  const stage = join(workspace, `.app-create-${appId}`);
  const orphan = lstatSync(stage, { throwIfNoEntry: false });
  if (orphan) {
    if (!orphan.isDirectory() || realpathSync(stage) !== stage)
      throw new StorageOperationRefusalError('recovery_required');
    rmSync(stage, { recursive: true });
  }
  mkdirSync(stage, { mode: 0o700 });
  const privatePath = join(stage, 'data.sqlite');
  let committed = false;
  try {
    const sqlite = new Database(privatePath);
    let result: T;
    try {
      configureOwnedSqlite(sqlite);
      applyAppMigrations(sqlite);
      result = create(sqlite, stage);
      committed = true;
      if (sqlite.pragma('wal_checkpoint(TRUNCATE)', { simple: true }) !== 0)
        throw new Error('App checkpoint failed.');
    } finally {
      if (sqlite.open) sqlite.close();
    }
    sync(privatePath);
    sync(stage);
    const publishedStats = lstatSync(privatePath);
    const publishedIdentity = `${publishedStats.dev}:${publishedStats.ino}`;
    if (!directory) mkdirSync(inventory, { mode: 0o700 });
    sync(workspace);
    if (realpathSync(inventory) !== inventory || lstatSync(root, { throwIfNoEntry: false }))
      throw new Error('App publication target changed.');
    renameSync(stage, root);
    sync(inventory);
    sync(workspace);
    onPublished?.(publishedIdentity);
    return result;
  } catch (error) {
    if (committed)
      throw new ControlStoreWorkerError(
        'commit-unknown',
        'unknown',
        undefined,
        undefined,
        undefined,
        {
          cause: error,
        }
      );
    rmSync(stage, { recursive: true });
    throw error;
  }
}

/** Restore only the admitted collection rows. Neither receipts nor Audit are read from the copy. */
function copyCollections(
  tx: StorageWriteTx,
  source: Database.Database,
  current: AppMetadataRow,
  saved: AppMetadataRow
) {
  const next = parseSchema(saved);
  changeTables(
    tx,
    parseSchema(current).collections.map(
      (c) => `DROP TABLE ${quoteIdent(collectionTableName(c.id))}`
    )
  );
  changeTables(tx, createSchemaDdl(next));
  for (const collection of next.collections) {
    const table = quoteIdent(collectionTableName(collection.id));
    const names = [
      'id',
      'revision',
      'created',
      'updated',
      'creator_kind',
      'creator_id',
      'creator_responsible_user_id',
      'last_mutator_kind',
      'last_mutator_id',
      'last_mutator_responsible_user_id',
      'create_request_id',
      'last_request_id',
      'write_schema_revision',
      ...collection.fields.map((f) => fieldColumnName(f.id)),
    ];
    const columns = names.map(quoteIdent).join(',');
    const row = `(${names.map(() => '?').join(',')})`;
    const batch: unknown[][] = [];
    function flush() {
      if (!batch.length) return;
      const inserted = tx.run(
        `INSERT INTO ${table} (${columns}) VALUES ${batch.map(() => row).join(',')}`,
        ...batch.flat()
      );
      if (inserted.changes !== batch.length) damaged();
      batch.length = 0;
    }
    for (const values of source
      .prepare<[], unknown[]>(`SELECT ${columns} FROM ${table}`)
      .raw()
      .iterate()) {
      batch.push(values);
      if (batch.length === 64) flush();
    }
    flush();
  }
}

/** A-GEN-21: restore from the verified private file inside the live app's one transaction. */
export function restoreSnapshot(
  ctx: StorageWriteContext,
  app: AppMetadataRow,
  input: {
    requestId: string;
    expectedAppRevision: number;
    snapshotId: string;
    proof: SnapshotProof | null;
    preserveExports?: boolean | undefined;
  },
  sender: { actor: ActorRef }
) {
  const { proof } = input;
  const { tx, dataRoot } = ctx;
  if (app.appRevision !== input.expectedAppRevision || app.lifecycle !== 'active')
    throw new StorageOperationRefusalError('conflict');
  if (!dataRoot || !proof?.restore || proof.restore.metadata.snapshotId !== input.snapshotId)
    damaged();
  const { workspaceId, appId } = app;
  const path = join(
    dirname(snapshotStage({ dataRoot, workspaceId, appId, snapshotId: proof.metadata.snapshotId })),
    'restore'
  );
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    realpathSync(path) !== path ||
    stat.size !== proof.restore.bytes ||
    stat.ctimeMs !== proof.restore.ctimeMs ||
    `${stat.dev}:${stat.ino}` !== proof.restore.identity
  )
    damaged();
  if (proof.bytes > MAX_RESTORE_BYTES || stat.size > MAX_RESTORE_BYTES)
    throw new StorageOperationRefusalError('limit_exceeded');
  const source = openAppDbReadOnly(path);
  try {
    const saved = verifyMetadata(
      source.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
      lightAppRoot(dataRoot, workspaceId, appId),
      workspaceId,
      appId
    );
    const expected = proof.restore.metadata;
    if (
      saved.schemaDigest !== expected.definitionVersion ||
      saved.schemaRevision !== expected.schemaRevision ||
      saved.appRevision !== expected.appRevision ||
      saved.lifecycle !== 'active'
    )
      damaged();
    if (
      input.preserveExports &&
      findChangedExports(parseSchema(app), parseSchema(saved)).length > 0
    ) {
      throw new StorageOperationRefusalError('action_export_protected', {
        owner: 'Light Apps',
        check: 'preserve-exports',
        stage: 'execute',
      });
    }
    publishSnapshot(dataRoot, tx, app, proof);
    copyCollections(tx, source, app, saved);
    const actorCols = encodePrincipalColumns(sender.actor);
    const changed = tx.run(
      `UPDATE app_metadata SET app_revision=app_revision+1,schema_revision=?,schema_digest=?,kernel_format_version=?,definition_source_entry_id=?,definition_source_digest=?,updated_at=?,last_mutator_kind=?,last_mutator_id=?,last_mutator_responsible_user_id=?,last_request_id=? WHERE app_id=? AND app_revision=? AND lifecycle='active'`,
      saved.schemaRevision,
      saved.schemaDigest,
      saved.kernelFormatVersion,
      saved.definitionSourceEntryId,
      saved.definitionSourceDigest,
      ctx.now,
      actorCols.kind,
      actorCols.id,
      actorCols.responsibleUserId,
      input.requestId,
      appId,
      input.expectedAppRevision
    );
    if (changed.changes !== 1) damaged();
    return app.appRevision + 1;
  } finally {
    source.close();
  }
}

function damaged(): never {
  throw new StorageOperationRefusalError('recovery_required');
}

/** The worker publishes this private directory only after the registered write has committed. */
export function initializeApp(
  ctx: StorageWriteContext,
  input: {
    appId: string;
    workspaceId: string;
    requestId: string;
    actor: ActorRef;
    schema: LightAppAdmittedSchema;
    source: LightAppDefinitionSource | null;
  }
) {
  if (!ctx.appStage) damaged();
  const { appId, workspaceId, requestId, actor } = input;
  const { schema, source } = input;
  const schemaJson = JSON.stringify(schema);
  const hash = sha256Hex(schemaJson);
  writeDurableFile(join(ctx.appStage, 'definitions', `${hash}.json`), schemaJson);
  changeTables(ctx.tx, createSchemaDdl(schema));
  const actorCols = encodePrincipalColumns(actor);
  const inserted = ctx.tx.run(
    `INSERT INTO app_metadata (
       app_id,workspace_id,schema_version,app_revision,schema_revision,schema_digest,
       definition_source_entry_id,definition_source_digest,lifecycle,created_at,updated_at,
       creator_kind,creator_id,creator_responsible_user_id,
       last_mutator_kind,last_mutator_id,last_mutator_responsible_user_id,
       create_request_id,last_request_id
     ) VALUES (?,?,1,1,1,?,?,?,'active',?,?,?,?,?,?,?,?,?,?)`,
    appId,
    workspaceId,
    `sha256:${hash}`,
    source?.entryId ?? null,
    source?.digest ?? null,
    ctx.now,
    ctx.now,
    actorCols.kind,
    actorCols.id,
    actorCols.responsibleUserId,
    actorCols.kind,
    actorCols.id,
    actorCols.responsibleUserId,
    requestId,
    requestId
  );
  if (inserted.changes !== 1) damaged();
}
