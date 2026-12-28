import {
  type CreateLightAppResponse,
  LIGHT_APP_CAPABILITIES,
  LIGHT_APP_KERNEL_FORMAT_VERSION,
  type LightAppAdmittedCollection,
  type LightAppAdmittedSchema,
  type LightAppBatchRequest,
  type LightAppCatalogItem,
  LightAppDefinitionSourceSchema,
  type LightAppRecord,
} from '@openkit/protocol/retained';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import {
  assertAggregateSchemaVersion,
  decodePrincipalColumns,
  validateExtensionsJson,
} from '../storage/retained-format-codec.js';
import { isSqliteBusy, readVerifiedAppDefinitionSchema } from './app-db.js';
import { KernelCommandError } from './errors.js';
import { collectionTableName, fieldColumnName, quoteIdent } from './native.js';

const MUTATION_REQUEST_BYTE_LIMIT = LIGHT_APP_CAPABILITIES.maxMutationRequestBytes;
const READ_RESPONSE_BYTE_LIMIT = LIGHT_APP_CAPABILITIES.maxReadResponseBytes;
const BATCH_POST = /^\/api\/collections\/([^/]+)\/records$/;
const BATCH_PATCH = /^\/api\/collections\/([^/]+)\/records\/([^/]+)$/;

/**
 * Refuses oversized logical mutation input before any Kernel effect.
 *
 * @param input Complete admitted operation input, including its resource and request identity.
 */
export function assertKernelMutationRequestSize(input: unknown): void {
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > MUTATION_REQUEST_BYTE_LIMIT)
    throw new KernelCommandError('limit_exceeded', 'Mutation request exceeds 1 MiB.', {
      limit: 'mutationRequestBytes',
      maximum: MUTATION_REQUEST_BYTE_LIMIT,
    });
}

/**
 * Checks the complete projection without truncation; mutation callers use it before commit.
 *
 * @param response Complete Kernel projection or expanded meaning response.
 * @returns The unchanged bounded response.
 */
export function boundedKernelResponse<T>(response: T): T {
  if (Buffer.byteLength(JSON.stringify(response), 'utf8') > READ_RESPONSE_BYTE_LIMIT)
    throw new KernelCommandError('limit_exceeded', 'Read response exceeds 2 MiB.', {
      limit: 'readResponseBytes',
      maximum: READ_RESPONSE_BYTE_LIMIT,
    });
  return response;
}

/** Raw relational `app_metadata` row loaded from SQLite (no duplicate schema/title/purpose). */
export type RawAppMetadataRow = {
  appId: string;
  workspaceId: string;
  schemaVersion: number;
  appRevision: number;
  schemaRevision: number;
  schemaDigest: string;
  lifecycle: 'active' | 'retired';
  kernelFormatVersion: number;
  creatorKind: string;
  creatorId: string;
  creatorResponsibleUserId: string | null;
  lastMutatorKind: string;
  lastMutatorId: string;
  lastMutatorResponsibleUserId: string | null;
  definitionSourceEntryId: string | null;
  definitionSourceDigest: string | null;
  extensionsJson: string | null;
};

/** Verified admitted app metadata joined with its verified `definitions/<sha256>.json` schema. */
export type AppMetadataRow = RawAppMetadataRow & {
  readonly schema: LightAppAdmittedSchema;
  readonly title: string;
  readonly purpose: string;
};

export type ParsedBatchEntry =
  | {
      method: 'POST';
      collection: LightAppAdmittedCollection;
      data: Record<string, string | number | boolean | null>;
    }
  | {
      method: 'PATCH';
      collection: LightAppAdmittedCollection;
      recordId: string;
      expectedRecordRevision: number;
      data: Record<string, string | number | boolean | null>;
    };

/**
 * Decodes one SQLite value to the public JSON type.
 *
 * @param type Field type.
 * @param value SQLite value.
 * @returns JSON value.
 */
export function decodeSqlValue(type: string, value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (type === 'bool') {
    return Number(value) === 1;
  }
  return value;
}

/**
 * Projects one native row to the public record wire shape.
 *
 * @param collection Admitted collection.
 * @param schemaRevision Current schema revision.
 * @param row Native row.
 * @param fields Optional field allow-list.
 * @returns Public record.
 */
