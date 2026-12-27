import { timingSafeEqual } from 'node:crypto';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerVault } from '../storage/file-worker-client.js';
import {
  type CommitVaultVersion,
  type KnownServerSecret,
  type VaultBackend,
  VaultBackendError,
  type VaultEraseInput,
  type VaultOpenClaimedFieldInput,
  type VaultReferenceInventoryEntry,
  type VaultResolveInput,
  type VaultRotateFieldsInput,
  type VaultRotateInput,
  type VaultStoreFieldsInput,
  type VaultStoreInput,
  vaultOwnerOf,
} from './vault-backend.js';
import { openVault, proveVaultErasure } from './vault-database.js';
import { notifyVaultEnding, type VaultEndingDispatchResult } from './vault-endings.js';
import {
  openMaterial,
  openMaterialField,
  openMaterialFields,
  sealMaterial,
  sealMaterialFields,
} from './vault-material.js';
import { type VaultReferenceRecord, vaultReferenceFieldsOf } from './vault-native-codecs.js';
import {
  readVaultItem,
  resolveVaultTarget,
  type VaultStoredItem,
  vaultStorageOperations,
} from './vault-storage.js';
/** Input used to create process-local vault unlock state. */
export interface CreateVaultUnlockStateInput {
  /** The deployment whose Vault this is. */
  readonly dataRoot: string;
}

/** Where an unlock takes the key from: the raw bytes of a person, or a file on the host. */
export type VaultUnlockInput =
  | { readonly masterKey: Uint8Array }
  | { readonly keyFilePath: string };

/** Process-local vault unlock state. */
export interface VaultUnlockState {
  /** The Vault as it is now. A new object stands for every unlock and every lock. */
  backend(): VaultBackend;
  /**
   * Checks a proposed unlock source without unlocking the Vault. The operator can move the source, not
   * replace the key for existing ciphertext.
   */
  verifyKeyFile(keyFilePath: string): Promise<void>;
  /**
   * Opens the store with a key. A lock that arrives meanwhile wins.
   *
   * @throws VaultBackendError when the key does not open the store. The Vault then stays as it was.
   */
  unlock(input: VaultUnlockInput): Promise<VaultBackend>;
  /** Locks the Vault at once and forgets the key. */
  lock(): VaultBackend;
  /** Locks the Vault and awaits bounded ending notifications to registered Core programs. */
  lockAndNotify?(): Promise<{
    readonly backend: VaultBackend;
    readonly endingDispatch: VaultEndingDispatchResult;
  }>;
}

/** Creates process-local vault unlock state. */
export function createVaultUnlockState(input: CreateVaultUnlockStateInput): VaultUnlockState {
  return new ProcessVaultUnlockState(input);
}

/** The key of an unlocked Vault. Wiping it ends every use that still has this object. */
class VaultKey {
  #bytes: Uint8Array | null;

  constructor(bytes: Uint8Array | null) {
    this.#bytes = bytes;
  }

  get isActive(): boolean {
    return this.#bytes !== null;
  }

  get bytes(): Uint8Array {
    if (!this.#bytes) throw new VaultBackendError('vault-locked', LOCKED);
    return this.#bytes;
  }

  wipe(): void {
    this.#bytes?.fill(0);
    this.#bytes = null;
  }
}

const LOCKED = 'Vault is locked.';

async function loadKey(dataRoot: string, keyFilePath: string) {
  try {
    return (await fileWorkerVault({ kind: 'load-key', dataRoot, keyFilePath })).secret!;
  } catch (cause) {
    throw new VaultBackendError('backend-unavailable', 'Vault key source is unavailable.', {
      cause,
    });
  }
}

class ProcessVaultUnlockState implements VaultUnlockState {
  readonly #input: CreateVaultUnlockStateInput;
  #current: Vault;
  #key: VaultKey | null = null;
  /** Counts the locks, so that an unlock sees one that arrived while it waited. */
  #locks = 0;
  /** Two unlocks end in the order in which they were asked. */
  #lastUnlock: Promise<unknown> = Promise.resolve();
  readonly #inTurn: InTurn;
  /** A turn for reads alone, so that they see no change halfway. */
  readonly #betweenChanges: InTurn = oneAtATime();

