import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createAgentNativeEnvironmentService } from '../config/agent-native-environment.js';
import {
  createConfigOperationImplementations,
  hydrateRuntimeConfigFromS2Storage,
} from '../config/config-operation-implementations.js';
import { applyAdministrationConfiguration } from '../config/configuration-apply.js';
import type { ConfigurationRevisionService } from '../config/configuration-revisions.js';
import { createRuntimeConfigOperationImplementations } from '../config/runtime-config-operation-implementations.js';
import { workspaceAuthority } from '../operation-admission.js';
import { publicOperationActor } from '../operation-contract.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Configuration: standing revisions and Agent environment administration. */
export function createConfigModule(
  services: CoreServices,
  configurationRevisions?: ConfigurationRevisionService
): CoreModule {
  const { admission, dataRoot, runtimeConfig } = services;
  const runtimeOps = createRuntimeConfigOperationImplementations(
    createAgentNativeEnvironmentService({
      dataRoot,
      mode: services.mode,
      manager: runtimeConfig,
    })
  );
  const withAllWorkspaces = <I, O>(
    op: (
      input: I,
      context: Parameters<(typeof runtimeOps)['runtime.agent-environment-read']>[1]
    ) => O | Promise<O>
  ) => {
    return (
      input: I,
      context: Parameters<(typeof runtimeOps)['runtime.agent-environment-read']>[1]
    ) =>
      withWorkerWorkspaceMembership(
        admission,
        { ...workspaceAuthority(admission, publicOperationActor(context)), mode: 'all' },
        () => op(input, context)
      );
  };

  const configOps = createConfigOperationImplementations(services);

  return {
    owner: 'Config',
    recover: async () => {
      await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig, services.shutdown);
    },
    operations: {
      ...configOps,
      'administration.configuration-apply': (request, context) =>
        applyAdministrationConfiguration(services, request, context, configurationRevisions),
      'runtime.agent-environment-read': withAllWorkspaces(
        runtimeOps['runtime.agent-environment-read']
      ),
      'runtime.agent-environment-update': withAllWorkspaces(
        runtimeOps['runtime.agent-environment-update']
      ),
      'runtime.schemas': runtimeOps['runtime.schemas'],
    },
  };
}
