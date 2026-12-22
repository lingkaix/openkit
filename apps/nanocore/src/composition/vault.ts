import { PolicyInterception } from '../policy/interception.js';
import { createServerMcpVaultOperationImplementations } from '../vault/server-mcp-vault-operations.js';
import { checkVaultGrantCommandIntentAsync } from '../vault/vault-grant-requests.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Vault: protected secret custody, grants, and Server MCP credential administration. */
export function createVaultModule({ dataRoot, runtimeConfig, vault }: CoreServices): CoreModule {
  const policyInterception = new PolicyInterception();
  return {
    owner: 'Vault',
    commandIntentChecks: {
      'vault.grant-issue': (record, actor) =>
        checkVaultGrantCommandIntentAsync(
          { coreDb: { dataRoot }, dataRoot, vaultUnlockState: vault, runtimeConfig },
          record,
          actor
        ),
    },
    operations: {
      ...createVaultOperationImplementations({
        coreDb: { dataRoot },
        dataRoot,
        vaultUnlockState: vault,
        runtimeConfigManager: runtimeConfig,
        policyInterception,
        readRuntimePolicy: () => runtimeConfig.current().openKitConfig.policy?.mediation,
      }),
      ...createServerMcpVaultOperationImplementations({
        dataRoot,
        vaultUnlockState: vault,
      }),
    },
  };
}
