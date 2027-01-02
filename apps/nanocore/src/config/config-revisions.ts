import type { ConfigEntityKey } from '@openkit/config-schema';
import {
  type CoreStorageReadOptions,
  type CoreStorageWriteOptions,
  getCoreStorageClient,
  type StorageDbTarget,
} from '../storage/core-write-entry.js';
import {
  type ConfigReadHeadResult,
  type ConfigReadHeadWithGenerationResult,
  configStorageOperations,
} from './config-storage-operations.js';

type OperationPayload<T> = T extends { readonly __payload?: (payload: infer P) => void }
  ? P
  : never;

export interface ReadConfigRevisionInput {
  readonly key: ConfigEntityKey;
  readonly revisionId?: string | undefined;
}

/** Reads one configuration head or revision with its trusted generation digest and resolved read set. */
export async function readConfigRevisionWithGeneration(
  dataRoot: string,
  target: StorageDbTarget<'core' | 'workspace' | 'user'>,
  input: ReadConfigRevisionInput,
  options?: CoreStorageReadOptions
): Promise<ConfigReadHeadWithGenerationResult> {
  const client = getCoreStorageClient(dataRoot);
  switch (input.key.scopeKind) {
    case 'server':
      return await client.read(
        target as StorageDbTarget<'core'>,
        configStorageOperations.ops.readHeadOrRevisionWithGenerationCore,
        input,
        options
      );
    case 'workspace':
      return await client.read(
        target as StorageDbTarget<'workspace'>,
        configStorageOperations.ops.readHeadOrRevisionWithGenerationWorkspace,
        input,
        options
      );
    case 'user':
      return await client.read(
        target as StorageDbTarget<'user'>,
        configStorageOperations.ops.readHeadOrRevisionWithGenerationUser,
        input,
        options
      );
  }
}

/** Reads one configuration head or revision without Core generation or dependency inspection. */
export async function readConfigRevision(
  dataRoot: string,
  target: StorageDbTarget<'core' | 'workspace' | 'user'>,
  input: ReadConfigRevisionInput,
  options?: CoreStorageReadOptions
): Promise<ConfigReadHeadResult> {
  return await getCoreStorageClient(dataRoot).read(
    target,
    configStorageOperations.ops.readHeadOrRevision,
    input,
    options
  );
}

/** Applies one ordered Server-scope configuration text publication in Core storage. */
export async function applyCoreConfigText(
  dataRoot: string,
  target: StorageDbTarget<'core'>,
  input: OperationPayload<typeof configStorageOperations.ops.applyTextCore>,
  options?: CoreStorageWriteOptions
) {
  return await getCoreStorageClient(dataRoot).write(
    target,
    configStorageOperations.ops.applyTextCore,
    input,
    options
  );
}

/** Records the stopped-operator initial browser origin revision in Core storage. */
export async function applyInitialBrowserOrigin(
  dataRoot: string,
  target: StorageDbTarget<'core'>,
  input: OperationPayload<typeof configStorageOperations.ops.applyInitialBrowserOriginCore>,
  options?: CoreStorageWriteOptions
) {
  return await getCoreStorageClient(dataRoot).write(
    target,
    configStorageOperations.ops.applyInitialBrowserOriginCore,
    input,
    options
  );
}

/** Applies one standing-grant Worker maintenance Agent revision in Core storage. */
export async function applyWorkerMaintenanceAgentConfig(
  dataRoot: string,
  target: StorageDbTarget<'core'>,
  input: OperationPayload<typeof configStorageOperations.ops.applyWorkerMaintenanceAgentCore>,
  options?: CoreStorageWriteOptions
) {
  return await getCoreStorageClient(dataRoot).write(
    target,
    configStorageOperations.ops.applyWorkerMaintenanceAgentCore,
    input,
    options
  );
}
