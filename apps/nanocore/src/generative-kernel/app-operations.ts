import { lstatSync, readdirSync } from 'node:fs';
import type { OperationInput } from '@openkit/app-api-schemas';
import {
  ActorRefSchema,
  AuditEventSchema,
  DelegatedBySchema,
  RequestIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  CreateLightAppResponseSchema,
  GetLightAppResponseSchema,
  LIGHT_APP_CAPABILITIES,
  LightAppBatchRequestSchema,
  LightAppBatchResponseSchema,
  type LightAppRecord,
  LightAppRecordSchema,
  LightAppSchemaInputSchema,
  UpdateLightAppRecordRequestSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import { encodePrincipalColumns } from '../storage/retained-format-codec.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { initializeApp, restoreSnapshot } from './app-database.js';
import { lightAppRoot, lightAppsRoot } from './app-db.js';
import {
  type AppMetadataRow,
  assertKernelMutationRequestSize,
  assertPage,
  assertWritable,
  boundedKernelResponse,
  catalogItemFromMetadata,
  METADATA_SQL,
  mapAppSqliteError,
  parseSchema,
  projectApp,
  projectRecord,
  type RawAppMetadataRow,
  readRecordRow,
  verifyMetadata,
} from './app-model.js';
import { selectedSchema, selection } from './definition.js';
import { KernelCommandError } from './errors.js';
import { updateSchema } from './migration.js';
import {
  admitChanges,
  changesFor,
  getRecord,
  listRecords,
  storeChanges,
  writeRecords,
} from './records.js';
import { admitLightAppSchema } from './schema.js';
import {
  readLightAppSnapshots,
  SnapshotProofSchema,
  StoredLightAppSnapshotV1Schema,
  snapshotRoot,
} from './snapshots.js';
import { allocateAppId, allocateRecordId } from './uuid.js';

/** The worker accepts only the subject and fields each operation uses. */
const workspace = { workspaceId: WorkspaceIdSchema };
const appKey = { ...workspace, appId: z.uuid() };
const collectionKey = { ...appKey, collection: z.string().min(1) };
const recordKey = { ...collectionKey, recordId: z.uuid() };
const revision = z.int().positive();
const page = { page: revision, perPage: revision.max(LIGHT_APP_CAPABILITIES.maxPerPage) };
const paging = z.strictObject(page).partial().shape;
const request = { requestId: RequestIdSchema };
const definitions = {
  'kernel.apps.create': {
    inputSchema: LightAppSchemaInputSchema.safeExtend({ ...workspace, ...request }),
  },
  'kernel.apps.list': { inputSchema: z.strictObject({ ...workspace, ...paging }) },
  'kernel.apps.get': {
    inputSchema: z.strictObject(appKey),
    outputSchema: GetLightAppResponseSchema,
  },
  'kernel.apps.retire': {
    inputSchema: z.strictObject({ ...appKey, ...request, expectedAppRevision: revision }),
    outputSchema: CreateLightAppResponseSchema,
  },
  'kernel.records.list': {
    inputSchema: z.strictObject({
      ...collectionKey,
      ...paging,
      schemaRevision: revision,
      filter: z.string().optional(),
      sort: z.string().optional(),
      fields: z.string().optional(),
    }),
    outputSchema: z.strictObject({
      ...page,
      schemaRevision: revision,
      totalItems: z.int().nonnegative(),
      totalPages: z.int().nonnegative(),
      completeResult: z.boolean(),
      items: z.array(LightAppRecordSchema),
    }),
  },
  'kernel.records.get': {
    inputSchema: z.strictObject({
      ...recordKey,
      schemaRevision: revision,
      fields: z.string().optional(),
    }),
    outputSchema: LightAppRecordSchema,
  },
  'kernel.records.create': {
    inputSchema: UpdateLightAppRecordRequestSchema.omit({ expectedRecordRevision: true }).extend({
      ...collectionKey,
      ...request,
    }),
    outputSchema: LightAppRecordSchema,
  },
  'kernel.records.update': {
    inputSchema: UpdateLightAppRecordRequestSchema.extend({ ...recordKey, ...request }),
    outputSchema: LightAppRecordSchema,
  },
  'kernel.records.batch': {
    inputSchema: LightAppBatchRequestSchema.extend({ ...appKey, ...request }),
    outputSchema: LightAppBatchResponseSchema,
  },
};
/** One exact App Action: which export of which version, and the values of its fields. */
const actionCall = {
  inputSchema: z.strictObject({
    ...appKey,
    ...request,
    actionId: z.string().min(1),
    version: z.string().min(1),
    schemaRevision: revision,
    data: z.record(z.string(), z.json()),
  }),
  outputSchema: z.strictObject({ id: z.uuid() }),
};
export type ActionCall = z.output<typeof actionCall.inputSchema>;

export const sender = z.strictObject({
  actor: ActorRefSchema,
  delegatedBy: DelegatedBySchema.optional(),
  authentication: AuditEventSchema.shape.authentication,
  threadId: AuditEventSchema.shape.threadId,
  turnId: AuditEventSchema.shape.turnId,
  agentId: AuditEventSchema.shape.agentId,
  launchId: AuditEventSchema.shape.launchId,
  packageSnapshotId: z.string().min(1).nullable(),
  goalId: z.string().min(1).nullable(),
});
export type Sender = z.output<typeof sender>;

/** Credentials can rotate. The actor and execution that requested the effect cannot change. */
export function executionIdentity({
  authentication: _authentication,
  delegatedBy: _delegatedBy,
  ...execution
}: Sender) {
  return execution;
}
interface WorkspaceInput {
  workspaceId: string;
}
export interface AppInput extends WorkspaceInput {
  appId: string;
}
interface CommandInput extends AppInput {
  requestId: string;
}
export interface Read<I> {
  input: I;
  caller: StorageCaller;
}
export interface Write<I> extends Read<I> {
  sender: Sender;
}

/** Free-form schema, field and driver errors never cross the worker boundary. */
function kernel<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    const mapped = mapAppSqliteError(error);
    if (mapped instanceof KernelCommandError)
      throw new StorageOperationRefusalError(
        mapped.code === 'access_denied' ? WORKSPACE_ACCESS_DENIED.code : mapped.code,
        { owner: 'Light Apps', check: 'kernel', stage: 'execute' },
        { cause: error }
      );
    if (mapped instanceof z.ZodError || mapped instanceof URIError)
      throw new StorageOperationRefusalError('validation_failed', undefined, { cause: error });
    throw error;
  }
}

