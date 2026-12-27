import { setTimeout as delay } from 'node:timers/promises';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { getCoreStorageClient, type StorageDbTarget } from '../storage/core-write-entry.js';
import { fileWorkerVault } from '../storage/file-worker-client.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  VaultBackendError,
  type VaultEntryMetadata,
  type VaultEraseInput,
} from './vault-backend.js';
import { sealKeyCheck, verifyKeyCheck } from './vault-material.js';
import {
  listVaultHomesOffMain,
  readVaultItem,
  resolveVaultTarget,
  vaultStorageOperations,
} from './vault-storage.js';

const ops = vaultStorageOperations.ops;
/** Only the first unlock can establish the key check for an empty deployment. */
export async function openVault(
  dataRoot: string,
  key: Uint8Array,
  initialize: boolean
): Promise<void> {
  const client = getCoreStorageClient(dataRoot);
  const target = coreTarget(dataRoot);
  let checking: string | undefined;
  try {
    const check = await client.read(target, ops.keyRead, {});
    if (check) return verifyKeyCheck(key, check);
    if (!initialize) throw new Error('There is no check for the configured key.');
    // A missing check must not allow an existing deployment to take another key.
    for (const { archived, ...owner } of await homes(dataRoot)) {
      checking = owner.workspaceId ?? owner.userId ?? 'server';
      const home = await resolveVaultTarget(dataRoot, owner, 'read');
      try {
        const rows = await client.read(home, ops.materialRead, owner);
        if (rows.some((row) => row.materialVersion !== null || row.reference.status === 'active'))
          throw new Error('Missing Vault key check.');
      } finally {
        if (archived) await client.closeDb(home.dbKey);
      }
      checking = undefined;
    }
    const stored = await client.write(target, ops.keyCreate, sealKeyCheck(key));
    verifyKeyCheck(key, stored.value);
  } catch (cause) {
    if (checking)
      logRedactedErrorCause('vault_references_need_inspection', cause, { owner: checking });
    throw new VaultBackendError(
      'backend-unavailable',
      checking
        ? `Cannot initialize the Vault key check. Check the database for ${checking}.`
        : 'The key cannot open this Vault.',
      { cause }
    );
  }
}

async function homes(dataRoot: string): Promise<(VaultEntryMetadata & { archived?: boolean })[]> {
  const { workspaces, userIds } = await listVaultHomesOffMain(dataRoot, true);
  return [
    { ownerScope: 'server' },
    ...workspaces.map(({ workspaceId, lifecycleState }) => ({
      ownerScope: 'workspace' as const,
      workspaceId,
      ...(lifecycleState === 'archived' ? { archived: true } : {}),
    })),
    ...userIds.map((userId) => ({ ownerScope: 'user' as const, userId })),
  ];
}

async function checkpoint(dataRoot: string, target: StorageDbTarget) {
  const client = getCoreStorageClient(dataRoot);
  if (await client.checkpoint(target)) return true;
  await delay(25);
  return client.checkpoint(target);
}

/** The withdrawal already deleted the row. This proves erasure even while the key is unavailable. */
export async function proveVaultErasure(
  dataRoot: string,
  { referenceId, owner = { ownerScope: 'server' } }: VaultEraseInput
) {
  const client = getCoreStorageClient(dataRoot);
  try {
    return await client.asFileWriter(async () => {
      const leave = owner.workspaceId ? client.enterWorkspace(owner.workspaceId) : undefined;
      try {
        const item = await readVaultItem(dataRoot, owner, referenceId);
        if (item?.reference.status !== 'revoked' || item.materialVersion !== null) return false;
        const target = await resolveVaultTarget(dataRoot, owner, 'read');
        if (owner.workspaceId) {
          const { hasLiveCopy } = await fileWorkerVault({
            kind: 'check-restore-copies',
            dataRoot,
            workspaceId: owner.workspaceId,
          });
          if (hasLiveCopy !== false) return false;
        }
        return await checkpoint(dataRoot, target);
      } finally {
        leave?.();
      }
    });
  } catch (error) {
    logRedactedErrorCause('vault_withdrawn_secret_kept', error);
    return false;
  }
}
