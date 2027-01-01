import { randomUUID } from 'node:crypto';
import {
  ProviderSubscriptionAccountSlotIdSchema,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import {
  listSubscriptionAccountObservationsInTx,
  reconcileRestoredSubscriptionObservationsInTx,
} from '../llm/provider-subscription-observations.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import { transferServerVaultReceipt } from '../storage/core-write-operation-table.js';
import {
  coreDbPath,
  userDbPath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from '../storage/fs-layout.js';
import {
  restoreFileStat,
  withPrivateReadOnlyDatabase,
  withStagedDatabaseWrite,
} from '../storage/migrate.js';
import { createRestoredUserDatabase, userDatabaseRecordPrefix } from '../storage/user-database.js';
import {
  assertServerRotationHistory,
  carryVaultKeyCheck,
  excludeEpoch,
  hasReadableEndingActors,
  keepCurrentVault,
  keepRestoreHistory,
  keepShareHistory,
  latestWholeRestore,
  readServerRotationSource,
  reconcileServerRotations,
  recordRestore,
  stampRestoredPrograms,
  type UnreadableOwner,
} from '../vault/vault-port.js';
import { RestoreSourceUnreadableError } from './data-root-restore-record.js';

type Epoch = { hostId: string; physicalEpoch: string };
export function hostEpochs(tx: StorageReadTx) {
  return tx.all<Epoch>(`SELECT target_id AS hostId, physical_epoch AS physicalEpoch FROM nanohost_runtime_targets WHERE physical_epoch IS NOT NULL
    UNION SELECT runtime_target_id,physical_epoch FROM nanohost_physical_epochs`);
}

function holderEpochs(tx: StorageReadTx) {
  return tx.all<Epoch>(`SELECT DISTINCT json_extract(holder_place_json,'$.hostId') AS hostId,
    json_extract(holder_place_json,'$.physicalEpoch') AS physicalEpoch
    FROM vault_use_records WHERE holder_ended_at IS NULL AND json_extract(holder_place_json,'$.kind')='worker'`);
}

function reconcileRotationHistory(
  copy: StorageWriteTx,
  current: StorageReadTx | null,
  nowMs: number
) {
  if (!current) {
    assertServerRotationHistory(copy, nowMs);
    return;
  }
  // The stopped operator establishes common lineage and exclusive custody. A sealed copy predates its own backup.create Audit.
  const source = readServerRotationSource(current, nowMs, (receipt) => receipt);
  reconcileServerRotations(copy, source, {
    nowMs,
    transferReceipt: (receipt) => transferServerVaultReceipt(copy, current, receipt),
  });
}

/** All writes are to the unpublished tree. Each private source handle lives for one owner only. */
export function wholeVaultRestore(input: {
  stagingRoot: string;
  replacedRoot: string | null;
  scratch: string;
  now: string;
  backupId: string;
  backupStartedAt: string;
}) {
  const { stagingRoot, replacedRoot, scratch, now, backupId, backupStartedAt } = input;
  const restoreId = randomUUID();
  const options = { restoreId, now };
  const unreadableOwners: UnreadableOwner[] = [];
  const unboundReferences: string[] = [];
  const epochs: Epoch[] = [];

  async function withOwner<T>(
    owner: string,
    path: string | null,
    apply: (tx: StorageReadTx | null) => T
  ): Promise<T> {
    if (!path) {
      unreadableOwners.push({
        owner,
        reason: replacedRoot ? 'No current database generation' : 'No replaced Data Root',
      });
      return apply(null);
    }
    try {
      return await withPrivateReadOnlyDatabase(
        path,
        (tx) => {
          const tables = [
            'vault_references',
            'vault_material',
            'vault_session_fields',
            'vault_grants',
            'vault_use_records',
          ];
          if (owner === 'core')
            tables.push('vault_key_check', 'vault_restores', 'vault_unreturnable_epochs');
          if (owner.startsWith('user:')) tables.push('vault_shares');
          for (const table of tables)
            if (!tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", table))
              throw new RestoreSourceUnreadableError(`Missing ${table}`);
          if (!hasReadableEndingActors(tx))
            throw new RestoreSourceUnreadableError('Unreadable Vault ending actor');
          return apply(tx);
        },
        scratch,
        owner === 'core' ? 'core' : owner.startsWith('user:') ? 'user' : 'workspace'
      );
    } catch (error) {
      if (!(error instanceof RestoreSourceUnreadableError)) throw error;
      unreadableOwners.push({ owner, reason: error.reason });
      return apply(null);
    }
  }

  function merge(
    copy: StorageWriteTx,
    current: StorageReadTx | null,
    endItem?: NonNullable<Parameters<typeof keepCurrentVault>[2]['endItem']>
  ) {
    if (!hasReadableEndingActors(copy)) throw new Error('Unreadable backup Vault ending actor');
    // Even a holder whose end is present on the other side names a known Host Epoch.
    epochs.push(...holderEpochs(copy));
    if (current) epochs.push(...holderEpochs(current));
    unboundReferences.push(
      ...keepCurrentVault(copy, current, { ...options, ...(endItem ? { endItem } : {}) })
    );
    stampRestoredPrograms(copy, restoreId);
  }

  async function collectSourceEpochs(owner: string, path: string) {
    await withOwner(owner, path, (tx) => {
      if (tx) epochs.push(...holderEpochs(tx));
    });
  }

  async function serverAndUsers(
    sourceUsers: readonly string[],
    sourceWorkspaces: Iterable<{ workspace_id: string; active_db_generation: number | null }>
  ) {
    const corePath = coreDbPath(stagingRoot);
    const { userIds, workspaceIds, recorded, capturedRecords } = await withOwner(
      'core',
      replacedRoot && coreDbPath(replacedRoot),
      (current) =>
        withStagedDatabaseWrite(corePath, 'core', (copy) => {
          reconcileRotationHistory(copy, current, Date.parse(now));
          if (current) {
            keepRestoreHistory(copy, current);
            carryVaultKeyCheck(copy, current);
          }
          const copySql = {
            get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
              copy.get<T>(sql, ...params),
            all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
              copy.all<T>(sql, ...params),
            run: (sql: string, ...params: unknown[]) => ({
              changes: copy.run(sql, ...params).changes,
            }),
          };
          const backupObservationPairs = new Set<string>(
            listSubscriptionAccountObservationsInTx(copySql).map(
              (row) => `${row.subscriptionProviderId}\0${row.accountSlotId}`
            )
          );
          const backupActiveRefsByPair = new Map<string, string[]>();
          for (const row of copy.all<{
            readonly reference_id: string;
            readonly subscription_provider_id: string | null;
            readonly subscription_account_slot_id: string | null;
          }>(
            `SELECT reference_id, subscription_provider_id, subscription_account_slot_id
             FROM vault_references
             WHERE secret_kind = 'provider-subscription-oauth'
               AND status <> 'revoked'
               AND subscription_provider_id IS NOT NULL
               AND subscription_account_slot_id IS NOT NULL
             ORDER BY reference_id ASC`
          )) {
            const key = `${row.subscription_provider_id}\0${row.subscription_account_slot_id}`;
            const list = backupActiveRefsByPair.get(key) ?? [];
            list.push(row.reference_id);
            backupActiveRefsByPair.set(key, list);
          }
          merge(copy, current, (item) => {
            if (item.secret_kind !== 'provider-subscription-oauth') return false;
            const provider = SubscriptionProviderIdSchema.safeParse(item.subscription_provider_id);
            const slot = ProviderSubscriptionAccountSlotIdSchema.safeParse(
              item.subscription_account_slot_id
            );
            if (!provider.success || !slot.success) return true;
            const key = `${provider.data}\0${slot.data}`;
            if (!backupObservationPairs.has(key)) return true;
            const backupRefs = backupActiveRefsByPair.get(key) ?? [];
            return backupRefs.length !== 1 || backupRefs[0] !== item.reference_id;
          });
          reconcileRestoredSubscriptionObservationsInTx(copySql, now);
          const userIds = new Set(
            copy.all<{ id: string }>('SELECT id FROM users ORDER BY id').map(({ id }) => id)
          );
          const workspaceIds = new Set(
            copy
              .all<{ id: string }>(
                "SELECT workspace_id AS id FROM workspace_registry WHERE status <> 'deleted' AND lifecycle_state <> 'deleted'"
              )
              .map(({ id }) => id)
          );
          return {
            userIds,
            workspaceIds,
            capturedRecords: new Set(
              copy
                .all<{ key: string }>(
                  'SELECT key FROM server_settings WHERE key LIKE ?',
                  `${userDatabaseRecordPrefix}%`
                )
                .map((row) => row.key)
            ),
            recorded: new Set(
              current
                ?.all<{ key: string }>(
                  'SELECT key FROM server_settings WHERE key LIKE ?',
                  `${userDatabaseRecordPrefix}%`
                )
                .map((row) => row.key)
            ),
          };
        })
    );
    // Later Vaults stay in the source. Their Workers still have to start on a new Epoch.
    const sourceOnly: string[] = [];
    if (replacedRoot) {
      for (const id of sourceUsers) {
        if (userIds.has(id)) continue;
        const owner = `user:${id}`;
        sourceOnly.push(owner);
        const path = userDbPath(replacedRoot, id);
        if (recorded.has(userDatabaseRecordPrefix + id) || (await restoreFileStat(path)))
          await collectSourceEpochs(owner, path);
      }
      for (const { workspace_id: id, active_db_generation: generation } of sourceWorkspaces) {
        if (workspaceIds.has(id)) continue;
        const owner = `workspace:${id}`;
        sourceOnly.push(owner);
        if (generation !== null)
          await collectSourceEpochs(
            owner,
            workspaceGenerationPath(workspaceLiveDir(replacedRoot, id), id, generation)
          );
      }
    }
    for (const id of userIds) {
      const file = userDbPath(stagingRoot, id);
      const path = replacedRoot && userDbPath(replacedRoot, id);
      const saved = await restoreFileStat(file);
      if (!saved && capturedRecords.has(userDatabaseRecordPrefix + id)) {
        throw new Error(`The backup is missing the recorded User database for ${id}.`);
      }
      const present = path && (await restoreFileStat(path));
      if (!present && !saved && !recorded.has(userDatabaseRecordPrefix + id)) continue;
      const apply = (current: StorageReadTx | null) => {
        if (!saved) {
          if (!current) return;
          createRestoredUserDatabase(stagingRoot, id);
        }
        withStagedDatabaseWrite(file, 'user', (copy) => {
          merge(copy, current);
          keepShareHistory(copy, current, options);
        });
      };
      if (path && !present && !recorded.has(userDatabaseRecordPrefix + id)) apply(null);
      else await withOwner(`user:${id}`, path, apply);
    }
    return sourceOnly;
  }

  function finish(tx: StorageWriteTx, accessNotCompared: readonly string[]) {
    // Preserve the ordering of restores even when the stopped server's clock went backwards.
    const prior = latestWholeRestore(tx);
    const restoredAt = prior && prior.restoredAt > now ? prior.restoredAt : now;
    recordRestore(tx, {
      restore_id: restoreId,
      kind: 'whole',
      workspace_id: null,
      backup_id: backupId,
      backup_started_at: backupStartedAt,
      restored_at: restoredAt,
      confirmed_at: null,
      confirmed_by_json: null,
      unreadable_owners_json: JSON.stringify([
        ...unreadableOwners,
        ...accessNotCompared.map((owner) => ({ owner: `access:${owner}`, reason: 'Not compared' })),
      ]),
    });
    for (const { hostId, physicalEpoch } of epochs)
      excludeEpoch(tx, hostId, physicalEpoch, restoreId, now);
    return { restoreId, backupStartedAt, unreadableOwners, unboundReferences, accessNotCompared };
  }
  return { withOwner, serverAndUsers, merge, finish, epochs, unreadableOwners };
}

export function restoreWorkspaceVault(
  restore: ReturnType<typeof wholeVaultRestore>,
  copy: StorageWriteTx,
  current: StorageReadTx | null,
  deleted: boolean
) {
  restore.merge(copy, current, () => deleted);
}
