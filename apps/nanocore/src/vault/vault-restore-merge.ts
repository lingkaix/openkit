import { ActorRefSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import {
  mapVaultGrantRow,
  type VaultGrantRow,
  type VaultSessionRow,
} from './vault-native-codecs.js';
import { endRestoredGrants, endRestoredShares, writeRestoredVaultRow } from './vault-storage.js';
import {
  deleteVaultValue,
  readVaultSession,
  restoredSession,
  SESSION_COLUMNS,
  verifySessionFieldOwners,
  writeVaultValue,
} from './vault-value-rows.js';

export { endRestoredShares };

export function workspaceVaultRestoreId(workspaceId: string, userId: string, requestId: string) {
  return sha256CanonicalJson({ workspaceId, userId, requestId });
}

export function restoreActor(restoreId: string) {
  return { kind: 'system' as const, id: restoreId, responsibleUserId: null };
}

type Row = Record<string, string | number | null>;
type Ending = Row & {
  status: string;
  ended_at: string | null;
  ended_reason: string | null;
  ended_by_json: string | null;
};
type Item = Ending & {
  reference_id: string;
  current_version: number;
  expires_at: string | null;
  destinations_json: string | null;
};
type Value = VaultSessionRow & {
  material_version: number;
  format_version: 1;
  nonce: Buffer<ArrayBuffer>;
  ciphertext: Buffer<ArrayBuffer>;
  created_at: string;
};

interface Restore {
  now: string;
  restoreId: string;
  endItem?: (item: Item) => boolean;
}

/** Read-only Vault reset projection returned by M2 to M1 and P before or at restore activation. */
export interface VaultRestoreResetProjection {
  readonly scope: 'workspace' | 'deployment';
  readonly status: 'ready' | 'confirmation_required' | 'unknown';
  readonly endedGrantIds: readonly string[];
  readonly endedShareIds: readonly string[];
  readonly unboundReferenceIds: readonly string[];
  readonly preservedWithdrawalReferenceIds: readonly string[];
  readonly openHolderUseIds: readonly string[];
  readonly excludedHostEpochs: readonly {
    readonly hostId: string;
    readonly physicalEpoch: string;
  }[];
  readonly confirmationRequired: boolean;
  readonly unknownSince: string | null;
  readonly unreadableOwners: readonly { readonly owner: string; readonly reason: string }[];
}

/**
 * Non-secret Vault reference identity and version metadata supplied by M2 to M1 for restore
 * comparisons. Matches M1's per-side inventory shape and never reads `vault_material`, nonces,
 * ciphertexts, or human display labels.
 */
export interface VaultRestoreReferenceMetadata {
  readonly referenceId: string;
  readonly secretKind: string;
  readonly status: string;
  readonly currentVersion: number;
  readonly updatedAt: string;
  readonly endedAt?: string | null | undefined;
}

/** Single-transaction non-secret Vault inventory for one side (backup or live), owned by M2 for M1. */
export interface VaultRestoreSideMetadata {
  readonly references: readonly VaultRestoreReferenceMetadata[];
  readonly activeGrantIds: readonly string[];
}

/** Non-secret comparison of Vault reference identity and versions between already-extracted side snapshots. */
export interface VaultRestoreReferenceComparison {
  readonly readable: boolean;
  readonly backupReferences: readonly VaultRestoreReferenceMetadata[];
  readonly liveReferences: readonly VaultRestoreReferenceMetadata[] | null;
  readonly addedAfterCaptureReferenceIds: readonly string[] | null;
  readonly rotatedAfterCaptureReferenceIds: readonly string[] | null;
  readonly withdrawnAfterCaptureReferenceIds: readonly string[] | null;
}

/**
 * Single worker-safe M2 transaction reader for non-secret Vault restore metadata (`references` +
 * `activeGrantIds`). Never reads `vault_material` or `display_name`; intended to replace duplicate
 * SQL in M1 `workspace/workspace-storage-operations.ts` so both owners share one extraction path.
 */
export function readVaultRestoreSideMetadata(tx: StorageReadTx): VaultRestoreSideMetadata {
  const refRows = tx.all<{
    readonly reference_id: string;
    readonly secret_kind: string;
    readonly status: string;
    readonly current_version: number;
    readonly updated_at: string;
    readonly ended_at: string | null;
  }>(
    `SELECT reference_id, secret_kind, status, current_version, updated_at, ended_at
     FROM vault_references
     ORDER BY reference_id`
  );
  const references: VaultRestoreReferenceMetadata[] = refRows.map((row) => ({
    referenceId: row.reference_id,
    secretKind: row.secret_kind,
    status: row.status,
    currentVersion: row.status === 'unbound' ? 0 : row.current_version,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
  }));
  const grantRows = tx.all<{ readonly grant_id: string }>(
    `SELECT grant_id FROM vault_grants WHERE status = 'active' AND ended_at IS NULL ORDER BY grant_id`
  );
  return {
    references,
    activeGrantIds: grantRows.map((row) => row.grant_id),
  };
}

/**
 * Pure record-level comparator over already-extracted non-secret Vault reference snapshots from
 * each side (backup vs live or historical capture). Never opens a live SQLite handle or issues a
 * second read to represent a historical side.
 */
export function compareVaultReferenceMetadataSnapshots(input: {
  readonly backup: readonly VaultRestoreReferenceMetadata[];
  readonly live: readonly VaultRestoreReferenceMetadata[] | null;
}): VaultRestoreReferenceComparison {
  if (input.live === null) {
    return {
      readable: false,
      backupReferences: input.backup,
      liveReferences: null,
      addedAfterCaptureReferenceIds: null,
      rotatedAfterCaptureReferenceIds: null,
      withdrawnAfterCaptureReferenceIds: null,
    };
  }
  const backupById = new Map(input.backup.map((ref) => [ref.referenceId, ref]));
  const addedAfterCaptureReferenceIds: string[] = [];
  const rotatedAfterCaptureReferenceIds: string[] = [];
  const withdrawnAfterCaptureReferenceIds: string[] = [];
  for (const live of input.live) {
    const saved = backupById.get(live.referenceId);
    if (!saved) {
      addedAfterCaptureReferenceIds.push(live.referenceId);
      continue;
    }
    const savedEnded = saved.status === 'revoked' || (saved.endedAt ?? null) !== null;
    const liveEnded = live.status === 'revoked' || (live.endedAt ?? null) !== null;
    if (liveEnded && !savedEnded) {
      withdrawnAfterCaptureReferenceIds.push(live.referenceId);
    } else if (!liveEnded && live.currentVersion > saved.currentVersion) {
      rotatedAfterCaptureReferenceIds.push(live.referenceId);
    }
  }
  return {
    readable: true,
    backupReferences: input.backup,
    liveReferences: input.live,
    addedAfterCaptureReferenceIds: addedAfterCaptureReferenceIds.sort(),
    rotatedAfterCaptureReferenceIds: rotatedAfterCaptureReferenceIds.sort(),
    withdrawnAfterCaptureReferenceIds: withdrawnAfterCaptureReferenceIds.sort(),
  };
}

// The three owners have different columns. Keep the row intact and page by immutable ID.
function* rows<T extends Row>(
  tx: StorageReadTx,
  table: 'vault_references' | 'vault_grants' | 'vault_use_records' | 'vault_shares',
  id: 'reference_id' | 'grant_id' | 'use_id' | 'share_id'
) {
  let after: string | null = null;
  for (;;) {
    const page: T[] = tx.all<T>(
      `SELECT * FROM ${table} ${after === null ? '' : `WHERE ${id}>?`} ORDER BY ${id} LIMIT 200`,
      ...(after === null ? [] : [after])
    );
    yield* page;
    if (page.length < 200) return;
    after = page[page.length - 1]![id] as string;
  }
}

export function hasReadableEndingActors(tx: StorageReadTx): boolean {
  const tables = ['vault_references', 'vault_grants'];
  if (tx.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='vault_shares'"))
    tables.push('vault_shares');
  for (const table of tables) {
    const actors = tx.all<{ actor: string }>(
      `SELECT DISTINCT ended_by_json AS actor FROM ${table} WHERE ended_by_json IS NOT NULL`
    );
    for (const { actor } of actors) {
      try {
        if (!ActorRefSchema.safeParse(JSON.parse(actor)).success) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

function savedEndingWins(
  saved: Pick<Ending, 'ended_at'> | undefined,
  live: Pick<Ending, 'ended_at'>
) {
  return saved?.ended_at && (!live.ended_at || saved.ended_at < live.ended_at);
}

type GrantState = Pick<Ending, 'status' | 'ended_at'> & { grant_id: string };
function grantStates(tx: StorageReadTx) {
  const grants = tx.all<GrantState>(
    'SELECT grant_id,status,ended_at FROM vault_grants ORDER BY grant_id'
  );
  for (const grant of grants) {
    if (
      !grant.grant_id ||
      !(
        ((grant.status === 'active' || grant.status === 'expired') && grant.ended_at === null) ||
        ((grant.status === 'revoked' || grant.status === 'expired') &&
          grant.ended_at !== null &&
          Number.isFinite(Date.parse(grant.ended_at)))
      )
    )
      throw new Error('Vault grant ending is inconsistent.');
  }
  return grants;
}
function grantsToEnd(copy: GrantState[], current: GrantState[]) {
  const merged = new Map(copy.map((row) => [row.grant_id, row]));
  for (const live of current) {
    if (!savedEndingWins(merged.get(live.grant_id), live)) merged.set(live.grant_id, live);
  }
  return [...merged.values()]
    .filter((row) => row.status === 'active' && row.ended_at === null)
    .map((row) => row.grant_id);
}

/** Bind both verified grant histories, not just the number still active when the merge ends grants. */
export function projectWorkspaceGrantEndCount(input: {
  readonly copy: StorageReadTx;
  readonly current: StorageReadTx | null | undefined;
}): { readonly activeGrantCountToEnd: number; readonly grantDigest: string } | null {
  if (!input.current) return null;
  try {
    if (!hasReadableEndingActors(input.copy) || !hasReadableEndingActors(input.current))
      return null;
    const copy = grantStates(input.copy);
    const current = grantStates(input.current);
    return {
      activeGrantCountToEnd: grantsToEnd(copy, current).length,
      grantDigest: sha256CanonicalJson({ copy, current }),
    };
  } catch {
    return null;
  }
}

function ended(row: Pick<Ending, 'status' | 'ended_at'>) {
  return row.status === 'revoked' || row.ended_at !== null;
}
type ItemState = Pick<Item, 'status' | 'ended_at' | 'current_version'>;
function version(item: ItemState) {
  return item.status === 'unbound' ? 0 : item.current_version;
}
function destinations(left: string | null, right: string | null) {
  if (left === null) return right;
  if (right === null) return left;
  const list = (s: string): string[] => {
    const values: unknown = JSON.parse(s);
    if (!Array.isArray(values) || !values.every((value) => typeof value === 'string'))
      throw new Error('Invalid Vault destinations.');
    return values;
  };
  const allowed = new Set(list(right));
  return JSON.stringify(list(left).filter((value) => allowed.has(value)));
}

/** Both preview and merge select a withdrawal first, then the latest version, live on a tie. */
function selectedItem<T extends ItemState>(saved: T | undefined, live: T): T {
  if (!saved) return live;
  if (ended(saved) || ended(live)) {
    if (!ended(live)) return saved;
    if (!ended(saved)) return live;
    return saved.ended_at && (!live.ended_at || saved.ended_at < live.ended_at) ? saved : live;
  }
  return version(live) >= version(saved) ? live : saved;
}

function choose(saved: Item | undefined, live: Item) {
  const winner = selectedItem(saved, live);
  if (!saved || ended(winner)) return winner;
  if (version(saved) >= version(live)) {
    winner.workers_may_hold = live.workers_may_hold === 1 && saved.workers_may_hold === 1 ? 1 : 0;
    winner.people_may_see = live.people_may_see === 1 && saved.people_may_see === 1 ? 1 : 0;
    if (live.expires_at && (!saved.expires_at || live.expires_at < saved.expires_at))
      winner.expires_at = live.expires_at;
    else winner.expires_at = saved.expires_at;
    winner.destinations_json = destinations(live.destinations_json, saved.destinations_json);
  }
  if (live.login_quarantined === 1 || saved.login_quarantined === 1) winner.login_quarantined = 1;
  return winner;
}

type ContentState = ItemState & { reference_id: string; material_version: number | null };

/** The Vault family verifier owns integrity checks. The projection never loads an encrypted value or key. */
function contentStates(tx: StorageReadTx) {
  const result = new Map<string, ContentState>();
  for (const row of tx.all<ContentState>(`SELECT r.reference_id, r.status, r.ended_at, r.current_version, m.material_version
    FROM vault_references r LEFT JOIN vault_material m ON m.reference_id = r.reference_id`)) {
    if (row.material_version !== null && row.material_version !== row.current_version)
      throw new Error('Vault value version does not match its item.');
    result.set(row.reference_id, row);
  }
  return result;
}

export interface WorkspaceSavedSecrets {
  readonly savedSecrets: 'current' | 'copy' | 'unknown';
  /** Only the selected copy can answer this. Bound content proves neither a key nor access. */
  readonly hasCopiedSecretContent: boolean | null;
  readonly usableCopyOnlySecretCount: number | null;
  readonly missingCopySecretContentCount: number | null;
  readonly regainedSecretContentCount: number | null;
  readonly withdrawnByCopySecretCount: number | null;
  readonly replacedByCopySecretCount: number | null;
  readonly missingCurrentSecretContentCount: number | null;
}

/** Pass verified private transactions. Null means confirmed unreadable under the existing damage review; undefined means no proof. */
export function projectWorkspaceSavedSecrets(input: {
  readonly copy: StorageReadTx;
  readonly current: StorageReadTx | null | undefined;
}): WorkspaceSavedSecrets {
  const unknown = {
    savedSecrets: 'unknown',
    hasCopiedSecretContent: null,
    usableCopyOnlySecretCount: null,
    missingCopySecretContentCount: null,
    regainedSecretContentCount: null,
    withdrawnByCopySecretCount: null,
    replacedByCopySecretCount: null,
    missingCurrentSecretContentCount: null,
  } as const;
  if (input.current === undefined) return unknown;
  try {
    if (
      !hasReadableEndingActors(input.copy) ||
      (input.current && !hasReadableEndingActors(input.current))
    )
      return unknown;
    const copy = contentStates(input.copy);
    const current = input.current && contentStates(input.current);
    let hasCopiedSecretContent = false;
    const counts = {
      usableCopyOnlySecretCount: 0,
      missingCopySecretContentCount: 0,
      regainedSecretContentCount: 0,
      withdrawnByCopySecretCount: 0,
      replacedByCopySecretCount: 0,
      missingCurrentSecretContentCount: 0,
    };
    for (const id of new Set([...copy.keys(), ...(current?.keys() ?? [])])) {
      const saved = copy.get(id);
      const live = current?.get(id);
      const winner = live ? selectedItem(saved, live) : saved!;
      if (ended(winner)) {
        if (live && !ended(live)) counts.withdrawnByCopySecretCount++;
      } else if (winner === live) {
        // A tie keeps the live row even if its material is missing. No fallback to the copy.
        if (live.status === 'active' && live.material_version === null)
          counts.missingCurrentSecretContentCount++;
      } else if (winner.status === 'unbound' || winner.material_version === null) {
        if (live?.status !== 'unbound') counts.missingCopySecretContentCount++;
      } else if (!live) {
        if (winner.status === 'active') hasCopiedSecretContent = true;
        counts.usableCopyOnlySecretCount++;
      } else if (live.status === 'unbound' || live.material_version === null)
        counts.regainedSecretContentCount++;
      else counts.replacedByCopySecretCount++;
    }
    return current
      ? { savedSecrets: 'current', hasCopiedSecretContent: null, ...counts }
      : {
          ...unknown,
          savedSecrets: 'copy',
          hasCopiedSecretContent,
          missingCopySecretContentCount: counts.missingCopySecretContentCount,
        };
  } catch {
    // A query failure is not proof that the owner accepted restoring from the copy.
    return unknown;
  }
}

function value(tx: StorageReadTx, id: string) {
  return tx.get<Value>(
    `SELECT material_version,format_version,nonce,ciphertext,created_at, ${SESSION_COLUMNS} FROM vault_material m WHERE reference_id=?`,
    id
  );
}

function extractWorkerEpochs(tx: StorageReadTx): { hostId: string; physicalEpoch: string }[] {
  return tx.all<{ hostId: string; physicalEpoch: string }>(
    `SELECT DISTINCT json_extract(holder_place_json,'$.hostId') AS hostId,
       json_extract(holder_place_json,'$.physicalEpoch') AS physicalEpoch
     FROM vault_use_records
     WHERE holder_ended_at IS NULL
       AND json_extract(holder_place_json,'$.kind')='worker'
       AND json_extract(holder_place_json,'$.hostId') IS NOT NULL
       AND json_extract(holder_place_json,'$.physicalEpoch') IS NOT NULL`
  );
}

/**
 * Pure read-only Vault reset projection for one Workspace restore (M2 -> M1 and P).
 * Computes the exact grants that will end, withdrawals preserved from live state, unbound items,
 * open holders, and whether post-restore confirmation is required, without mutating any DB.
 */
export function projectWorkspaceVaultRestoreReset(input: {
  readonly copy: StorageReadTx;
  readonly replaced: StorageReadTx | null;
  readonly backupStartedAt: string;
  readonly unreadableReason?: string | undefined;
}): VaultRestoreResetProjection {
  const { copy, replaced, backupStartedAt } = input;
  const unreadableOwners: { owner: string; reason: string }[] = [];
  if (!hasReadableEndingActors(copy)) {
    return {
      scope: 'workspace',
      status: 'unknown',
      endedGrantIds: [],
      endedShareIds: [],
      unboundReferenceIds: [],
      preservedWithdrawalReferenceIds: [],
      openHolderUseIds: [],
      excludedHostEpochs: [],
      confirmationRequired: true,
      unknownSince: backupStartedAt,
      unreadableOwners: [
        { owner: 'workspace:backup', reason: 'Unreadable backup Vault ending actor' },
      ],
    };
  }
  const readableReplaced = replaced && hasReadableEndingActors(replaced) ? replaced : null;
  if (!readableReplaced) {
    unreadableOwners.push({
      owner: 'workspace:replaced',
      reason:
        input.unreadableReason ??
        (replaced ? 'Unreadable Vault ending actor' : 'Replaced Vault unavailable'),
    });
  }

  const endedGrantIds = grantsToEnd(
    grantStates(copy),
    readableReplaced ? grantStates(readableReplaced) : []
  );
  const unboundReferenceIds = new Set<string>();
  const preservedWithdrawalReferenceIds = new Set<string>();
  const openHolderUseIds = new Set<string>();
  const epochMap = new Map<string, { hostId: string; physicalEpoch: string }>();

  const savedItems = contentStates(copy);
  const liveItems = readableReplaced
    ? contentStates(readableReplaced)
    : new Map<string, ContentState>();

  const allRefIds = new Set<string>([...savedItems.keys(), ...liveItems.keys()]);
  for (const id of allRefIds) {
    const saved = savedItems.get(id);
    const live = liveItems.get(id);
    const winner = live ? selectedItem(saved, live) : saved!;
    if (live && ended(live) && (!saved || !ended(saved))) {
      preservedWithdrawalReferenceIds.add(id);
    }
    if (ended(winner)) continue;
    if (winner.status === 'unbound' || winner.material_version === null)
      unboundReferenceIds.add(id);
  }

  const collectHolders = (tx: StorageReadTx) => {
    for (const use of rows<
      Row & { use_id: string; holder_kind: string | null; holder_ended_at: string | null }
    >(tx, 'vault_use_records', 'use_id')) {
      if (use.holder_kind !== null && use.holder_ended_at === null) {
        openHolderUseIds.add(use.use_id);
      }
    }
    for (const epoch of extractWorkerEpochs(tx)) {
      epochMap.set(`${epoch.hostId}\0${epoch.physicalEpoch}`, epoch);
    }
  };
  collectHolders(copy);
  if (readableReplaced) collectHolders(readableReplaced);

  const confirmationRequired = unreadableOwners.length > 0;
  return {
    scope: 'workspace',
    status: confirmationRequired ? 'confirmation_required' : 'ready',
    endedGrantIds: [...endedGrantIds].sort(),
    endedShareIds: [],
    unboundReferenceIds: [...unboundReferenceIds].sort(),
    preservedWithdrawalReferenceIds: [...preservedWithdrawalReferenceIds].sort(),
    openHolderUseIds: [...openHolderUseIds].sort(),
    excludedHostEpochs: [...epochMap.values()],
    confirmationRequired,
    unknownSince: confirmationRequired ? backupStartedAt : null,
    unreadableOwners,
  };
}

/**
 * Pure read-only Vault reset projection for whole-deployment restore (M2 -> M1 and P).
 * Aggregates Server, User (including shares ended on whole restore), and Workspace Vault stores.
 */
export function projectWholeDeploymentVaultRestoreReset(input: {
  readonly backupStartedAt: string;
  readonly stores: readonly {
    readonly owner: string;
    readonly kind: 'core' | 'user' | 'workspace';
    readonly copy: StorageReadTx;
    readonly replaced: StorageReadTx | null;
    readonly unreadableReason?: string | undefined;
  }[];
}): VaultRestoreResetProjection {
  const endedGrantIds = new Set<string>();
  const endedShareIds = new Set<string>();
  const unboundReferenceIds = new Set<string>();
  const preservedWithdrawalReferenceIds = new Set<string>();
  const openHolderUseIds = new Set<string>();
  const epochMap = new Map<string, { hostId: string; physicalEpoch: string }>();
  const unreadableOwners: { owner: string; reason: string }[] = [];

  for (const store of input.stores) {
    const sub = projectWorkspaceVaultRestoreReset({
      copy: store.copy,
      replaced: store.replaced,
      backupStartedAt: input.backupStartedAt,
      unreadableReason: store.unreadableReason,
    });
    for (const id of sub.endedGrantIds) endedGrantIds.add(id);
    for (const id of sub.unboundReferenceIds) unboundReferenceIds.add(id);
    for (const id of sub.preservedWithdrawalReferenceIds) preservedWithdrawalReferenceIds.add(id);
    for (const id of sub.openHolderUseIds) openHolderUseIds.add(id);
    for (const epoch of sub.excludedHostEpochs) {
      epochMap.set(`${epoch.hostId}\0${epoch.physicalEpoch}`, epoch);
    }
    for (const unread of sub.unreadableOwners) {
      unreadableOwners.push({ owner: store.owner, reason: unread.reason });
    }
    if (store.kind === 'user') {
      for (const share of rows<Row & { share_id: string; ended_at: string | null }>(
        store.copy,
        'vault_shares',
        'share_id'
      )) {
        if (share.ended_at === null) endedShareIds.add(share.share_id);
      }
      if (store.replaced && hasReadableEndingActors(store.replaced)) {
        for (const share of rows<Row & { share_id: string; ended_at: string | null }>(
          store.replaced,
          'vault_shares',
          'share_id'
        )) {
          if (share.ended_at === null) endedShareIds.add(share.share_id);
        }
      }
    }
  }

  const confirmationRequired = unreadableOwners.length > 0;
  return {
    scope: 'deployment',
    status: confirmationRequired ? 'confirmation_required' : 'ready',
    endedGrantIds: [...endedGrantIds].sort(),
    endedShareIds: [...endedShareIds].sort(),
    unboundReferenceIds: [...unboundReferenceIds].sort(),
    preservedWithdrawalReferenceIds: [...preservedWithdrawalReferenceIds].sort(),
    openHolderUseIds: [...openHolderUseIds].sort(),
    excludedHostEpochs: [...epochMap.values()],
    confirmationRequired,
    unknownSince: confirmationRequired ? input.backupStartedAt : null,
    unreadableOwners,
  };
}

/** Both handles stay inside the caller's private restore. No key or decrypted value is needed. */
export function keepCurrentVault(
  copy: StorageWriteTx,
  replaced: StorageReadTx | null,
  options: Restore
) {
  verifySessionFieldOwners(copy);
  if (replaced) {
    verifySessionFieldOwners(replaced);
    for (const live of rows<Item>(replaced, 'vault_references', 'reference_id')) {
      // The Server rotation owner selects the value, transition prefix and live receipts together.
      if (live.owner_scope === 'server' && live.secret_kind === 'mcp-credential') continue;
      const id = live.reference_id;
      const saved = copy.get<Item>('SELECT * FROM vault_references WHERE reference_id=?', id);
      const winner = choose(saved, live);
      writeRestoredVaultRow(copy, 'vault_references', winner);
      if (winner !== live) continue;
      const current = !ended(live) && live.status === 'active' ? value(replaced, id) : undefined;
      if (current) {
        const previous =
          saved?.current_version === current.material_version ? value(copy, id) : undefined;
        if (
          current.material_version !== live.current_version ||
          (previous && previous.material_version !== current.material_version)
        )
          throw new Error('Vault value version does not match its item.');
        const session = readVaultSession(replaced, id, current);
        writeVaultValue(
          copy,
          id,
          current.material_version,
          {
            formatVersion: current.format_version,
            nonce: current.nonce,
            ciphertext: current.ciphertext,
          },
          current.created_at,
          previous ? restoredSession(session, readVaultSession(copy, id, previous)) : session
        );
      } else deleteVaultValue(copy, id);
    }
    for (const live of rows<Ending>(replaced, 'vault_grants', 'grant_id')) {
      const saved = copy.get<Ending>('SELECT * FROM vault_grants WHERE grant_id=?', live.grant_id);
      if (saved && savedEndingWins(saved, live)) {
        live.ended_at = saved.ended_at;
        live.ended_reason = saved.ended_reason;
        live.ended_by_json = saved.ended_by_json;
        live.status = saved.status;
      }
      writeRestoredVaultRow(copy, 'vault_grants', live);
    }
    for (const live of rows<Row>(replaced, 'vault_use_records', 'use_id')) {
      const saved = copy.get<Row>('SELECT * FROM vault_use_records WHERE use_id=?', live.use_id);
      if (saved) {
        // A portable history has no knowledge of a holder. Keep the original evidence if present.
        if (live.holder_end_proof === 'not-followed' && saved.holder_end_proof !== 'not-followed')
          live.holder_end_proof = null;
        for (const key of Object.keys(live)) {
          if (key === 'holder_end_proof' && saved[key] === 'not-followed') continue;
          live[key] ??= saved[key] ?? null;
        }
      }
      writeRestoredVaultRow(copy, 'vault_use_records', live);
    }
  }
  // A whole-deployment restore can have no readable predecessor or Workspace copy verifier.
  for (const grant of rows<Row & VaultGrantRow>(copy, 'vault_grants', 'grant_id'))
    mapVaultGrantRow({ ...grant, schemaVersion: grant.schema_version });
  endRestoredGrants(copy, options.restoreId, options.now);
  const unbound: string[] = [];
  for (const item of rows<Item>(copy, 'vault_references', 'reference_id')) {
    const id = item.reference_id;
    if (!ended(item) && options.endItem?.(item)) {
      writeRestoredVaultRow(copy, 'vault_references', {
        ...item,
        status: 'revoked',
        ended_at: options.now,
        updated_at: options.now,
        ended_reason: 'restore',
        ended_by_json: JSON.stringify(restoreActor(options.restoreId)),
      });
      deleteVaultValue(copy, id);
      continue;
    }
    if (ended(item) || item.status === 'unbound') {
      deleteVaultValue(copy, id);
      if (!ended(item)) unbound.push(id);
      if (ended(item) && item.status !== 'revoked')
        writeRestoredVaultRow(copy, 'vault_references', { ...item, status: 'revoked' });
      continue;
    }
    const material = value(copy, id);
    if (material) {
      if (material.material_version !== item.current_version)
        throw new Error('Vault value version does not match its item.');
      readVaultSession(copy, id, material);
      continue;
    }
    writeRestoredVaultRow(copy, 'vault_references', {
      ...item,
      status: 'unbound',
      current_version: 0,
      backend_locator: null,
    });
    unbound.push(id);
  }
  return unbound;
}

/** Keeps share ending history across whole-deployment restore and ends every remaining active share. */
export function keepShareHistory(
  copy: StorageWriteTx,
  replaced: StorageReadTx | null,
  options: Restore
) {
  if (replaced) {
    for (const live of rows<Row>(replaced, 'vault_shares', 'share_id')) {
      const saved = copy.get<{ ended_at: string | null }>(
        'SELECT ended_at FROM vault_shares WHERE share_id=?',
        live.share_id
      );
      if (saved?.ended_at && (!live.ended_at || saved.ended_at <= live.ended_at)) continue;
      writeRestoredVaultRow(copy, 'vault_shares', live);
    }
  }
  endRestoredShares(copy, options.restoreId, options.now);
}
