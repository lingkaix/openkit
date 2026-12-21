import {
  type CreateLightAppResponse,
  type GetLightAppResponse,
  LIGHT_APP_CAPABILITIES,
  type LightAppAdmittedCollection,
  type LightAppBatchRequest,
  type LightAppBatchResponse,
  type LightAppCatalogItem,
  LightAppCatalogItemSchema,
  type LightAppDefinitionSource,
  LightAppDefinitionSourceSchema,
  type LightAppRecord,
  type LightAppSchemaInput,
  type UpdateLightAppRecordRequest,
} from '@openkit/protocol/retained';
import { createDirectoryExclusive, readCanonicalPathIdentity } from '@openkit/storage';

import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import {
  asObject,
  assertKernelMutationRequestSize,
  boundedKernelResponse,
  catalogItemFromMetadata,
  columnFor,
  mapAppSqliteError as mapSqliteError,
  parseFields,
  projectApp,
  projectRecord,
  readMetadata,
  readProjectedRecord,
  replayBatch,
  replayNamedRecord,
  requireCurrentSchema,
  resolveCollection,
} from './app-model.js';
import {
  type ControlAppInput,
  ControlAppInputSchema,
  type ControlAppResult,
} from './native-command-codecs.js';

export { assertKernelMutationRequestSize, boundedKernelResponse } from './app-model.js';

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CreateLightAppRecordRequestSchema,
  type LightAppSnapshot,
  type ListLightAppRecordsResponse,
  type ListLightAppsResponse,
} from '@openkit/app-api-schemas';
import type { ActorRef } from '@openkit/protocol';
import { compareCodeUnits } from '@openkit/protocol';
import type { FsStore } from '../lib/store.js';
import {
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from '../runtime/idempotent-command.js';
import {
  type AppDb,
  lightAppDbPath,
  lightAppRoot,
  lightAppsRoot,
  openExistingAppDb,
  withExistingAppRead,
} from '../storage/app-db.js';
import { commandRequestExpiresAt, commandRequestKey } from '../storage/command-request-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { KernelCommandError } from './errors.js';
import { compileRecordFilter } from './filter.js';
import { collectionTableName, quoteIdent } from './native.js';
import {
  APP_ROLLBACK_SIDECAR_BYTES,
  discardOwnedRollbackCandidateAsync,
  proveAbsentUnderSyncedParentAsync,
  ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE,
} from './rollback-preparation-cleanup.js';
import { admitLightAppSchema } from './schema.js';
import { readLightAppSnapshots, readLightAppSnapshotsAsync } from './snapshots.js';
import { allocateAppId, allocateRecordId } from './uuid.js';

const APP_DIRECTORY_LIMIT = LIGHT_APP_CAPABILITIES.maxAppDirectories;
const _RECORD_LIMIT = LIGHT_APP_CAPABILITIES.maxRecords;
const _DATA_OBJECT_BYTE_LIMIT = LIGHT_APP_CAPABILITIES.maxDataObjectBytes;

/** Shared Kernel command execution context. */
export interface KernelCommandContext {
  /** Product store for receipts. */
  readonly store: FsStore;
  /** In-flight command map. */
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  /** Data root. */
  readonly dataRoot: string;
  /** Selected Workspace. */
  readonly workspaceId: string;
  /** Authenticated actor. */
  readonly actor: ActorRef;
  /** Actual executing Turn and Thread from trusted native invocation, independent of presentation Items. */
  readonly execution?: { readonly threadId: string; readonly turnId: string };
  /** Caller request id. */
  readonly requestId: string;
  /** Repeat current authority after native or immutable preparation awaits. */
  readonly recheckAdmission?: (() => Promise<void>) | undefined;
}

/** Raw explicit catalog request bound by the existing app-local receipt. */
export interface LightAppRequestedDefinition {
  /** Selected catalog entry. */
  readonly entryId: string;
  /** Exact requested version; omission selects the pin/default only for a fresh request. */
  readonly digest?: string | undefined;
}

type KernelCommandSpec<T> = {
  command: ControlAppInput['receipt']['command'];
  responseKind: 'light_app' | 'light_app_record' | 'light_app_batch';
  input: unknown;
  change: Exclude<
    ControlAppInput['change'],
    { kind: 'rollback' | 'rollback-prepare' | 'rollback-replay' }
  >;
  replay: (db: AppDb) => T;
  responseId: (result: T) => string;
};

type RollbackCommandInput = Omit<ControlAppInput, 'change'> & {
  change: Pick<
    Extract<ControlAppInput['change'], { kind: 'rollback' }>,
    'kind' | 'expectedAppRevision' | 'snapshotId'
  >;
};

/**
 * Lists Light Apps by scanning app directories.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @param page Positive page.
 * @param perPage Page size.
 * @returns Paged catalog.
 */
export function listLightApps(
  dataRoot: string,
  workspaceId: string,
  page = 1,
  perPage = 30
): ListLightAppsResponse {
  assertPage(page, perPage);
  const items = listCatalogItems(dataRoot, workspaceId);
  const totalItems = items.length;
  const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / perPage);
  const start = (page - 1) * perPage;
  return boundedKernelResponse({
    page,
    perPage,
    totalItems,
    totalPages,
    items: items.slice(start, start + perPage),
  });
}