  constructor(input: CreateVaultUnlockStateInput) {
    this.#input = input;
    this.#current = new Vault(input.dataRoot, new VaultKey(null), this.#betweenChanges);
    // Whoever waits for a turn to change something already counts as a file writer. Otherwise a copy of
    // the deployment and two changes of a secret could wait for each other.
    this.#inTurn = (work) =>
      getCoreStorageClient(input.dataRoot).asFileWriter(() => this.#betweenChanges(work));
  }

  backend(): VaultBackend {
    return this.#current;
  }

  async verifyKeyFile(keyFilePath: string): Promise<void> {
    const { dataRoot } = this.#input;
    try {
      const key = await loadKey(dataRoot, keyFilePath);
      try {
        await openVault(dataRoot, key, false);
      } finally {
        key.fill(0);
      }
    } catch (cause) {
      throw new Error('vault.encryptedFile.keyFilePath: the source cannot unlock this Vault.', {
        cause,
      });
    }
  }

  async unlock(input: VaultUnlockInput): Promise<VaultBackend> {
    if ('masterKey' in input && input.masterKey.byteLength !== 32)
      throw new VaultBackendError(
        'backend-unavailable',
        'Vault unlock key must contain exactly 32 bytes.'
      );
    const locks = this.#locks;
    // The caller may wipe its key as soon as this returns.
    const given = 'masterKey' in input ? new Uint8Array(input.masterKey) : input.keyFilePath;
    const unlocked = this.#lastUnlock.then(() => this.#open(given, locks));
    this.#lastUnlock = unlocked.catch(() => undefined);
    return unlocked;
  }

  async #open(given: Uint8Array | string, locks: number): Promise<VaultBackend> {
    const { dataRoot } = this.#input;
    const key = new VaultKey(typeof given === 'string' ? await loadKey(dataRoot, given) : given);
    try {
      const vault = new Vault(dataRoot, key, this.#inTurn, this.#betweenChanges);
      await this.#inTurn(async () => {
        await openVault(dataRoot, key.bytes, true);
        await vault.checkKnownSecrets();
      });
      if (this.#locks !== locks) throw new VaultBackendError('vault-locked', LOCKED);
      this.#key?.wipe();
      this.#key = key;
      this.#current = vault;
      return vault;
    } catch (error) {
      key.wipe();
      throw error;
    }
  }

  lock(): VaultBackend {
    const backend = this.#lockSync();
    void notifyVaultEnding(this.#input.dataRoot, { kind: 'vault-locked' });
    return backend;
  }

  async lockAndNotify(): Promise<{
    readonly backend: VaultBackend;
    readonly endingDispatch: VaultEndingDispatchResult;
  }> {
    const backend = this.#lockSync();
    const endingDispatch = await notifyVaultEnding(this.#input.dataRoot, { kind: 'vault-locked' });
    return { backend, endingDispatch };
  }

  #lockSync(): VaultBackend {
    this.#locks += 1;
    this.#key?.wipe();
    this.#key = null;
    this.#current = new Vault(this.#input.dataRoot, new VaultKey(null), this.#betweenChanges);
    return this.#current;
  }
}

class Vault implements VaultBackend {
  #known: ReadonlyMap<string, KnownServerSecret> | null = null;
  constructor(
    private readonly dataRoot: string,
    private readonly key: VaultKey,
    private readonly change: InTurn,
    private readonly betweenChanges: InTurn = change
  ) {}

  health(): ReturnType<VaultBackend['health']> {
    return this.key.isActive
      ? { state: 'available', diagnostic: 'Vault is unlocked.' }
      : { state: 'locked', diagnostic: LOCKED };
  }

  openClaimedFields(input: VaultOpenClaimedFieldInput) {
    return openMaterialFields(
      this.key.bytes,
      { ...input.owner, referenceId: input.referenceId, version: input.version },
      input.declarations,
      input.sealed
    );
  }

  openClaimedField(input: VaultOpenClaimedFieldInput): Buffer {
    const key = this.key.bytes;
    try {
      return openMaterialField(
        key,
        {
          ...input.owner,
          referenceId: input.referenceId,
          version: input.version,
        },
        input.declarations,
        input.sealed,
        input.fieldId
      );
    } catch (cause) {
      if (cause instanceof VaultBackendError) throw cause;
      throw new VaultBackendError('backend-unavailable', 'The Vault value cannot be opened.', {
        cause,
      });
    }
  }

  private open(item: VaultStoredItem | undefined, version?: number) {
    const key = this.key.bytes;
    if (!item) throw new VaultBackendError('reference-not-found', 'Vault reference was not found.');
    const { reference, materialVersion, pair, sealed } = item;
    if (reference.status !== 'active')
      throw new VaultBackendError('reference-revoked', 'Vault reference is inactive.');
    if (version !== undefined && reference.currentVersion !== version)
      throw new VaultBackendError('version-expired', 'The Vault value was replaced.');
    if (!sealed || materialVersion !== reference.currentVersion)
      throw new VaultBackendError('backend-unavailable', 'The Vault value is unavailable.');
    try {
      const declarations = vaultReferenceFieldsOf(reference);
      if (declarations.length === 1 && declarations[0]!.id === 'value') {
        return openMaterial(
          key,
          {
            ...vaultOwnerOf(reference),
            referenceId: reference.referenceId,
            version: reference.currentVersion,
            ...(pair ? { providerSubscriptionAccount: pair } : {}),
          },
          sealed
        );
      }
      return openMaterialField(
        key,
        {
          ...vaultOwnerOf(reference),
          referenceId: reference.referenceId,
          version: reference.currentVersion,
          ...(pair ? { providerSubscriptionAccount: pair } : {}),
        },
        declarations,
        sealed,
        declarations[0]!.id
      );
    } catch (cause) {
      throw new VaultBackendError('backend-unavailable', 'The Vault value cannot be opened.', {
        cause,
      });
    }
  }

