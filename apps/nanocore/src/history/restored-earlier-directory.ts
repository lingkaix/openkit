import type { ThreadEarlierDirectory } from '@openkit/app-api-schemas';
import { requireCredentialFreeHttpsGitLocator } from '@openkit/config-schema';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { CoreServices } from '../composition/core-module.js';
import { type RuntimeConfigSnapshot, resolveDefaultAgentId } from '../config/runtime-config.js';
import { OperationError } from '../operation-error.js';
import { readSandboxCaptureStateOffMain } from '../runtime/execution-turn-storage-ops.js';
import { inspectEarlierSecretsMetadata } from '../runtime/worker-check-values.js';
import { checkDirectorySourceCompatibility, readWorkerSource } from '../runtime/worker-sources.js';
import { readWorkerStorageBindingsByRefsOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import {
  classifySelectedStorageAccess,
  readRestoredEarlierPlaceOffMain,
  type SelectedStorageAccessResult,
  summarizeEarlierWorkers,
} from '../runtime/worker-work-place.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { workspaceRepositorySource } from '../workspace/repository-source.js';
import type { HistoryScope } from './work-history.js';

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (error instanceof Error && error.name === 'AbortError'));
}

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
 * writing Audit records, or closing Threads when a record behind the offer is damaged or the
 * NanoHost store is unavailable (A-STO-25). Aborted requests still abort.
 */
export async function readRestoredEarlierDirectory(
  services: Pick<CoreServices, 'dataRoot' | 'runtimeConfig' | 'vault'>,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly responsibleUserId: string;
    readonly history: HistoryScope;
    /** Checked only after this Thread is confirmed to have an earlier directory to offer. */
    readonly mayStartInThread: () => Promise<boolean>;
  },
  signal?: AbortSignal
): Promise<ThreadEarlierDirectory | undefined> {
  const { dataRoot, runtimeConfig, vault } = services;
  const { workspaceId, threadId, responsibleUserId, history, mayStartInThread } = input;
  try {
    const earlier = await readRestoredEarlierPlaceOffMain(
      dataRoot,
      { workspaceId, threadId },
      signal
    );
    if (!earlier) return undefined;
    if (!(await mayStartInThread())) return undefined;

    const [found] = await readWorkerStorageBindingsByRefsOffMain(dataRoot, [earlier.storageRef]);
    const binding = found?.workspaceId === workspaceId ? found : null;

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
      if (
        error instanceof StorageOperationRefusalError &&
        error.diagnostic?.check === 'attached-worker-unknown'
      ) {
        return {
          status: 'unavailable',
          reason: 'secret_unavailable',
          message:
            'The earlier directory has work that OpenKit can no longer verify, so nothing from it can be published. Start a new Task to work in a new directory.',
        };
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
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    logRedactedErrorCause('thread_earlier_directory_unavailable', error, {
      workspaceId,
      threadId,
    });
    return undefined;
  }
}