/** Pays native ownership only for catalog entries actually inspected by the async API. */
export async function listLightAppsForRead(
  context: KernelCommandContext,
  page = 1,
  perPage = 30
): Promise<ListLightAppsResponse> {
  assertPage(page, perPage);
  const items: LightAppCatalogItem[] = [];
  for (const entry of listAppDirectories(context.dataRoot, context.workspaceId)) {
    try {
      items.push(
        await withExistingAppRead(
          context.dataRoot,
          context.workspaceId,
          entry.name,
          () => inspectCatalogItem(context.dataRoot, context.workspaceId, entry.name),
          context.recheckAdmission
        )
      );
    } catch {
      // Catalog refusal stays per App, but never hides changed caller authority.
      await context.recheckAdmission?.();
      items.push(unavailableCatalogItem(entry.name));
    }
  }
  await context.recheckAdmission?.();
  items.sort((left, right) => compareCodeUnits(left.appId, right.appId));
  const start = (page - 1) * perPage;
  return boundedKernelResponse({
    page,
    perPage,
    totalItems: items.length,
    totalPages: items.length === 0 ? 0 : Math.ceil(items.length / perPage),
    items: items.slice(start, start + perPage),
  });
}

/**
 * Creates one Light App from an authored proposal or an exact Core-selected definition.
 *
 * @param context Command context.
 * @param schema Authored proposal, or the Core-admitted definition when sourceSelection is present.
 * @param sourceSelection Explicit exact catalog source, when selected.
 * @param requestedDefinition Raw catalog selector bound on fresh execution and replay.
 * @returns Created app.
 */
export async function createLightApp(
  context: KernelCommandContext,
  schema: LightAppSchemaInput,
  sourceSelection?: LightAppDefinitionSource,
  requestedDefinition?: LightAppRequestedDefinition
): Promise<CreateLightAppResponse> {
  if (sourceSelection) LightAppDefinitionSourceSchema.parse(sourceSelection);
  const appId = allocateAppId(context.workspaceId, context.requestId);
  return runNativeAppCommand(context, appId, {
    command: 'kernel.apps.create',
    responseKind: 'light_app',
    input: requestedDefinition ? { requestedDefinition } : { schema, sourceSelection },
    change: {
      kind: 'create',
      schema,
      ...(sourceSelection ? { sourceSelection } : {}),
      ...(requestedDefinition ? { requestedDefinition } : {}),
    },
    replay: (db) => projectApp(db),
    responseId: (result) => result.appId,
  });
}

/**
 * Reads one Light App catalog entry and admitted schema.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @param appId App UUID.
 * @returns App projection.
 */
export function getLightApp(
  dataRoot: string,
  workspaceId: string,
  appId: string
): GetLightAppResponse {
  assertLightAppPresent(dataRoot, workspaceId, appId);
  const item = inspectCatalogItem(dataRoot, workspaceId, appId);
  if (item.lifecycle === 'unavailable') {
    return boundedKernelResponse({ ...item, schema: null, capabilities: LIGHT_APP_CAPABILITIES });
  }
  const appDb = openExistingAppDb(dataRoot, workspaceId, appId);
  try {
    return boundedKernelResponse(projectApp(appDb));
  } finally {
    if (appDb.sqlite.open) appDb.sqlite.close();
  }
}

/** Keeps missing/unavailable catalog projections while the async entry owns native admission. */
export async function getLightAppForRead(
  context: Pick<KernelCommandContext, 'dataRoot' | 'workspaceId' | 'recheckAdmission'>,
  appId: string
): Promise<GetLightAppResponse> {
  assertLightAppPresent(context.dataRoot, context.workspaceId, appId);
  try {
    return await withExistingAppRead(
      context.dataRoot,
      context.workspaceId,
      appId,
      () => getLightApp(context.dataRoot, context.workspaceId, appId),
      context.recheckAdmission
    );
  } catch (error) {
    await context.recheckAdmission?.();
    if (!(error instanceof KernelCommandError) || error.code !== 'unavailable') throw error;
    return boundedKernelResponse({
      ...unavailableCatalogItem(appId),
      schema: null,
      capabilities: LIGHT_APP_CAPABILITIES,
    });
  }
}

