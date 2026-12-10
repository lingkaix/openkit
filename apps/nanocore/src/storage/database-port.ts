import type { PortOutcome, PortStorageScope } from '@openkit/protocol';
import type {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
  WorkspaceFreezeAdmission,
} from './control-store-worker-client.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { ServerOwnerDescriptor } from './control-store-worker-protocol.js';
import type { StorageStatus } from './storage-owner.js';

/** Closed refusal codes emitted by the Database (P03) port. */
export type DatabaseRefusalCode =
  | 'unregistered_operation'
  | 'cross_file_forbidden'
  | 'database_busy_or_saturated'
  | 'storage_no_space'
  | 'precondition_failed'
  | 'store_unavailable'
  | 'migration_or_format_unsupported'
  | 'invalid_input';

/** Physical SQLite file family discriminator (`docs/core/storage.md` §Server Storage Owners, M2 N3). */
export type DatabaseFileFamily =
  | 'core'
  | 'server-service'
  | 'extension'
  | 'user'
  | 'workspace'
  | 'light-app';

/**
 * Handle-free physical SQLite file selector (`m3-minimal.md` P03).
 * Never exposes a `better-sqlite3` connection, `FsStore`, or the raw worker client.
 */
export type DatabaseFileRef =
  | { readonly kind: 'core'; readonly dataRoot: string }
  | {
      readonly kind: 'server-service';
      readonly dataRoot: string;
      readonly service: 'server-work' | 'communication' | 'security-trigger';
    }
  | {
      readonly kind: 'extension';
      readonly dataRoot: string;
      readonly extensionId: 'nanohost' | 'openai-agents' | 'discord';
    }
  | { readonly kind: 'user'; readonly dataRoot: string; readonly userId: string }
  | { readonly kind: 'workspace'; readonly dataRoot: string; readonly workspaceId: string }
  | {
      readonly kind: 'light-app';
      readonly dataRoot: string;
      readonly workspaceId: string;
      readonly appId: string;
    };

/** Descriptor registering one domain owner's bounded FULL transaction against one file family (N3). */
export interface RegisteredDatabaseMutation<
  F extends DatabaseFileFamily = DatabaseFileFamily,
  TInput = unknown,
  TOutput = unknown,
> {
  readonly fileFamily: F;
  readonly execute: (
    file: Extract<DatabaseFileRef, { readonly kind: F }>,
    input: TInput
  ) => Promise<TOutput>;
}

/** Descriptor registering one domain owner's bounded snapshot read against one file family. */
export interface RegisteredDatabaseQuery<
  F extends DatabaseFileFamily = DatabaseFileFamily,
  TInput = unknown,
  TOutput = unknown,
> {
  readonly fileFamily: F;
  readonly execute: (
    file: Extract<DatabaseFileRef, { readonly kind: F }>,
    input: TInput
  ) => Promise<TOutput>;
}

export type DatabaseMutationRegistry = Readonly<
  Record<
    string,
    {
      readonly fileFamily: DatabaseFileFamily;
      // biome-ignore lint/suspicious/noExplicitAny: Heterogeneous typed handler map indexed per key.
      readonly execute: (file: any, input: any) => Promise<unknown>;
    }
  >
>;

export type DatabaseQueryRegistry = Readonly<
  Record<
    string,
    {
      readonly fileFamily: DatabaseFileFamily;
      // biome-ignore lint/suspicious/noExplicitAny: Heterogeneous typed query map indexed per key.
      readonly execute: (file: any, input: any) => Promise<unknown>;
    }
  >
>;

type MutationInput<R extends DatabaseMutationRegistry, K extends keyof R & string> = Parameters<
  R[K]['execute']
>[1];

type MutationOutput<R extends DatabaseMutationRegistry, K extends keyof R & string> = Awaited<
  ReturnType<R[K]['execute']>
>;

type QueryInput<R extends DatabaseQueryRegistry, K extends keyof R & string> = Parameters<
  R[K]['execute']
