import { publishWorkspaceConfigurationFromS2Storage } from '../config/config-operation-implementations.js';
import { blockOpenChannelRefusals } from '../workspace/channel-refusal-at-start.js';
import { createDailyWorkspaceBackups } from '../workspace/daily-backups.js';
import { createDataRootAdminOperationImplementations } from '../workspace/data-root-admin-operations.js';
import {
  recoverWorkspaceLifecyclesOffMain,
  stopWorkspaceLifecycles,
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
export function createWorkspaceModule(services: CoreServices): CoreModule {
  const { admission, dataRoot, fileAdmission, runtimeConfig } = services;
  const publishWorkspaceConfiguration = (workspaceId: string, name: string) =>
    publishWorkspaceConfigurationFromS2Storage(
      dataRoot,
      runtimeConfig,
      workspaceId,
      name,
      services.shutdown
    );
  const dailyBackups = createDailyWorkspaceBackups({
    dataRoot,
    fileAdmission,
    shutdown: services.shutdown,
  });
  return {
    owner: 'Workspace',
    search: searchWorkspaceName(dataRoot),
    readers: {
      personalWorkspace: (userId) =>
        ensurePersonalWorkspace(dataRoot, userId, { publishWorkspaceConfiguration }),
    },
    recover: async () => {
      await recoverRestoringWorkspaces(dataRoot, {
        publishWorkspaceConfiguration,
        reloadRecoveredWorkspace: (workspaceId, loaded) => {
          runtimeConfig.reloadRecoveredWorkspaceFromSql(workspaceId, loaded, () => undefined);
        },
      });
      await recoverWorkspaceLifecyclesOffMain(dataRoot, services.shutdown, { fileAdmission });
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
      }),
    },
  };
}
