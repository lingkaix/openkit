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
import type { VaultStep, VaultStepAnswer } from './vault-steps.js';
import {
  endUnboundLoginGrants,
  listVaultHomesOffMain,
  readVaultItem,
  resolveVaultTarget,
  type VaultMove,
  type VaultStoredItem,
  vaultStorageOperations,
} from './vault-storage.js';

const ops = vaultStorageOperations.ops;
async function withKey(
  step: Extract<VaultStep, { masterKey: Uint8Array }>
): Promise<VaultStepAnswer> {
  const masterKey = new Uint8Array(step.masterKey);
  try {
    return await fileWorkerVault({ ...step, masterKey }, [masterKey]);
  } finally {
    if (masterKey.byteLength) masterKey.fill(0);
  }
}

/** Verify both checks while both exist. Configuration validation never initializes a deployment. */
export async function openVault(
  dataRoot: string,
  key: Uint8Array,
  initialize: boolean,
  now: () => string
): Promise<{ diagnostic: string; unclaimed: ReadonlySet<string> } | undefined> {
  const client = getCoreStorageClient(dataRoot);
  const target = coreTarget(dataRoot);
  let checking: string | undefined;
  let legacy: NonNullable<VaultStepAnswer['legacy']>;
  try {
    const check = await client.read(target, ops.keyRead, {});
    if (check) verifyKeyCheck(key, check);
    legacy = (await withKey({ kind: 'inspect', dataRoot, masterKey: key })).legacy!;
    if (!check) {
      if (!legacy.header) {
        if (!initialize) throw new Error('There is no check for the configured key.');
        // A missing check must not allow an existing deployment to take another key.
        for (const { archived, ...owner } of await homes(dataRoot)) {
          checking = owner.workspaceId ?? owner.userId ?? 'server';
          const home = await resolveVaultTarget(dataRoot, owner, 'read');
          try {
            const rows = await client.read(home, ops.materialRead, owner);
            if (
              rows.some((row) => row.materialVersion !== null || row.reference.status === 'active')
            )
              throw new Error('Missing Vault key check.');
          } finally {
            if (archived) await client.closeDb(home.dbKey);
          }
          checking = undefined;
        }
      }
      if (initialize) {
        const stored = await client.write(target, ops.keyCreate, sealKeyCheck(key));
        verifyKeyCheck(key, stored.value);
      }
    }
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
  if (!initialize || !legacy.present) return;
  const owners = legacy.header ? await homes(dataRoot) : [];
  const files = new Set(legacy.entries);
  const unknown = new Set(legacy.entries);
  let attention = false;
  let complete = true;
  for (const { archived, ...owner } of owners) {
    let leave: (() => void) | undefined;
    try {
      if (owner.workspaceId) leave = client.enterWorkspace(owner.workspaceId);
      const target = await resolveVaultTarget(dataRoot, owner, 'read');
      let result: Awaited<ReturnType<typeof moveValues>>;
      try {
        const rows = await client.read(target, ops.materialRead, owner);
        for (const { reference } of rows) unknown.delete(reference.referenceId);
        result = await moveValues(dataRoot, target, owner, rows, files, key, now());
      } finally {
        // A clean close includes a checkpoint. An archived copy needs the complete main file.
        if (archived) await client.closeDb(target.dbKey);
      }
      if (result.attention) attention = true;
      for (const id of result.clean) {
        try {
          await fileWorkerVault({ kind: 'erase', dataRoot, ids: [id], owner });
          files.delete(id);
        } catch (error) {
          attention = true;
          report(error, id);
        }
      }
    } catch (error) {
      complete = false;
      attention = true;
      logRedactedErrorCause('vault_references_need_inspection', error, {
        owner: owner.workspaceId ?? owner.userId ?? 'server',
      });
    } finally {
      leave?.();
    }
  }
  try {
    // Only a full inventory proves a first preparation was never committed.
    if (complete && unknown.size) {
      const { discarded } = await withKey({
        kind: 'discard',
        dataRoot,
        masterKey: key,
        ids: [...unknown],
        owners,
      });
      for (const id of discarded!) {
        files.delete(id);
        unknown.delete(id);
      }
    }
    for (const id of unknown)
      report(new Error('No readable record for an earlier Vault entry.'), id);
    await fileWorkerVault({ kind: 'finish', dataRoot });
  } catch (error) {
    attention = true;
    report(error);
  }
  if (attention || files.size)
    return {
      diagnostic:
        'Some Vault entries need inspection. Check the Core log. For an unavailable owner, unlock again when it is available. For a damaged entry, enter the value again.',
      unclaimed: unknown,
    };
}

/** On a lost write reply no file is removed. A later inventory decides from the committed rows. */
async function moveValues(
  dataRoot: string,
  target: StorageDbTarget,
  owner: VaultEntryMetadata,
  rows: VaultStoredItem[],
  files: Set<string>,
  key: Uint8Array,
  now: string
) {
  const moves: VaultMove[] = [];
  const clean: string[] = [];
  let attention = false;
  for (const item of rows) {
    const { referenceId, status, currentVersion: version, secretKind } = item.reference;
    if (status === 'unbound') continue;
    try {
      if (item.materialVersion !== null || status === 'revoked') {
        if (!files.has(referenceId)) continue;
        if (status === 'revoked' && secretKind === 'provider-subscription-oauth' && !item.pair)
          moves.push(await withdrawnAccount(dataRoot, item));
        else clean.push(referenceId);
        continue;
      }
      const { result } = await withKey({ kind: 'convert', dataRoot, masterKey: key, item, now });
      if (!result || result === 'wait' || result === 'disputed') {
        attention = true;
        report(
          new Error(
            result === 'wait'
              ? 'An earlier version is still usable.'
              : 'The earlier files disagree with this record.'
          ),
          referenceId
        );
        continue;
      }
      moves.push({ referenceId, version, locator: item.locator, result });
      if (result.kind === 'damaged') {
        attention = true;
        report(new Error('This Vault entry could not be opened.'), referenceId);
      }
    } catch (error) {
      attention = true;
      report(error, referenceId);
    }
  }
  if (moves.length) {
    const { value } = await getCoreStorageClient(dataRoot).write(target, ops.materialMove, {
      ...owner,
      entries: moves,
    });
    clean.push(...value.moved);
    for (const id of value.unboundLogins) await endUnboundLoginGrants(dataRoot, id);
  }
  return { attention, clean };
}

function report(error: unknown, referenceId?: string) {
  logRedactedErrorCause(
    'vault_references_need_inspection',
    error,
    referenceId ? { referenceId } : {}
  );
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

async function withdrawnAccount(dataRoot: string, item: VaultStoredItem): Promise<VaultMove> {
  const { referenceId, currentVersion: version } = item.reference;
  const { pair } = await fileWorkerVault({ kind: 'pair', dataRoot, referenceId });
  return {
    referenceId,
    version,
    locator: item.locator,
    result: { kind: 'withdrawn', pair: pair! },
  };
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
        if (item.reference.secretKind === 'provider-subscription-oauth' && !item.pair) {
          const { value } = await client.write(target, ops.materialMove, {
            ...owner,
            entries: [await withdrawnAccount(dataRoot, item)],
          });
          if (!value.moved.includes(referenceId)) return false;
        }
        const { erased } = await fileWorkerVault({
          kind: 'erase',
          dataRoot,
          ids: [referenceId],
          owner: item.pair ? { ...owner, providerSubscriptionAccount: item.pair } : owner,
        });
        return (await checkpoint(dataRoot, target)) && erased === true;
      } finally {
        leave?.();
      }
    });
  } catch (error) {
    logRedactedErrorCause('vault_withdrawn_secret_kept', error);
    return false;
  }
}