  async resolve({ referenceId, version, owner = { ownerScope: 'server' } }: VaultResolveInput) {
    if (!this.key.isActive) throw new VaultBackendError('vault-locked', LOCKED);
    try {
      return this.open(await readVaultItem(this.dataRoot, owner, referenceId), version);
    } catch (error) {
      if (error instanceof VaultBackendError) throw error;
      throw new VaultBackendError('backend-unavailable', 'The Vault value cannot be read.', {
        cause: error,
      });
    }
  }

  matchesCreation(input: VaultStoreFieldsInput) {
    return this.matchesVersion(input, 1);
  }

  withServerRotation<T>(
    work: (
      rotate: (
        input: VaultRotateFieldsInput,
        commit: CommitVaultVersion
      ) => Promise<VaultReferenceRecord>,
      compare: (input: VaultStoreFieldsInput, version: number) => Promise<boolean>
    ) => Promise<T>
  ): Promise<T> {
    return this.change(() =>
      work(
        ({ reference, fields }, commit) =>
          this.writeFieldsInTurn(
            {
              referenceId: reference.referenceId,
              declarations: vaultReferenceFieldsOf(reference),
              fields,
              metadata: vaultOwnerOf(reference),
            },
            commit,
            reference.currentVersion
          ),
        (input, version) => this.matchesVersion(input, version)
      )
    );
  }

  private async matchesVersion(
    { metadata, referenceId, declarations, fields }: VaultStoreFieldsInput,
    version: number
  ) {
    const item = await readVaultItem(this.dataRoot, metadata, referenceId);
    if (
      !this.key.isActive ||
      !item?.sealed ||
      item.reference.status !== 'active' ||
      item.reference.currentVersion !== version ||
      item.materialVersion !== version ||
      item.pair ||
      JSON.stringify(vaultReferenceFieldsOf(item.reference)) !== JSON.stringify(declarations)
    )
      throw new VaultBackendError('backend-unavailable', 'Original Vault content is unavailable.');
    const original = openMaterialFields(
      this.key.bytes,
      { ...metadata, referenceId, version },
      declarations,
      item.sealed
    );
    try {
      let match = original.size === fields.length;
      for (const field of fields) {
        const value = Buffer.from(field.value);
        try {
          const saved = original.get(field.id);
          if (!saved || saved.length !== value.length || !timingSafeEqual(saved, value))
            match = false;
        } finally {
          value.fill(0);
        }
      }
      return match;
    } finally {
      for (const value of original.values()) value.fill(0);
    }
  }

  async check(input: VaultResolveInput) {
    (await this.resolve(input)).fill(0);
  }

  async listReferences(): Promise<VaultReferenceInventoryEntry[]> {
    if (!this.key.isActive) throw new VaultBackendError('vault-locked', LOCKED);
    const owner = { ownerScope: 'server' } as const;
    const target = await resolveVaultTarget(this.dataRoot, owner, 'read');
    const rows = await getCoreStorageClient(this.dataRoot).read(
      target,
      vaultStorageOperations.ops.materialRead,
      owner
    );
    if (!this.key.isActive) throw new VaultBackendError('vault-locked', LOCKED);
    return rows.map(({ reference, pair }) => ({ reference, providerSubscriptionAccount: pair }));
  }

  store(input: VaultStoreInput, commit: CommitVaultVersion) {
    return this.write(input, commit);
  }
  storeFields(input: VaultStoreFieldsInput, commit: CommitVaultVersion) {
    return this.writeFields(input, commit);
  }
  rotate({ reference, material }: VaultRotateInput, commit: CommitVaultVersion) {
    return this.write(
      { material, referenceId: reference.referenceId, metadata: vaultOwnerOf(reference) },
      commit,
      reference.currentVersion
    );
  }
  rotateFields({ reference, fields }: VaultRotateFieldsInput, commit: CommitVaultVersion) {
    return this.writeFields(
      {
        referenceId: reference.referenceId,
        declarations: vaultReferenceFieldsOf(reference),
        fields,
        metadata: vaultOwnerOf(reference),
      },
      commit,
      reference.currentVersion
    );
  }

