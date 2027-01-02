import { defaultToolServerUsers } from '../agents/setup-resolver.js';
import { createCatalogOperationImplementations } from '../catalog/catalog-operations.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Supply: Workspace Skill, MCP, and Agent Plugin catalog operations. */
export function createSupplyModule(
  services: Pick<CoreServices, 'dataRoot' | 'runtimeConfig' | 'vault'>
): CoreModule {
  return {
    owner: 'Supply',
    operations: createCatalogOperationImplementations({
      dataRoot: services.dataRoot,
      runtimeConfig: services.runtimeConfig,
      vaultUnlockState: services.vault,
      toolServerUsers: (workspaceId) =>
        defaultToolServerUsers(services.runtimeConfig.current(), workspaceId),
    }),
  };
}
