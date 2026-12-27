import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import { endRestoredGrants, writeRestoredVaultRow } from './vault-storage.js';
import { deleteVaultValue, writeVaultValue } from './vault-value-rows.js';

export function workspaceVaultRestoreId(workspaceId: string, userId: string, requestId: string) {
  return sha256CanonicalJson({ workspaceId, userId, requestId });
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
type Value = {
  material_version: number;
  format_version: 1;
  nonce: Buffer<ArrayBuffer>;
  ciphertext: Buffer<ArrayBuffer>;
  created_at: string;
};

interface Restore {
  now: string;
  restoreId: string;
}

// The three owners have different columns. Keep the row intact and page by immutable ID.
function* rows<T extends Row>(
  tx: StorageReadTx,
  table: 'vault_references' | 'vault_grants' | 'vault_use_records',
  id: 'reference_id' | 'grant_id' | 'use_id'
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

function ended(row: Ending) {
  return row.status === 'revoked' || row.ended_at !== null;
}
function version(item: Item) {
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

function choose(saved: Item | undefined, live: Item) {
  if (!saved) return live;
  if (ended(saved) || ended(live)) {
    if (!ended(live)) return saved;
    if (!ended(saved)) return live;
    return saved.ended_at && (!live.ended_at || saved.ended_at < live.ended_at) ? saved : live;
  }
  const winner = version(live) >= version(saved) ? live : saved;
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

function value(tx: StorageReadTx, id: string) {
  return tx.get<Value>(
    'SELECT material_version,format_version,nonce,ciphertext,created_at FROM vault_material WHERE reference_id=?',
    id
  );
}

/** Both handles stay inside the caller's private restore. No key or decrypted value is needed. */
export function keepCurrentVault(
  copy: StorageWriteTx,
  replaced: StorageReadTx | null,
  options: Restore
) {
  if (replaced) {
    for (const live of rows<Item>(replaced, 'vault_references', 'reference_id')) {
      const id = live.reference_id;
      const saved = copy.get<Item>('SELECT * FROM vault_references WHERE reference_id=?', id);
      const winner = choose(saved, live);
      writeRestoredVaultRow(copy, 'vault_references', winner);
      if (winner !== live) continue;
      const current = !ended(live) && live.status === 'active' ? value(replaced, id) : undefined;
      if (current)
        writeVaultValue(
          copy,
          id,
          current.material_version,
          {
            formatVersion: current.format_version,
            nonce: current.nonce,
            ciphertext: current.ciphertext,
          },
          current.created_at
        );
      else deleteVaultValue(copy, id);
    }
    for (const live of rows<Ending>(replaced, 'vault_grants', 'grant_id')) {
      const saved = copy.get<Ending>('SELECT * FROM vault_grants WHERE grant_id=?', live.grant_id);
      if (saved?.ended_at && (!live.ended_at || saved.ended_at < live.ended_at)) {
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
  endRestoredGrants(copy, options.restoreId, options.now);
  const unbound: string[] = [];
  for (const item of rows<Item>(copy, 'vault_references', 'reference_id')) {
    const id = item.reference_id;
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
