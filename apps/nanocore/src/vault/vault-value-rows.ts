import type { StorageWriteTx } from '../storage/control-store.js';
import type { SealedValue } from './vault-native-codecs.js';

/** The reference and its version are decided by the same owner transaction. */
export function writeVaultValue(
  tx: StorageWriteTx,
  referenceId: string,
  version: number,
  sealed: SealedValue,
  now: string
) {
  tx.run(
    `INSERT INTO vault_material (reference_id, material_version, format_version, nonce, ciphertext, created_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(reference_id) DO UPDATE SET
    material_version=excluded.material_version, format_version=excluded.format_version,
    nonce=excluded.nonce, ciphertext=excluded.ciphertext, created_at=excluded.created_at`,
    referenceId,
    version,
    sealed.formatVersion,
    sealed.nonce,
    sealed.ciphertext,
    now
  );
}

export function deleteVaultValue(tx: StorageWriteTx, referenceId: string) {
  tx.run('DELETE FROM vault_material WHERE reference_id = ?', referenceId);
}

/** The caller owns an unpublished portable copy and vacuums it before release. */
export function clearCopiedVaultValues(copy: { exec(sql: string): unknown }) {
  copy.exec('DELETE FROM vault_material');
}
