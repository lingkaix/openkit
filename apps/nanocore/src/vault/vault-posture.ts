import { fileWorkerVault } from '../storage/file-worker-client.js';
import { isServerConnectorCapabilityId } from './server-mcp-authority.js';
import type { VaultKeyFileModeInspection } from './vault-key-file.js';
import { listVaultGrantsOffMain, listVaultHomesOffMain } from './vault-storage.js';

/** Redacted Vault key-file permission observation owned by the Vault module. */
export interface VaultKeyFilePostureObservation {
  readonly state: 'not-configured' | VaultKeyFileModeInspection['state'];
  readonly observedMode: string | null;
}

/** Redacted count of active tool-server grants missing an approved destination (`A-VLT-33`). */
export interface VaultToolGrantDestinationPostureObservation {
  readonly state: 'ok' | 'unknown';
  readonly missingDestinationCount: number;
}

/** Observes Vault external key-file permissions off-Main through the shared file worker. */
export async function inspectVaultKeyFilePostureOffMain(input: {
  readonly dataRoot: string;
  readonly keyFilePath: string | null;
  readonly signal?: AbortSignal | undefined;
}): Promise<VaultKeyFilePostureObservation> {
  if (input.keyFilePath === null) {
    return { state: 'not-configured', observedMode: null };
  }
  const answer = await fileWorkerVault(
    {
      kind: 'inspect-key-file',
      dataRoot: input.dataRoot,
      keyFilePath: input.keyFilePath,
    },
    [],
    input.signal
  );
  if (!answer.keyFileMode) {
    throw new Error('Vault key-file inspection returned no result.');
  }
  return answer.keyFileMode;
}

/**
 * Counts active `gateway-only` tool-server grants that lack an approved destination origin
 * (excluding digest-verified Server connector grants) across Core and active Workspaces (`A-VLT-33`).
 */
export async function inspectLegacyToolGrantDestinationsOffMain(
  dataRoot: string
): Promise<VaultToolGrantDestinationPostureObservation> {
  try {
    let missingDestinationCount = 0;
    const checkOwner = async (
      owner:
        | { readonly ownerScope: 'server' }
        | { readonly ownerScope: 'workspace'; readonly workspaceId: string }
    ) => {
      const grants = await listVaultGrantsOffMain(dataRoot, owner, {
        status: 'active',
        onlyTarget: true,
      });
      for (const grant of grants) {
        if (!grant.allowedInjectionPaths.includes('gateway-only')) continue;
        if (grant.destination !== null) continue;
        if (grant.targetCapabilityId && isServerConnectorCapabilityId(grant.targetCapabilityId)) {
          continue;
        }
        missingDestinationCount += 1;
      }
    };
    await checkOwner({ ownerScope: 'server' });
    const homes = await listVaultHomesOffMain(dataRoot);
    for (const ws of homes.workspaces) {
      if (ws.lifecycleState !== 'active') continue;
      await checkOwner({ ownerScope: 'workspace', workspaceId: ws.workspaceId });
    }
    return { state: 'ok', missingDestinationCount };
  } catch {
    return { state: 'unknown', missingDestinationCount: 0 };
  }
}