export function parseRead<I>(schema: z.ZodType<I>, payload: unknown): Read<I> {
  const parsed = z.strictObject({ caller: z.unknown(), input: schema }).safeParse(payload);
  if (!parsed.success) throw new StorageOperationRefusalError('invalid_request');
  return { input: parsed.data.input, caller: parseStorageCaller(parsed.data.caller) };
}
export function parseWrite<I>(schema: z.ZodType<I>, payload: unknown): Write<I> {
  const parsed = z.strictObject({ caller: z.unknown(), sender, input: schema }).safeParse(payload);
  if (!parsed.success) throw new StorageOperationRefusalError('invalid_request');
  const caller = parseStorageCaller(parsed.data.caller);
  assertActorIsCaller(parsed.data.sender.actor, caller);
  kernel(() => assertKernelMutationRequestSize(parsed.data.input));
  return { caller, sender: parsed.data.sender, input: parsed.data.input };
}
export function workspaceSubject({ input }: Read<WorkspaceInput>) {
  return `workspace:${input.workspaceId}`;
}
export function authorize(ctx: StorageReadContext, { input, caller }: Read<WorkspaceInput>) {
  return authorizeWorkspaceCaller(ctx, input.workspaceId, caller);
}
function appSubject({ input }: Read<AppInput>) {
  return `app:${input.workspaceId}:${input.appId}`;
}
/** Maps each active app read transaction to its verified app root directory (or creation stage). */
const appRootByTx = new WeakMap<
  StorageReadTx,
  { readonly appRoot: string; readonly workspaceId: string; readonly appId: string }