>[1];

type QueryOutput<R extends DatabaseQueryRegistry, K extends keyof R & string> = Awaited<
  ReturnType<R[K]['execute']>
>;

/** Narrow worker-client capability captured privately by `bindDatabasePort`. */
export type DatabaseWorkerClientCapability = Pick<
  ReturnType<typeof getControlStoreWorkerClient>,
  | 'openServerOwner'
  | 'closeServerOwner'
  | 'closeWorkspaceMutations'
  | 'tryFreezeWorkspace'
  | 'tryFreezeWorkspaceAfterDrain'
>;

/**
 * P03 · Database public port (`apps/nanocore/src/storage/control-store.ts`).
 *
 * Executes one registered owner's bounded snapshot read or FULL transaction against its
 * single admitted SQLite file in the off-Main worker pool, distinguishing `refused-before-post`
 * from `unknown-after-post` (M2 §0 N3, `AGENTS.md` S-5, `m3-minimal.md` P03 & K4).
 */
export interface DatabasePort<
  TMutations extends DatabaseMutationRegistry = DatabaseMutationRegistry,
  TQueries extends DatabaseQueryRegistry = DatabaseQueryRegistry,
> {
  /** Opens and validates an existing server-owned or extension SQLite store before admitting work. */
  openServerStore<Owner extends ServerOwnerDescriptor['owner']>(request: {
    readonly dataRoot: string;
    readonly descriptor: ServerOwnerDescriptor<Owner>;
    readonly requestId: string;
  }): Promise<PortOutcome<StorageStatus<Owner>, DatabaseRefusalCode>>;

  /** Executes one registered single-file FULL transaction; refuses unregistered keys and cross-file targets. */
  submitTransaction<K extends keyof TMutations & string>(request: {
    readonly file: DatabaseFileRef;
    readonly operation: K;
    readonly input: MutationInput<TMutations, K>;
    readonly requestId: string;
  }): Promise<PortOutcome<MutationOutput<TMutations, K>, DatabaseRefusalCode>>;

  /** Executes one registered bounded snapshot query without holding a SQL transaction across caller awaits. */
  readSnapshot<K extends keyof TQueries & string>(request: {
    readonly file: DatabaseFileRef;
    readonly query: K;
    readonly input: QueryInput<TQueries, K>;
    readonly requestId: string;
  }): Promise<PortOutcome<QueryOutput<TQueries, K>, DatabaseRefusalCode>>;

  /** Fences and drains an active Workspace's SQLite writers for consistent snapshot capture or lifecycle cut. */
  freezeWorkspaceWriters(request: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly drainFirst?: boolean;
    readonly requestId: string;
  }): Promise<PortOutcome<WorkspaceFreezeAdmission, DatabaseRefusalCode>>;

  /** Drains writes, checkpoints/truncates WAL, and closes one server-owner or Workspace mutation scope. */
  closeFile(request: {
    readonly file: DatabaseFileRef;
    readonly requestId: string;
  }): Promise<PortOutcome<{ readonly closed: true }, DatabaseRefusalCode>>;

  /** Drains and shuts down the off-Main database worker pool cleanly. */
  shutdown(request: {
    readonly requestId: string;
  }): Promise<PortOutcome<{ readonly stopped: true }, DatabaseRefusalCode>>;
}

function scopeOfFile(file: DatabaseFileRef): PortStorageScope {
  switch (file.kind) {
    case 'core':
    case 'server-service':
    case 'extension':
      return { kind: 'server' };
    case 'user':
      return { kind: 'user', userId: file.userId };
    case 'workspace':
      return { kind: 'workspace', workspaceId: file.workspaceId };
    case 'light-app':
      return { kind: 'light-app', workspaceId: file.workspaceId, appId: file.appId };
  }
}

