import type {
  CreateLightAppResponse,
  GetLightAppResponse,
  LightAppBatchRequest,
  LightAppBatchResponse,
  LightAppDefinitionSource,
  LightAppRecord,
  LightAppSchemaInput,
  ListLightAppRecordsResponse,
  ListLightAppsResponse,
  UpdateLightAppRecordRequest,
} from '@openkit/app-api-schemas';
import type {
  ActorRef,
  PortOutcome,
  PortReadBackKey,
  PortRefusal,
  PortScope,
} from '@openkit/protocol';
import type { LightAppRequestedDefinition } from './commands.js';

/** Closed refusal codes returned by P15 `LightAppsPort`. */
export type LightAppsRefusalCode =
  | 'caller_sql_forbidden'
  | 'cross_app_access_forbidden'
  | 'validation_failed'
  | 'revision_conflict'
  | 'schema_stale'
  | 'not_found'
  | 'access_denied'
  | 'limit_exceeded'
  | 'unsupported_operation'
  | 'unavailable'
  | 'idempotency_conflict'
  | 'recovery_required';

/** Handle-free caller identity and scope context for one Light App operation. */
export interface LightAppOperationScope {
  readonly workspaceId: string;
  readonly actor: ActorRef;
  readonly requestId: string;
  readonly execution?: { readonly threadId: string; readonly turnId: string };
  readonly recheckAdmission?: () => Promise<void>;
}

/** Single-record update or bounded same-app batch mutation input. */
export type LightAppMutateRecordsInput =
  | {
      readonly kind: 'update';
      readonly scope: LightAppOperationScope;
      readonly appId: string;
      readonly targetAppId?: string;
      readonly rawSql?: string;
      readonly collectionSelector: string;
      readonly recordId: string;
      readonly body: UpdateLightAppRecordRequest;
      readonly lineage?: {
        readonly presentationId: string;
        readonly actionName: string;
        readonly itemId: string;
        readonly sourceFilter?: string;
      };
    }
  | {
      readonly kind: 'batch';
      readonly scope: LightAppOperationScope;
      readonly appId: string;
      readonly targetAppId?: string;
      readonly rawSql?: string;
      readonly body: LightAppBatchRequest;
    };

/**
 * P15 Light Apps public port (`apps/nanocore/src/generative-kernel/commands.ts`).
 * Owns per-app schema evolution and bounded record queries/mutations inside `<workspace>/apps/<appId>/app.sqlite`,
 * refusing caller-supplied raw SQL and cross-app file access.
 */
export interface LightAppsPort {
  listApps(input: {
    readonly scope: LightAppOperationScope;
    readonly page?: number;
    readonly perPage?: number;
  }): Promise<PortOutcome<ListLightAppsResponse, LightAppsRefusalCode>>;

  describeApp(input: {
    readonly workspaceId: string;
    readonly appId: string;
    readonly recheckAdmission?: () => Promise<void>;
  }): Promise<PortOutcome<GetLightAppResponse, LightAppsRefusalCode>>;

  createApp(input: {
    readonly scope: LightAppOperationScope;
    readonly schema: LightAppSchemaInput;
    readonly sourceSelection?: LightAppDefinitionSource;
    readonly requestedDefinition?: LightAppRequestedDefinition;
  }): Promise<PortOutcome<CreateLightAppResponse, LightAppsRefusalCode>>;

  evolveSchema(input: {
    readonly scope: LightAppOperationScope;
    readonly appId: string;
    readonly expectedAppRevision: number;
    readonly expectedSchemaRevision: number;
    readonly schema: LightAppSchemaInput;
    readonly sourceSelection?: LightAppDefinitionSource;
    readonly requestedDefinition?: LightAppRequestedDefinition;
  }): Promise<PortOutcome<CreateLightAppResponse, LightAppsRefusalCode>>;

  retireApp(input: {
    readonly scope: LightAppOperationScope;
    readonly appId: string;
    readonly expectedAppRevision: number;
  }): Promise<PortOutcome<CreateLightAppResponse, LightAppsRefusalCode>>;

  listCollectionRecords(input: {
    readonly workspaceId: string;
    readonly appId: string;
    readonly targetAppId?: string;
    readonly rawSql?: string;
    readonly collectionSelector: string;
    readonly query: {
      readonly schemaRevision: number;
      readonly page?: number;
      readonly perPage?: number;
      readonly filter?: string;
      readonly sort?: string;
      readonly fields?: string;
    };
  }): Promise<PortOutcome<ListLightAppRecordsResponse, LightAppsRefusalCode>>;

  readRecord(input: {
    readonly workspaceId: string;
    readonly appId: string;
    readonly targetAppId?: string;
    readonly collectionSelector: string;
    readonly recordId: string;
    readonly schemaRevision: number;
    readonly fields?: string;
  }): Promise<PortOutcome<LightAppRecord, LightAppsRefusalCode>>;

