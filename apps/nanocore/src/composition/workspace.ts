import { publishActiveWorkspaceConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { hasInstalledWorkspaceSettings } from '../config/runtime-config.js';
import { blockOpenChannelRefusals } from '../workspace/channel-refusal-at-start.js';
import { createDailyWorkspaceBackups } from '../workspace/daily-backups.js';
import { createDataRootAdminOperationImplementations } from '../workspace/data-root-admin-operations.js';
import {
  recoverWorkspaceLifecyclesOffMain,
  stopWorkspaceLifecycles,
  type WorkspaceArchive,
} from '../workspace/workspace-lifecycle-service.js';
import {
  createWorkspaceOperations,
  registerWorkspaceRoutes,
} from '../workspace/workspace-operations.js';
import {
  ensurePersonalWorkspace,
  recoverRestoringWorkspaces,
} from '../workspace/workspace-provisioning.js';
import { searchWorkspaceName } from '../workspace/workspace-search.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Workspace: personal and shared Workspace lifecycle, projections, membership, sharing, and backups. */
export function createWorkspaceModule(
  services: CoreServices,
  readWorkspaceConnectedChannels?: (workspaceId: string) => Promise<readonly string[] | null>,
  workspaceArchive?: WorkspaceArchive
): CoreModule {
  const { admission, dataRoot, fileAdmission, runtimeConfig } = services;
  const publishActiveWorkspace = (workspaceId: string) =>
    publishActiveWorkspaceConfigFromS2Storage(dataRoot, runtimeConfig, workspaceId, {
      signal: services.shutdown,
    }).then(() => undefined);
  const dailyBackups = createDailyWorkspaceBackups({
    dataRoot,
    fileAdmission,
    shutdown: services.shutdown,
  });
  return {
    owner: 'Workspace',
    search: searchWorkspaceName(dataRoot),
    readers: {
      personalWorkspace: (userId, entry) =>
        ensurePersonalWorkspace(dataRoot, userId, {
          publishActiveWorkspace,
          isWorkspacePublished: (workspaceId) =>
            hasInstalledWorkspaceSettings(runtimeConfig.current(), workspaceId),
          entry,
          shutdown: services.shutdown,
        }),
    },
    recover: async () => {
      await recoverRestoringWorkspaces(dataRoot, {
        publishActiveWorkspace,
        reloadRecoveredWorkspace: async (workspaceId, loaded) => {
          await publishActiveWorkspaceConfigFromS2Storage(dataRoot, runtimeConfig, workspaceId, {
            preloaded: loaded,
          });
        },
      });
      await recoverWorkspaceLifecyclesOffMain(dataRoot, services.shutdown, {
        fileAdmission,
        workspaceArchive,
      });
      await blockOpenChannelRefusals(dataRoot, runtimeConfig.blockChannels);
    },
    start: dailyBackups.start,
    stop: async () => {
      await dailyBackups.stop();
      await stopWorkspaceLifecycles(dataRoot);
    },
    routes: (app) => {
      registerWorkspaceRoutes(app, { admission, dataRoot });
    },
    operations: {
      ...createDataRootAdminOperationImplementations(dataRoot, fileAdmission),
      ...createWorkspaceOperations({
        dataRoot,
        runtimeConfig,
        fileAdmission,
        releaseWorkerImage: services.releaseWorkerImage,
        readWorkspaceConnectedChannels,
      }),
    },
  };
}