>();

function metadata(tx: StorageReadTx): AppMetadataRow {
  const binding = appRootByTx.get(tx);
  if (!binding) throw new StorageOperationRefusalError('recovery_required');
  return kernel(() =>
    verifyMetadata(
      tx.all<RawAppMetadataRow>(METADATA_SQL),
      binding.appRoot,
      binding.workspaceId,
      binding.appId
    )
  );
}
function root(ctx: StorageReadContext | StorageWriteContext): string {
  if (!ctx.dataRoot) throw new StorageOperationRefusalError('unavailable');
  return ctx.dataRoot;
}

function authorizeApp(ctx: StorageReadContext, request: Read<AppInput>) {
  const decision = authorize(ctx, request);
  if (!decision.allowed) return decision;
  const { workspaceId, appId } = request.input;
  const appRoot = lightAppRoot(root(ctx), workspaceId, appId);
  appRootByTx.set(ctx.tx, { appRoot, workspaceId, appId });
  const grant = kernel(() =>
    verifyMetadata(ctx.tx.all<RawAppMetadataRow>(METADATA_SQL), appRoot, workspaceId, appId)
  );
  return { allowed: true as const, grant };
}
/** The event proves the command. It does not keep what the command asked for. */
function earlierCommand(tx: StorageReadTx, action: string, requestId: string) {
  return tx.get(
    'SELECT 1 FROM audit_events WHERE action=? AND request_id=? LIMIT 1',
    action,
    requestId
  )
    ? 'key-used'
    : 'never-happened';
}
function inventory(dataRoot: string, workspaceId: string) {
  const root = lightAppsRoot(dataRoot, workspaceId);
  const entry = lstatSync(root, { throwIfNoEntry: false });
  if (!entry) return [];
  if (!entry.isDirectory()) throw new StorageOperationRefusalError('recovery_required');
  const ids = readdirSync(root);
  if (ids.some((id) => !z.uuid().safeParse(id).success))
    throw new StorageOperationRefusalError('recovery_required');
  return ids.sort();
}

const list = definitions['kernel.apps.list'];
function creation<I extends { workspaceId: string; requestId: string }>(
  commandName: 'kernel.apps.create' | 'kernel.apps.instantiate',
  schema: z.ZodType<I>,
  resolve: (
    dataRoot: string,
    input: I,
    appId: string,
    workspaceTx?: StorageReadTx
  ) => Pick<Parameters<typeof initializeApp>[1], 'schema' | 'source'>
) {
  type Creation = Write<I>;
  function createdId({ input }: Creation) {
    return allocateAppId(input.workspaceId, input.requestId, commandName);
  }
  return {
    kind: 'write',
    op: commandName,
    families: ['app'],
    changesTables: true,
    createsApp: true,
    bindSubject: (request: Creation) =>
      appSubject({
        caller: request.caller,
        input: { workspaceId: request.input.workspaceId, appId: createdId(request) },
      }),
    validateInput: (payload: unknown) => parseWrite(schema, payload),
    authorize,
    validateOutput: (value: unknown) => CreateLightAppResponseSchema.parse(value),
    receipt: {
      mode: 'required',
      commandName: commandName,
      keyFromInput: (request: Creation) => {
        const { workspaceId, requestId, ...schema } = request.input;
        return {
          requestId,
          scope: { workspaceId },
          semanticInput: { schema, execution: executionIdentity(request.sender) },
          responseKind: 'light_app',
          responseId: createdId(request),
        };
      },
      authorizeReplay: (ctx: StorageReadContext, request: Creation) =>
        authorizeApp(ctx, {
          caller: request.caller,
          input: { workspaceId: request.input.workspaceId, appId: createdId(request) },
        }),
      checkPriorEffectOnMiss: (tx: StorageReadTx, request: Creation) =>
        earlierCommand(tx, commandName, request.input.requestId),
    },
    answer: {
      requested: (_ctx: StorageReadContext, request: Creation) => createdId(request),
      key: (result: z.output<typeof CreateLightAppResponseSchema>) => result.appId,
      project: (tx: StorageReadTx, request: Creation) => {
        const app = metadata(tx);
        if (
          app.appId !== createdId(request) ||
          app.workspaceId !== request.input.workspaceId ||
          !tx.get(
            'SELECT 1 FROM audit_events WHERE workspace_id=? AND action=? AND request_id=? AND resource=?',
            app.workspaceId,
            commandName,
            request.input.requestId,
            `light-app:${app.appId}`
          )
        )
          throw new StorageOperationRefusalError('recovery_required');
        return kernel(() => boundedKernelResponse(projectApp(app)));
      },
    },
    handler: (ctx: StorageWriteContext, request: Creation) => {
      const { workspaceId, requestId } = request.input;
      const appId = createdId(request);
      if (inventory(root(ctx), workspaceId).length >= LIGHT_APP_CAPABILITIES.maxAppDirectories)
        throw new StorageOperationRefusalError('limit_exceeded');
      if (!ctx.appStage) throw new StorageOperationRefusalError('recovery_required');
      appRootByTx.set(ctx.readTx, { appRoot: ctx.appStage, workspaceId, appId });
      kernel(() =>
        initializeApp(ctx, {
          appId,
          workspaceId,
          requestId,
          actor: request.sender.actor,
          ...resolve(root(ctx), request.input, appId, ctx.workspaceTx),
        })
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...request.sender,
          workspaceId,
          requestId,
          category: 'command',
          action: commandName,
          resource: `light-app:${appId}`,
          resourceRevision: 1,
          outcome: 'succeeded',
          summary: 'Created a Light App.',
          now: new Date(ctx.now),
        })
      );
    },
  } as const;
}

