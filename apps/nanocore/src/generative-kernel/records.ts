import type { OperationInput } from '@openkit/app-api-schemas';
import type { ActorRef } from '@openkit/protocol';
import {
  LIGHT_APP_CAPABILITIES,
  type LightAppAdmittedCollection,
  type LightAppAdmittedSchema,
} from '@openkit/protocol/retained';
import type { StorageReadTx, StorageWriteContext } from '../storage/core-write-operation-table.js';
import { encodePrincipalColumns } from '../storage/retained-format-codec.js';
import {
  type AppMetadataRow,
  assertPage,
  assertWritable,
  columnFor,
  compileSort,
  decodeSqlValue,
  parseBatchEntries,
  parseFields,
  projectRecord,
  readRecordRow,
  requireCurrentSchema,
  resolveCollection,
} from './app-model.js';
import { KernelCommandError } from './errors.js';
import { compileRecordFilter } from './filter.js';
import { collectionTableName, fieldColumnName, quoteIdent } from './native.js';
import { allocateRecordId } from './uuid.js';
import { encodeSqlValue, normalizeLightAppFieldValue } from './values.js';

export function listRecords(
  tx: StorageReadTx,
  metadata: AppMetadataRow,
  input: OperationInput<'kernel.records.list'>
) {
  const { schemaRevision, page = 1, perPage = 30 } = input;
  assertPage(page, perPage);
  const collection = resolveCollection(
    requireCurrentSchema(metadata, schemaRevision),
    input.collection
  );
  const fields = parseFields(collection, input.fields);
  const filter = compileRecordFilter(input.filter, (operand) => columnFor(collection, operand));
  const order = compileSort(collection, input.sort);
  const from = `FROM ${quoteIdent(collectionTableName(collection.id))} ${filter ? `WHERE ${filter.sql}` : ''}`;
  const params = filter?.params ?? [];
  const totalItems = tx.get<{ total: number }>(
    `SELECT COUNT(*) AS total ${from}`,
    ...params
  )!.total;
  const rows = tx.all<Record<string, unknown>>(
    `SELECT * ${from} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ...params,
    perPage,
    (page - 1) * perPage
  );
  return {
    page,
    perPage,
    totalItems,
    totalPages: Math.ceil(totalItems / perPage),
    schemaRevision,
    completeResult: page === 1 && totalItems <= perPage,
    items: rows.map((row) => projectRecord(collection, schemaRevision, row, fields)),
  };
}

export function getRecord(
  tx: StorageReadTx,
  metadata: AppMetadataRow,
  input: OperationInput<'kernel.records.get'>
) {
  const collection = resolveCollection(
    requireCurrentSchema(metadata, input.schemaRevision),
    input.collection
  );
  return projectRecord(
    collection,
    input.schemaRevision,
    readRecordRow(tx, collection, input.recordId),
    parseFields(collection, input.fields)
  );
}

type RecordInput =
  | OperationInput<'kernel.records.create'>
  | OperationInput<'kernel.records.update'>
  | OperationInput<'kernel.records.batch'>;
export interface Change {
  readonly collection: LightAppAdmittedCollection;
  readonly id: string;
  readonly expectedRevision: number | null;
  readonly data: Record<string, unknown>;
}

/** Bind each batch entry to its original position, including when the receipt is replayed. */
export function changesFor(schema: LightAppAdmittedSchema, input: RecordInput): Change[] {
  if ('requests' in input)
    return parseBatchEntries(schema, input).map((entry, index) => ({
      collection: entry.collection,
      data: entry.data,
      id:
        entry.method === 'POST'
          ? allocateRecordId(input.appId, input.requestId, index, 'batch')
          : entry.recordId,
      expectedRevision: entry.method === 'POST' ? null : entry.expectedRecordRevision,
    }));
  return [
    {
      collection: resolveCollection(schema, input.collection),
      data: input.data,
      id:
        'recordId' in input
          ? input.recordId
          : allocateRecordId(input.appId, input.requestId, 0, 'create'),
      expectedRevision: 'expectedRecordRevision' in input ? input.expectedRecordRevision : null,
    },
  ];
}

function validateSize(data: Record<string, unknown>) {
  if (Buffer.byteLength(JSON.stringify(data)) > LIGHT_APP_CAPABILITIES.maxDataObjectBytes)
    throw new KernelCommandError('limit_exceeded', 'Record data exceeds the limit.');
}

function fieldValues(
  tx: StorageReadTx,
  schema: LightAppAdmittedSchema,
  change: Change,
  created: Set<string>
) {
  const { data, collection, expectedRevision } = change;
  validateSize(data);
  const known = new Set(collection.fields.map((field) => field.name));
  if (Object.keys(data).some((key) => !known.has(key)))
    throw new KernelCommandError('validation_failed', 'Unknown field.');
  const prior = expectedRevision === null ? null : readRecordRow(tx, collection, change.id);
  if (prior && prior.revision !== expectedRevision)
    throw new KernelCommandError('conflict', 'Record revision is stale.');
  const values = collection.fields.map((field) => {
    if (prior && !Object.hasOwn(data, field.name))
      return decodeSqlValue(field.type, prior[fieldColumnName(field.id)]);
    const value = data[field.name];
    if (value == null) {
      if (field.required)
        throw new KernelCommandError('validation_failed', 'Required field is missing.');
      return null;
    }
    const normalized = normalizeLightAppFieldValue(field, value);
    if (field.type === 'relation') {
      const target =
        field.options && 'collection' in field.options ? field.options.collection : undefined;
      if (
        typeof target !== 'string' ||
        typeof normalized !== 'string' ||
        created.has(normalized) ||
        !schema.collections.some((c) => c.id === target) ||
        !tx.get(`SELECT 1 FROM ${quoteIdent(collectionTableName(target))} WHERE id=?`, normalized)
      )
        throw new KernelCommandError('validation_failed', 'Relation must name an existing record.');
    }
    return normalized;
  });
  validateSize(Object.fromEntries(collection.fields.map((field, i) => [field.name, values[i]])));
  return collection.fields.map((field, i) => encodeSqlValue(field.type, values[i]));
}

/** Proves that all changes can be stored together, and returns their stored values. It writes nothing. */
export function admitChanges(
  tx: StorageReadTx,
  metadata: AppMetadataRow,
  schema: LightAppAdmittedSchema,
  changes: readonly Change[]
): unknown[][] {
  assertWritable(metadata);
  const created = new Set(changes.filter((c) => c.expectedRevision === null).map((c) => c.id));
  if (new Set(changes.map((c) => c.id)).size !== changes.length)
    throw new KernelCommandError('validation_failed', 'Duplicate batch target.');
  if (created.size) {
    let total = created.size;
    for (const collection of schema.collections)
      total += tx.get<{ n: number }>(
        `SELECT count(*) AS n FROM ${quoteIdent(collectionTableName(collection.id))}`
      )!.n;
    if (total > LIGHT_APP_CAPABILITIES.maxRecords)
      throw new KernelCommandError('limit_exceeded', 'App record limit exceeded.');
  }
  return changes.map((change) => fieldValues(tx, schema, change, created));
}

/** A single record, an atomic batch and an Action have the same constraints and revision checks. */
export function writeRecords(
  ctx: StorageWriteContext,
  metadata: AppMetadataRow,
  input: RecordInput,
  actor: ActorRef
) {
  const schema = requireCurrentSchema(metadata, input.schemaRevision);
  storeChanges(ctx, metadata, schema, changesFor(schema, input), { ...input, actor });
}

/** Stores admitted changes, each one with the request and the actor that made it. */
export function storeChanges(
  { tx, now }: StorageWriteContext,
  metadata: AppMetadataRow,
  schema: LightAppAdmittedSchema,
  changes: readonly Change[],
  {
    requestId,
    schemaRevision,
    actor,
  }: { requestId: string; schemaRevision: number; actor: ActorRef }
) {
  const admitted = admitChanges(tx, metadata, schema, changes);
  const actorCols = encodePrincipalColumns(actor);
  for (const [index, change] of changes.entries()) {
    const { id, collection, expectedRevision } = change;
    const values = admitted[index]!;
    const table = quoteIdent(collectionTableName(collection.id));
    const fields = collection.fields.map((field) => quoteIdent(fieldColumnName(field.id)));
    if (expectedRevision === null) {
      const columns = [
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
        ...fields,
      ];
      tx.run(
        `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        id,
        1,
        now,
        now,
        actorCols.kind,
        actorCols.id,
        actorCols.responsibleUserId,
        actorCols.kind,
        actorCols.id,
        actorCols.responsibleUserId,
        requestId,
        requestId,
        schemaRevision,
        ...values
      );
    } else {
      const assignments = [
        'revision=revision+1',
        'updated=?',
        'last_mutator_kind=?',
        'last_mutator_id=?',
        'last_mutator_responsible_user_id=?',
        'last_request_id=?',
        'write_schema_revision=?',
        ...fields.map((field) => `${field}=?`),
      ];
      const result = tx.run(
        `UPDATE ${table} SET ${assignments.join(',')} WHERE id=? AND revision=?`,
        now,
        actorCols.kind,
        actorCols.id,
        actorCols.responsibleUserId,
        requestId,
        schemaRevision,
        ...values,
        id,
        expectedRevision
      );
      if (result.changes !== 1)
        throw new KernelCommandError('conflict', 'Record revision is stale.');
    }
  }
}