/** Read only the active instance, never the current catalog default or pin. */
export async function resolveLightAppActions(
  context: Pick<KernelCommandContext, 'dataRoot' | 'workspaceId' | 'recheckAdmission'>,
  appId: string
) {
  const app = await getLightAppForRead(context, appId);
  const { schema, definitionVersion } = app;
  if (app.lifecycle !== 'active' || !schema || !definitionVersion) return [];
  return (schema.exports ?? []).map(({ fields, ...action }) => {
    const collection = schema.collections.find((item) => item.id === action.collection)!;
    return {
      ...action,
      origin: 'light-app' as const,
      workspaceId: context.workspaceId,
      appId,
      definitionVersion,
      schemaRevision: schema.schemaRevision,
      effect: 'write' as const,
      fields: fields.map(({ field, dataClass }) => ({
        ...collection.fields.find((item) => item.id === field)!,
        dataClass,
      })),
    };
  });
}

/** Read only the requested instance for describe. Search walks each live app in stable order. */
async function* currentLightAppActions(
  context: Pick<KernelCommandContext, 'dataRoot' | 'workspaceId' | 'recheckAdmission'>,
  requestedAppId?: string
) {
  const ids =
    requestedAppId === undefined
      ? listAppDirectories(context.dataRoot, context.workspaceId)
          .map((entry) => entry.name)
          .sort(compareCodeUnits)
      : [requestedAppId];
  for (const appId of ids) {
    if (!LightAppCatalogItemSchema.shape.appId.safeParse(appId).success) continue;
    try {
      const actions = await resolveLightAppActions(context, appId);
      if (actions.length) yield actions;
    } catch (error) {
      if (!(error instanceof KernelCommandError) || error.code !== 'not_found') throw error;
      await context.recheckAdmission?.();
    }
  }
}

/** The operation engine pins this member before Policy admission. */
export type LightAppAction = Awaited<ReturnType<typeof resolveLightAppActions>>[number];

/** Recheck eligibility without substituting a new plan. The native write checks revision again. */
export async function executeLightAppAction(
  context: KernelCommandContext,
  action: LightAppAction,
  data: Record<string, unknown>
): Promise<{ id: string }> {
  if (context.workspaceId !== action.workspaceId) {
    throw new KernelCommandError('access_denied', 'Workspace access denied.');
  }
  const actions = await resolveLightAppActions(context, action.appId);
  const live = actions.find((item) => item.id === action.id);
  if (!live || !isDeepStrictEqual(live, action)) {
    throw new KernelCommandError('schema_stale', 'Light App export is no longer current.');
  }
  assertKernelMutationRequestSize(data);
  const allowed = new Set(live.fields.map((field) => field.name));
  const input = CreateLightAppRecordRequestSchema.shape.data.safeParse(data);
  if (!input.success || Object.keys(data).some((name) => !allowed.has(name))) {
    throw new KernelCommandError('validation_failed', 'Invalid Light App export input.');
  }
  const record = await createRecord(
    context,
    live.appId,
    live.collection,
    live.schemaRevision,
    input.data,
    { id: live.id, definitionVersion: live.definitionVersion }
  );
  return { id: record.id };
}

/**
 * Updates one Light App schema within the initial evolution ceiling.
 *
 * @param context Command context.
 * @param appId App UUID.
 * @param expectedAppRevision Expected app revision.
 * @param expectedSchemaRevision Expected schema revision.
 * @param schema Next authored proposal, or the Core-admitted selected definition.
 * @param sourceSelection Explicit exact catalog source; direct edits clear source selection.
 * @param requestedDefinition Raw catalog selector bound independently of mutable selection pointers.
 * @returns Updated app.
 */
export async function updateLightAppSchema(
  context: KernelCommandContext,
  appId: string,
  expectedAppRevision: number,
  expectedSchemaRevision: number,
  schema: LightAppSchemaInput,
  sourceSelection?: LightAppDefinitionSource,
  requestedDefinition?: LightAppRequestedDefinition
): Promise<CreateLightAppResponse> {
  if (sourceSelection) LightAppDefinitionSourceSchema.parse(sourceSelection);
  return runNativeAppCommand(context, appId, {
    command: 'kernel.schema.update',
    responseKind: 'light_app',
    input: requestedDefinition
      ? { expectedAppRevision, expectedSchemaRevision, requestedDefinition }
      : { expectedAppRevision, expectedSchemaRevision, schema, sourceSelection },
    change: {
      kind: 'schema',
      expectedAppRevision,
      expectedSchemaRevision,
      schema,
      ...(sourceSelection ? { sourceSelection } : {}),
      ...(requestedDefinition ? { requestedDefinition } : {}),
    },
    replay: (db) => projectApp(db),
    responseId: (result) => result.appId,
  });
}