/** Creation and replay use the deterministic app target, never a second Workspace receipt. */
export const appInventoryOperations = defineOwnerStorageOperations('Light Apps', {
  create: creation(
    'kernel.apps.create',
    definitions['kernel.apps.create'].inputSchema,
    (_root, { workspaceId: _workspaceId, requestId: _requestId, ...schema }, appId) => ({
      schema: admitLightAppSchema(schema, appId, 1),
      source: null,
    })
  ),
  instantiate: creation(
    'kernel.apps.instantiate',
    z.strictObject({ ...workspace, ...request, ...selection }),
    (root, input, appId, workspaceTx) =>
      selectedSchema(root, input, appId, 1, undefined, workspaceTx)
  ),
  list: {
    kind: 'read',
    op: 'kernel.apps.list',
    families: ['workspace'],
    bindSubject: workspaceSubject,
    authorize,
    validateInput: (payload: unknown) => parseRead(list.inputSchema, payload),
    validateOutput: (value: unknown) =>
      z.object({ ids: z.array(z.uuid()), totalItems: z.number().int().nonnegative() }).parse(value),
    handler: (ctx: StorageReadContext, { input }: Read<OperationInput<'kernel.apps.list'>>) => {
      const { page = 1, perPage = 30, workspaceId } = input;
      kernel(() => assertPage(page, perPage));
      const ids = inventory(root(ctx), workspaceId);
      return { ids: ids.slice((page - 1) * perPage, page * perPage), totalItems: ids.length };
    },
  },
  present: {
    kind: 'read',
    op: 'kernel.apps.present',
    families: ['workspace'],
    bindSubject: workspaceSubject,
    authorize,
    validateInput: (payload: unknown) =>
      parseRead(definitions['kernel.apps.get'].inputSchema, payload),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx: StorageReadContext, { input }: Read<AppInput>) =>
      Boolean(
        lstatSync(lightAppRoot(root(ctx), input.workspaceId, input.appId), {
          throwIfNoEntry: false,
        })
      ),
  },
});

