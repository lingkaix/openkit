import type { ThreadEarlierDirectory } from '@openkit/app-api-schemas';
import { requireCredentialFreeHttpsGitLocator } from '@openkit/config-schema';
import type { CoreServices } from '../composition/core-module.js';
import { type RuntimeConfigSnapshot, resolveDefaultAgentId } from '../config/runtime-config.js';
import { OperationError } from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { readSandboxCaptureStateOffMain } from '../storage/execution-turn-storage-ops.js';
import { readWorkerStorageBindingsByRefsOffMain } from '../storage/worker-storage-binding-storage-ops.js';
import { workspaceRepositorySource } from '../workspace/repository-source.js';
import type { HistoryScope } from './work-history.js';
import { inspectEarlierSecretsMetadata } from './worker-check-values.js';
import { checkDirectorySourceCompatibility, readWorkerSource } from './worker-sources.js';
import type { WorkerStorageBinding } from './worker-storage-binding-records.js';
import {
  classifySelectedStorageAccess,
  readRestoredEarlierPlaceOffMain,
  type SelectedStorageAccessResult,
  summarizeEarlierWorkers,
} from './worker-work-place.js';

async function readDefaultRequestedCommit(
  config: RuntimeConfigSnapshot,
  history: HistoryScope,
  workspaceId: string,
  threadId: string,
  responsibleUserId: string
): Promise<string | null> {
  const defaultAgentId = resolveDefaultAgentId(config, workspaceId, responsibleUserId);
  const defaultAgent = defaultAgentId
    ? config.agentManifests.find((agent) => agent.id === defaultAgentId)
    : undefined;
  if (defaultAgent) {
    try {
      const source = await readWorkerSource(config, defaultAgent, history, {
        workspaceId,
        threadId,
      });
      return source?.source.commit ?? null;
    } catch (error) {
      if (!(error instanceof OperationError && error.code === 'workspace_data_source_blocked')) {
        throw error;
      }
    }
  }
  const catalog = config.workspaceDataSourceCatalogs.find(
    (entry) => entry.workspaceId === workspaceId
  )?.catalog;
  const attached = workspaceRepositorySource(catalog);
  if (!attached) return null;
  try {
    return requireCredentialFreeHttpsGitLocator(attached.locator).commit;
  } catch {
    return null;
  }
}

function storageUnavailableMessage(
  cause: Extract<SelectedStorageAccessResult, { readonly status: 'storage_unavailable' }>['cause']
): string {
  switch (cause) {
    case 'host_fenced':
      return 'The Host that held the earlier directory was fenced and will not return. Start a new Task to work in a new directory.';
    case 'purge_pending':
      return 'The earlier directory of this Thread is being removed. Start a new Task to work in a new directory.';
    case 'busy':
    case 'slot_missing':
      return 'The earlier directory of this Thread is not available right now. Wait for the current work to finish, or start a new Task to work in a new directory.';
  }
}

/**
 * Derives `earlierDirectory` for `thread.read` on a restored Workspace without opening secrets,
 * writing Audit records, or closing Threads when the NanoHost store is unavailable (A-STO-25).
 * Caller must already have verified that the requester is allowed to start a Task in this Thread.
 */
export async function readRestoredEarlierDirectory(
  services: Pick<CoreServices, 'dataRoot' | 'runtimeConfig' | 'vault'>,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly responsibleUserId: string;
    readonly history: HistoryScope;
  },
  signal?: AbortSignal
): Promise<ThreadEarlierDirectory | undefined> {
  const { dataRoot, runtimeConfig, vault } = services;
  const { workspaceId, threadId, responsibleUserId, history } = input;
  const earlier = await readRestoredEarlierPlaceOffMain(
    dataRoot,
    { workspaceId, threadId },
    signal
  );
  if (!earlier) return undefined;

  let binding: WorkerStorageBinding | null;
  try {
    const [found] = await readWorkerStorageBindingsByRefsOffMain(dataRoot, [earlier.storageRef]);
    binding = found?.workspaceId === workspaceId ? found : null;
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) return undefined;
    throw error;
  }

  const access = classifySelectedStorageAccess(binding, {
    threadId,
    responsibleUserId,
    reuseWorkSlotRef: earlier.workSlotRef,
  });
  if (access.status === 'purged') return undefined;
  if (access.status === 'other_user_work') {
    return {
      status: 'unavailable',
      reason: 'other_user_work',
      message:
        'The earlier directory contains work from another person, so your next Task cannot use it. Start a new Task to work in a new directory.',
    };
  }
  if (access.status === 'storage_unavailable') {
    return {
      status: 'unavailable',
      reason: 'storage_unavailable',
      message: storageUnavailableMessage(access.cause),
    };
  }

  let captureState: Awaited<ReturnType<typeof readSandboxCaptureStateOffMain>>;
  try {
    captureState = await readSandboxCaptureStateOffMain(
      dataRoot,
      { workspaceId, storageRef: binding!.storageRef, workSlot: access.workSlotRef },
      signal
    );
  } catch (error) {
    if (error instanceof StorageOperationRefusalError) {
      if (error.diagnostic?.check === 'attached-worker-unknown') {
        return {
          status: 'unavailable',
          reason: 'secret_unavailable',
          message:
            'The earlier directory has work that OpenKit can no longer verify, so nothing from it can be published. Start a new Task to work in a new directory.',
        };
      }
      if (error.diagnostic?.check === 'attached-workers-unreadable') return undefined;
    }
    throw error;
  }

  const earlierSummary = summarizeEarlierWorkers(captureState.attachedWorkers ?? []);
  const requestedCommit = await readDefaultRequestedCommit(
    runtimeConfig.current(),
    history,
    workspaceId,
    threadId,
    responsibleUserId
  );
  const sourceConflict = checkDirectorySourceCompatibility(
    requestedCommit,
    captureState.cursor,
    earlierSummary
  );
  if (sourceConflict) {
    return {
      status: 'unavailable',
      reason: 'git_after_backup',
      message: `${sourceConflict.reason} ${sourceConflict.exit}`,
    };
  }

  const secrets = await inspectEarlierSecretsMetadata(
    { dataRoot, vault },
    workspaceId,
    captureState.uncollected
  );
  if (secrets.status === 'gone') {
    return {
      status: 'unavailable',
      reason: 'secret_unavailable',
      message: secrets.gone.canReturn
        ? 'An earlier Worker in this directory had a secret whose grant has ended, so OpenKit cannot check its files right now. Give a new grant for that secret, or start a new Task to work in a new directory.'
        : 'An earlier Worker in this directory had a secret that OpenKit can no longer read to check its files, so nothing from it can be published. Start a new Task to work in a new directory.',
    };
  }
  if (secrets.status === 'vault_closed') {
    return {
      status: 'unavailable',
      reason: 'secret_unavailable',
      message:
        'The Vault is not open, so OpenKit cannot check the secrets of earlier work in this directory right now. Try again when the Vault is open, or start a new Task to work in a new directory.',
    };
  }

  return {
    status: 'available',
    choice: {
      kind: 'selected',
      storageRef: binding!.storageRef,
      expectedRevision: binding!.revision,
      purpose: 'work',
      reuseWorkSlotRef: access.workSlotRef,
    },
  };
}