/**
 * Lists the consistent recovery copies retained by one app.
 *
 * @param dataRoot Data root.
 * @param workspaceId Owning Workspace.
 * @param appId App identity.
 * @returns Published snapshot metadata.
 */
export function listLightAppSnapshots(
  dataRoot: string,
  workspaceId: string,
  appId: string
): { snapshots: LightAppSnapshot[] } {
  return boundedKernelResponse({ snapshots: readLightAppSnapshots(dataRoot, workspaceId, appId) });
}

/**
 * Explicitly upgrades an app through the existing native app migration journal.
 *
 * Journal DDL commits before the ordinary command revision and receipt.
 * An interruption in that gap returns no success; retry inspects the actual journal and finishes the command without replaying completed DDL.
 *
 * @param context Authorized command context.
 * @param appId App identity.
 * @param expectedAppRevision Exact current app revision.
 * @returns Current-format app authority.
 */
export async function upgradeLightAppFormat(
  context: KernelCommandContext,
  appId: string,
  expectedAppRevision: number
): Promise<CreateLightAppResponse> {
  return runNativeAppCommand(context, appId, {
    command: 'kernel.format.upgrade',
    responseKind: 'light_app',
    input: { expectedAppRevision },
    change: { kind: 'format-complete', expectedAppRevision },
    replay: (db) => projectApp(db),
    responseId: (result) => result.appId,
  });
}

/**
 * Restores a selected complete SQLite copy, intentionally discarding later data.
 *
 * The candidate carries the existing app-local receipt and audit before atomic placement.
 * No application handle stays open across the replacement or an await.
 * The copy must carry the current admitted App format.
 *
 * @param context Authorized command context.
 * @param appId App identity.
 * @param expectedAppRevision Exact current app revision.
 * @param snapshotId Explicit recovery copy.
 * @returns Restored app.
 */
export async function rollbackLightAppSnapshot(
  context: KernelCommandContext,
  appId: string,
  expectedAppRevision: number,
  snapshotId: string
): Promise<CreateLightAppResponse> {
  return runOffMainRollbackCommand(context, appId, expectedAppRevision, snapshotId);
}

/**
 * Retires one Light App, disabling further writes.
 *
 * @param context Command context.
 * @param appId App UUID.
 * @param expectedAppRevision Expected app revision.
 * @returns Retired app.
 */
export async function retireLightApp(
  context: KernelCommandContext,
  appId: string,
  expectedAppRevision: number
): Promise<CreateLightAppResponse> {
  return runNativeAppCommand(context, appId, {
    command: 'kernel.apps.retire',
    responseKind: 'light_app',
    input: { expectedAppRevision },
    change: { kind: 'retire', expectedAppRevision },
    replay: (db) => projectApp(db),
    responseId: (result) => result.appId,
  });
}

/**
 * Lists records for one collection.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @param appId App UUID.
 * @param collectionSelector Collection id or name.
 * @param query List query.
 * @returns Paged records.
 */