export function projectRecord(
  collection: LightAppAdmittedCollection,
  schemaRevision: number,
  row: Record<string, unknown>,
  fields?: ReadonlySet<string>
): LightAppRecord {
  const data: Record<string, string | number | boolean | null> = {};
  for (const field of collection.fields) {
    if (fields && !fields.has(field.name)) {
      continue;
    }
    data[field.name] = decodeSqlValue(field.type, row[fieldColumnName(field.id)]) as
      | string
      | number
      | boolean
      | null;
  }
  return {
    id: String(row.id),
    collectionId: collection.id,
    collectionName: collection.name,
    revision: Number(row.revision),
    schemaRevision,
    created: String(row.created),
    updated: String(row.updated),
    data,
  };
}

/** One collection lookup in the admitted app transaction. */
export function readRecordRow(
  tx: StorageReadTx,
  collection: LightAppAdmittedCollection,
  recordId: string
) {
  const row = tx.get<Record<string, unknown>>(
    `SELECT * FROM ${quoteIdent(collectionTableName(collection.id))} WHERE id = ?`,
    recordId
  );
  if (!row) throw new KernelCommandError('not_found', 'Record not found.');
  return row;
}

export function parseBatchEntries(
  schema: LightAppAdmittedSchema,
  body: LightAppBatchRequest
): ParsedBatchEntry[] {
  return body.requests.map((entry): ParsedBatchEntry => {
    if (entry.method === 'POST') {
      const match = BATCH_POST.exec(entry.url);
      if (!match) {
        throw new KernelCommandError('validation_failed', 'Unsupported batch create URL.', {
          path: 'requests',
        });
      }
      const parsedBody = entry.body as { data?: Record<string, unknown> };
      if (!parsedBody || typeof parsedBody !== 'object' || parsedBody.data === undefined) {
        throw new KernelCommandError('validation_failed', 'Batch create bodies require data.', {
          path: 'requests',
        });
      }
      return {
        method: 'POST' as const,
        collection: resolveCollection(schema, decodeURIComponent(match[1]!)),
        data: parsedBody.data as Record<string, string | number | boolean | null>,
      };
    }
    const match = BATCH_PATCH.exec(entry.url);
    if (!match) {
      throw new KernelCommandError('validation_failed', 'Unsupported batch update URL.', {
        path: 'requests',
      });
    }
    const parsedBody = entry.body as {
      expectedRecordRevision?: number;
      data?: Record<string, unknown>;
    };
    if (
      !parsedBody ||
      typeof parsedBody !== 'object' ||
      parsedBody.data === undefined ||
      parsedBody.expectedRecordRevision === undefined
    ) {
      throw new KernelCommandError(
        'validation_failed',
        'Batch update bodies require data and expectedRecordRevision.',
        { path: 'requests' }
      );
    }
    return {
      method: 'PATCH' as const,
      collection: resolveCollection(schema, decodeURIComponent(match[1]!)),
      recordId: match[2]!,
      expectedRecordRevision: parsedBody.expectedRecordRevision,
      data: parsedBody.data as Record<string, string | number | boolean | null>,
    };
  });
}

/** The same projection answers creation, discovery and retirement. */
export function projectApp(metadata: AppMetadataRow): CreateLightAppResponse {
  return {
    ...catalogItemFromMetadata(metadata),
    schema: parseSchema(metadata),
    capabilities: LIGHT_APP_CAPABILITIES,
  };
}

export const METADATA_SQL = `SELECT
        app_id AS appId,
        workspace_id AS workspaceId,
        schema_version AS schemaVersion,
        app_revision AS appRevision,
        schema_revision AS schemaRevision,
        schema_digest AS schemaDigest,
        kernel_format_version AS kernelFormatVersion,
        creator_kind AS creatorKind,
        creator_id AS creatorId,
        creator_responsible_user_id AS creatorResponsibleUserId,
        last_mutator_kind AS lastMutatorKind,
        last_mutator_id AS lastMutatorId,
        last_mutator_responsible_user_id AS lastMutatorResponsibleUserId,
        definition_source_entry_id AS definitionSourceEntryId,
        definition_source_digest AS definitionSourceDigest,
        extensions_json AS extensionsJson,
        lifecycle
       FROM app_metadata LIMIT 2`;

