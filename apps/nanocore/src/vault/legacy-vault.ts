import { lstatSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isEntityId, readRetainedV1 } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { removeTree } from '../storage/stored-trees.js';
import {
  assertVaultEntryMetadata,
  VaultBackendError,
  type VaultEntryMetadata,
} from './vault-backend.js';
import {
  openEncryptedFileVaultEntry,
  readEncryptedFileVaultEntry,
  readEncryptedFileVaultText,
  syncEncryptedFileVaultDirectory,
  verifyEncryptedFileVaultKey,
} from './vault-encrypted-file-store.js';
import { openMaterial, sealMaterial } from './vault-material.js';
import type { VaultMove, VaultStoredItem } from './vault-storage.js';
import { assertEncryptedFileVaultDirectory } from './vault-store-directory.js';

const SAFE_REFERENCE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const ENTRY_FILE_PATTERN = /^([1-9][0-9]*)\.enc$/;
const ENTRY_TEMP_FILE_PATTERN =
  /^\.([1-9][0-9]*)\.enc\.([1-9][0-9]*)(?:\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\.tmp$/;

/** Exact durable encrypted-file reference state. */
interface EncryptedFileReferenceState {
  /** Retained reference-state format selected before field decoding. */
  readonly schemaVersion: 1;
  /** Current material version. */
  readonly currentVersion: number;
  /** Exact non-secret owner metadata. */
  readonly metadata: VaultEntryMetadata;
  /** Reference id bound to this state file path. */
  readonly referenceId: string;
  /** True after material destruction commits. */
  readonly revoked: boolean;
  /** Prior-version expiration timestamps. */
  readonly versionExpirations: Record<string, string>;
  /** Number of material versions created for the reference. */
  readonly versionCount: number;
  /** Canonical timestamp for the latest state change. */
  readonly updatedAt: string;
}

/** Reads whose secret a reference holds, or null when it holds something that does not tell it. */
function ownerOfReference(
  storeDir: string,
  referenceId: string
): Partial<VaultEntryMetadata> | null {
  try {
    const state = readReferenceState(storeDir, referenceId);
    if (state) return state.metadata;
  } catch {
    // Each version tells it as well.
  }
  const names = readdirSync(referenceDir(storeDir, referenceId));
  for (const sourceFileName of names) {
    const version = (ENTRY_FILE_PATTERN.exec(sourceFileName) ??
      ENTRY_TEMP_FILE_PATTERN.exec(sourceFileName))?.[1];
    if (!version) continue;
    try {
      return readEncryptedFileVaultEntry({
        storeDir,
        referenceId,
        version: Number(version),
        sourceFileName,
      }).metadata;
    } catch {
      // Another version can still tell it.
    }
  }
  return names.length === 0 ? {} : null;
}

function readReferenceState(
  storeDir: string,
  referenceId: string
): EncryptedFileReferenceState | undefined {
  const path = statePath(storeDir, referenceId);
  if (!pathExistsWithoutFollowing(path)) {
    return undefined;
  }

  const value: unknown = JSON.parse(readEncryptedFileVaultText(path));
  readRetainedV1(value, () => undefined);
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      'schemaVersion',
      'currentVersion',
      'metadata',
      'referenceId',
      'revoked',
      'updatedAt',
      'versionCount',
      'versionExpirations',
    ])
  ) {
    throw unavailable('Encrypted-file vault state is invalid.');
  }
  try {
    assertVaultEntryMetadata(value.metadata as VaultEntryMetadata);
  } catch (cause) {
    throw new VaultBackendError('backend-unavailable', 'Encrypted-file vault state is invalid.', {
      cause,
    });
  }
  if (
    !Number.isSafeInteger(value.currentVersion) ||
    (value.currentVersion as number) < 1 ||
    value.currentVersion !== value.versionCount ||
    value.referenceId !== referenceId ||
    typeof value.revoked !== 'boolean' ||
    !isCanonicalTimestamp(value.updatedAt) ||
    !isExpirations(value.versionExpirations) ||
    !hasExactExpirationVersions(
      value.versionExpirations as Record<string, string>,
      value.currentVersion as number
    )
  ) {
    throw unavailable('Encrypted-file vault state is invalid.');
  }
  return value as unknown as EncryptedFileReferenceState;
}

function hasExactExpirationVersions(
  expirations: Record<string, string>,
  currentVersion: number
): boolean {
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) {
    return false;
  }

  const actual = Object.keys(expirations);
  if (actual.length !== currentVersion - 1) {
    return false;
  }

  return actual.every((key) => {
    const version = parseCanonicalPositiveInteger(key);
    return version !== undefined && version < currentVersion;
  });
}

function isExpirations(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([version, expiresAt]) =>
        parseCanonicalPositiveInteger(version) !== undefined && isCanonicalTimestamp(expiresAt)
    )
  );
}

