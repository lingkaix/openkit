import { PolicyInterception } from '../policy/interception.js';
import { readCurrentProgramPlace } from '../vault/program-place.js';
import { createServerMcpVaultOperationImplementations } from '../vault/server-mcp-vault-operations.js';
import { closeProgramHoldersByPlaceOffMain } from '../vault/vault-claim.js';
import { checkVaultGrantCommandIntentAsync } from '../vault/vault-grant-requests.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import { getVaultReferenceOffMain } from '../vault/vault-storage.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { ExecutionCoreModule } from './execution.js';
import type { GatewayModule } from './gateway.js';

/** Vault: protected secret custody, grants, and Server MCP credential administration. */
export function createVaultModule(
  { dataRoot, runtimeConfig, vault }: CoreServices,
  gateway?: Pick<
    GatewayModule,
    'closeMcpCredentialGrants' | 'closeServerMcpSessions' | 'hasServerConnectorVersion'
  >,
  execution?: Pick<ExecutionCoreModule, 'replaceSecretFile' | 'stopWorkersOf'>
): CoreModule {
  const policyInterception = new PolicyInterception();
  return {
    owner: 'Vault',
    readers: {
      vaultCreator: async (workspaceId, referenceId) => {
        const item = await getVaultReferenceOffMain(
          dataRoot,
          { ownerScope: 'workspace', workspaceId },
          referenceId
        );
        return item?.createdBy?.kind === 'user' ? item.createdBy.id : null;
      },
    },
    recover: async () => {
      await closeProgramHoldersByPlaceOffMain(dataRoot, readCurrentProgramPlace());
    },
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
        ...(gateway ? { closeMcpCredentialGrants: gateway.closeMcpCredentialGrants } : {}),
        ...(execution
          ? {
              replaceSecretFile: execution.replaceSecretFile,
              stopWorkersOf: execution.stopWorkersOf,
            }
          : {}),
      }),
      ...createServerMcpVaultOperationImplementations({
        dataRoot,
        vaultUnlockState: vault,
        ...(gateway
          ? {
              closeMcpCredentialGrants: gateway.closeMcpCredentialGrants,
              closeServerMcpSessions: gateway.closeServerMcpSessions,
              hasServerConnectorVersion: gateway.hasServerConnectorVersion,
            }
          : {}),
      }),
    },
  };
}
