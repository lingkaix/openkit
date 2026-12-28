import type {
  KERNEL_OPERATION_DEFINITIONS,
  KERNEL_REMAINING_OPERATION_DEFINITIONS,
  OperationInput,
} from '@openkit/app-api-schemas';
import {
  type GetLightAppResponse,
  LIGHT_APP_CAPABILITIES,
  type LightAppCatalogItem,
  type LightAppMeaningResolution,
} from '@openkit/protocol/retained';
import {
  type AdmittedOperationContext,
  callingWork,
  type FamilyImplementations,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { lightAppTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  boundedKernelResponse,
  parseBatchEntries,
  resolveCollection,
  unavailableCatalogItem,
} from './app-model.js';
import {
  type ActionCall,
  appInventoryOperations,
  kernelOperations,
  type Sender,
} from './app-operations.js';

import { KernelCommandError } from './errors.js';
import { resolveLightAppMeaning } from './meaning.js';
import { admitLightAppSchema, findChangedExports } from './schema.js';
import { withSnapshot } from './schema-update.js';
import type { SnapshotProof } from './snapshots.js';
import { allocateAppId } from './uuid.js';

const apps = appInventoryOperations.ops;
const operations = kernelOperations.ops;

/** Classify local validation just as the registered worker does, without disclosing submitted values. */
export function validateKernelInput<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof KernelCommandError)) throw error;
    throw new OperationError(
      error.code,
      error.code === 'limit_exceeded'
        ? 'Light App limit exceeded.'
        : 'Invalid Light App or presentation input.',
      error.status,
      { cause: error }
    );
  }
}

export function appSender(context: AdmittedOperationContext): Sender {
  const source = callingWork(context);
  return {
    actor: context.actorRef,
    ...(context.delegatedBy === undefined ? {} : { delegatedBy: context.delegatedBy }),
    authentication: context.authentication,
    threadId: source?.threadId ?? null,
    turnId: source?.turnId ?? null,
    agentId: context.actorRef.kind === 'agent' ? context.actorRef.id : null,
    packageSnapshotId: context.kind === 'worker' ? context.lineage.packageSnapshotId : null,
    goalId: context.kind === 'coordinator' ? context.goalId : null,
    launchId: context.kind === 'worker' ? context.lineage.launchId : null,
  };
}

export interface Access {
  dataRoot: string;
  workspaceId: string;
  caller: StorageCaller;
  recheckAdmission?: (() => Promise<void>) | undefined;
  signal?: AbortSignal | undefined;
}

async function target(access: Access, mode: 'read' | 'write') {
  const { dataRoot, workspaceId, signal } = access;
  const workspace = await workspaceTarget(dataRoot, workspaceId, { access: mode, signal });
  await access.recheckAdmission?.();
  return workspace;
}

async function existingTarget(access: Access, appId: string, mode: 'read' | 'write') {
  const { dataRoot, workspaceId, caller, signal } = access;
  const workspace = await target(access, mode);
  if (
    !(await getCoreStorageClient(dataRoot).read(
      workspace,
      apps.present,
      { caller, input: { workspaceId, appId } },
      { signal }
    ))
  )
    throw new OperationError('not_found', 'Light App not found.', 404);
  return lightAppTarget(dataRoot, workspace, appId);
}

const UNAVAILABLE_APP_DB_CODES = new Set(['not-open', 'integrity', 'owner-unsupported']);

function isUnavailableAppDatabaseError(error: unknown): boolean {
  return (
    error instanceof ControlStoreWorkerError &&
    error.commit === 'not-committed' &&
    UNAVAILABLE_APP_DB_CODES.has(error.code)
  );
}

/**
 * Maps known unavailable App database failures (`not-open`, `integrity`, `owner-unsupported` when
 * `commit === 'not-committed'`) to the existing `unavailable` 503 contract (`errors.ts:76`), keeping
 * ambiguous commits (`commit === 'unknown'`), cancellation, authorization, and `inspect` distinct.
 */