function parseCanonicalPositiveInteger(value: string): number | undefined {
  if (!/^[1-9][0-9]*$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === value
    ? parsed
    : undefined;
}

function isCanonicalTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

/**
 * Checks whether a value is a non-array record.
 *
 * @param value Candidate value.
 * @returns True when the value is an object record.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a record has exactly the requested keys.
 *
 * @param value Record to inspect.
 * @param keys Required exact keys.
 * @returns True when no key is missing or extra.
 */
function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

/**
 * Returns one reference directory path.
 *
 * @param storeDir Vault store directory.
 * @param referenceId Stable reference id.
 * @returns Reference directory path.
 */
function referenceDir(storeDir: string, referenceId: string): string {
  return join(storeDir, 'entries', referenceId);
}

/**
 * Returns one reference state path.
 *
 * @param storeDir Vault store directory.
 * @param referenceId Stable reference id.
 * @returns State file path.
 */
function statePath(storeDir: string, referenceId: string): string {
  return join(referenceDir(storeDir, referenceId), 'state.json');
}

function assertReferenceDirectory(storeDir: string, referenceId: string): string {
  const canonicalStoreDir = assertEncryptedFileVaultDirectory(storeDir);
  const entriesDir = assertEncryptedFileVaultDirectory(join(canonicalStoreDir, 'entries'));
  return assertEncryptedFileVaultDirectory(join(entriesDir, referenceId));
}

function unavailable(message: string, options?: ErrorOptions): VaultBackendError {
  return new VaultBackendError('backend-unavailable', message, options);
}

function pathExistsWithoutFollowing(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/** A header, even for an empty store, remains the key check until Core commits its own. */
export function inspectLegacyVault(storeDir: string, key: Uint8Array) {
  if (!pathExistsWithoutFollowing(storeDir)) return { present: false, header: false, entries: [] };
  assertEncryptedFileVaultDirectory(storeDir);
  const header = pathExistsWithoutFollowing(join(storeDir, 'header.json'));
  if (header) verifyEncryptedFileVaultKey(storeDir, key);
  const dir = join(storeDir, 'entries');
  const entries = pathExistsWithoutFollowing(dir)
    ? readdirSync(assertEncryptedFileVaultDirectory(dir))
    : [];
  if (!header && entries.length) throw unavailable('The previous Vault requires its key check.');
  return { present: true, header, entries };
}

function sameOwner(metadata: Partial<VaultEntryMetadata>, owner: VaultEntryMetadata) {
  return (
    metadata.ownerScope === owner.ownerScope &&
    metadata.userId === owner.userId &&
    metadata.workspaceId === owner.workspaceId
  );
}

function checkedReference(storeDir: string, referenceId: string) {
  if (!isEntityId('vault', referenceId) || !SAFE_REFERENCE_ID_PATTERN.test(referenceId))
    throw unavailable('Invalid Vault identity.');
  return assertReferenceDirectory(storeDir, referenceId);
}

/** Only bad authenticated input or a missing entry can end an item. An inaccessible directory waits. */
export function convertLegacyValue(
  storeDir: string,
  key: Uint8Array,
  item: VaultStoredItem,
  now: string
): VaultMove['result'] | 'wait' | 'disputed' {
  const {
    referenceId,
    currentVersion: version,
    ownerScope,
    workspaceId,
    userId,
    secretKind,
  } = item.reference;
  const owner = {
    ownerScope,
    ...(workspaceId ? { workspaceId } : {}),
    ...(userId ? { userId } : {}),
  };
  const location = workspaceId ? `workspace/${workspaceId}` : userId ? `user/${userId}` : 'server';
  const damaged = { kind: 'damaged' } as const;
  if (
    item.locator !== `encrypted-file://${location}/vault/${referenceId}` &&
    !(userId && item.locator === null && item.reference.login)
  )
    return 'disputed';
  if (!pathExistsWithoutFollowing(referenceDir(storeDir, referenceId))) return damaged;
  checkedReference(storeDir, referenceId);
  // A disagreement about publication proves nothing about the committed entry itself.
  const state = readReferenceState(storeDir, referenceId);
  if (
    state &&
    (state.revoked || state.currentVersion > version || !sameOwner(state.metadata, owner))
  )
    return 'disputed';

  let entry: ReturnType<typeof readEncryptedFileVaultEntry>;
  let clear: Uint8Array;
  try {
    // The database can have committed while state.json still names the preceding version.
    entry = readEncryptedFileVaultEntry({ storeDir, referenceId, version });
    if (
      !sameOwner(entry.metadata, owner) ||
      !!entry.metadata.providerSubscriptionAccount !==
        (secretKind === 'provider-subscription-oauth')
    )
      return damaged;
    clear = openEncryptedFileVaultEntry(entry, key);
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof VaultBackendError ||
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    )
      return damaged;
    throw error;
  }
  try {
    if (
      Object.values(entry.associatedData.versionExpirations).some(
        (until) => Date.parse(until) > Date.parse(now)
      )
    )
      return 'wait';
    const identity = { ...entry.metadata, referenceId, version };
    const sealed = sealMaterial(key, identity, clear);
    const opened = openMaterial(key, identity, sealed);
    try {
      if (!opened.equals(clear)) throw unavailable('The Vault could not verify the moved value.');
    } finally {
      opened.fill(0);
    }
    return {
      kind: 'moved',
      sealed: {
        ...sealed,
        providerSubscriptionAccount: entry.metadata.providerSubscriptionAccount,
      },
    };
  } finally {
    clear.fill(0);
  }
}

/** A withdrawn account can have just its state left. Its pair is still needed after a restart. */
export function withdrawnPair(storeDir: string, referenceId: string) {
  checkedReference(storeDir, referenceId);
  const metadata = ownerOfReference(storeDir, referenceId);
  if (metadata?.ownerScope !== 'server' || !metadata.providerSubscriptionAccount)
    throw unavailable('The previous subscription account is unavailable.');
  return metadata.providerSubscriptionAccount;
}

/** A sole prepared first version has no publication state. Published or ambiguous orphans stay. */
export function discardFirstPreparations(
  storeDir: string,
  key: Uint8Array,
  ids: string[],
  owners: VaultEntryMetadata[]
) {
  const discarded: string[] = [];
  for (const referenceId of ids) {
    try {
      const dir = checkedReference(storeDir, referenceId);
      const names = readdirSync(dir);
      if (names.length !== 1 || names[0] !== '1.enc') continue;
      const entry = readEncryptedFileVaultEntry({ storeDir, referenceId, version: 1 });
      if (!owners.some((owner) => sameOwner(entry.metadata, owner))) continue;
      openEncryptedFileVaultEntry(entry, key).fill(0);
      eraseLegacyEntries(storeDir, [referenceId]);
      discarded.push(referenceId);
    } catch (error) {
      logRedactedErrorCause('vault_references_need_inspection', error, { referenceId });
    }
  }
  return discarded;
}

/** The rename leaves either a complete entry or a directory already marked for deletion. */
export function eraseLegacyEntries(
  storeDir: string,
  ids: readonly string[],
  owner?: VaultEntryMetadata
) {
  if (!pathExistsWithoutFollowing(storeDir)) return;
  assertEncryptedFileVaultDirectory(storeDir);
  const removed = join(storeDir, 'removed');
  if (pathExistsWithoutFollowing(removed)) removeTree(removed);
  const dir = join(storeDir, 'entries');
  if (!pathExistsWithoutFollowing(dir)) return;
  assertEncryptedFileVaultDirectory(dir);
  for (const id of ids) {
    if (!isEntityId('vault', id) || !SAFE_REFERENCE_ID_PATTERN.test(id))
      throw unavailable('Invalid Vault identity.');
    if (!pathExistsWithoutFollowing(referenceDir(storeDir, id))) continue;
    const path = checkedReference(storeDir, id);
    if (owner) {
      const previous = ownerOfReference(storeDir, id);
      // A withdrawn subscription can still be identified by its account when both old files are unreadable.
      if (previous?.ownerScope ? !sameOwner(previous, owner) : !owner.providerSubscriptionAccount)
        throw unavailable('The previous Vault owner cannot be confirmed.');
    }
    renameSync(path, removed);
    syncEncryptedFileVaultDirectory(dir);
    syncEncryptedFileVaultDirectory(storeDir);
    removeTree(removed);
    syncEncryptedFileVaultDirectory(storeDir);
  }
}

export function removeEmptyLegacyVault(storeDir: string) {
  if (!pathExistsWithoutFollowing(storeDir)) return;
  eraseLegacyEntries(storeDir, []);
  const dir = join(storeDir, 'entries');
  if (pathExistsWithoutFollowing(dir)) {
    if (readdirSync(dir).length) return;
    rmdirSync(dir);
  }
  const names = readdirSync(storeDir);
  if (names.some((name) => name !== 'header.json')) return;
  if (names.length) unlinkSync(join(storeDir, 'header.json'));
  syncEncryptedFileVaultDirectory(storeDir);
  rmdirSync(storeDir);
  syncEncryptedFileVaultDirectory(dirname(storeDir));
}

/** Workspace deletion also applies before an operator has unlocked an upgraded deployment. */
export function removeSecretsOfWorkspaces(storeDir: string, workspaceIds: readonly string[]): void {
  eraseLegacyEntries(storeDir, []);
  const dir = join(storeDir, 'entries');
  if (!pathExistsWithoutFollowing(dir)) return;
  let unresolved = false;
  for (const id of readdirSync(dir)) {
    try {
      checkedReference(storeDir, id);
      const owner = ownerOfReference(storeDir, id);
      if (!owner) unresolved = true;
      else if (owner.workspaceId && workspaceIds.includes(owner.workspaceId))
        eraseLegacyEntries(storeDir, [id]);
    } catch (error) {
      unresolved = true;
      logRedactedErrorCause('vault_references_need_inspection', error);
    }
  }
  if (unresolved) throw unavailable('Some stored Vault entries have no known owner.');
}