  createRecord(input: {
    readonly scope: LightAppOperationScope;
    readonly appId: string;
    readonly targetAppId?: string;
    readonly rawSql?: string;
    readonly collectionSelector: string;
    readonly schemaRevision: number;
    readonly data: Record<string, unknown>;
  }): Promise<PortOutcome<LightAppRecord, LightAppsRefusalCode>>;

  mutateRecords(
    input: LightAppMutateRecordsInput
  ): Promise<PortOutcome<LightAppRecord | LightAppBatchResponse, LightAppsRefusalCode>>;
}

/** Handle-free narrow dependencies used to bind P15 `LightAppsPort`. */
export interface LightAppsPortDependencies {
  listApps(
    scope: LightAppOperationScope,
    page?: number,
    perPage?: number
  ): Promise<ListLightAppsResponse>;
  describeApp(
    workspaceId: string,
    appId: string,
    recheckAdmission?: () => Promise<void>
  ): Promise<GetLightAppResponse>;
  createApp(
    scope: LightAppOperationScope,
    schema: LightAppSchemaInput,
    sourceSelection?: LightAppDefinitionSource,
    requestedDefinition?: LightAppRequestedDefinition
  ): Promise<CreateLightAppResponse>;
  evolveSchema(input: {
    readonly scope: LightAppOperationScope;
    readonly appId: string;
    readonly expectedAppRevision: number;
    readonly expectedSchemaRevision: number;
    readonly schema: LightAppSchemaInput;
    readonly sourceSelection?: LightAppDefinitionSource;
    readonly requestedDefinition?: LightAppRequestedDefinition;
  }): Promise<CreateLightAppResponse>;
  retireApp(
    scope: LightAppOperationScope,
    appId: string,
    expectedAppRevision: number
  ): Promise<CreateLightAppResponse>;
  listRecords(
    workspaceId: string,
    appId: string,
    collectionSelector: string,
    query: {
      readonly schemaRevision: number;
      readonly page?: number;
      readonly perPage?: number;
      readonly filter?: string;
      readonly sort?: string;
      readonly fields?: string;
    }
  ): Promise<ListLightAppRecordsResponse>;
  readRecord(
    workspaceId: string,
    appId: string,
    collectionSelector: string,
    recordId: string,
    schemaRevision: number,
    fields?: string
  ): Promise<LightAppRecord>;
  createRecord(
    scope: LightAppOperationScope,
    appId: string,
    collectionSelector: string,
    schemaRevision: number,
    data: Record<string, unknown>
  ): Promise<LightAppRecord>;
  mutateRecords(input: LightAppMutateRecordsInput): Promise<LightAppRecord | LightAppBatchResponse>;
  classifyFailure(error: unknown): {
    readonly status: 'refused-before-post' | 'unknown-after-post';
    readonly code: LightAppsRefusalCode;
    readonly message: string;
  };
}