function appRead<I extends AppInput, O>(
  op: string,
  definition: { inputSchema: z.ZodType<I>; outputSchema: z.ZodType<O> },
  read: (tx: StorageReadTx, metadata: AppMetadataRow, input: I) => O
) {
  return {
    kind: 'read' as const,
    op,
    families: ['app'] as const,
    bindSubject: appSubject,
    authorize: authorizeApp,
    validateInput: (payload: unknown) => parseRead(definition.inputSchema, payload),
    validateOutput: (value: unknown) => definition.outputSchema.parse(value),
    handler: (ctx: StorageReadContext, { input }: Read<I>, app: AppMetadataRow) =>
      kernel(() => boundedKernelResponse(read(ctx.tx, app, input))),
  };
}

export function appWrite<I extends CommandInput, O>(
  commandName: string,
  definition: { inputSchema: z.ZodType<I>; outputSchema: z.ZodType<O> },
  spec: {
    responseKind: string;
    semanticInput?: (input: I) => unknown;
    changesTables?: true;
    checkBinding?: (ctx: StorageReadContext, input: I, caller: StorageCaller) => void;
    id: (input: I) => string;
    key: (output: O) => string;
    apply: (
      ctx: StorageWriteContext,
      metadata: AppMetadataRow,
      input: I,
      sender: Sender,
      caller: StorageCaller
    ) => number;
    project: (tx: StorageReadTx, metadata: AppMetadataRow, input: I) => O;
  }
) {
  function admitted(ctx: StorageReadContext, request: Write<I>) {
    const decision = authorizeApp(ctx, request);
    if (decision.allowed) spec.checkBinding?.(ctx, request.input, request.caller);
    return decision;
  }
  return {
    kind: 'write' as const,
    op: commandName,
    ...(spec.changesTables ? { changesTables: true as const } : {}),
    families: ['app'] as const,
    bindSubject: appSubject,
    authorize: admitted,
    validateInput: (payload: unknown) => parseWrite(definition.inputSchema, payload),
    validateOutput: (value: unknown) => definition.outputSchema.parse(value),
    receipt: {
      mode: 'required' as const,
      commandName,
      keyFromInput: ({ input, sender }: Write<I>) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, appId: input.appId },
        semanticInput: {
          input: spec.semanticInput?.(input) ?? input,
          execution: executionIdentity(sender),
        },
        responseKind: spec.responseKind,
        responseId: spec.id(input),
      }),
      authorizeReplay: admitted,
      checkPriorEffectOnMiss: (tx: StorageReadTx, { input }: Write<I>) =>
        earlierCommand(tx, commandName, input.requestId),
    },
    answer: {
      requested: (_ctx: StorageReadContext, { input }: Write<I>) => spec.id(input),
      key: spec.key,
      project: (tx: StorageReadTx, { input }: Write<I>) =>
        kernel(() => boundedKernelResponse(spec.project(tx, metadata(tx), input))),
    },
    handler: (
      ctx: StorageWriteContext,
      { input, sender, caller }: Write<I>,
      app: AppMetadataRow
    ) => {
      const revision = kernel(() => spec.apply(ctx, app, input, sender, caller));
      const id = spec.id(input);
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          ...sender,
          workspaceId: input.workspaceId,
          requestId: input.requestId,
          category: 'command',
          action: commandName,
          resource:
            id === input.appId ? `light-app:${id}` : `light-app:${input.appId}:record:${id}`,
          resourceRevision: revision,
          outcome: 'succeeded',
          summary: 'Changed a Light App.',
          now: new Date(ctx.now),
        })
      );
    },
  };
}

function projectRecords(
  tx: StorageReadTx,
  app: AppMetadataRow,
  input: Parameters<typeof changesFor>[1]
): LightAppRecord[] {
  return changesFor(parseSchema(app), input).map(({ collection, id }) =>
    projectRecord(collection, app.schemaRevision, readRecordRow(tx, collection, id))
  );
}

const actionRecordId = ({ appId, requestId }: ActionCall) =>
  allocateRecordId(appId, requestId, 0, 'action');

