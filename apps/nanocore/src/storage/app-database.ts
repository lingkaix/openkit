import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { type ActorRef, deriveEntityId } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type { LightAppSchemaInput } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { type AuditEventInput, appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  type AppMetadataRow,
  METADATA_SQL,
  parseSchema,
  projectApp,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import {
  collectionTableName,
  createSchemaDdl,
  fieldColumnName,
  quoteIdent,
} from '../generative-kernel/native.js';
import { admitLightAppSchema } from '../generative-kernel/schema.js';
import {
  MAX_RESTORE_BYTES,
  publishSnapshot,
  type SnapshotProof,
  snapshotStage,
} from '../generative-kernel/snapshots.js';
import {
  lightAppRoot,
  lightAppsRoot,
  openAppDbReadOnly,
  openExistingAppDb,
  writeDurableFile,
} from './app-db.js';
import { changeTables } from './control-store.js';
import {
  StorageOperationRefusalError,
  type StorageWriteContext,
  type StorageWriteTx,
} from './core-write-operation-table.js';
import { applyAppMigrations } from './migrate.js';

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
      'creator_json',
      'last_mutator_json',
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
      source.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
      dataRoot,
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
    publishSnapshot(dataRoot, tx, app, proof);
    copyCollections(tx, source, app, saved);
    const changed = tx.run(
      `UPDATE app_metadata SET title=?,purpose=?,app_revision=app_revision+1,schema_revision=?,schema_json=?,schema_digest=?,kernel_format_version=?,definition_source_json=?,updated_at=?,last_mutator_json=?,last_request_id=? WHERE app_id=? AND app_revision=? AND lifecycle='active'`,
      saved.title,
      saved.purpose,
      saved.schemaRevision,
      saved.schemaJson,
      saved.schemaDigest,
      saved.kernelFormatVersion,
      saved.definitionSourceJson,
      ctx.now,
      JSON.stringify(sender.actor),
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

/** Only the registered Workspace create operation publishes an app directory. */
export interface AppCreation {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly requestId: string;
  readonly actor: ActorRef;
  readonly schema: LightAppSchemaInput;
}

// This is the creation event in the app, not a second command receipt. It binds the proposal
// before admission assigns collection and field IDs. A retry after rename can prove its origin.
function creationEventId({ workspaceId, requestId, actor, schema }: AppCreation) {
  return deriveEntityId('aud', [
    'kernel.apps.create',
    workspaceId,
    requestId,
    sha256CanonicalJson({ actor, schema }),
  ]);
}

function damaged(): never {
  throw new StorageOperationRefusalError('recovery_required', {
    owner: 'Light Apps',
    check: 'app-creation',
    stage: 'load',
  });
}

function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Reconcile an interrupted publication using the original creation event, not a second receipt. */
function readCreatedApp(creation: AppCreation) {
  const { dataRoot, workspaceId, appId, requestId } = creation;
  try {
    const root = lightAppRoot(dataRoot, workspaceId, appId);
    if (realpathSync(root) !== root) damaged();
    const { sqlite } = openExistingAppDb(dataRoot, workspaceId, appId);
    try {
      const metadata = verifyMetadata(
        sqlite.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
        dataRoot,
        workspaceId,
        appId
      );
      const event = sqlite
        .prepare<
          [string, string],
          { id: string }
        >(`SELECT audit_event_id AS id FROM audit_events JOIN app_metadata ON create_request_id=request_id
        WHERE action='kernel.apps.create' AND request_id=? AND app_id=?`)
        .get(requestId, appId);
      if (!event) damaged();
      if (event.id !== creationEventId(creation))
        throw new StorageOperationRefusalError('idempotency_key_conflict');
      return projectApp(metadata);
    } finally {
      sqlite.close();
    }
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) throw error;
    return damaged();
  }
}

/** A private database has no observers. It becomes an app only after the complete directory is durable. */
export function publishNewApp(
  creation: AppCreation,
  now: string,
  attribution: Pick<
    AuditEventInput,
    'authentication' | 'threadId' | 'turnId' | 'launchId' | 'agentId'
  >
) {
  const { dataRoot, workspaceId, appId, requestId, actor } = creation;
  const inventory = lightAppsRoot(dataRoot, workspaceId);
  const workspace = dirname(inventory);
  if (realpathSync(workspace) !== workspace) damaged();
  const root = lightAppRoot(dataRoot, workspaceId, appId);
  if (lstatSync(root, { throwIfNoEntry: false })) {
    // Lost acknowledgement between directory publication and the Workspace receipt.
    readCreatedApp(creation);
    sync(inventory);
    return;
  }
  const schema = admitLightAppSchema(creation.schema, appId, 1);
  const schemaJson = JSON.stringify(schema);
  const hash = sha256Hex(schemaJson);
  const event = prepareAuditEvent({
    ...attribution,
    auditEventId: creationEventId(creation),
    actor,
    workspaceId,
    requestId,
    category: 'command',
    action: 'kernel.apps.create',
    resource: `light-app:${appId}`,
    resourceRevision: 1,
    outcome: 'succeeded',
    summary: 'Created a Light App.',
    now: new Date(now),
  });
  mkdirSync(inventory, { recursive: true });
  if (realpathSync(inventory) !== inventory) damaged();
  sync(workspace);
  const stage = mkdtempSync(join(workspace, '.app-'));
  let published = false;
  try {
    writeDurableFile(join(stage, 'definitions', `${hash}.json`), schemaJson);
    const path = join(stage, 'data.sqlite');
    const sqlite = new Database(path);
    try {
      applyAppMigrations(sqlite);
      for (const statement of createSchemaDdl(schema)) sqlite.prepare(statement).run();
      const actorJson = JSON.stringify(actor);
      sqlite
        .prepare(`INSERT INTO app_metadata (app_id,workspace_id,title,purpose,app_revision,schema_revision,schema_digest,schema_json,lifecycle,created_at,updated_at,creator_json,last_mutator_json,create_request_id,last_request_id)
        VALUES (?,?,?,?,1,1,?,?,'active',?,?,?,?,?,?)`)
        .run(
          appId,
          workspaceId,
          schema.title,
          schema.purpose,
          `sha256:${hash}`,
          schemaJson,
          now,
          now,
          actorJson,
          actorJson,
          requestId,
          requestId
        );
      appendAuditEvent({ run: (sql, ...params) => sqlite.prepare(sql).run(...params) }, event);
      sqlite.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      sqlite.close();
    }
    sync(path);
    sync(stage);
    if (lstatSync(root, { throwIfNoEntry: false })) damaged();
    renameSync(stage, root);
    published = true;
    sync(inventory);
    sync(workspace);
  } finally {
    if (!published) rmSync(stage, { recursive: true });
  }
}
