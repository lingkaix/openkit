import type { StorageWriteTx } from '../storage/control-store.js';
import { type SealedValue, type VaultSession, VaultSessionSchema } from './vault-native-codecs.js';

// Project only structural validity for non-opening reads and copy verification.
export const VALID_SEALED_VALUE = `m.format_version=1 AND typeof(m.nonce)='blob' AND length(m.nonce)=12
    AND typeof(m.ciphertext)='blob' AND length(m.ciphertext)>=16`;

export const SESSION_COLUMNS = 'verified_account, session_expires_at, session_invalidated_at';

/** On the same version, either side can prove a rejection. Neither can change the login. */
export function restoredSession(current: VaultSession | null, copy: VaultSession | null) {
  if (
    (current?.verifiedAccount ?? null) !== (copy?.verifiedAccount ?? null) ||
    (current?.expiresAt ?? null) !== (copy?.expiresAt ?? null)
  ) {
    throw new Error('Inconsistent Vault session identity or deadline for the same version.');
  }
  if (
    copy?.invalidatedAt &&
    (!current?.invalidatedAt || copy.invalidatedAt < current.invalidatedAt)
  )
    return copy;
  return current;
}

/** The reference and its version are decided by the same owner transaction. */
export function writeVaultValue(
  tx: StorageWriteTx,
  referenceId: string,
  version: number,
  sealed: SealedValue,
  now: string,
  session: VaultSession | null = null
) {
  if (session !== null) VaultSessionSchema.parse(session);
  tx.run(
    `INSERT INTO vault_material (reference_id, material_version, format_version, nonce, ciphertext, created_at, ${SESSION_COLUMNS})
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(reference_id) DO UPDATE SET
    material_version=excluded.material_version, format_version=excluded.format_version,
    nonce=excluded.nonce, ciphertext=excluded.ciphertext, created_at=excluded.created_at,
    verified_account=excluded.verified_account,session_expires_at=excluded.session_expires_at,
    session_invalidated_at=excluded.session_invalidated_at`,
    referenceId,
    version,
    sealed.formatVersion,
    sealed.nonce,
    sealed.ciphertext,
    now,
    session?.verifiedAccount ?? null,
    session?.expiresAt ?? null,
    session?.invalidatedAt ?? null
  );
}

/** Record the first proved rejection without changing the version or its sealed fields. */
export function invalidateVaultValue(
  tx: StorageWriteTx,
  referenceId: string,
  version: number,
  now: string
) {
  return (
    tx.run(
      `UPDATE vault_material SET session_invalidated_at=?
      WHERE reference_id=? AND material_version=? AND session_invalidated_at IS NULL`,
      now,
      referenceId,
      version
    ).changes === 1
  );
}

export function deleteVaultValue(tx: StorageWriteTx, referenceId: string) {
  tx.run('DELETE FROM vault_material WHERE reference_id = ?', referenceId);
}

/** The caller owns an unpublished portable copy and vacuums it before release. */
export function clearCopiedVaultValues(copy: { exec(sql: string): unknown }) {
  copy.exec('DELETE FROM vault_material');
}