async function withUnavailableAppDatabase<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isUnavailableAppDatabaseError(error)) {
      throw new OperationError('unavailable', 'Light App storage is unavailable.', 503, {
        cause: error,
      });
    }
    throw error;
  }
}

/** Only an identified, damaged app has an unavailable catalog entry. Losing a read is not an empty catalog. */
async function inspect(access: Access, appId: string): Promise<GetLightAppResponse> {
  const { dataRoot, workspaceId, caller, signal } = access;
  const db = await existingTarget(access, appId, 'read');
  try {
    return await getCoreStorageClient(dataRoot).read(
      db,
      operations.get,
      { caller, input: { workspaceId, appId } },
      { signal }
    );
  } catch (error) {
    if (
      (error instanceof OperationError && error.code === 'unavailable') ||
      isUnavailableAppDatabaseError(error)
    ) {
      await access.recheckAdmission?.();
      return {
        ...unavailableCatalogItem(appId),
        schema: null,
        capabilities: LIGHT_APP_CAPABILITIES,
      };
    }
    throw error;
  }
}

async function pageOfApps(access: Access, input: OperationInput<'kernel.apps.list'>) {
  const { dataRoot, caller, signal } = access;
  return getCoreStorageClient(dataRoot).read(
    await target(access, 'read'),
    apps.list,
    { caller, input },
    { signal }
  );
}

/** The Apps of one Workspace, for the caller of an admitted call. */
export const lightAppAccess = (
  dataRoot: string,
  workspaceId: string,
  { caller, signal, recheckAdmission }: AdmittedOperationContext
): Access => ({ dataRoot, workspaceId, caller, signal, recheckAdmission });

/** Tells whether people prohibited the Actions of a Workspace to a caller, or ask to approve them. */
export type RestrictsActions = (
  context: AdmittedOperationContext,
  workspaceId: string
) => boolean | Promise<boolean>;