function classifyWorkerFailure<T>(
  error: unknown,
  file: DatabaseFileRef,
  operation: string,
  requestId: string
): PortOutcome<T, DatabaseRefusalCode> {
  if (error instanceof ControlStoreWorkerError) {
    if (error.commit === 'not-committed') {
      const code: DatabaseRefusalCode =
        error.code === 'busy'
          ? 'database_busy_or_saturated'
          : error.code === 'no-space'
            ? 'storage_no_space'
            : error.code === 'precondition' || error.code === 'constraint'
              ? 'precondition_failed'
              : error.code === 'invalid-request'
                ? 'invalid_input'
                : error.code.startsWith('migration_') || error.code === 'owner-unsupported'
                  ? 'migration_or_format_unsupported'
                  : 'store_unavailable';
      return {
        status: 'refused-before-post',
        refusal: {
          code,
          message: 'Database request was refused before commit.',
          owner: 'database',
          requestId,
        },
      };
    }
    return {
      status: 'unknown-after-post',
      readBackKey: {
        owner: 'database',
        scope: scopeOfFile(file),
        operation,
        requestId,
      },
      reason: `Database worker lost acknowledgement (${error.code}); inspect original receipt.`,
    };
  }
  if (error instanceof Error && error.name === 'ControlStoreBusyError') {
    return {
      status: 'refused-before-post',
      refusal: {
        code: 'database_busy_or_saturated',
        message: 'Control database admission is blocked by WAL checkpoint pressure.',
        owner: 'database',
        requestId,
      },
    };
  }
  if (error instanceof Error && error.name === 'ControlStoreNoSpaceError') {
    return {
      status: 'refused-before-post',
      refusal: {
        code: 'storage_no_space',
        message: 'Control database storage capacity is unavailable; transaction rolled back.',
        owner: 'database',
        requestId,
      },
    };
  }
  return {
    status: 'unknown-after-post',
    readBackKey: {
      owner: 'database',
      scope: scopeOfFile(file),
      operation,
      requestId,
    },
    reason: 'Unclassified database execution failure; inspect durable receipts before retrying.',
  };
}

/**
 * Binds P03 `DatabasePort` to `ControlStoreWorkerClient` without exposing SQLite handles or `FsStore`.
 */
export function bindDatabasePort<
  TMutations extends DatabaseMutationRegistry = DatabaseMutationRegistry,
  TQueries extends DatabaseQueryRegistry = DatabaseQueryRegistry,
