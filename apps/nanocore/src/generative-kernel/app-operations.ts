import { lstatSync, readdirSync } from 'node:fs';
import {
  KERNEL_OPERATION_DEFINITIONS,
  KERNEL_REMAINING_OPERATION_DEFINITIONS,
  type OperationInput,
} from '@openkit/app-api-schemas';
import { ActorRefSchema, AuditEventSchema } from '@openkit/protocol';
import { LIGHT_APP_CAPABILITIES, type LightAppRecord } from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { publishNewApp } from '../storage/app-database.js';
import { lightAppRoot, lightAppsRoot } from '../storage/app-db.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import {
  assertActorIsCaller,
  authorizeWorkspaceCaller,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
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
  readRecordRow,
  verifyMetadata,
} from './app-model.js';
import { KernelCommandError } from './errors.js';
import { changesFor, getRecord, listRecords, writeRecords } from './records.js';
import { allocateAppId, allocateRecordId } from './uuid.js';

const definitions = { ...KERNEL_OPERATION_DEFINITIONS, ...KERNEL_REMAINING_OPERATION_DEFINITIONS };
const sender = z.strictObject({
  actor: ActorRefSchema,
  authentication: AuditEventSchema.shape.authentication,
  threadId: AuditEventSchema.shape.threadId,
  turnId: AuditEventSchema.shape.turnId,
  agentId: AuditEventSchema.shape.agentId,
  launchId: AuditEventSchema.shape.launchId,
});
export type Sender = z.output<typeof sender>;
interface WorkspaceInput {
  workspaceId: string;
}
interface AppInput extends WorkspaceInput {
  appId: string;
}
interface CommandInput extends AppInput {
  requestId: string;
}
interface Read<I> {
  input: I;
  caller: StorageCaller;
}
interface Write<I> extends Read<I> {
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
        mapped.code === 'access_denied' ? 'workspace_access_denied' : mapped.code,
        { owner: 'Light Apps', check: 'kernel', stage: 'execute' }
      );
    if (mapped instanceof z.ZodError || mapped instanceof URIError)
      throw new StorageOperationRefusalError('validation_failed');
    throw mapped;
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
function metadata(tx: StorageReadTx) {
  const row = tx.get<AppMetadataRow>(METADATA_SQL);
  if (!row) throw new StorageOperationRefusalError('recovery_required');
  return row;
}
function authorizeApp(ctx: StorageReadContext, request: Read<AppInput>) {
  const decision = authorize(ctx, request);
  if (!decision.allowed) return decision;
  const { workspaceId, appId } = request.input;
  const grant = kernel(() =>
    verifyMetadata(ctx.tx.all<AppMetadataRow>(METADATA_SQL), ctx.dataRoot, workspaceId, appId)
  );
  return { allowed: true as const, grant };
}
function priorEffect(tx: StorageReadTx, action: string, requestId: string) {
  if (
    tx.get('SELECT 1 FROM audit_events WHERE action=? AND request_id=? LIMIT 1', action, requestId)
  )
    throw new StorageOperationRefusalError('recovery_required');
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

type Creation = Write<OperationInput<'kernel.apps.create'>>;
function createdId({ input }: Creation) {
  return allocateAppId(input.workspaceId, input.requestId);
}
const create = definitions['kernel.apps.create'];
const list = definitions['kernel.apps.list'];

/** The Workspace receipt certifies publication. The app holds its own creation event and data. */
export const appInventoryOperations = defineOwnerStorageOperations('Light Apps', {
  create: {
    kind: 'write',
    op: 'kernel.apps.create',
    families: ['workspace'],
    bindSubject: workspaceSubject,
    validateInput: (payload: unknown) => parseWrite(create.inputSchema, payload),
    authorize,
    validateOutput: (value: unknown) => z.uuid().parse(value),
    receipt: {
      mode: 'required',
      commandName: 'kernel.apps.create',
      keyFromInput: (request: Creation) => {
        const { workspaceId, requestId, ...schema } = request.input;
        return {
          requestId,
          scope: { workspaceId },
          semanticInput: { schema, actor: request.sender.actor },
          responseKind: 'light_app',
          responseId: createdId(request),
        };
      },
      authorizeReplay: authorize,
      checkPriorEffectOnMiss: (tx: StorageReadTx, request: Creation) =>
        priorEffect(tx, 'kernel.apps.create', request.input.requestId),
    },
    answer: {
      requested: (_ctx: StorageReadContext, request: Creation) => createdId(request),
      key: (id: string) => id,
      project: (tx: StorageReadTx, request: Creation) => {
        const row = tx.get<{ resource: string }>(
          `SELECT resource FROM audit_events WHERE workspace_id=? AND action='kernel.apps.create' AND request_id=?`,
          request.input.workspaceId,
          request.input.requestId
        );
        if (row?.resource !== `light-app:${createdId(request)}`)
          throw new StorageOperationRefusalError('recovery_required');
        return row.resource.slice('light-app:'.length);
      },
    },
    handler: (ctx: StorageWriteContext, request: Creation) => {
      const { workspaceId, requestId, ...schema } = request.input;
      const appId = createdId(request);
      const ids = inventory(ctx.dataRoot, workspaceId);
      if (!ids.includes(appId) && ids.length >= LIGHT_APP_CAPABILITIES.maxAppDirectories)
        throw new StorageOperationRefusalError('limit_exceeded');
      const event = prepareAuditEvent({
        ...request.sender,
        workspaceId,
        requestId,
        category: 'command',
        action: 'kernel.apps.create',
        resource: `light-app:${appId}`,
        resourceRevision: 1,
        outcome: 'succeeded',
        summary: 'Published a Light App.',
        now: new Date(ctx.now),
      });
      kernel(() =>
        publishNewApp(
          {
            dataRoot: ctx.dataRoot,
            workspaceId,
            appId,
            requestId,
            actor: request.sender.actor,
            schema,
          },
          ctx.now,
          request.sender
        )
      );
      appendAuditEvent(ctx.tx, event);
    },
  },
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
      const ids = inventory(ctx.dataRoot, workspaceId);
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
        lstatSync(lightAppRoot(ctx.dataRoot, input.workspaceId, input.appId), {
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

function appWrite<I extends CommandInput, O>(
  commandName: string,
  definition: { inputSchema: z.ZodType<I>; outputSchema: z.ZodType<O> },
  spec: {
    responseKind: string;
    id: (input: I) => string;
    key: (output: O) => string;
    apply: (ctx: StorageWriteContext, metadata: AppMetadataRow, input: I, sender: Sender) => number;
    project: (tx: StorageReadTx, metadata: AppMetadataRow, input: I) => O;
  }
) {
  return {
    kind: 'write' as const,
    op: commandName,
    families: ['app'] as const,
    bindSubject: appSubject,
    authorize: authorizeApp,
    validateInput: (payload: unknown) => parseWrite(definition.inputSchema, payload),
    validateOutput: (value: unknown) => definition.outputSchema.parse(value),
    receipt: {
      mode: 'required' as const,
      commandName,
      keyFromInput: ({ input, sender }: Write<I>) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId, appId: input.appId },
        semanticInput: { input, actor: sender.actor },
        responseKind: spec.responseKind,
        responseId: spec.id(input),
      }),
      authorizeReplay: authorizeApp,
      checkPriorEffectOnMiss: (tx: StorageReadTx, { input }: Write<I>) =>
        priorEffect(tx, commandName, input.requestId),
    },
    answer: {
      requested: (_ctx: StorageReadContext, { input }: Write<I>) => spec.id(input),
      key: spec.key,
      project: (tx: StorageReadTx, { input }: Write<I>) =>
        kernel(() => boundedKernelResponse(spec.project(tx, metadata(tx), input))),
    },
    handler: (ctx: StorageWriteContext, { input, sender }: Write<I>, app: AppMetadataRow) => {
      const revision = kernel(() => spec.apply(ctx, app, input, sender));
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

export const kernelOperations = defineOwnerStorageOperations('Light Apps', {
  get: appRead('kernel.apps.get', definitions['kernel.apps.get'], (_tx, app) => {
    const result = projectApp(app);
    const references = result.schema?.references;
    if (references?.length)
      result.meaning = references.map((reference) => ({ reference, status: 'unavailable' }));
    return result;
  }),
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
  retire: appWrite('kernel.apps.retire', definitions['kernel.apps.retire'], {
    responseKind: 'light_app',
    id: (input) => input.appId,
    key: (result) => result.appId,
    apply: ({ tx, now }, app, input, sender) => {
      assertWritable(app);
      if (
        tx.run(
          `UPDATE app_metadata SET lifecycle='retired',app_revision=app_revision+1,updated_at=?,last_mutator_json=?,last_request_id=? WHERE app_id=? AND app_revision=? AND lifecycle='active'`,
          now,
          JSON.stringify(sender.actor),
          input.requestId,
          input.appId,
          input.expectedAppRevision
        ).changes !== 1
      )
        throw new StorageOperationRefusalError('conflict');
      return app.appRevision + 1;
    },
    project: (_tx, app) => projectApp(app),
  }),
});