export function createKernelOperations(dataRoot: string, restrictsActions: RestrictsActions) {
  const client = () => getCoreStorageClient(dataRoot);
  const scope = (workspaceId: string, context: AdmittedOperationContext) =>
    lightAppAccess(dataRoot, workspaceId, context);
  /** A plain create is no way around a condition on the Action that creates the same record. */
  const requireNoActionRoute = async (
    input: OperationInput<'kernel.records.create'> | OperationInput<'kernel.records.batch'>,
    context: AdmittedOperationContext
  ): Promise<void> => {
    const { workspaceId, appId, schemaRevision } = input;
    if (!(await restrictsActions(context, workspaceId))) return;
    const { schema } = await inspect(scope(workspaceId, context), appId);
    // Without the schema of this revision, the write itself refuses.
    if (schema?.schemaRevision !== schemaRevision) return;
    const created = validateKernelInput(() =>
      'requests' in input
        ? parseBatchEntries(schema, input).flatMap((entry) =>
            entry.method === 'POST' ? [entry.collection.id] : []
          )
        : [resolveCollection(schema, input.collection).id]
    );
    const action = schema.exports?.find(({ collection }) => created.includes(collection));
    if (action)
      throw new OperationError(
        'action_required',
        `The App exports this change as the Action ${action.id}, and a rule of this Workspace restricts Actions for you. Use action.call.`,
        403
      );
  };
  const app = async (
    input: { workspaceId: string; appId: string },
    context: AdmittedOperationContext,
    mode: 'read' | 'write'
  ) => {
    return existingTarget(scope(input.workspaceId, context), input.appId, mode);
  };
  const command = <I>(input: I, context: AdmittedOperationContext) => ({
    caller: context.caller,
    sender: appSender(context),
    input,
  });
  const publicationTarget = async (
    input: { workspaceId: string; requestId: string },
    context: AdmittedOperationContext,
    operation: 'kernel.apps.create' | 'kernel.apps.instantiate'
  ) => {
    const workspace = await target(scope(input.workspaceId, context), 'write');
    return lightAppTarget(
      dataRoot,
      workspace,
      allocateAppId(input.workspaceId, input.requestId, operation)
    );
  };
  const protectedExportRefusalMessage = (
    error: unknown,
    current: GetLightAppResponse,
    input?: OperationInput<'kernel.schema.update'> | OperationInput<'kernel.schema.activate'>,
    operation: 'change' | 'retire' = 'change'
  ): string | null => {
    if (!(error instanceof OperationError) || error.code !== 'action_export_protected') return null;
    const exports = current.schema?.exports ?? [];
    if (exports.length === 0) return null;
    let changedIds: string[] = [];
    if (operation === 'retire') {
      changedIds = exports.map((entry) => entry.id);
    } else if (input && 'schema' in input && current.schema) {
      try {
        const next = admitLightAppSchema(
          input.schema,
          current.appId,
          current.schema.schemaRevision + 1,
          current.schema
        );
        changedIds = findChangedExports(current.schema, next);
      } catch {
        changedIds = [];
      }
    } else if (exports.length === 1) {
      changedIds = [exports[0]!.id];
    }
    if (changedIds.length === 0) return null;
    if (operation === 'retire') {
      return changedIds.length === 1
        ? `This App exports the Action ${changedIds[0]}, and a rule restricts Actions for you, so you cannot retire this App. Somebody without that restriction can retire it.`
        : `This App exports the Actions ${changedIds.join(', ')}, and a rule restricts Actions for you, so you cannot retire this App. Somebody without that restriction can retire it.`;
    }
    return changedIds.length === 1
      ? `This App exports the Action ${changedIds[0]}, and a rule restricts Actions for you, so you cannot change or remove it. You can make changes that leave this Action as it is. Somebody without that restriction can make this change.`
      : `This App exports the Actions ${changedIds.join(', ')}, and a rule restricts Actions for you, so you cannot change or remove them. You can make changes that leave these Actions as they are. Somebody without that restriction can make this change.`;
  };
  const evolve = async (
    input: OperationInput<'kernel.schema.update'> | OperationInput<'kernel.schema.activate'>,
    context: AdmittedOperationContext
  ) => {
    const { workspaceId, appId } = input;
    const current = await inspect(scope(workspaceId, context), appId);
    const commit = async (proof: SnapshotProof | null) => {
      const db = await app(input, context, 'write');
      const preserveExports = await restrictsActions(context, workspaceId);
      const options = { signal: context.signal };
      try {
        return await withUnavailableAppDatabase(async () =>
          'entryId' in input
            ? (
                await client().write(
                  db,
                  operations.activate,
                  command({ ...input, proof, preserveExports }, context),
                  options
                )
              ).value
            : (
                await client().write(
                  db,
                  operations.updateSchema,
                  command({ ...input, proof, preserveExports }, context),
                  options
                )
              ).value
        );
      } catch (error) {
        const message = protectedExportRefusalMessage(error, current, input);
        if (message) {
          throw new OperationError('action_export_protected', message, 403, { cause: error });
        }
        throw error;
      }
    };
    if (
      current.lifecycle !== 'active' ||
      current.appRevision !== input.expectedAppRevision ||
      current.schemaRevision !== input.expectedSchemaRevision
    )
      return commit(null);
    return withSnapshot(dataRoot, workspaceId, appId, context.signal, commit);
  };
  return {
    'kernel.apps.instantiate': async (input, context) =>
      (
        await client().write(
          await publicationTarget(input, context, 'kernel.apps.instantiate'),
          apps.instantiate,
          command(input, context),
          { signal: context.signal }
        )
      ).value,
    'kernel.apps.create': async (input, context) =>
      (
        await client().write(
          await publicationTarget(input, context, 'kernel.apps.create'),
          apps.create,
          command(input, context),
          { signal: context.signal }
        )
      ).value,
    'kernel.apps.list': async (input, context) => {
      const access = scope(input.workspaceId, context);
      const { page = 1, perPage = 30 } = input;
      const { ids, totalItems } = await pageOfApps(access, input);
      const items: LightAppCatalogItem[] = [];
      for (const id of ids) {
        const {
          schema: _schema,
          meaning: _meaning,
          capabilities: _capabilities,
          ...item
        } = await inspect(access, id);
        items.push(item);
      }
      await context.recheckAdmission?.();
      return validateKernelInput(() =>
        boundedKernelResponse({
          items,
          page,
          perPage,
          totalItems,
          totalPages: Math.ceil(totalItems / perPage),
        })
      );
    },
    'kernel.apps.get': async (input, context) => {
      const access = scope(input.workspaceId, context);
      const app = await inspect(access, input.appId);
      const references = app.schema?.references;
      if (!references?.length) return app;
      const meaning: LightAppMeaningResolution[] = [];
      for (const reference of references) {
        meaning.push(
          await resolveLightAppMeaning({
            dataRoot,
            workspaceId: input.workspaceId,
            caller: access.caller,
            reference,
            signal: access.signal,
          })
        );
      }
      return { ...app, meaning };
    },
    'kernel.apps.retire': async (input, context) => {
      const { workspaceId, appId } = input;
      const current = await inspect(scope(workspaceId, context), appId);
      const db = await app(input, context, 'write');
      const preserveExports = await restrictsActions(context, workspaceId);
      try {
        return await withUnavailableAppDatabase(
          async () =>
            (
              await client().write(
                db,
                operations.retire,
                command({ ...input, preserveExports }, context),
                { signal: context.signal }
              )
            ).value
        );
      } catch (error) {
        const message = protectedExportRefusalMessage(error, current, undefined, 'retire');
        if (message) {
          throw new OperationError('action_export_protected', message, 403, { cause: error });
        }
        throw error;
      }
    },
    'kernel.records.list': async (input, context) => {
      const db = await app(input, context, 'read');
      return withUnavailableAppDatabase(() =>
        client().read(
          db,
          operations.listRecords,
          { caller: context.caller, input },
          { signal: context.signal }
        )
      );
    },
    'kernel.records.get': async (input, context) => {
      const db = await app(input, context, 'read');
      return withUnavailableAppDatabase(() =>
        client().read(
          db,
          operations.getRecord,
          { caller: context.caller, input },
          { signal: context.signal }
        )
      );
    },
    'kernel.records.create': async (input, context) => {
      await requireNoActionRoute(input, context);
      const db = await app(input, context, 'write');
      const { value } = await withUnavailableAppDatabase(() =>
        client().write(db, operations.createRecord, command(input, context), {
          signal: context.signal,
        })
      );
      return value;
    },
    'kernel.records.update': async (input, context) => {
      const db = await app(input, context, 'write');
      const { value } = await withUnavailableAppDatabase(() =>
        client().write(db, operations.updateRecord, command(input, context), {
          signal: context.signal,
        })
      );
      return value;
    },
    'kernel.records.batch': async (input, context) => {
      await requireNoActionRoute(input, context);
      const db = await app(input, context, 'write');
      const { value } = await withUnavailableAppDatabase(() =>
        client().write(db, operations.batch, command(input, context), { signal: context.signal })
      );
      return value;
    },
    'kernel.format.upgrade': () => {
      throw new OperationError(
        'unsupported_operation',
        'No earlier Light App kernel format is supported.',
        400
      );
    },
    'kernel.snapshots.rollback': async (input, context) => {
      const { workspaceId, appId, snapshotId } = input;
      const current = await inspect(scope(workspaceId, context), appId);
      const commit = async (proof: SnapshotProof | null) => {
        await context.recheckAdmission?.();
        const db = await app(input, context, 'write');
        const preserveExports = await restrictsActions(context, workspaceId);
        try {
          return await withUnavailableAppDatabase(
            async () =>
              (
                await client().write(
                  db,
                  operations.rollback,
                  command({ ...input, proof, preserveExports }, context),
                  { signal: context.signal }
                )
              ).value
          );
        } catch (error) {
          const message = protectedExportRefusalMessage(error, current);
          if (message) {
            throw new OperationError('action_export_protected', message, 403, { cause: error });
          }
          throw error;
        }
      };
      if (current.lifecycle !== 'active' || current.appRevision !== input.expectedAppRevision)
        return commit(null);
      return withSnapshot(dataRoot, workspaceId, appId, context.signal, commit, snapshotId);
    },
    'kernel.snapshots.list': async (input, context) => {
      const db = await app(input, context, 'read');
      return withUnavailableAppDatabase(() =>
        client().read(
          db,
          operations.snapshots,
          { caller: context.caller, input },
          { signal: context.signal }
        )
      );
    },
    'kernel.schema.update': evolve,
    'kernel.schema.activate': evolve,
  } satisfies FamilyImplementations<
    typeof KERNEL_OPERATION_DEFINITIONS &
      typeof KERNEL_REMAINING_OPERATION_DEFINITIONS &
      Pick<
        typeof import('@openkit/app-api-schemas').LIGHT_APP_DEFINITION_OPERATION_DEFINITIONS,
        | 'kernel.apps.instantiate'
        | 'kernel.schema.activate'
        | 'kernel.snapshots.list'
        | 'kernel.snapshots.rollback'
        | 'kernel.format.upgrade'
      >
  >;
}