>(deps: {
  readonly client: DatabaseWorkerClientCapability;
  readonly shutdownClient: typeof shutdownControlStoreWorkerClient;
  readonly mutations: TMutations;
  readonly queries: TQueries;
}): DatabasePort<TMutations, TQueries> {
  return {
    async openServerStore<Owner extends ServerOwnerDescriptor['owner']>(request: {
      readonly dataRoot: string;
      readonly descriptor: ServerOwnerDescriptor<Owner>;
      readonly requestId: string;
    }): Promise<PortOutcome<StorageStatus<Owner>, DatabaseRefusalCode>> {
      const file: DatabaseFileRef = { kind: 'core', dataRoot: request.dataRoot };
      try {
        const status = (await deps.client.openServerOwner(
          request.dataRoot,
          request.descriptor
        )) as StorageStatus<Owner>;
        if (status.state === 'unavailable') {
          const code: DatabaseRefusalCode =
            status.reason === 'unsupported' || status.reason === 'migration-failed'
              ? 'migration_or_format_unsupported'
              : status.reason === 'full'
                ? 'storage_no_space'
                : 'store_unavailable';
          return {
            status: 'refused-before-post',
            refusal: {
              code,
              message: `Server database owner ${status.owner} is unavailable (${status.reason}).`,
              owner: 'database',
              requestId: request.requestId,
            },
          };
        }
        return { status: 'committed', value: status };
      } catch (error) {
        return classifyWorkerFailure(error, file, 'database.openServerStore', request.requestId);
      }
    },
    async submitTransaction(request) {
      const handler = deps.mutations[request.operation];
      if (!handler) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'unregistered_operation',
            message: `Database mutation ${request.operation} is not registered.`,
            owner: 'database',
            requestId: request.requestId,
          },
        };
      }
      if (handler.fileFamily !== request.file.kind) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'cross_file_forbidden',
            message: `Mutation ${request.operation} targets ${handler.fileFamily}, not ${request.file.kind}.`,
            owner: 'database',
            requestId: request.requestId,
          },
        };
      }
      try {
        const result = (await handler.execute(request.file, request.input)) as MutationOutput<
          TMutations,
          typeof request.operation
        >;
        return { status: 'committed', value: result };
      } catch (error) {
        return classifyWorkerFailure(error, request.file, request.operation, request.requestId);
      }
    },
    async readSnapshot(request) {
      const handler = deps.queries[request.query];
      if (!handler) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'unregistered_operation',
            message: `Database snapshot query ${request.query} is not registered.`,
            owner: 'database',
            requestId: request.requestId,
          },
        };
      }
      if (handler.fileFamily !== request.file.kind) {
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'cross_file_forbidden',
            message: `Query ${request.query} targets ${handler.fileFamily}, not ${request.file.kind}.`,
            owner: 'database',
            requestId: request.requestId,
          },
        };
      }
      try {
        const result = (await handler.execute(request.file, request.input)) as QueryOutput<
          TQueries,
          typeof request.query
        >;
        return { status: 'committed', value: result };
      } catch (error) {
        return classifyWorkerFailure(error, request.file, request.query, request.requestId);
      }
    },
    async freezeWorkspaceWriters(request) {
      const file: DatabaseFileRef = {
        kind: 'workspace',
        dataRoot: request.dataRoot,
        workspaceId: request.workspaceId,
      };
      try {
        const admission = request.drainFirst
          ? await deps.client.tryFreezeWorkspaceAfterDrain(
              request.dataRoot,
              request.workspaceId,
              async () => undefined,
              () => []
            )
          : deps.client.tryFreezeWorkspace(request.dataRoot, request.workspaceId, () => []);
        if (admission.status !== 'frozen') {
          return {
            status: 'refused-before-post',
            refusal: {
              code: 'database_busy_or_saturated',
              message: `Workspace database could not be frozen (${admission.status}).`,
              owner: 'database',
              requestId: request.requestId,
            },
          };
        }
        return { status: 'committed', value: admission };
      } catch (error) {
        return classifyWorkerFailure(
          error,
          file,
          'database.freezeWorkspaceWriters',
          request.requestId
        );
      }
    },
    async closeFile(request) {
      try {
        if (request.file.kind === 'workspace') {
          await deps.client.closeWorkspaceMutations(
            request.file.dataRoot,
            request.file.workspaceId
          );
          return { status: 'committed', value: { closed: true } };
        }
        if (request.file.kind === 'server-service') {
          await deps.client.closeServerOwner(request.file.dataRoot, request.file.service);
          return { status: 'committed', value: { closed: true } };
        }
        if (request.file.kind === 'extension' && request.file.extensionId !== 'discord') {
          await deps.client.closeServerOwner(request.file.dataRoot, request.file.extensionId);
          return { status: 'committed', value: { closed: true } };
        }
        return {
          status: 'refused-before-post',
          refusal: {
            code: 'precondition_failed',
            message: `Direct per-file close is not exposed for file family ${request.file.kind}.`,
            owner: 'database',
            requestId: request.requestId,
          },
        };
      } catch (error) {
        return classifyWorkerFailure(error, request.file, 'database.closeFile', request.requestId);
      }
    },
    async shutdown(request) {
      const file: DatabaseFileRef = { kind: 'core', dataRoot: '' };
      try {
        await deps.shutdownClient();
        return { status: 'committed', value: { stopped: true } };
      } catch (error) {
        return classifyWorkerFailure(error, file, 'database.shutdown', request.requestId);
      }
    },
  };
}