  private writeFields(input: VaultStoreFieldsInput, commit: CommitVaultVersion, expected?: number) {
    return this.change(() => this.writeFieldsInTurn(input, commit, expected));
  }

  private async writeFieldsInTurn(
    { declarations, fields, metadata, referenceId }: VaultStoreFieldsInput,
    commit: CommitVaultVersion,
    expected?: number
  ) {
    if (!this.key.isActive) throw new VaultBackendError('vault-locked', LOCKED);
    const existing = await readVaultItem(this.dataRoot, metadata, referenceId);
    if (expected === undefined) {
      if (existing && existing.reference.status !== 'unbound')
        throw new VaultBackendError('backend-unavailable', 'Vault reference already exists.');
    } else {
      if (existing?.reference.status !== 'active')
        throw new VaultBackendError('reference-revoked', 'Vault reference is inactive.');
      if (existing.reference.currentVersion !== expected)
        throw new VaultBackendError('version-expired', 'Vault value has changed.');
    }
    const pair = existing?.pair ?? metadata.providerSubscriptionAccount;
    const version = (expected ?? 0) + 1;
    const identity = {
      ...metadata,
      referenceId,
      version,
      ...(pair ? { providerSubscriptionAccount: pair } : {}),
    };
    const sealed = sealMaterialFields(this.key.bytes, identity, declarations, fields);
    try {
      return await commit(version, { ...sealed, providerSubscriptionAccount: pair });
    } finally {
      if (metadata.ownerScope === 'server') await this.checkKnownSecrets();
    }
  }

  private write(
    { material, metadata, referenceId }: VaultStoreInput,
    commit: CommitVaultVersion,
    expected?: number
  ) {
    return this.change(async () => {
      if (!this.key.isActive) throw new VaultBackendError('vault-locked', LOCKED);
      const existing = await readVaultItem(this.dataRoot, metadata, referenceId);
      if (expected === undefined) {
        if (existing && existing.reference.status !== 'unbound')
          throw new VaultBackendError('backend-unavailable', 'Vault reference already exists.');
      } else {
        if (existing?.reference.status !== 'active')
          throw new VaultBackendError('reference-revoked', 'Vault reference is inactive.');
        if (existing.reference.currentVersion !== expected)
          throw new VaultBackendError('version-expired', 'Vault value has changed.');
      }
      const pair = existing?.pair ?? metadata.providerSubscriptionAccount;
      const version = (expected ?? 0) + 1;
      const identity = {
        ...metadata,
        referenceId,
        version,
        ...(pair ? { providerSubscriptionAccount: pair } : {}),
      };
      const sealed = sealMaterial(this.key.bytes, identity, material);
      try {
        return await commit(version, { ...sealed, providerSubscriptionAccount: pair });
      } finally {
        if (metadata.ownerScope === 'server') await this.checkKnownSecrets();
      }
    });
  }

  async erase(input: VaultEraseInput) {
    const erased = await proveVaultErasure(this.dataRoot, input);
    if (!input.owner || input.owner.ownerScope === 'server') await this.refreshKnownSecrets();
    return erased;
  }

  knownSecrets() {
    if (!this.key.isActive) throw new VaultBackendError('vault-locked', LOCKED);
    if (!this.#known)
      throw new VaultBackendError('backend-unavailable', 'The Vault inventory cannot be checked.');
    return this.#known;
  }

  refreshKnownSecrets() {
    return this.betweenChanges(() => this.checkKnownSecrets());
  }

  /** The inventory and its individual reads run in the same turn as the change that requested them. */
  async checkKnownSecrets() {
    if (!this.key.isActive) return;
    try {
      const known = new Map<string, KnownServerSecret>();
      for (const { reference } of await this.listReferences()) {
        const { referenceId, status, currentVersion } = reference;
        if (status !== 'active') continue;
        try {
          const item = await readVaultItem(this.dataRoot, { ownerScope: 'server' }, referenceId);
          this.open(item, currentVersion).fill(0);
          known.set(referenceId, {
            referenceId,
            refusal: null,
            ...(item?.pair ? { account: item.pair } : {}),
          });
        } catch (error) {
          known.set(referenceId, {
            referenceId,
            refusal: error instanceof VaultBackendError ? error.code : 'backend-unavailable',
          });
        }
      }
      this.#known = known;
    } catch (cause) {
      this.#known = null;
      logRedactedErrorCause('vault_references_unread', cause);
    }
  }
}

/** Runs work one after the other, in the order in which it was asked. */
type InTurn = <T>(work: () => Promise<T>) => Promise<T>;
const oneAtATime = (): InTurn => {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const mine = last.then(work);
    last = mine.catch(() => undefined);
    return mine;
  };
};