/** One physical app, one admissible metadata row and the exact verified definition file. */
export function verifyMetadata(
  rows: RawAppMetadataRow[],
  appRoot: string,
  workspaceId: string,
  appId: string
): AppMetadataRow {
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.appId !== appId ||
    row.workspaceId !== workspaceId ||
    row.kernelFormatVersion !== LIGHT_APP_KERNEL_FORMAT_VERSION ||
    !Number.isSafeInteger(row.appRevision) ||
    row.appRevision < 1 ||
    !['active', 'retired'].includes(row.lifecycle) ||
    (row.definitionSourceEntryId === null) !== (row.definitionSourceDigest === null)
  )
    throw new KernelCommandError('unavailable', 'Invalid Light App metadata.');
  try {
    assertAggregateSchemaVersion(row.schemaVersion, 1);
    validateExtensionsJson(row.extensionsJson, { authority: 'authority', owner: 'Light Apps' });
    decodePrincipalColumns({
      kind: row.creatorKind,
      id: row.creatorId,
      responsibleUserId: row.creatorResponsibleUserId,
    });
    decodePrincipalColumns({
      kind: row.lastMutatorKind,
      id: row.lastMutatorId,
      responsibleUserId: row.lastMutatorResponsibleUserId,
    });
  } catch (error) {
    throw new KernelCommandError('unavailable', 'Invalid Light App metadata.', undefined, {
      cause: error,
    });
  }
  const schema = readVerifiedAppDefinitionSchema(appRoot, row.schemaDigest);
  if (schema.appId !== appId || schema.schemaRevision !== row.schemaRevision)
    throw new KernelCommandError(
      'unavailable',
      'Light App definition does not match its metadata.'
    );
  return {
    ...row,
    schema,
    title: schema.title,
    purpose: schema.purpose,
  };
}

/**
 * Returns the verified admitted schema decoded from `definitions/<sha256>.json`.
 *
 * @param metadata Verified metadata row.
 * @returns Admitted schema.
 */
export function parseSchema(metadata: AppMetadataRow): LightAppAdmittedSchema {
  return metadata.schema;
}

/**
 * Requires the caller schema revision to match the live schema.
 *
 * @param metadata Metadata row.
 * @param schemaRevision Caller schema revision.
 * @returns Admitted schema.
 */
export function requireCurrentSchema(
  metadata: AppMetadataRow,
  schemaRevision: number
): LightAppAdmittedSchema {
  if (metadata.schemaRevision !== schemaRevision) {
    throw new KernelCommandError('schema_stale', 'Schema revision is stale.', {
      path: 'schemaRevision',
      expectedRevision: schemaRevision,
      currentRevision: metadata.schemaRevision,
    });
  }
  return parseSchema(metadata);
}

/**
 * Rejects writes against a retired app.
 *
 * @param metadata Metadata row.
 */
export function assertWritable(metadata: Pick<AppMetadataRow, 'lifecycle'>): void {
  if (metadata.lifecycle !== 'active') {
    throw new KernelCommandError('unsupported_operation', 'Retired apps reject writes.');
  }
}

/**
 * Resolves a collection selector.
 *
 * @param schema Admitted schema.
 * @param selector Name or id.
 * @returns Admitted collection.
 */
export function resolveCollection(
  schema: LightAppAdmittedSchema,
  selector: string
): LightAppAdmittedCollection {
  const collection = schema.collections.find(
    (candidate) => candidate.id === selector || candidate.name === selector
  );
  if (!collection) {
    throw new KernelCommandError('not_found', 'Collection not found.');
  }
  return collection;
}

/**
 * Resolves a filter or sort operand to SQL.
 *
 * @param collection Admitted collection.
 * @param operand Field or metadata name.
 * @returns SQL column and type.
 */
export function columnFor(
  collection: LightAppAdmittedCollection,
  operand: string,
  path: 'filter' | 'sort' = 'filter'
): { sql: string; type: string } {
  if (
    operand === 'id' ||
    operand === 'created' ||
    operand === 'updated' ||
    operand === 'revision'
  ) {
    return { sql: quoteIdent(operand), type: operand === 'revision' ? 'number' : 'text' };
  }
  const field = collection.fields.find((candidate) => candidate.name === operand);
  if (!field) {
    throw new KernelCommandError('validation_failed', `Unknown field: ${operand}.`, { path });
  }
  return { sql: quoteIdent(fieldColumnName(field.id)), type: field.type };
}