/** Discover only exports of an authorized active instance, never a catalog default. */
async function resolveLightAppActions(context: Access, appId: string) {
  const { title, schema, definitionVersion, lifecycle } = await inspect(context, appId);
  if (lifecycle !== 'active' || !schema || !definitionVersion) return [];
  return (schema.exports ?? []).map(({ fields, ...action }) => {
    const collection = schema.collections.find((item) => item.id === action.collection)!;
    return {
      ...action,
      origin: 'light-app' as const,
      workspaceId: context.workspaceId,
      appId,
      appTitle: title,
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
export type LightAppAction = Awaited<ReturnType<typeof resolveLightAppActions>>[number];

/** Lists the Actions of each App of a Workspace, or of one App. */
export async function* currentLightAppActions(context: Access, requestedAppId?: string) {
  if (requestedAppId) {
    yield await resolveLightAppActions(context, requestedAppId);
    return;
  }
  const { workspaceId } = context;
  const perPage = LIGHT_APP_CAPABILITIES.maxPerPage;
  for (let page = 1; ; page++) {
    const { ids, totalItems } = await pageOfApps(context, { workspaceId, page, perPage });
    for (const id of ids) yield await resolveLightAppActions(context, id);
    if (page * perPage >= totalItems) return;
  }
}

const actionRequest = (context: AdmittedOperationContext, input: ActionCall) => ({
  caller: context.caller,
  sender: appSender(context),
  input,
});

/**
 * Finds what an earlier call with the same request id created, without a new effect. The same id with
 * other content or from another caller is refused.
 */
export async function findActionResult(
  access: Access,
  context: AdmittedOperationContext,
  input: ActionCall
): Promise<{ readonly id: string } | null> {
  const db = await existingTarget(access, input.appId, 'write');
  const found = await withUnavailableAppDatabase(() =>
    getCoreStorageClient(access.dataRoot).findReplay(
      db,
      operations.callAction,
      actionRequest(context, input),
      { signal: access.signal }
    )
  );
  return found && (found.value as { readonly id: string });
}

/** Refuses values that the App would not accept, before a person has to look at them. */
export async function checkLightAppAction(access: Access, input: ActionCall): Promise<void> {
  const db = await existingTarget(access, input.appId, 'read');
  await withUnavailableAppDatabase(() =>
    getCoreStorageClient(access.dataRoot).read(
      db,
      operations.checkAction,
      { caller: access.caller, input },
      { signal: access.signal }
    )
  );
}

/** Creates the record of one Action. The App keeps one result for each request id. */
export async function callLightAppAction(
  access: Access,
  context: AdmittedOperationContext,
  input: ActionCall
): Promise<{ readonly id: string }> {
  const target = await existingTarget(access, input.appId, 'write');
  // Last, so that what Policy says now is what the write goes out with.
  await access.recheckAdmission?.();
  const { value } = await withUnavailableAppDatabase(() =>
    getCoreStorageClient(access.dataRoot).write(
      target,
      operations.callAction,
      actionRequest(context, input),
      { signal: access.signal }
    )
  );
  return value;
}
