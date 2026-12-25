import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { OperationInput } from '@openkit/app-api-schemas';
import type { ActorRef } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { lightAppRoot, writeDurableFile } from '../storage/app-db.js';
import { changeTables } from '../storage/control-store.js';
import {
  StorageOperationRefusalError,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { type AppMetadataRow, assertWritable, requireCurrentSchema } from './app-model.js';
import { selectedSchema } from './definition.js';
import { KernelCommandError } from './errors.js';
import { additiveSchemaDdl } from './native.js';
import { admitLightAppSchema, findChangedExports } from './schema.js';
import { publishSnapshot, type SnapshotProof } from './snapshots.js';

/** A-GEN-20: the complete pre-change copy survives even when SQLite must roll back the migration. */
export function updateSchema(
  ctx: StorageWriteContext,
  app: AppMetadataRow,
  input: (OperationInput<'kernel.schema.update'> | OperationInput<'kernel.schema.activate'>) & {
    proof: SnapshotProof | null;
    preserveExports?: boolean | undefined;
  },
  sender: { actor: ActorRef }
) {
  const { tx, dataRoot } = ctx;
  assertWritable(app);
  const previous = requireCurrentSchema(app, input.expectedSchemaRevision);
  if (input.expectedAppRevision !== app.appRevision)
    throw new KernelCommandError('conflict', 'App revision is stale.');
  if (!dataRoot || !input.proof)
    throw new KernelCommandError('unavailable', 'The recovery copy is unavailable.');
  const revision = input.proof.highestSchemaRevision + 1;
  const { schema: next, source } =
    'entryId' in input
      ? selectedSchema(dataRoot, input, app.appId, revision, previous)
      : { schema: admitLightAppSchema(input.schema, app.appId, revision, previous), source: null };
  if (input.preserveExports && findChangedExports(previous, next).length > 0) {
    throw new StorageOperationRefusalError('action_export_protected', {
      owner: 'Light Apps',
      check: 'preserve-exports',
      stage: 'execute',
    });
  }
  const statements = additiveSchemaDdl(previous, next);
  const schemaJson = JSON.stringify(next);
  const digest = sha256Hex(schemaJson);
  const definitions = join(lightAppRoot(dataRoot, app.workspaceId, app.appId), 'definitions');
  const path = join(definitions, `${digest}.json`);
  if (realpathSync(definitions) !== definitions)
    throw new KernelCommandError('unavailable', 'Invalid definition directory.');
  publishSnapshot(dataRoot, tx, app, input.proof);
  if (existsSync(path)) {
    if (realpathSync(path) !== path || readFileSync(path, 'utf8') !== schemaJson)
      throw new KernelCommandError('recovery_required', 'Invalid retained definition.');
  } else writeDurableFile(path, schemaJson);
  for (const sql of statements) {
    if (sql.startsWith('INSERT INTO ')) tx.run(sql);
    else changeTables(tx, [sql]);
  }
  const result = tx.run(
    `UPDATE app_metadata SET title=?,purpose=?,app_revision=app_revision+1,schema_revision=?,schema_digest=?,schema_json=?,definition_source_json=?,updated_at=?,last_mutator_json=?,last_request_id=? WHERE app_id=? AND lifecycle='active' AND app_revision=? AND schema_revision=?`,
    next.title,
    next.purpose,
    next.schemaRevision,
    `sha256:${digest}`,
    schemaJson,
    source ? JSON.stringify(source) : null,
    ctx.now,
    JSON.stringify(sender.actor),
    input.requestId,
    app.appId,
    app.appRevision,
    app.schemaRevision
  );
  if (result.changes !== 1) throw new KernelCommandError('schema_stale', 'The app changed.');
  return app.appRevision + 1;
}