export function listRecords(
  dataRoot: string,
  workspaceId: string,
  appId: string,
  collectionSelector: string,
  query: {
    schemaRevision: number;
    page?: number | undefined;
    perPage?: number | undefined;
    filter?: string | undefined;
    sort?: string | undefined;
    fields?: string | undefined;
  }
): ListLightAppRecordsResponse {
  const page = query.page ?? 1;
  const perPage = query.perPage ?? 30;
  assertPage(page, perPage);
  const appDb = openExistingAppDb(dataRoot, workspaceId, appId);
  try {
    const metadata = readMetadata(appDb);
    const schema = requireCurrentSchema(metadata, query.schemaRevision);
    const collection = resolveCollection(schema, collectionSelector);
    const fieldSet = parseFields(collection, query.fields);
    const compiled = compileRecordFilter(query.filter, (operand) => columnFor(collection, operand));
    const order = compileSort(collection, query.sort);
    const table = quoteIdent(collectionTableName(collection.id));
    const where = compiled ? `WHERE ${compiled.sql}` : '';
    const params = [...(compiled?.params ?? [])];
    return appDb.sqlite.transaction(() => {
      const totalRow = appDb.sqlite
        .prepare(`SELECT COUNT(*) AS total FROM ${table} ${where}`)
        .get(...params) as { total: number };
      const totalItems = totalRow.total;
      const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / perPage);
      const offset = (page - 1) * perPage;
      const rows = appDb.sqlite
        .prepare(`SELECT * FROM ${table} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
        .all(...params, perPage, offset) as Record<string, unknown>[];
      return boundedKernelResponse({
        page,
        perPage,
        totalItems,
        totalPages,
        schemaRevision: schema.schemaRevision,
        completeResult: page === 1 && totalItems <= perPage,
        items: rows.map((row) => projectRecord(collection, schema.schemaRevision, row, fieldSet)),
      });
    })();
  } catch (error) {
    throw mapSqliteError(error);
  } finally {
    if (appDb.sqlite.open) appDb.sqlite.close();
  }
}

/**
 * Reads one record.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @param appId App UUID.
 * @param collectionSelector Collection id or name.
 * @param recordId Record UUID.
 * @param schemaRevision Inspected schema revision.
 * @param fields Optional field projection.
 * @returns Current record.
 */
export function getRecord(
  dataRoot: string,
  workspaceId: string,
  appId: string,
  collectionSelector: string,
  recordId: string,
  schemaRevision: number,
  fields?: string
): LightAppRecord {
  const appDb = openExistingAppDb(dataRoot, workspaceId, appId);
  try {
    const metadata = readMetadata(appDb);
    const schema = requireCurrentSchema(metadata, schemaRevision);
    const collection = resolveCollection(schema, collectionSelector);
    return boundedKernelResponse(
      readProjectedRecord(appDb, collection, schema.schemaRevision, recordId, fields)
    );
  } finally {
    if (appDb.sqlite.open) appDb.sqlite.close();
  }
}

/**
 * Creates one record.
 *
 * @param context Command context.
 * @param appId App UUID.
 * @param collectionSelector Collection id or name.
 * @param schemaRevision Inspected schema revision.
 * @param data Field values.
 * @param action Exact export identity when dispatched by the Action operation.
 * @returns Created record.
 */
export async function createRecord(
  context: KernelCommandContext,
  appId: string,
  collectionSelector: string,
  schemaRevision: number,
  data: Record<string, unknown>,
  action?: Pick<LightAppAction, 'id' | 'definitionVersion'>
): Promise<LightAppRecord> {
  const recordId = allocateRecordId(appId, context.requestId, 0, 'create');
  const input = { collectionSelector, schemaRevision, data, ...(action && { action }) };
  return runNativeAppCommand(context, appId, {
    command: 'kernel.records.create',
    responseKind: 'light_app_record',
    input,
    change: { kind: 'record-create', ...input },
    replay: (db) => replayNamedRecord(db, recordId),
    responseId: (result) => result.id,
  });
}

/**
 * Updates one record with expected revisions.
 *
 * @param context Command context.
 * @param appId App UUID.
 * @param collectionSelector Collection id or name.
 * @param recordId Record UUID.
 * @param body Update body.
 * @returns Updated record.
 */
export async function updateRecord(
  context: KernelCommandContext,
  appId: string,
  collectionSelector: string,
  recordId: string,
  body: UpdateLightAppRecordRequest,
  lineage?: { presentationId: string; actionName: string; itemId: string; sourceFilter?: string }
): Promise<LightAppRecord> {
  return runNativeAppCommand(context, appId, {
    command: 'kernel.records.update',
    responseKind: 'light_app_record',
    input: { collectionSelector, recordId, ...body, ...(lineage ?? {}) },
    change: {
      kind: 'record-update',
      collectionSelector,
      recordId,
      body,
      ...(lineage ? { lineage } : {}),
    },
    replay: (db) => replayNamedRecord(db, recordId),
    responseId: (result) => result.id,
  });
}

/**
 * Applies a bounded atomic batch of creates and updates.
 *
 * @param context Command context.
 * @param appId App UUID.
 * @param body Batch body.
 * @returns Ordered current records.
 */
export async function batchRecords(
  context: KernelCommandContext,
  appId: string,
  body: LightAppBatchRequest
): Promise<LightAppBatchResponse> {
  return runNativeAppCommand(context, appId, {
    command: 'kernel.records.batch',
    responseKind: 'light_app_batch',
    input: body,
    change: { kind: 'record-batch', body },
    replay: (db) => replayBatch(db, context, body),
    responseId: () => appId,
  });
}

/**
 * Compiles a sort clause with id as the unique tiebreaker.
 *
 * @param collection Admitted collection.
 * @param sort Caller sort text.
 * @returns SQL ORDER BY.
 */
function compileSort(collection: LightAppAdmittedCollection, sort: string | undefined): string {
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
function assertPage(page: number, perPage: number): void {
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

/**
 * Lists catalog items for one Workspace.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @returns Sorted catalog items.
 */
function listCatalogItems(dataRoot: string, workspaceId: string): LightAppCatalogItem[] {
  return listAppDirectories(dataRoot, workspaceId)
    .map((entry) => inspectCatalogItem(dataRoot, workspaceId, entry.name))
    .sort((left, right) => compareCodeUnits(left.appId, right.appId));
}

/** Both catalog entries share the original bounded inventory probe. */
function listAppDirectories(dataRoot: string, workspaceId: string) {
  const root = lightAppsRoot(dataRoot, workspaceId);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
}

/** Keeps the original missing-App classification for synchronous and async reads. */
function assertLightAppPresent(dataRoot: string, workspaceId: string, appId: string): void {
  try {
    lstatSync(lightAppRoot(dataRoot, workspaceId, appId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new KernelCommandError('not_found', 'Light App was not found.', undefined, {
        cause: error,
      });
    // Other inspection failures retain the unavailable projection.
  }
}

/** Existing creation and receipt admission share one path-presence probe. */
function appPathExists(root: string): boolean {
  return existsSync(root);
}

/**
 * Projects one catalog item from app authority, including unavailable apps.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @param appId App id.
 * @returns Catalog item.
 */
function inspectCatalogItem(
  dataRoot: string,
  workspaceId: string,
  appId: string
): LightAppCatalogItem {
  try {
    const appDb = openExistingAppDb(dataRoot, workspaceId, appId);
    try {
      return catalogItemFromMetadata(readMetadata(appDb));
    } finally {
      if (appDb.sqlite.open) appDb.sqlite.close();
    }
  } catch {
    return unavailableCatalogItem(appId);
  }
}

/** Preserves the existing opaque catalog refusal without opening a canonical database. */
function unavailableCatalogItem(appId: string): LightAppCatalogItem {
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
 * Ensures the Light App inventory directory exists.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 */
function ensureLightAppsInventory(dataRoot: string, workspaceId: string): void {
  mkdirSync(lightAppsRoot(dataRoot, workspaceId), { recursive: true });
}

/**
 * Counts app directories including interrupted creations.
 *
 * @param dataRoot Data root.
 * @param workspaceId Workspace id.
 * @returns Directory count.
 */
function countAppDirectories(dataRoot: string, workspaceId: string): number {
  const root = lightAppsRoot(dataRoot, workspaceId);
  if (!existsSync(root)) {
    return 0;
  }
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
}

/** Executes only readonly projections with a short App connection. */
function readApp<T>(context: KernelCommandContext, appId: string, replay: (db: AppDb) => T): T {
  const db = openExistingAppDb(context.dataRoot, context.workspaceId, appId);
  try {
    return boundedKernelResponse(replay(db));
  } finally {
    db.sqlite.close();
  }
}

/** Receipt replay borrows the same acknowledged native owner before its synchronous App read. */
function runNativeAppCommand<T extends ControlAppResult>(
  context: KernelCommandContext,
  appId: string,
  spec: KernelCommandSpec<T>
): Promise<T> {
  const run = () => runPreparedNativeAppCommand(context, appId, spec);
  return appPathExists(lightAppDbPath(context.dataRoot, context.workspaceId, appId))
    ? withExistingAppRead(
        context.dataRoot,
        context.workspaceId,
        appId,
        run,
        context.recheckAdmission
      )
    : run();
}

/** Collapses duplicates before preparation; native business, Audit and original receipt share one ACK. */
function runPreparedNativeAppCommand<T extends ControlAppResult>(
  context: KernelCommandContext,
  appId: string,
  spec: KernelCommandSpec<T>
): Promise<T> {
  return runIdempotentCommand({
    store: context.store,
    inflightCommands: context.inflightCommands,
    command: spec.command,
    requestId: context.requestId,
    scope: { workspaceId: context.workspaceId, appId },
    input: { actor: context.actor, ...asObject(spec.input) },
    responseKind: spec.responseKind,
    responseId: spec.responseId,
    replay: () => readApp(context, appId, spec.replay),
    execute: async (receipt) => {
      await context.recheckAdmission?.();
      const client = getControlStoreWorkerClient();
      const root = lightAppRoot(context.dataRoot, context.workspaceId, appId);
      const fresh = spec.change.kind === 'create';
      if (fresh) {
        if (spec.change.kind === 'create' && !spec.change.sourceSelection)
          admitLightAppSchema(spec.change.schema, appId, 1);
        if (appPathExists(root))
          throw new KernelCommandError(
            'recovery_required',
            'Interrupted app creation cannot be replayed.'
          );
        ensureLightAppsInventory(context.dataRoot, context.workspaceId);
        if (countAppDirectories(context.dataRoot, context.workspaceId) >= APP_DIRECTORY_LIMIT)
          throw new KernelCommandError('limit_exceeded', 'Workspace Light App limit exceeded.', {
            limit: 'apps',
            maximum: APP_DIRECTORY_LIMIT,
          });
        createDirectoryExclusive(root, 0o777);
      } else {
        const checked = openExistingAppDb(context.dataRoot, context.workspaceId, appId);
        checked.sqlite.close();
      }
      const path = lightAppDbPath(context.dataRoot, context.workspaceId, appId);
      const database = `app:${path}`;
      const opening = {
        database,
        path,
        create: fresh,
        dataRoot: context.dataRoot,
        physicalScope: { kind: 'app', workspaceId: context.workspaceId, appId },
      } as const;
      await client.open(opening);
      await context.recheckAdmission?.();
      const input: Omit<ControlAppInput, 'change'> & { change: KernelCommandSpec<T>['change'] } = {
        workspaceId: context.workspaceId,
        appId,
        actor: context.actor,
        requestId: context.requestId,
        ...(context.execution ? { execution: context.execution } : {}),
        receipt: ControlAppInputSchema.shape.receipt.parse(receipt),
        change: spec.change,
      };
      const publish = async (owned: typeof input) => {
        if (owned.change.kind === 'format-complete') {
          await client.appKernel(
            database,
            ControlAppInputSchema.parse({
              ...owned,
              change: { ...owned.change, kind: 'format-journal' },
            })
          );
          await context.recheckAdmission?.();
        }
        return client.appKernel(database, ControlAppInputSchema.parse(owned));
      };
      const result = context.execution
        ? await client.runTurnPublication(opening, [context.execution.turnId], input, publish)
        : await publish(input);
      return boundedKernelResponse(result) as T;
    },
  });
}

/** Runs Light App rollback receipt replay, preparation, and promotion off Main without Main SQLite opens. */
async function runOffMainRollbackCommand(
  context: KernelCommandContext,
  appId: string,
  expectedAppRevision: number,
  snapshotId: string
): Promise<CreateLightAppResponse> {
  const command = 'kernel.snapshots.rollback' as const;
  const scope = { workspaceId: context.workspaceId, appId };
  const key = commandRequestKey(command, context.requestId, scope);
  const inputHash = commandInputHash({
    actor: context.actor,
    expectedAppRevision,
    snapshotId,
  });
  const createdAt = new Date().toISOString();
  const receipt = ControlAppInputSchema.shape.receipt.parse({
    key,
    command,
    requestId: context.requestId,
    scope,
    inputHash,
    responseKind: 'light_app',
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  });
  const path = lightAppDbPath(context.dataRoot, context.workspaceId, appId);
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
      throw new KernelCommandError('unavailable', 'App database must not be a symbolic link.');
    }
  } catch (error) {
    if (error instanceof KernelCommandError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new KernelCommandError('unavailable', 'App authority is missing.', undefined, {
        cause: error,
      });
    }
    throw new KernelCommandError('unavailable', 'App authority is unavailable.', undefined, {
      cause: error,
    });
  }
  await context.recheckAdmission?.();
  const client = getControlStoreWorkerClient();
  const database = `app:${path}`;
  const opening = {
    database,
    path,
    create: false,
    dataRoot: context.dataRoot,
    physicalScope: { kind: 'app', workspaceId: context.workspaceId, appId },
  } as const;
  await client.open(opening);
  await context.recheckAdmission?.();
  const baseInput = {
    workspaceId: context.workspaceId,
    appId,
    actor: context.actor,
    requestId: context.requestId,
    ...(context.execution ? { execution: context.execution } : {}),
    receipt,
  };
  const replayed = await client.appKernel(
    database,
    ControlAppInputSchema.parse({
      ...baseInput,
      change: { kind: 'rollback-replay', expectedAppRevision, snapshotId },
    })
  );
  if (replayed !== null && 'kind' in replayed && replayed.kind === 'rollback-replay-conflict') {
    throw new KernelCommandError('idempotency_key_conflict', 'Idempotency key conflict.');
  }
  if (replayed !== null && 'appId' in replayed) {
    return boundedKernelResponse(replayed);
  }
  let inflight = context.inflightCommands.get(context.store);
  if (!inflight) {
    inflight = new Map();
    context.inflightCommands.set(context.store, inflight);
  }
  const prior = inflight.get(key);
  if (prior) {
    if (prior.inputHash !== inputHash) {
      throw new KernelCommandError('idempotency_key_conflict', 'Idempotency key conflict.');
    }
    return (await prior.promise) as CreateLightAppResponse;
  }
  const input: RollbackCommandInput = {
    ...baseInput,
    change: { kind: 'rollback', expectedAppRevision, snapshotId },
  };
  const publish = (owned: RollbackCommandInput) => publishRollback(context, database, owned);
  const promise = (async (): Promise<CreateLightAppResponse> => {
    const result = context.execution
      ? await client.runTurnPublication(opening, [context.execution.turnId], input, publish)
      : await publish(input);
    if (result === null || !('appId' in result)) {
      throw new KernelCommandError('unavailable', 'App rollback result is invalid.');
    }
    return boundedKernelResponse(result);
  })();
  inflight.set(key, { inputHash, promise });
  try {
    return await promise;
  } finally {
    if (inflight.get(key)?.promise === promise) inflight.delete(key);
  }
}

/** True when an error is an exclusive-create EEXIST refusal that created nothing. */
function isEexistError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'EEXIST'
  );
}

/** True only when a promotion failure positively proves canonical App authority was not replaced. */
function isProvedRollbackNonCommit(error: unknown): boolean {
  if (error instanceof ControlStoreWorkerError) return error.commit === 'not-committed';
  if (error instanceof KernelCommandError) return true;
  return isEexistError(error);
}

/** Prepares an immutable complete candidate in the existing App worker; caller remains the single charge holder. */
async function publishRollback(
  context: KernelCommandContext,
  database: string,
  input: RollbackCommandInput
): Promise<ControlAppResult> {
  const client = getControlStoreWorkerClient();
  const { appId, change } = input;
  const selected = (
    await readLightAppSnapshotsAsync(context.dataRoot, context.workspaceId, appId)
  ).find((row) => row.snapshotId === change.snapshotId);
  if (!selected) throw new KernelCommandError('not_found', 'App snapshot was not found.');
  const root = lightAppRoot(context.dataRoot, context.workspaceId, appId);
  const parentIdentity = await readCanonicalPathIdentity(root);
  if (!parentIdentity) {
    throw new KernelCommandError('unavailable', 'App directory is unavailable.');
  }
  const sourcePath = join(root, 'snapshots', `${selected.snapshotId}.sqlite`);
  const source = await stat(sourcePath);
  const candidatePath = join(root, `restore-${randomUUID()}.sqlite`);
  const prepareInput = ControlAppInputSchema.parse({
    ...input,
    change: {
      kind: 'rollback-prepare',
      expectedAppRevision: change.expectedAppRevision,
      snapshotId: change.snapshotId,
      candidatePath,
      expectedBytes: source.size,
      expectedSha256: selected.digest,
      expectedDefinitionVersion: selected.definitionVersion,
    },
  });
  const capacity = client.reserveAppRollback(database, source.size + APP_ROLLBACK_SIDECAR_BYTES);
  let released = false;
  const releaseCapacityOnce = () => {
    if (released) return;
    released = true;
    capacity.release();
  };
  let preparedResult: ControlAppResult;
  try {
    preparedResult = await client.appKernel(database, prepareInput);
  } catch (error) {
    if (isEexistError(error)) {
      // Failed exclusive create owns nothing: never discard that name; release charge once.
      releaseCapacityOnce();
    } else if (
      error instanceof KernelCommandError &&
      error.message !== ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE
    ) {
      // App worker already proved no creation or proved owned candidate absence under the synced parent.
      releaseCapacityOnce();
    } else if (
      error instanceof ControlStoreWorkerError &&
      error.commit === 'not-committed' &&
      (await proveAbsentUnderSyncedParentAsync(root, parentIdentity, [candidatePath]))
    ) {
      releaseCapacityOnce();
    }
    throw error;
  }
  if (
    preparedResult !== null &&
    'kind' in preparedResult &&
    preparedResult.kind === 'rollback-replay-conflict'
  ) {
    // Original receipt already committed with different input; nothing was created.
    releaseCapacityOnce();
    throw new KernelCommandError('idempotency_key_conflict', 'Idempotency key conflict.');
  }
  if (preparedResult !== null && 'appId' in preparedResult) {
    // Original receipt already committed in the App worker; nothing was created.
    releaseCapacityOnce();
    return preparedResult;
  }
  if (
    preparedResult === null ||
    !('kind' in preparedResult) ||
    preparedResult.kind !== 'prepared-rollback'
  ) {
    throw new KernelCommandError('unavailable', 'App rollback preparation result is invalid.');
  }
  const prepared = preparedResult;
  let promotionStarted = false;
  try {
    capacity.recordWritten(prepared.bytesWritten);
    const parsedRequest = ControlAppInputSchema.parse({
      ...input,
      change: {
        ...input.change,
        schemaRevision: selected.schemaRevision,
        definitionVersion: selected.definitionVersion,
        snapshotDigest: selected.digest,
        candidate: prepared.candidate,
      },
    });
    await context.recheckAdmission?.();
    promotionStarted = true;
    const result = await client.appKernel(database, parsedRequest);
    releaseCapacityOnce();
    return result;
  } catch (error) {
    if (!promotionStarted || isProvedRollbackNonCommit(error)) {
      const discarded = await discardOwnedRollbackCandidateAsync({
        root,
        parentIdentity: prepared.parentIdentity,
        candidatePath,
        candidateIdentity: `${prepared.candidate.dev}:${prepared.candidate.ino}`,
        ownsSidecars: true,
      });
      if (discarded) releaseCapacityOnce();
    }
    throw error;
  }
}

/** P15: the native app-scoped mutation; no raw row readers or caller SQL. */
export const lightAppsPort = Object.freeze({ createRecord, currentLightAppActions });