function makeLightAppsRefusal(
  code: LightAppsRefusalCode,
  message: string,
  requestId?: string
): PortRefusal<LightAppsRefusalCode> {
  return {
    code,
    message,
    owner: 'light-apps',
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

function makeLightAppsReadBackKey(
  scope: PortScope,
  operation: string,
  requestId: string
): PortReadBackKey {
  return {
    owner: 'light-apps',
    scope,
    operation,
    requestId,
  };
}

function checkAppIsolationAndNoSql(
  appId: string,
  targetAppId: string | undefined,
  rawSql: string | undefined,
  requestId?: string
): PortRefusal<LightAppsRefusalCode> | null {
  if (rawSql !== undefined && rawSql.length > 0) {
    return makeLightAppsRefusal(
      'caller_sql_forbidden',
      'Light Apps reject caller-supplied raw SQL; use bounded schema-typed operations.',
      requestId
    );
  }
  if (
    appId.includes('/') ||
    appId.includes('..') ||
    (targetAppId !== undefined && targetAppId !== appId)
  ) {
    return makeLightAppsRefusal(
      'cross_app_access_forbidden',
      'Light App operations are isolated to one appId and cannot access another app file.',
      requestId
    );
  }
  return null;
}

/** Binds P15 `LightAppsPort` to NanoCore's governed Generative Kernel commands (`createRecord`, etc.). */
export function bindLightAppsPort(dependencies: LightAppsPortDependencies): LightAppsPort {
  const settle = async <T>(
    scope: PortScope,
    operation: string,
    requestId: string,
    run: () => Promise<T>
  ): Promise<PortOutcome<T, LightAppsRefusalCode>> => {
    try {
      const value = await run();
      return { status: 'committed', value };
    } catch (error) {
      const classified = dependencies.classifyFailure(error);
      if (classified.status === 'unknown-after-post') {
        return {
          status: 'unknown-after-post',
          readBackKey: makeLightAppsReadBackKey(scope, operation, requestId),
          reason: classified.message,
        };
      }
      return {
        status: 'refused-before-post',
        refusal: makeLightAppsRefusal(classified.code, classified.message, requestId),
      };
    }
  };

  return {
    listApps({ scope, page, perPage }) {
      return settle(
        { kind: 'workspace', workspaceId: scope.workspaceId },
        'light-apps.listApps',
        scope.requestId,
        () => dependencies.listApps(scope, page, perPage)
      );
    },

    describeApp({ workspaceId, appId, recheckAdmission }) {
      const isolationError = checkAppIsolationAndNoSql(appId, undefined, undefined);
      if (isolationError) {
        return Promise.resolve({ status: 'refused-before-post', refusal: isolationError });
      }
      return settle(
        { kind: 'light-app', workspaceId, appId },
        'light-apps.describeApp',
        appId,
        () => dependencies.describeApp(workspaceId, appId, recheckAdmission)
      );
    },

    createApp({ scope, schema, sourceSelection, requestedDefinition }) {
      return settle(
        { kind: 'workspace', workspaceId: scope.workspaceId },
        'light-apps.createApp',
        scope.requestId,
        () => dependencies.createApp(scope, schema, sourceSelection, requestedDefinition)
      );
    },

    evolveSchema(input) {
      const isolationError = checkAppIsolationAndNoSql(
        input.appId,
        undefined,
        undefined,
        input.scope.requestId
      );
      if (isolationError) {
        return Promise.resolve({ status: 'refused-before-post', refusal: isolationError });
      }
      return settle(
        { kind: 'light-app', workspaceId: input.scope.workspaceId, appId: input.appId },
        'light-apps.evolveSchema',
        input.scope.requestId,
        () => dependencies.evolveSchema(input)
      );
    },

    retireApp({ scope, appId, expectedAppRevision }) {
      const isolationError = checkAppIsolationAndNoSql(
        appId,
        undefined,
        undefined,
        scope.requestId
      );
      if (isolationError) {
        return Promise.resolve({ status: 'refused-before-post', refusal: isolationError });
      }
      return settle(
        { kind: 'light-app', workspaceId: scope.workspaceId, appId },
        'light-apps.retireApp',
        scope.requestId,
        () => dependencies.retireApp(scope, appId, expectedAppRevision)
      );
    },

    listCollectionRecords(input) {
      const isolationError = checkAppIsolationAndNoSql(
        input.appId,
        input.targetAppId,
        input.rawSql
      );
      if (isolationError) {
        return Promise.resolve({ status: 'refused-before-post', refusal: isolationError });
      }
      return settle(
        { kind: 'light-app', workspaceId: input.workspaceId, appId: input.appId },
        'light-apps.listCollectionRecords',
        `${input.appId}:${input.collectionSelector}`,
        () =>
          dependencies.listRecords(
            input.workspaceId,
            input.appId,
            input.collectionSelector,
            input.query
          )
      );
    },

    readRecord(input) {
      const isolationError = checkAppIsolationAndNoSql(input.appId, input.targetAppId, undefined);
      if (isolationError) {
        return Promise.resolve({ status: 'refused-before-post', refusal: isolationError });
      }
      return settle(
        { kind: 'light-app', workspaceId: input.workspaceId, appId: input.appId },
        'light-apps.readRecord',
        input.recordId,
        () =>
          dependencies.readRecord(
            input.workspaceId,
            input.appId,
            input.collectionSelector,
            input.recordId,
            input.schemaRevision,
            input.fields
          )
      );
    },

    createRecord(input) {
      const isolationError = checkAppIsolationAndNoSql(
        input.appId,
        input.targetAppId,
        input.rawSql,
        input.scope.requestId
      );
      if (isolationError) {
        return Promise.resolve({ status: 'refused-before-post', refusal: isolationError });
      }
      return settle(
        { kind: 'light-app', workspaceId: input.scope.workspaceId, appId: input.appId },
        'light-apps.createRecord',
        input.scope.requestId,
        () =>
          dependencies.createRecord(
            input.scope,
            input.appId,
            input.collectionSelector,
            input.schemaRevision,
            input.data
          )
      );
    },

    mutateRecords(input) {
      const isolationError = checkAppIsolationAndNoSql(
        input.appId,
        input.targetAppId,
        input.rawSql,
        input.scope.requestId
      );
      if (isolationError) {
        return Promise.resolve({ status: 'refused-before-post', refusal: isolationError });
      }
      return settle(
        { kind: 'light-app', workspaceId: input.scope.workspaceId, appId: input.appId },
        `light-apps.records.${input.kind}`,
        input.scope.requestId,
        () => dependencies.mutateRecords(input)
      );
    },
  };
}