/**
 * Parses a fields projection.
 *
 * @param collection Admitted collection.
 * @param fields Comma-separated names.
 * @returns Allow-list, or undefined for all fields.
 */
export function parseFields(
  collection: LightAppAdmittedCollection,
  fields: string | undefined
): ReadonlySet<string> | undefined {
  if (!fields || fields.trim() === '') {
    return undefined;
  }
  const names = fields
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const known = new Set(collection.fields.map((field) => field.name));
  for (const name of names) {
    if (!known.has(name)) {
      throw new KernelCommandError('validation_failed', `Unknown field: ${name}.`, {
        path: 'fields',
      });
    }
  }
  return new Set(names);
}

/**
 * Builds a catalog item from metadata.
 *
 * @param metadata Metadata row.
 * @returns Catalog item.
 */
export function catalogItemFromMetadata(metadata: AppMetadataRow) {
  return {
    appId: metadata.appId,
    title: metadata.title,
    purpose: metadata.purpose,
    appRevision: metadata.appRevision,
    schemaRevision: metadata.schemaRevision,
    schemaDigest: metadata.schemaDigest,
    kernelFormatVersion: metadata.kernelFormatVersion,
    definitionVersion: metadata.schemaDigest,
    definitionSource:
      metadata.definitionSourceEntryId !== null && metadata.definitionSourceDigest !== null
        ? LightAppDefinitionSourceSchema.parse({
            entryId: metadata.definitionSourceEntryId,
            digest: metadata.definitionSourceDigest,
          })
        : null,
    lifecycle: metadata.lifecycle,
  };
}

export function compileSort(
  collection: LightAppAdmittedCollection,
  sort: string | undefined
): string {
  const clauses: string[] = [];
  if (sort && sort.trim() !== '') {
    const parts = sort
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > LIGHT_APP_CAPABILITIES.maxSortFields) {
      throw new KernelCommandError('validation_failed', 'Sort accepts at most three fields.', {
        path: 'sort',
      });
    }
    for (const part of parts) {
      const descending = part.startsWith('-');
      const ascending = part.startsWith('+');
      const name = descending || ascending ? part.slice(1) : part;
      const column = columnFor(collection, name, 'sort');
      clauses.push(`${column.sql} ${descending ? 'DESC' : 'ASC'}`);
    }
  }
  clauses.push('id ASC');
  return clauses.join(', ');
}

/**
 * Enforces page and offset limits.
 *
 * @param page Page number.
 * @param perPage Page size.
 */
export function assertPage(page: number, perPage: number): void {
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    !Number.isInteger(perPage) ||
    perPage < 1 ||
    perPage > LIGHT_APP_CAPABILITIES.maxPerPage
  ) {
    throw new KernelCommandError(
      'validation_failed',
      'Page and perPage must be positive integers.',
      { path: 'page' }
    );
  }
  if ((page - 1) * perPage > LIGHT_APP_CAPABILITIES.maxOffset) {
    throw new KernelCommandError('limit_exceeded', 'List offset exceeds 10,000.', {
      limit: 'offset',
      maximum: LIGHT_APP_CAPABILITIES.maxOffset,
    });
  }
}

export function unavailableCatalogItem(appId: string): LightAppCatalogItem {
  return {
    appId,
    title: 'Unavailable app',
    purpose: '',
    appRevision: null,
    schemaRevision: null,
    schemaDigest: null,
    kernelFormatVersion: null,
    definitionVersion: null,
    definitionSource: null,
    lifecycle: 'unavailable',
  };
}

/**
 * Maps SQLite failures onto Kernel error codes.
 *
 * @param error Caught error.
 * @returns Mapped error.
 */
export function mapAppSqliteError(error: unknown): unknown {
  if (error instanceof KernelCommandError) {
    return error;
  }
  if (isSqliteBusy(error)) {
    return new KernelCommandError('unavailable', 'App database is busy.');
  }
  const code =
    typeof error === 'object' && error && 'code' in error
      ? String((error as { code: string }).code)
      : '';
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return new KernelCommandError('conflict', 'Record uniqueness conflict.');
  }
  if (code.startsWith('SQLITE_CONSTRAINT')) {
    return new KernelCommandError('validation_failed', 'Record failed a native constraint.', {
      path: 'data',
    });
  }
  return error;
}
