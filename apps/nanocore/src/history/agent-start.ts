import {
  type CoreStorageWriteOptions,
  getCoreStorageClient,
  type StorageDbTarget,
} from '../storage/core-write-entry.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { agentOperations } from './agent-storage.js';

/** Input required to start one stopped retained chat Agent. */
export interface StartAgentInput {
  readonly workspaceId: string;
  readonly scopeKey: string;
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly caller: StorageCaller;
}

/** Committed state returned when a stopped retained chat Agent starts. */
export interface StartedAgent {
  readonly scopeKey: string;
  readonly state: 'Active';
  readonly revision: number;
}

/** Starts one stopped retained chat Agent off the main thread. It never creates an Agent definition or a new Thread. */
export async function startAgent(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: StartAgentInput,
  options?: CoreStorageWriteOptions
): Promise<StartedAgent> {
  return (
    await getCoreStorageClient(dataRoot).write(target, agentOperations.ops.start, input, options)
  ).value;
}
