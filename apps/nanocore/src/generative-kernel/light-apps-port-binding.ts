import type { FsStore } from '../lib/store.js';
import type { InflightIdempotentCommand } from '../runtime/idempotent-command.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import {
  batchRecords,
  createLightApp,
  createRecord,
  getLightAppForRead,
  getRecord,
  type KernelCommandContext,
  listLightAppsForRead,
  listRecords,
  retireLightApp,
  updateLightAppSchema,
  updateRecord,
} from './commands.js';
import { KernelCommandError } from './errors.js';
import {
  bindLightAppsPort,
  type LightAppOperationScope,
  type LightAppsPort,
  type LightAppsRefusalCode,
} from './light-apps-port.js';

/** Composition wiring inputs for NanoCore's production P15 `LightAppsPort`. */
export interface ProductionLightAppsPortOptions {
  readonly store: FsStore;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly dataRoot: string;
}

function classifyLightAppsError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: LightAppsRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'recovery_required',
      message: error.message,
    };
  }
  if (error instanceof KernelCommandError) {
    switch (error.code) {
      case 'validation_failed':
        return { status: 'refused-before-post', code: 'validation_failed', message: error.message };
      case 'conflict':
        return { status: 'refused-before-post', code: 'revision_conflict', message: error.message };
      case 'schema_stale':
        return { status: 'refused-before-post', code: 'schema_stale', message: error.message };
      case 'not_found':
        return { status: 'refused-before-post', code: 'not_found', message: error.message };
      case 'access_denied':
        return { status: 'refused-before-post', code: 'access_denied', message: error.message };
      case 'limit_exceeded':
        return { status: 'refused-before-post', code: 'limit_exceeded', message: error.message };
      case 'unsupported_operation':
        return {
          status: 'refused-before-post',
          code: 'unsupported_operation',
          message: error.message,
        };
      case 'unavailable':
        return { status: 'refused-before-post', code: 'unavailable', message: error.message };
      case 'idempotency_key_conflict':
        return {
          status: 'refused-before-post',
          code: 'idempotency_conflict',
          message: error.message,
        };
      case 'recovery_required':
        return { status: 'refused-before-post', code: 'recovery_required', message: error.message };
    }
  }
  return {
    status: 'refused-before-post',
    code: 'validation_failed',
    message: error instanceof Error ? error.message : 'Light Apps operation failed.',
  };
}

/** Creates the production P15 `LightAppsPort` bound to NanoCore's governed Generative Kernel commands. */
export function createProductionLightAppsPort(
  options: ProductionLightAppsPortOptions
): LightAppsPort {
  const toContext = (scope: LightAppOperationScope): KernelCommandContext => ({
    store: options.store,
    inflightCommands: options.inflightCommands,
    dataRoot: options.dataRoot,
    workspaceId: scope.workspaceId,
    actor: scope.actor,
    requestId: scope.requestId,
    ...(scope.execution !== undefined ? { execution: scope.execution } : {}),
    ...(scope.recheckAdmission !== undefined ? { recheckAdmission: scope.recheckAdmission } : {}),
  });

  return bindLightAppsPort({
    listApps: (scope, page, perPage) => listLightAppsForRead(toContext(scope), page, perPage),
    describeApp: (workspaceId, appId, recheckAdmission) =>
      getLightAppForRead(
        {
          dataRoot: options.dataRoot,
          workspaceId,
          ...(recheckAdmission !== undefined ? { recheckAdmission } : {}),
        },
        appId
      ),
    createApp: (scope, schema, sourceSelection, requestedDefinition) =>
      createLightApp(toContext(scope), schema, sourceSelection, requestedDefinition),
    evolveSchema: (input) =>
      updateLightAppSchema(
        toContext(input.scope),
        input.appId,
        input.expectedAppRevision,
        input.expectedSchemaRevision,
        input.schema,
        input.sourceSelection,
        input.requestedDefinition
      ),
    retireApp: (scope, appId, expectedAppRevision) =>
      retireLightApp(toContext(scope), appId, expectedAppRevision),
    listRecords: async (workspaceId, appId, collectionSelector, query) =>
      listRecords(options.dataRoot, workspaceId, appId, collectionSelector, query),
    readRecord: async (workspaceId, appId, collectionSelector, recordId, schemaRevision, fields) =>
      getRecord(
        options.dataRoot,
        workspaceId,
        appId,
        collectionSelector,
        recordId,
        schemaRevision,
        fields
      ),
    createRecord: (scope, appId, collectionSelector, schemaRevision, data) =>
      createRecord(toContext(scope), appId, collectionSelector, schemaRevision, data),
    mutateRecords: (input) => {
      const ctx = toContext(input.scope);
      if (input.kind === 'update') {
        return updateRecord(
          ctx,
          input.appId,
          input.collectionSelector,
          input.recordId,
          input.body,
          input.lineage
            ? {
                presentationId: input.lineage.presentationId,
                actionName: input.lineage.actionName,
                itemId: input.lineage.itemId,
                ...(input.lineage.sourceFilter !== undefined
                  ? { sourceFilter: input.lineage.sourceFilter }
                  : {}),
              }
            : undefined
        );
      }
      return batchRecords(ctx, input.appId, input.body);
    },
    classifyFailure: classifyLightAppsError,
  });
}
