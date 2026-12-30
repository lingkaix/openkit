import { isDeepStrictEqual } from 'node:util';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import {
  MAX_VAULT_FIELDS_COUNT,
  parseVaultFieldsDeclarationJson,
  type SealedValue,
  SINGLE_CONCEALED_VALUE_FIELDS,
  type VaultSession,
  type VaultSessionRow,
  VaultSessionSchema,
} from './vault-native-codecs.js';

// Project only structural validity for non-opening reads and copy verification.
export const VALID_SEALED_VALUE = `m.format_version=1 AND typeof(m.nonce)='blob' AND length(m.nonce)=12
    AND typeof(m.ciphertext)='blob' AND length(m.ciphertext)>=16`;

const SESSION_VALUES =
  'verified_account, session_expires_at, session_invalidated_at, login_version, login_started_at';
export const SESSION_COLUMNS = `${SESSION_VALUES}, m.created_at AS material_created_at,
  EXISTS(SELECT 1 FROM vault_session_fields sf WHERE sf.reference_id=m.reference_id) AS has_session_fields`;

/** Both restore paths check the relation even when there is no material to visit. */
export function verifySessionFieldOwners(tx: StorageReadTx) {
  if (
    tx.get(`SELECT 1 FROM vault_session_fields f LEFT JOIN vault_material m USING(reference_id)
    LEFT JOIN vault_references r ON r.reference_id=f.reference_id AND r.current_version=f.material_version
    WHERE r.reference_id IS NULL OR m.login_version IS NULL OR f.material_version<>m.material_version LIMIT 1`)
  )
    throw new Error('Vault session fields have no matching current material.');
}

function checkLogin(
  tx: StorageReadTx,
  id: string,
  version: number | null,
  written: string | null,
  login: NonNullable<VaultSession['login']>
) {
  const item = tx.get<{ current_version: number; fields_json: string | null }>(
    'SELECT current_version, fields_json FROM vault_references WHERE reference_id=?',
    id
  );
  if (
    !item ||
    version !== item.current_version ||
    login.loginVersion > version ||
    !written ||
    !Number.isFinite(Date.parse(written)) ||
    Date.parse(login.loginStartedAt) > Date.parse(written) ||
    (login.loginVersion === version && login.loginStartedAt !== written)
  )
    throw new Error('Vault login does not match its material version.');
  const fields =
    item.fields_json === null
      ? SINGLE_CONCEALED_VALUE_FIELDS
      : parseVaultFieldsDeclarationJson(item.fields_json);
  const names = new Set(login.fields.map((field) => field.id));
  if (
    names.size !== login.fields.length ||
    names.size !== fields.length ||
    fields.some((field) => !names.has(field.id))
  )
    throw new Error('Vault login does not match its declared fields.');
}

/** Read deadlines without loading a secret. No caller can infer a missing deadline row. */
export function readVaultSession(
  tx: StorageReadTx,
  id: string,
  row: VaultSessionRow
): VaultSession | null {
  const {
    verified_account: verifiedAccount,
    session_expires_at: expiresAt,
    session_invalidated_at: invalidatedAt,
    login_version: loginVersion,
    login_started_at: loginStartedAt,
  } = row;
  const ordinary = loginVersion === null && loginStartedAt === null && row.has_session_fields === 0;
  if (ordinary && verifiedAccount === null && expiresAt === null && invalidatedAt === null)
    return null;
  const login = ordinary
    ? null
    : {
        loginVersion,
        loginStartedAt,
        fields: tx
          .all<{ id: string; required: number; expiresAt: string | null; version: number }>(
            `SELECT field_id AS id, required, expires_at AS expiresAt, material_version AS version
      FROM vault_session_fields WHERE reference_id=? ORDER BY field_id LIMIT ?`,
            id,
            MAX_VAULT_FIELDS_COUNT + 1
          )
          .map(({ id, required, expiresAt, version }) => {
            if (version !== row.material_version || (required !== 0 && required !== 1))
              throw new Error('Invalid Vault session field.');
            return { id, required: required === 1, expiresAt };
          }),
      };
  const session = VaultSessionSchema.parse({ verifiedAccount, expiresAt, invalidatedAt, login });
  if (session.login)
    checkLogin(tx, id, row.material_version, row.material_created_at, session.login);
  return session;
}

/** On the same version, either side can prove a rejection. Neither can change the login. */
export function restoredSession(current: VaultSession | null, copy: VaultSession | null) {
  if (
    (current?.verifiedAccount ?? null) !== (copy?.verifiedAccount ?? null) ||
    (current?.expiresAt ?? null) !== (copy?.expiresAt ?? null) ||
    !isDeepStrictEqual(current?.login ?? null, copy?.login ?? null)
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
  const login = session?.login;
  if (login) checkLogin(tx, referenceId, version, now, login);
  clearSessionFields(tx, referenceId);
  tx.run(
    `INSERT INTO vault_material (reference_id, material_version, format_version, nonce, ciphertext, created_at, ${SESSION_VALUES})
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(reference_id) DO UPDATE SET
    material_version=excluded.material_version, format_version=excluded.format_version,
    nonce=excluded.nonce, ciphertext=excluded.ciphertext, created_at=excluded.created_at,
    verified_account=excluded.verified_account,session_expires_at=excluded.session_expires_at,
    session_invalidated_at=excluded.session_invalidated_at,
    login_version=excluded.login_version,login_started_at=excluded.login_started_at`,
    referenceId,
    version,
    sealed.formatVersion,
    sealed.nonce,
    sealed.ciphertext,
    now,
    session?.verifiedAccount ?? null,
    session?.expiresAt ?? null,
    session?.invalidatedAt ?? null,
    login?.loginVersion ?? null,
    login?.loginStartedAt ?? null
  );
  if (login)
    for (const field of login.fields) {
      tx.run(
        `INSERT INTO vault_session_fields (reference_id,material_version,field_id,required,expires_at)
      VALUES (?,?,?,?,?)`,
        referenceId,
        version,
        field.id,
        field.required ? 1 : 0,
        field.expiresAt
      );
    }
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

function clearSessionFields(tx: StorageWriteTx, referenceId: string) {
  tx.run('DELETE FROM vault_session_fields WHERE reference_id = ?', referenceId);
}

export function deleteVaultValue(tx: StorageWriteTx, referenceId: string) {
  clearSessionFields(tx, referenceId);
  tx.run('DELETE FROM vault_material WHERE reference_id = ?', referenceId);
}

/** The caller owns an unpublished portable copy and vacuums it before release. */
export function clearCopiedVaultValues(copy: { exec(sql: string): unknown }) {
  copy.exec('DELETE FROM vault_session_fields; DELETE FROM vault_material');
}