/** The record that an Action creates. The caller may set only the fields that the App exports. */
function actionChange(app: AppMetadataRow, input: ActionCall) {
  const absent = () => new KernelCommandError('not_found', 'Action not found.');
  if (app.schemaRevision !== input.schemaRevision || app.schemaDigest !== input.version)
    throw absent();
  const schema = parseSchema(app);
  const exported = schema.exports?.find(({ id }) => id === input.actionId);
  const collection = schema.collections.find(({ id }) => id === exported?.collection);
  if (!exported || !collection) throw absent();
  const settable = new Set(
    collection.fields
      .filter(({ id }) => exported.fields.some(({ field }) => field === id))
      .map(({ name }) => name)
  );
  if (Object.keys(input.data).some((name) => !settable.has(name)))
    throw new KernelCommandError('validation_failed', 'Unknown field.');
  const change = {
    collection,
    id: actionRecordId(input),
    expectedRevision: null,
    data: input.data,
  };
  return { schema, change };
}

export const kernelOperations = defineOwnerStorageOperations('Light Apps', {
  get: appRead('kernel.apps.get', definitions['kernel.apps.get'], (_tx, app) => projectApp(app)),
  listRecords: appRead('kernel.records.list', definitions['kernel.records.list'], listRecords),
  getRecord: appRead('kernel.records.get', definitions['kernel.records.get'], getRecord),
  createRecord: appWrite('kernel.records.create', definitions['kernel.records.create'], {
    responseKind: 'light_app_record',
    id: (input) => allocateRecordId(input.appId, input.requestId, 0, 'create'),
    key: (record) => record.id,
    apply: (ctx, app, input, sender) => {
      writeRecords(ctx, app, input, sender.actor);
      return 1;
    },
    project: (tx, app, input) => projectRecords(tx, app, input)[0]!,
  }),
  updateRecord: appWrite('kernel.records.update', definitions['kernel.records.update'], {
    responseKind: 'light_app_record',
    id: (input) => input.recordId,
    key: (record) => record.id,
    apply: (ctx, app, input, sender) => {
      writeRecords(ctx, app, input, sender.actor);
      return input.expectedRecordRevision + 1;
    },
    project: (tx, app, input) => projectRecords(tx, app, input)[0]!,
  }),
  batch: appWrite('kernel.records.batch', definitions['kernel.records.batch'], {
    responseKind: 'light_app_batch',
    id: (input) => input.appId,
    key: (result) => result.app.appId,
    apply: (ctx, app, input, sender) => {
      writeRecords(ctx, app, input, sender.actor);
      return app.appRevision;
    },
    project: (tx, app, input) => ({
      app: catalogItemFromMetadata(app),
      items: projectRecords(tx, app, input),
    }),
  }),
  /** Checks what an Action needs before a person is asked to approve it. */
  checkAction: appRead(
    'action.check',
    { inputSchema: actionCall.inputSchema, outputSchema: z.literal(true) },
    (tx, app, input) => {
      const { schema, change } = actionChange(app, input);
      admitChanges(tx, app, schema, [change]);
      return true as const;
    }
  ),
  callAction: appWrite('action.call', actionCall, {
    responseKind: 'light_app_record',
    id: actionRecordId,
    key: ({ id }) => id,
    apply: (ctx, app, input, { actor }) => {
      const { schema, change } = actionChange(app, input);
      storeChanges(ctx, app, schema, [change], { ...input, actor });
      return 1;
    },
    project: (_tx, _app, input) => ({ id: actionRecordId(input) }),
  }),
  snapshots: {
    kind: 'read',
    op: 'kernel.snapshots.list',
    families: ['app'],
    bindSubject: appSubject,
    authorize: authorizeApp,
    validateInput: (payload: unknown) =>
      parseRead(definitions['kernel.apps.get'].inputSchema, payload),
    validateOutput: (value: unknown) =>
      z.object({ snapshots: z.array(StoredLightAppSnapshotV1Schema) }).parse(value),
    handler: (ctx: StorageReadContext, { input }: Read<AppInput>) =>
      kernel(() =>
        boundedKernelResponse({
          snapshots: readLightAppSnapshots(snapshotRoot(root(ctx), input.workspaceId, input.appId)),
        })
      ),
  },
  rollback: appWrite(
    'kernel.snapshots.rollback',
    {
      inputSchema: z.strictObject({
        ...appKey,
        ...request,
        expectedAppRevision: revision,
        snapshotId: z.uuid(),
        proof: SnapshotProofSchema.nullable(),
        preserveExports: z.boolean().optional(),
      }),
      outputSchema: CreateLightAppResponseSchema,
    },
    {
      changesTables: true,
      responseKind: 'light_app',
      id: (input) => input.appId,
      key: (result) => result.appId,
      semanticInput: ({ proof: _proof, preserveExports: _preserveExports, ...input }) => input,
      apply: restoreSnapshot,
      project: (_tx, app) => projectApp(app),
    }
  ),
  activate: appWrite(
    'kernel.schema.activate',
    {
      inputSchema: z.strictObject({
        ...appKey,
        ...request,
        ...selection,
        expectedAppRevision: revision,
        expectedSchemaRevision: revision,
        proof: SnapshotProofSchema.nullable(),
        preserveExports: z.boolean().optional(),
      }),
      outputSchema: CreateLightAppResponseSchema,
    },
    {
      changesTables: true,
      responseKind: 'light_app',
      id: (input) => input.appId,
      key: (result) => result.appId,
      semanticInput: ({ proof: _proof, preserveExports: _preserveExports, ...input }) => input,
      apply: updateSchema,
      project: (_tx, app) => projectApp(app),
    }
  ),
  updateSchema: appWrite(
    'kernel.schema.update',
    {
      inputSchema: z.strictObject({
        ...appKey,
        ...request,
        expectedAppRevision: revision,
        expectedSchemaRevision: revision,
        schema: LightAppSchemaInputSchema,
        proof: SnapshotProofSchema.nullable(),
        preserveExports: z.boolean().optional(),
      }),
      outputSchema: CreateLightAppResponseSchema,
    },
    {
      changesTables: true,
      responseKind: 'light_app',
      id: (input) => input.appId,
      key: (result) => result.appId,
      semanticInput: ({ proof: _proof, preserveExports: _preserveExports, ...input }) => input,
      apply: updateSchema,
      project: (_tx, app) => projectApp(app),
    }
  ),
  retire: appWrite(
    'kernel.apps.retire',
    {
      inputSchema: z.strictObject({
        ...appKey,
        ...request,
        expectedAppRevision: revision,
        preserveExports: z.boolean().optional(),
      }),
      outputSchema: definitions['kernel.apps.retire'].outputSchema,
    },
    {
      responseKind: 'light_app',
      id: (input) => input.appId,
      key: (result) => result.appId,
      semanticInput: ({ preserveExports: _preserveExports, ...input }) => input,
      apply: ({ tx, now }, app, input, sender) => {
        assertWritable(app);
        if (input.expectedAppRevision !== app.appRevision)
          throw new StorageOperationRefusalError('conflict');
        if (input.preserveExports && (parseSchema(app).exports?.length ?? 0) > 0) {
          throw new StorageOperationRefusalError('action_export_protected', {
            owner: 'Light Apps',
            check: 'preserve-exports',
            stage: 'execute',
          });
        }
        const actorCols = encodePrincipalColumns(sender.actor);
        if (
          tx.run(
            `UPDATE app_metadata SET lifecycle='retired',app_revision=app_revision+1,updated_at=?,last_mutator_kind=?,last_mutator_id=?,last_mutator_responsible_user_id=?,last_request_id=? WHERE app_id=? AND app_revision=? AND lifecycle='active'`,
            now,
            actorCols.kind,
            actorCols.id,
            actorCols.responsibleUserId,
            input.requestId,
            input.appId,
            input.expectedAppRevision
          ).changes !== 1
        )
          throw new StorageOperationRefusalError('conflict');
        return app.appRevision + 1;
      },
      project: (_tx, app) => projectApp(app),
    }
  ),
});
