import { lstatSync, readdirSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { removeTree } from '../storage/stored-trees.js';
import {
  assertVaultEntryMetadata,
  VaultBackendError,
  type VaultEntryMetadata,
  type VaultEraseInput,
  type VaultListReferencesInput,
  type VaultReferenceInventoryEntry,
  type VaultResolveInput,
  type VaultSecretMaterial,
} from './vault-backend.js';
import {
  assertEncryptedFileVaultRegularFile,
  type EncryptedFileVaultEntry,
  initializeOrVerifyEncryptedFileVaultStore,
  openEncryptedFileVaultEntry,
  readEncryptedFileVaultEntry,
  readEncryptedFileVaultText,
  sealEncryptedFileVaultEntry,
  syncEncryptedFileVaultDirectory,
  verifyEncryptedFileVaultKey,
  writeEncryptedFileVaultJsonAtomically,
} from './vault-encrypted-file-store.js';
import {
  assertEncryptedFileVaultDirectory,
  ensureEncryptedFileVaultChildDirectory,
} from './vault-store-directory.js';

const SAFE_REFERENCE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const ENTRY_FILE_PATTERN = /^([1-9][0-9]*)\.enc$/;
const ENTRY_TEMP_FILE_PATTERN =
  /^\.([1-9][0-9]*)\.enc\.([1-9][0-9]*)(?:\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\.tmp$/;
const STATE_TEMP_FILE_PATTERN =
  /^\.state\.json\.([1-9][0-9]*)(?:\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?\.tmp$/;

/** A new version to prepare. */
export interface VaultPrepareInput {
  readonly referenceId: string;
  readonly material: VaultSecretMaterial;
  readonly metadata: VaultEntryMetadata;
  /** The version that Core knows as the current one, or zero for a new secret. */
  readonly committedVersion: number;
}

/** One version of one secret. */
export interface VaultVersion {
  readonly referenceId: string;
  readonly version: number;
}

/** Input used to create an unlocked encrypted-file vault backend. */
interface CreateEncryptedFileVaultBackendInput {
  /** Absolute encrypted-file vault store directory. */
  readonly storeDir: string;
  /** Owned mutable 32-byte master key. */
  readonly masterKey: Uint8Array;
  /** Milliseconds prior versions remain resolvable after rotation. */
  readonly rotationGraceMs?: number;
  /** Optional deterministic clock. */
  readonly now?: () => string;
  /**
   * What this use of the store does. `open` makes the store when it is not there and removes what
   * interrupted writes left. `change` uses a store that is open. `read` changes no file: it refuses
   * expired versions as the others do, and only names them in `expired`.
   */
  readonly use?: 'open' | 'change' | 'read';
}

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

/** Unsupported reference-state formats cannot enter admitted-v1 revocation recovery. */
class UnsupportedReferenceStateFormatError extends VaultBackendError {
  /** Creates a typed redacted format-admission refusal. */
  public constructor() {
    super('backend-unavailable', 'Encrypted-file vault state format is unsupported.');
  }
}

/** Authenticated ordinary-operation snapshot. */
interface ReferenceSnapshot {
  /** Exact durable state. */
  readonly state: EncryptedFileReferenceState;
  /** Authenticated entries by version. */
  readonly entries: ReadonlyMap<number, EncryptedFileVaultEntry>;
}

/** What the files say about one reference, without its secret. */
export interface VaultReferenceFiles {
  readonly referenceId: string;
  readonly owner: Pick<VaultListReferencesInput, 'workspaceId' | 'userId'> &
    Pick<VaultEntryMetadata, 'ownerScope'>;
  /** Zero while no version was published. */
  readonly publishedVersion: number;
  /** Whether a version beyond the published one is there. */
  readonly isPrepared: boolean;
  readonly isRevoked: boolean;
  /** Whether the reference is revoked and no material is left. */
  readonly isErased: boolean;
}

/** What the files say about all references. */
export interface VaultFilesInspection {
  readonly readable: readonly VaultReferenceFiles[];
  readonly unreadable: readonly string[];
}

/** Files that a revocation destroys. */
interface RevocationArtifactInventory {
  /** Complete versions, which have to prove that they belong to the reference. */
  readonly versions: readonly number[];
  /** What interrupted writes left. It was never stored, and half of it proves nothing. */
  readonly temporaries: readonly string[];
}

/**
 * Opens the encrypted files of the Vault. All of it reads and writes files at once, so only the file
 * worker runs it; everybody else uses the `VaultBackend` of `vault-unlock-state.ts`.
 *
 * @param input Store directory, master key, and optional lifecycle settings.
 * @returns The authenticated store.
 * @throws VaultBackendError when the store cannot be initialized or authenticated.
 */
export function createEncryptedFileVaultBackend(
  input: CreateEncryptedFileVaultBackendInput
): EncryptedFileVaultBackend {
  try {
    return new EncryptedFileVaultBackend(input);
  } catch (error) {
    input.masterKey.fill(0);
    if (error instanceof VaultBackendError) {
      throw error;
    }
    throw unavailable('Encrypted-file vault backend could not be initialized.', { cause: error });
  }
}

/**
 * Authenticates non-secret Vault inventory without mutating storage, for off-Main worker observers.
 *
 * @param input Store directory, master key, optional clock, and optional exact/scope filters.
 * @returns Sorted authenticated inventory rows matching the filter.
 */
export function observeEncryptedFileVaultReferencesReadOnly(input: {
  readonly storeDir: string;
  readonly masterKey: Uint8Array;
  readonly now?: () => string;
  readonly filter?: VaultListReferencesInput;
}): VaultReferenceInventoryEntry[] {
  const backend = new EncryptedFileVaultBackend({
    storeDir: input.storeDir,
    masterKey: input.masterKey,
    ...(input.now ? { now: input.now } : {}),
    use: 'read',
  });
  return backend.listReferences(input.filter);
}

/**
 * Removes every stored secret of deleted Workspaces, with all versions and what tells about them.
 * It needs no key: a Vault that nobody can open must not keep the secret of a deleted Workspace.
 * Core repeats this when it starts, so each step can follow a crash.
 *
 * @throws VaultBackendError when a stored secret does not tell whose it is.
 */
export function removeSecretsOfWorkspaces(storeDir: string, workspaceIds: readonly string[]): void {
  const entriesDir = join(storeDir, 'entries');
  const removedDir = join(storeDir, 'removed');
  if (pathExistsWithoutFollowing(removedDir)) removeTree(removedDir);
  if (!pathExistsWithoutFollowing(entriesDir)) return;
  assertEncryptedFileVaultDirectory(entriesDir);

  const ofWorkspaces: string[] = [];
  const ofNobody: string[] = [];
  for (const entry of readdirSync(entriesDir, { withFileTypes: true })) {
    const referenceId = entry.name;
    const owner = entry.isDirectory() ? ownerOfReference(storeDir, referenceId) : null;
    if (owner === null) ofNobody.push(referenceId);
    else if (owner.workspaceId && workspaceIds.includes(owner.workspaceId))
      ofWorkspaces.push(referenceId);
  }
  if (ofWorkspaces.length > 0) {
    // One step takes a reference away, so a reader never finds a part of it.
    ensureEncryptedFileVaultChildDirectory({ parentDir: storeDir, childName: 'removed' });
    for (const referenceId of ofWorkspaces)
      renameSync(join(entriesDir, referenceId), join(removedDir, referenceId));
    syncEncryptedFileVaultDirectory(entriesDir);
    syncEncryptedFileVaultDirectory(removedDir);
    removeTree(removedDir);
    syncEncryptedFileVaultDirectory(storeDir);
  }
  if (ofNobody.length > 0)
    throw unavailable(
      `Core cannot tell whose secret ${ofNobody.length} stored references hold, for example "${ofNobody[0]}".`
    );
}

const isTemporary = (name: string) =>
  ENTRY_TEMP_FILE_PATTERN.test(name) || STATE_TEMP_FILE_PATTERN.test(name);

/**
 * Removes the unfinished files of writes that Core could not finish, and what a revocation left. A
 * complete version that disagrees with the state stays: only a person knows which one is right.
 */
function removeInterruptedWrites(storeDir: string): void {
  const entriesDir = join(storeDir, 'entries');
  if (!pathExistsWithoutFollowing(entriesDir)) return;
  for (const referenceId of readdirSync(entriesDir)) {
    try {
      const dir = assertReferenceDirectory(storeDir, referenceId);
      const isRevoked = readReferenceState(storeDir, referenceId)?.revoked ?? false;
      for (const name of readdirSync(dir))
        if (isTemporary(name) || (isRevoked && ENTRY_FILE_PATTERN.test(name)))
          rmSync(join(dir, name));
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // Whoever uses this reference learns what is wrong with it.
    }
  }
}

/** The state that names a version as the current one. Its entry holds everything that the state says. */
const stateOfEntry = ({
  referenceId,
  version,
  createdAt,
  metadata,
  associatedData,
}: EncryptedFileVaultEntry): EncryptedFileReferenceState =>
  writeRetainedV1({
    currentVersion: version,
    metadata: metadataFields(metadata),
    referenceId,
    revoked: false,
    updatedAt: createdAt,
    versionCount: version,
    versionExpirations: associatedData.versionExpirations,
  });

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

/** The encrypted files of the Vault, opened with their key. */
class EncryptedFileVaultBackend {
  /** References with expired versions that a read found and left in place. */
  public readonly expired = new Set<string>();
  private readonly storeDir: string;
  private readonly masterKey: Uint8Array;
  private readonly isReader: boolean;
  private readonly rotationGraceMs: number;
  private readonly now: () => string;

  /**
   * Creates an unlocked backend and verifies its store header.
   *
   * @param input Store directory, master key, and optional lifecycle settings.
   * @throws VaultBackendError when the store header cannot be verified.
   */
  public constructor(input: CreateEncryptedFileVaultBackendInput) {
    this.masterKey = input.masterKey;
    this.isReader = input.use === 'read';
    this.rotationGraceMs = input.rotationGraceMs ?? 0;
    this.now = input.now ?? (() => new Date().toISOString());
    if (input.use === 'read' || input.use === 'change') {
      verifyEncryptedFileVaultKey(input.storeDir, this.masterKey);
      this.storeDir = assertEncryptedFileVaultDirectory(input.storeDir);
    } else {
      this.storeDir = initializeOrVerifyEncryptedFileVaultStore({
        masterKey: this.masterKey,
        storeDir: input.storeDir,
      });
      removeInterruptedWrites(this.storeDir);
    }
  }

  /**
   * Resolves one authenticated material version.
   *
   * @param input Reference id and optional version.
   * @returns Decrypted secret material.
   * @throws VaultBackendError when state, attribution, authentication, or expiry checks fail.
   */
  public resolve(input: VaultResolveInput): Uint8Array {
    const version = this.requireResolutionVersion(input);
    return openEncryptedFileVaultEntry({
      masterKey: this.masterKey,
      referenceId: input.referenceId,
      storeDir: this.storeDir,
      version,
    });
  }

  /** Refuses as `resolve` does, without the material. */
  public check(input: VaultResolveInput): void {
    this.requireResolutionVersion(input);
  }

  /**
   * Owns the shared current key, authenticated snapshot, revocation and exact-version predicate.
   *
   * @param input Reference id and optional version.
   * @returns The currently usable material version, never material.
   * @throws VaultBackendError when the addressed generation cannot be used.
   */
  private requireResolutionVersion(input: VaultResolveInput): number {
    this.assertReferenceId(input.referenceId);
    if (input.version !== undefined) {
      assertSafeMaterialVersion(input.version);
      this.assertPublished(input.referenceId, input.version);
    }
    const snapshot = this.requireSnapshot(input.referenceId);

    if (snapshot.state.revoked) {
      throw new VaultBackendError('reference-revoked', 'Vault reference material is revoked.');
    }
    if (input.owner && !matchesFilter(snapshot.state.metadata, input.owner))
      throw unavailable('Encrypted-file vault material belongs to another owner.');

    const version = input.version ?? snapshot.state.currentVersion;
    if (this.isExpired(snapshot.state, version)) {
      if (snapshot.entries.has(version)) this.letGoOfVersion(input.referenceId, version);
      throw new VaultBackendError('version-expired', 'Vault reference material version expired.');
    }
    if (!snapshot.entries.has(version)) {
      throw new VaultBackendError('reference-not-found', 'Vault reference material was not found.');
    }

    return version;
  }

  /**
   * Writes the next version of a secret. Nobody can use it: neither the state nor Core names it.
   *
   * @returns The number of the prepared version.
   * @throws VaultBackendError when the material here cannot be the one that Core knows.
   */
  public prepare(input: VaultPrepareInput): number {
    const { referenceId, material, committedVersion } = input;
    this.assertReferenceId(referenceId);
    assertVaultEntryMetadata(input.metadata);
    let metadata = metadataFields(input.metadata);
    let version = 1;
    let versionExpirations: Record<string, string> = {};
    const createdAt = this.now();
    if (committedVersion === 0) {
      if (pathExistsWithoutFollowing(statePath(this.storeDir, referenceId)))
        throw unavailable('Vault reference material already exists.');
    } else {
      this.assertPublished(referenceId, committedVersion);
      const { state, entries } = this.requireSnapshot(referenceId);
      if (state.revoked)
        throw new VaultBackendError('reference-revoked', 'Vault reference material is revoked.');
      if (!matchesFilter(state.metadata, input.metadata))
        throw unavailable('Encrypted-file vault material belongs to another owner.');
      if (state.currentVersion === Number.MAX_SAFE_INTEGER)
        throw unavailable('Encrypted-file vault material version cannot be rotated further.');
      for (const known of entries.keys())
        if (this.isExpired(state, known)) this.letGoOfVersion(referenceId, known);
      metadata = metadataFields(state.metadata);
      version = state.currentVersion + 1;
      versionExpirations = this.rotatedExpirations(state, createdAt);
    }
    this.discard({ referenceId, version });
    try {
      sealEncryptedFileVaultEntry({
        createdAt,
        masterKey: this.masterKey,
        material,
        metadata,
        referenceId,
        storeDir: this.storeDir,
        version,
        versionExpirations,
      });
    } catch (error) {
      if (error instanceof VaultBackendError) throw error;
      throw unavailable('Encrypted-file vault material could not be stored.', { cause: error });
    }
    return version;
  }

  /** Makes a version that Core committed the current one. A repetition changes nothing. */
  public publish({ referenceId, version }: VaultVersion): VaultReferenceInventoryEntry {
    this.assertReferenceId(referenceId);
    const { state, entries } = this.requireSnapshot(referenceId, version);
    if (state.revoked)
      throw new VaultBackendError('reference-revoked', 'Vault reference material is revoked.');
    if (state.currentVersion !== version)
      throw new VaultBackendError('version-expired', 'Vault material generation changed.');
    this.writeReferenceState(referenceId, state);
    return this.inventory(referenceId, { state, entries });
  }

  /** Destroys what was prepared from `version` on. A version that is or was the current one stays. */
  public discard({ referenceId, version }: VaultVersion): void {
    this.assertReferenceId(referenceId);
    const present = this.referenceVersions(referenceId);
    const published = readReferenceState(this.storeDir, referenceId)?.currentVersion ?? 0;
    for (const prepared of present)
      if (prepared >= version && prepared > published) this.destroyVersion(referenceId, prepared);
    const dir = referenceDir(this.storeDir, referenceId);
    if (pathExistsWithoutFollowing(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
  }

  /**
   * Tells what the files of each reference say, for a comparison with what Core knows. It opens no
   * secret. References that do not tell it are named in `unreadable`.
   */
  public inspect(): VaultFilesInspection {
    const readable: VaultReferenceFiles[] = [];
    const unreadable: string[] = [];
    for (const referenceId of this.referenceIds()) {
      try {
        const versions = this.referenceVersions(referenceId);
        const owner = ownerOfReference(this.storeDir, referenceId);
        const state = readReferenceState(this.storeDir, referenceId);
        if (!owner?.ownerScope) throw unavailable('Nothing tells whose secret this is.');
        const { ownerScope, workspaceId, userId } = owner;
        readable.push({
          referenceId,
          owner: {
            ownerScope,
            ...(workspaceId === undefined ? {} : { workspaceId }),
            ...(userId === undefined ? {} : { userId }),
          },
          publishedVersion: state?.currentVersion ?? 0,
          isErased: state?.revoked === true && versions.length === 0,
          isRevoked: state?.revoked ?? false,
          isPrepared: versions.some((version) => version > (state?.currentVersion ?? 0)),
        });
      } catch (error) {
        logRedactedErrorCause('vault_reference_unreadable', error);
        unreadable.push(referenceId);
      }
    }
    return { readable, unreadable };
  }

  /**
   * Destroys the material of a withdrawn reference after authenticating every file of it.
   *
   * @param input Reference id to erase.
   * @returns Revoked tombstone inventory after verified material destruction.
   * @throws VaultBackendError when any discovered material cannot be safely attributed.
   */
  public erase(input: VaultEraseInput): VaultReferenceInventoryEntry {
    this.assertReferenceId(input.referenceId);
    const artifacts = this.revocationArtifacts(input.referenceId);
    let state: EncryptedFileReferenceState | undefined;
    try {
      state = readReferenceState(this.storeDir, input.referenceId);
    } catch (error) {
      if (
        error instanceof UnsupportedReferenceStateFormatError ||
        !(error instanceof VaultBackendError) ||
        artifacts.versions.length === 0
      ) {
        throw error;
      }
    }

    if (!state && artifacts.versions.length === 0) {
      throw new VaultBackendError('reference-not-found', 'Vault reference material was not found.');
    }
    if (state && !state.revoked && artifacts.versions.length === 0) {
      throw unavailable('Encrypted-file vault material is missing.');
    }
    if (state?.revoked && artifacts.versions.length === 0 && artifacts.temporaries.length === 0) {
      return this.inventory(input.referenceId, { entries: new Map(), state });
    }

    let metadata = state?.metadata;
    let currentVersion = state?.currentVersion ?? 1;
    const knownExpirations: Record<string, string> = {
      ...(state?.versionExpirations ?? {}),
    };

    for (const version of artifacts.versions) {
      const entry = this.authenticateEntry(input.referenceId, version);
      metadata ??= metadataFields(entry.metadata);
      if (!sameMetadata(metadata, entry.metadata)) {
        throw unavailable('Encrypted-file vault material attribution is inconsistent.');
      }
      if (
        !hasExpirationVersionsWithinRange(entry.associatedData.versionExpirations, entry.version)
      ) {
        throw unavailable('Encrypted-file vault material attribution is inconsistent.');
      }
      mergeExpirations(knownExpirations, entry.associatedData.versionExpirations);
      currentVersion = Math.max(currentVersion, version);
    }
    if (!metadata || (input.owner && !matchesFilter(metadata, input.owner))) {
      throw unavailable('Encrypted-file vault material attribution is unavailable.');
    }

    const updatedAt = this.now();
    const versionExpirations = normalizeRevokedExpirations(
      currentVersion,
      knownExpirations,
      updatedAt,
      artifacts.versions.length
    );
    const tombstone: EncryptedFileReferenceState = writeRetainedV1({
      currentVersion,
      metadata,
      referenceId: input.referenceId,
      revoked: true,
      updatedAt,
      versionCount: currentVersion,
      versionExpirations,
    });
    this.writeReferenceState(input.referenceId, tombstone);
    for (const version of artifacts.versions) this.destroyVersion(input.referenceId, version);
    for (const path of artifacts.temporaries) this.destroyArtifact(path);
    const residue = this.revocationArtifacts(input.referenceId);
    if (residue.versions.length !== 0 || residue.temporaries.length !== 0) {
      throw unavailable('Encrypted-file vault material destruction could not be verified.');
    }
    return this.inventory(input.referenceId, { entries: new Map(), state: tombstone });
  }

  /**
   * Lists authenticated non-secret inventory, optionally for one exact reference.
   *
   * @param input Optional exact reference and owner filters.
   * @returns Sorted inventory rows that match the filters.
   * @throws VaultBackendError when a selected reference is inconsistent.
   */
  public listReferences(input: VaultListReferencesInput = {}): VaultReferenceInventoryEntry[] {
    if (input.referenceId !== undefined) this.assertReferenceId(input.referenceId);
    return this.inventoryOf(input, (referenceId) => {
      const snapshot = this.requireSnapshot(referenceId);
      for (const version of snapshot.entries.keys()) {
        if (this.isExpired(snapshot.state, version)) this.letGoOfVersion(referenceId, version);
      }
      return this.inventory(referenceId, snapshot);
    });
  }

  /**
   * Reads the asked references. One without a state is not stored yet, or a deletion took it away
   * after it was listed.
   */
  private inventoryOf(
    input: VaultListReferencesInput,
    read: (referenceId: string) => VaultReferenceInventoryEntry
  ): VaultReferenceInventoryEntry[] {
    const readListed = (referenceId: string) => {
      try {
        return [read(referenceId)];
      } catch (error) {
        if (!pathExistsWithoutFollowing(statePath(this.storeDir, referenceId))) return [];
        throw error;
      }
    };
    const asked = input.referenceId === undefined ? this.referenceIds() : [input.referenceId];
    return asked.flatMap(readListed).filter((entry) => matchesFilter(entry, input));
  }

  /**
   * Builds inventory from a validated snapshot.
   *
   * @param referenceId Stable reference id.
   * @param snapshot Validated state and authenticated entries.
   * @returns Non-secret inventory row.
   */
  private inventory(
    referenceId: string,
    snapshot: ReferenceSnapshot
  ): VaultReferenceInventoryEntry {
    return {
      ...metadataFields(snapshot.state.metadata),
      backendKind: 'encrypted-file',
      currentVersion: snapshot.state.currentVersion,
      referenceId,
      revoked: snapshot.state.revoked,
      updatedAt: snapshot.state.updatedAt,
      versionCount: snapshot.state.versionCount,
    };
  }

  /** Refuses a version that Core stored while its files do not say so yet. */
  private assertPublished(referenceId: string, version: number): void {
    const published = readReferenceState(this.storeDir, referenceId);
    if (
      !published?.revoked &&
      version > (published?.currentVersion ?? 0) &&
      this.referenceVersions(referenceId).includes(version)
    )
      throw new VaultBackendError(
        'unlock-required',
        'The version is stored and not published. The next unlock publishes it.'
      );
  }

  /**
   * Loads and authenticates one reference. A version beyond its state is prepared: Core has not
   * committed it, or did not come to publish it. It counts only when `committedVersion` names it.
   *
   * @param referenceId Stable reference id.
   * @param committedVersion The version that Core knows as the current one.
   * @returns Validated state and authenticated present entries.
   * @throws VaultBackendError when state and material disagree.
   */
  private requireSnapshot(referenceId: string, committedVersion = 0): ReferenceSnapshot {
    const all = this.referenceVersions(referenceId);
    const published = readReferenceState(this.storeDir, referenceId);
    const isUnpublished =
      committedVersion > (published?.currentVersion ?? 0) && all.includes(committedVersion);
    const state =
      isUnpublished && !published?.revoked
        ? stateOfEntry(this.authenticateEntry(referenceId, committedVersion))
        : published;
    if (!state) {
      if (all.length === 0 && !pathExistsWithoutFollowing(referenceDir(this.storeDir, referenceId)))
        throw new VaultBackendError(
          'reference-not-found',
          'Vault reference material was not found.'
        );
      throw unavailable('Encrypted-file vault reference state is missing.');
    }
    if (published && !sameMetadata(published.metadata, state.metadata))
      throw unavailable('Encrypted-file vault entry metadata contradicts state.');
    if (state.revoked) return { entries: new Map(), state };
    const present = all.filter((version) => version <= state.currentVersion);
    if (state.versionCount !== state.currentVersion || !present.includes(state.currentVersion)) {
      throw unavailable('Encrypted-file vault current material is missing.');
    }

    const versionSet = new Set(present);
    for (const [versionText, expiresAt] of Object.entries(state.versionExpirations)) {
      const version = Number(versionText);
      if (!versionSet.has(version) && Date.parse(this.now()) <= Date.parse(expiresAt)) {
        throw unavailable('Encrypted-file vault material is missing.');
      }
    }

    const entries = new Map<number, EncryptedFileVaultEntry>();
    for (const version of present) {
      const entry = this.authenticateEntry(referenceId, version);
      if (!sameMetadata(state.metadata, entry.metadata)) {
        throw unavailable('Encrypted-file vault entry metadata contradicts state.');
      }
      if (
        !isExactExpirationPrefix(
          entry.associatedData.versionExpirations,
          state.versionExpirations,
          version
        )
      ) {
        throw unavailable('Encrypted-file vault expiry metadata contradicts state.');
      }
      entries.set(version, entry);
    }

    const current = entries.get(state.currentVersion);
    if (
      !current ||
      current.createdAt !== state.updatedAt ||
      !sameExpirations(current.associatedData.versionExpirations, state.versionExpirations)
    ) {
      throw unavailable('Encrypted-file vault current entry contradicts state.');
    }
    return { entries, state };
  }

  /**
   * Reads and authenticates one entry without retaining plaintext.
   *
   * @param referenceId Stable reference id.
   * @param version Material version.
   * @returns Validated encrypted entry envelope.
   * @throws VaultBackendError when parsing or authentication fails.
   */
  private authenticateEntry(referenceId: string, version: number): EncryptedFileVaultEntry {
    const entry = readEncryptedFileVaultEntry({ referenceId, storeDir: this.storeDir, version });
    const material = openEncryptedFileVaultEntry({
      masterKey: this.masterKey,
      referenceId,
      storeDir: this.storeDir,
      version,
    });
    material.fill(0);
    return entry;
  }

  /**
   * Lists exact version files and rejects every unknown reference artifact.
   *
   * @param referenceId Stable reference id.
   * @returns Sorted material versions.
   * @throws VaultBackendError when the reference directory is unreadable or contains unknown files.
   */
  private referenceVersions(referenceId: string): number[] {
    const entriesDir = join(this.storeDir, 'entries');
    const dir = referenceDir(this.storeDir, referenceId);
    assertEncryptedFileVaultDirectory(this.storeDir);
    if (!pathExistsWithoutFollowing(entriesDir)) {
      return [];
    }
    assertEncryptedFileVaultDirectory(entriesDir);
    if (!pathExistsWithoutFollowing(dir)) {
      return [];
    }
    try {
      assertReferenceDirectory(this.storeDir, referenceId);
      const versions: number[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'state.json' && entry.isFile()) {
          assertEncryptedFileVaultRegularFile(join(dir, entry.name));
          continue;
        }
        if (entry.isFile() && isTemporary(entry.name)) continue;
        const match = entry.isFile() ? ENTRY_FILE_PATTERN.exec(entry.name) : null;
        if (!match) {
          throw unavailable('Encrypted-file vault reference contains an unknown artifact.');
        }
        const versionText = match[1];
        const version = versionText ? parseCanonicalPositiveInteger(versionText) : undefined;
        if (version === undefined) {
          throw unavailable('Encrypted-file vault reference contains an unknown artifact.');
        }
        assertEncryptedFileVaultRegularFile(join(dir, entry.name));
        versions.push(version);
      }
      return versions.sort((left, right) => left - right);
    } catch (error) {
      if (error instanceof VaultBackendError) {
        throw error;
      }
      throw unavailable('Encrypted-file vault reference could not be inspected.', { cause: error });
    }
  }

  /**
   * Lists exact reference directories.
   *
   * @returns Sorted safe reference ids.
   * @throws VaultBackendError when the entries directory contains unknown artifacts.
   */
  private referenceIds(): string[] {
    const dir = join(this.storeDir, 'entries');
    assertEncryptedFileVaultDirectory(this.storeDir);
    if (!pathExistsWithoutFollowing(dir)) {
      return [];
    }
    try {
      assertEncryptedFileVaultDirectory(dir);
      return readdirSync(dir, { withFileTypes: true })
        .map((entry) => {
          if (!entry.isDirectory() || !SAFE_REFERENCE_ID_PATTERN.test(entry.name)) {
            throw unavailable('Encrypted-file vault entries contain an unknown artifact.');
          }
          return entry.name;
        })
        .sort();
    } catch (error) {
      if (error instanceof VaultBackendError) {
        throw error;
      }
      throw unavailable('Encrypted-file vault entries could not be inspected.', { cause: error });
    }
  }

  /**
   * Lists what a revocation destroys.
   *
   * @param referenceId Stable reference id.
   * @returns Fully validated cleanup inventory.
   * @throws VaultBackendError when any node, filename, or mode is outside the cleanup grammar.
   */
  private revocationArtifacts(referenceId: string): RevocationArtifactInventory {
    const versions = this.referenceVersions(referenceId);
    const dir = referenceDir(this.storeDir, referenceId);
    if (!pathExistsWithoutFollowing(dir)) return { versions, temporaries: [] };
    const temporaries = readdirSync(dir)
      .filter(isTemporary)
      .map((name) => join(dir, name));
    temporaries.forEach(assertEncryptedFileVaultRegularFile);
    return { versions, temporaries };
  }

  /**
   * Checks whether a prior version is past its authenticated deadline.
   *
   * @param state Authenticated reference state.
   * @param version Version to check.
   * @returns True only after the recorded deadline.
   */
  private isExpired(state: EncryptedFileReferenceState, version: number): boolean {
    if (version === state.currentVersion) {
      return false;
    }
    const expiresAt = state.versionExpirations[String(version)];
    return expiresAt !== undefined && Date.parse(this.now()) > Date.parse(expiresAt);
  }

  /**
   * Creates the complete prior-version expiration map for a rotation.
   *
   * @param state Authenticated current state.
   * @param rotatedAt Canonical rotation timestamp.
   * @returns Complete expiration map for every prior version.
   */
  private rotatedExpirations(
    state: EncryptedFileReferenceState,
    rotatedAt: string
  ): Record<string, string> {
    const expiresAt = new Date(Date.parse(rotatedAt) + this.rotationGraceMs).toISOString();
    return {
      ...state.versionExpirations,
      [String(state.currentVersion)]: expiresAt,
    };
  }

  /** Ends an expired version. Time alone already refuses it, so a read may leave its file. */
  private letGoOfVersion(referenceId: string, version: number): void {
    if (this.isReader) this.expired.add(referenceId);
    else this.destroyVersion(referenceId, version);
  }

  /**
   * Removes one already authenticated material version.
   *
   * @param referenceId Stable reference id.
   * @param version Material version to remove.
   * @throws VaultBackendError when deletion fails.
   */
  private destroyVersion(referenceId: string, version: number): void {
    this.destroyArtifact(entryPath(this.storeDir, referenceId, version));
  }

  /**
   * Removes one exact file that already passed no-follow preflight.
   *
   * @param path Exact artifact path.
   * @throws VaultBackendError when deletion fails.
   */
  private destroyArtifact(path: string): void {
    try {
      rmSync(path);
    } catch (cause) {
      throw unavailable('Encrypted-file vault material could not be destroyed.', { cause });
    }
  }

  /**
   * Writes exact durable state atomically.
   *
   * @param referenceId Stable reference id.
   * @param state Exact path-bound state.
   * @throws VaultBackendError when the state cannot be written.
   */
  private writeReferenceState(referenceId: string, state: EncryptedFileReferenceState): void {
    const path = statePath(this.storeDir, referenceId);
    try {
      assertReferenceDirectory(this.storeDir, referenceId);
      writeEncryptedFileVaultJsonAtomically(path, state);
    } catch (error) {
      if (error instanceof VaultBackendError) {
        throw error;
      }
      throw unavailable('Encrypted-file vault state could not be written.', { cause: error });
    }
  }

  /**
   * Validates a reference id before path use.
   *
   * @param referenceId Candidate reference id.
   * @throws VaultBackendError when the id is unsafe.
   */
  private assertReferenceId(referenceId: string): void {
    if (!SAFE_REFERENCE_ID_PATTERN.test(referenceId)) {
      throw unavailable('Vault reference id is not safe for encrypted-file backend paths.');
    }
  }
}

/**
 * Reads exact path-bound durable state.
 *
 * @param storeDir Encrypted-file store directory.
 * @param referenceId Stable reference id.
 * @returns Validated state, or undefined when no state file exists.
 * @throws VaultBackendError when the format is unsupported or admitted v1 state is invalid.
 */
function readReferenceState(
  storeDir: string,
  referenceId: string
): EncryptedFileReferenceState | undefined {
  const path = statePath(storeDir, referenceId);
  if (!pathExistsWithoutFollowing(path)) {
    return undefined;
  }

  let value: unknown;
  try {
    assertReferenceDirectory(storeDir, referenceId);
    value = JSON.parse(readEncryptedFileVaultText(path));
  } catch (cause) {
    throw unavailable('Encrypted-file vault state is invalid.', { cause });
  }
  // Unsupported formats must not enter malformed-v1 revocation recovery.
  try {
    readRetainedV1(value, () => undefined);
  } catch {
    throw new UnsupportedReferenceStateFormatError();
  }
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
    throw unavailable('Encrypted-file vault state is invalid.', { cause });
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

/**
 * Returns exact metadata without undefined optional keys.
 *
 * @param metadata Validated owner metadata.
 * @returns Canonical metadata object.
 */
function metadataFields(metadata: VaultEntryMetadata): VaultEntryMetadata {
  return {
    ownerScope: metadata.ownerScope,
    ...(metadata.workspaceId ? { workspaceId: metadata.workspaceId } : {}),
    ...(metadata.userId ? { userId: metadata.userId } : {}),
    ...(metadata.providerSubscriptionAccount
      ? { providerSubscriptionAccount: { ...metadata.providerSubscriptionAccount } }
      : {}),
  };
}

/**
 * Checks one inventory row against an optional scope filter.
 *
 * @param entry Inventory row to inspect.
 * @param input Optional exact reference and owner filters.
 * @returns True when every supplied filter matches.
 */
function matchesFilter(entry: VaultEntryMetadata, input: VaultListReferencesInput): boolean {
  return (
    (!input.ownerScope || entry.ownerScope === input.ownerScope) &&
    (!input.workspaceId || entry.workspaceId === input.workspaceId) &&
    (!input.userId || entry.userId === input.userId)
  );
}

/**
 * Checks exact metadata equality.
 *
 * @param left First canonical metadata object.
 * @param right Second canonical metadata object.
 * @returns True when every exact field agrees.
 */
function sameMetadata(left: VaultEntryMetadata, right: VaultEntryMetadata): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Checks exact expiration-map equality.
 *
 * @param left First canonical expiration map.
 * @param right Second canonical expiration map.
 * @returns True when keys and values agree exactly.
 */
function sameExpirations(left: Record<string, string>, right: Record<string, string>): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Checks whether one authenticated snapshot is the exact prefix required for its version.
 *
 * @param prefix Entry-local expiration snapshot.
 * @param current Current state expiration map.
 * @param version Entry version whose prior versions form the required prefix.
 * @returns True when the snapshot contains exactly versions one through version minus one.
 */
function isExactExpirationPrefix(
  prefix: Record<string, string>,
  current: Record<string, string>,
  version: number
): boolean {
  return (
    hasExactExpirationVersions(prefix, version) &&
    Object.entries(prefix).every(([priorVersion, expiresAt]) => current[priorVersion] === expiresAt)
  );
}

/**
 * Checks whether an expiration map contains exactly every prior version.
 *
 * @param expirations Expiration map to inspect.
 * @param currentVersion Current material version.
 * @returns True when keys are exactly one through currentVersion minus one.
 */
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

/**
 * Produces a complete revoked-tombstone expiration map without adding durable lifecycle state.
 *
 * @param currentVersion Highest attributable material version.
 * @param known Authenticated or state-backed expiration values.
 * @param revokedAt Revocation timestamp used only for missing destroyed-version deadlines.
 * @param artifactCount Authenticated material-artifact count that bounds missing-version synthesis.
 * @returns Exact prior-version map for the tombstone.
 */
function normalizeRevokedExpirations(
  currentVersion: number,
  known: Record<string, string>,
  revokedAt: string,
  artifactCount: number
): Record<string, string> {
  assertSafeMaterialVersion(currentVersion);
  const knownEntries = Object.entries(known);
  if (
    knownEntries.some(([version]) => {
      const parsed = parseCanonicalPositiveInteger(version);
      return parsed === undefined || parsed >= currentVersion;
    }) ||
    currentVersion - 1 > knownEntries.length + artifactCount
  ) {
    throw unavailable('Encrypted-file vault material attribution is incomplete.');
  }

  const result: Record<string, string> = {};
  for (let version = 1; version < currentVersion; version += 1) {
    result[String(version)] = known[String(version)] ?? revokedAt;
  }
  return result;
}

/**
 * Checks an exact expiration map.
 *
 * @param value Candidate map.
 * @returns True when every key and timestamp is canonical.
 */
function isExpirations(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([version, expiresAt]) =>
        parseCanonicalPositiveInteger(version) !== undefined && isCanonicalTimestamp(expiresAt)
    )
  );
}

/**
 * Checks whether every expiration key is a safe prior version for one entry.
 *
 * @param expirations Authenticated entry-local expiration map.
 * @param version Entry version that bounds prior keys.
 * @returns True when every key is a canonical safe integer below the entry version.
 */
function hasExpirationVersionsWithinRange(
  expirations: Record<string, string>,
  version: number
): boolean {
  return Object.keys(expirations).every((key) => {
    const priorVersion = parseCanonicalPositiveInteger(key);
    return priorVersion !== undefined && priorVersion < version;
  });
}

/**
 * Merges authenticated expiration values while rejecting contradictions.
 *
 * @param target Mutable collected expiration map.
 * @param source Authenticated expiration values to merge.
 * @throws VaultBackendError when one version has conflicting timestamps.
 */
function mergeExpirations(target: Record<string, string>, source: Record<string, string>): void {
  for (const [version, expiresAt] of Object.entries(source)) {
    if (target[version] !== undefined && target[version] !== expiresAt) {
      throw unavailable('Encrypted-file vault material attribution is inconsistent.');
    }
    target[version] = expiresAt;
  }
}

/**
 * Parses one canonical positive safe integer without accepting rounded decimal text.
 *
 * @param value Candidate decimal text.
 * @returns Parsed integer, or undefined when unsafe or non-canonical.
 */
function parseCanonicalPositiveInteger(value: string): number | undefined {
  if (!/^[1-9][0-9]*$/.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === value
    ? parsed
    : undefined;
}

/**
 * Validates one requested or derived material version.
 *
 * @param version Candidate material version.
 * @throws VaultBackendError when the version is not a positive safe integer.
 */
function assertSafeMaterialVersion(version: number): void {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw unavailable('Encrypted-file vault material version is invalid.');
  }
}

/**
 * Checks one canonical UTC ISO timestamp.
 *
 * @param value Candidate timestamp.
 * @returns True when the value is the canonical UTC ISO representation.
 */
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

/**
 * Returns one encrypted material entry path.
 *
 * @param storeDir Vault store directory.
 * @param referenceId Stable reference id.
 * @param version Material version.
 * @returns Encrypted entry path.
 */
function entryPath(storeDir: string, referenceId: string, version: number): string {
  return join(referenceDir(storeDir, referenceId), `${version}.enc`);
}

/**
 * Validates the store root, entries directory, and exact reference directory.
 *
 * @param storeDir Canonical Vault store root.
 * @param referenceId Stable safe reference id.
 * @returns Canonical reference directory path.
 * @throws VaultBackendError when any directory is a symlink, wrong node, or wrong mode.
 */
function assertReferenceDirectory(storeDir: string, referenceId: string): string {
  const canonicalStoreDir = assertEncryptedFileVaultDirectory(storeDir);
  const entriesDir = assertEncryptedFileVaultDirectory(join(canonicalStoreDir, 'entries'));
  return assertEncryptedFileVaultDirectory(join(entriesDir, referenceId));
}

/**
 * Checks path existence without following a leaf symlink.
 *
 * @param path Candidate path.
 * @returns True when any filesystem node occupies the path.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && SAFE_ERRNO.test(code) ? code : undefined;
}

/** Errno only. The filesystem message carries the private path and is not a diagnostic. */
function vaultPathDiagnostic(error: unknown): Error {
  const code = filesystemErrorCode(error);
  const diagnostic = new Error('Encrypted-file vault path could not be inspected.');
  if (code !== undefined) {
    Object.defineProperty(diagnostic, 'code', {
      configurable: true,
      enumerable: true,
      value: code,
      writable: true,
    });
  }
  return diagnostic;
}

const SAFE_ERRNO = /^[A-Z][A-Z0-9_]+$/;

function pathExistsWithoutFollowing(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return false;
    const diagnostic = vaultPathDiagnostic(error);
    try {
      logRedactedErrorCause('replaced_error', diagnostic);
    } catch {
      // A cause log cannot replace the fixed result.
    }
    throw unavailable('Encrypted-file vault path could not be inspected.', {
      cause: vaultPathDiagnostic(error),
    });
  }
}

/**
 * Builds a stable redacted backend-unavailable error.
 *
 * @param message Fixed non-secret diagnostic.
 * @returns Typed backend error.
 */
function unavailable(message: string, options?: ErrorOptions): VaultBackendError {
  return new VaultBackendError('backend-unavailable', message, options);
}
