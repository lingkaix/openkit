import { join } from 'node:path';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerVault } from '../storage/file-worker-client.js';
import { settleVaultFiles } from './settled-vault-files.js';
import {
  type CommitVaultVersion,
  createLockedVaultBackend,
  isUnknownVaultEnd,
  type VaultBackend,
  VaultBackendError,
  VaultChangeUnpublishedError,
  type VaultEntryMetadata,
  type VaultEraseInput,
  type VaultListReferencesInput,
  type VaultReferenceInventoryEntry,
  type VaultResolveInput,
  type VaultRotateInput,
  type VaultSecretMaterial,
  type VaultStoreInput,
  vaultOwnerOf,
} from './vault-backend.js';
import type { VaultReferenceRecord } from './vault-references.js';
import {
  changesVault,
  type VaultStep,
  type VaultStepAnswer,
  type VaultUse,
} from './vault-steps.js';
import { getVaultReferenceOffMain } from './vault-storage.js';

/** Required raw encrypted-file unlock key length. */
const RAW_UNLOCK_KEY_BYTES = 32;

/** The Vault store of a deployment. */
export const vaultStoreDir = (dataRoot: string) => join(dataRoot, 'server', 'vault');

/** Input used to create process-local vault unlock state. */
export interface CreateVaultUnlockStateInput {
  /** Backend kind managed by this state holder. */
  readonly backendKind: 'encrypted-file';
  /** The deployment whose Vault this is. */
  readonly dataRoot: string;
  /** Milliseconds prior versions remain resolvable after rotation. */
  readonly rotationGraceMs?: number;
  /** Optional deterministic clock. */
  readonly now?: () => string;
}

/** Where an unlock takes the key from: the raw bytes of a person, or a file on the host. */
export type VaultUnlockInput =
  | { readonly masterKey: Uint8Array }
  | { readonly keyFilePath: string };

/** Off-Main observation descriptor carrying a dedicated key copy for worker transfer and zeroization. */
export interface VaultOffMainObserveDescriptor {
  readonly backendKind: 'encrypted-file';
  readonly storeDir: string;
  readonly masterKey: Uint8Array;
  readonly nowIso?: string | undefined;
}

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
  /**
   * Returns a freshly copied off-Main observation descriptor while unlocked, or null when locked.
   * Callers must transfer or zeroize `masterKey` immediately after handing it to the file worker.
   */
  observeOffMainDescriptor(): VaultOffMainObserveDescriptor | null;
}

/** Creates process-local vault unlock state. */
export function createVaultUnlockState(input: CreateVaultUnlockStateInput): VaultUnlockState {
  return new ProcessVaultUnlockState(input);
}

/** The key of an unlocked Vault. Wiping it ends every use that still has this object. */
class VaultKey {
  #bytes: Uint8Array | null;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get isActive(): boolean {
    return this.#bytes !== null;
  }

  /** A copy that one step owns. */
  copy(): Uint8Array<ArrayBuffer> {
    if (!this.#bytes) throw new VaultBackendError('vault-locked', LOCKED);
    return new Uint8Array(this.#bytes);
  }

  wipe(): void {
    this.#bytes?.fill(0);
    this.#bytes = null;
  }
}

const LOCKED = 'Vault backend is locked.';
/** How often a change asks for the publication of its version. */
const PUBLISH_ATTEMPTS = 3;

class ProcessVaultUnlockState implements VaultUnlockState {
  readonly #input: CreateVaultUnlockStateInput;
  #current: VaultBackend = createLockedVaultBackend({ diagnostic: LOCKED, kind: 'encrypted-file' });
  #key: VaultKey | null = null;
  /** Counts the locks, so that an unlock sees one that arrived while it waited. */
  #locks = 0;
  /** Two unlocks end in the order in which they were asked. */
  #lastUnlock: Promise<unknown> = Promise.resolve();
  readonly #inTurn: InTurn;

  constructor(input: CreateVaultUnlockStateInput) {
    this.#input = input;
    const inTurn = oneAtATime();
    // Whoever waits for a turn already counts as a file writer. Otherwise a copy of the deployment and
    // two changes of a secret could wait for each other.
    this.#inTurn = (work) => getCoreStorageClient(input.dataRoot).asFileWriter(() => inTurn(work));
  }

  backend(): VaultBackend {
    return this.#current;
  }

  async verifyKeyFile(keyFilePath: string): Promise<void> {
    const { dataRoot } = this.#input;
    try {
      granted(
        await ask({ kind: 'check-key', dataRoot, keyFilePath, storeDir: vaultStoreDir(dataRoot) })
      );
    } catch (cause) {
      throw new Error('vault.encryptedFile.keyFilePath: the source cannot unlock this Vault.', {
        cause,
      });
    }
  }

  async unlock(input: VaultUnlockInput): Promise<VaultBackend> {
    if ('masterKey' in input && input.masterKey.byteLength !== RAW_UNLOCK_KEY_BYTES)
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
    const key = new VaultKey(
      typeof given === 'string'
        ? granted(await ask({ kind: 'load-key', dataRoot, keyFilePath: given })).secret!
        : given
    );
    try {
      const vault = new UnlockedVault(this.#input, key, this.#inTurn);
      await this.#inTurn(() => vault.open());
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
    this.#locks += 1;
    this.#key?.wipe();
    this.#key = null;
    this.#current = createLockedVaultBackend({ diagnostic: LOCKED, kind: 'encrypted-file' });
    return this.#current;
  }

  observeOffMainDescriptor(): VaultOffMainObserveDescriptor | null {
    if (!this.#key) return null;
    return {
      backendKind: 'encrypted-file',
      storeDir: vaultStoreDir(this.#input.dataRoot),
      masterKey: this.#key.copy(),
      ...(this.#input.now ? { nowIso: this.#input.now() } : {}),
    };
  }
}

/** The Vault between one unlock and the next lock. */
class UnlockedVault implements VaultBackend {
  readonly kind = 'encrypted-file' as const;
  readonly #input: CreateVaultUnlockStateInput;
  readonly #key: VaultKey;
  /**
   * Changes of a secret and the settlement of an unlock do not overlap: a version that is prepared is
   * either about to be committed, or nobody commits it any more.
   */
  readonly #inTurn: InTurn;
  #isEndingExpired = false;
  /** Null after a read that failed. */
  #known: ReadonlyMap<string, VaultReferenceInventoryEntry> | null = null;

  constructor(input: CreateVaultUnlockStateInput, key: VaultKey, inTurn: InTurn) {
    this.#input = input;
    this.#key = key;
    this.#inTurn = inTurn;
  }

  /** Opens the store on disk, makes it when there is none, and finishes what a crash left. */
  async open(): Promise<void> {
    this.#know(await this.#run({ kind: 'open' }));
    const isChanged = await settleVaultFiles(this.#input.dataRoot, (use) => this.#run(use)).catch(
      (error) => {
        // The metadata decides each use, so files that are not settled give nobody a wrong secret.
        logRedactedErrorCause('vault_files_unsettled', error);
        return true;
      }
    );
    if (isChanged) await this.#readAll();
  }

  health(): ReturnType<VaultBackend['health']> {
    return this.#key.isActive
      ? {
          diagnostic: 'encrypted-file vault backend is unlocked',
          kind: this.kind,
          state: 'available',
        }
      : { diagnostic: 'encrypted-file vault backend is locked', kind: this.kind, state: 'locked' };
  }

  async resolve(input: VaultResolveInput): Promise<Uint8Array> {
    return (await this.#use({ kind: 'resolve', input })).secret!;
  }

  async check(input: VaultResolveInput): Promise<void> {
    await this.#use({ kind: 'check', input });
  }

  /** A version that is stored and not published can belong to a change that runs now. */
  async #use(use: VaultUse): Promise<VaultStepAnswer> {
    try {
      return await this.#run(use);
    } catch (error) {
      if (!(error instanceof VaultBackendError) || error.code !== 'unlock-required') throw error;
      await this.#inTurn(async () => {});
      return this.#run(use);
    }
  }

  async listReferences(
    input: VaultListReferencesInput = {}
  ): Promise<VaultReferenceInventoryEntry[]> {
    const answer = await this.#run({ kind: 'list', input });
    if (Object.keys(input).length === 0) this.#know(answer);
    return [...answer.references!];
  }

  store(
    { referenceId, material, metadata }: VaultStoreInput,
    commit: CommitVaultVersion
  ): Promise<VaultReferenceRecord> {
    return this.#change(referenceId, material, metadata, commit, (known) => {
      if (known && known.status !== 'unbound')
        throw new VaultBackendError('backend-unavailable', 'Vault reference already exists.');
      return 0;
    });
  }

  rotate(
    { reference, material }: VaultRotateInput,
    commit: CommitVaultVersion
  ): Promise<VaultReferenceRecord> {
    return this.#change(
      reference.referenceId,
      material,
      vaultOwnerOf(reference),
      commit,
      (known) => {
        if (known?.status !== 'active')
          throw new VaultBackendError('reference-revoked', 'Vault reference is not active.');
        if (known.currentVersion !== reference.currentVersion)
          throw new VaultBackendError('version-expired', 'Vault material generation changed.');
        return known.currentVersion;
      }
    );
  }

  async erase(input: VaultEraseInput): Promise<void> {
    try {
      this.#learn(await this.#run({ kind: 'erase', input }));
    } catch (error) {
      if (error instanceof VaultBackendError && error.code === 'reference-not-found') return;
      logRedactedErrorCause('vault_withdrawn_secret_kept', error);
      await this.#readAll();
    }
  }

  knownReferences(): readonly VaultReferenceInventoryEntry[] {
    if (!this.#key.isActive) throw new VaultBackendError('vault-locked', LOCKED);
    if (!this.#known)
      throw new VaultBackendError(
        'backend-unavailable',
        'The references of the Vault cannot be read.'
      );
    return [...this.#known.values()];
  }

  /**
   * Prepares a version, lets Core commit it, and publishes it. Only the commit decides: when it fails,
   * the version is discarded, and when nobody knows how it ended, the version waits for the next
   * unlock, which reads what Core stored.
   *
   * @param requireBase Checks the reference as it is now, and answers with its committed version.
   */
  #change(
    referenceId: string,
    material: VaultSecretMaterial,
    metadata: VaultEntryMetadata,
    commit: CommitVaultVersion,
    requireBase: (known: VaultReferenceRecord | null) => number
  ): Promise<VaultReferenceRecord> {
    // The caller may wipe its material as soon as this returns.
    const bytes = bytesOf(material);
    return this.#inTurn(async () => {
      try {
        const committedVersion = requireBase(
          await getVaultReferenceOffMain(this.#input.dataRoot, metadata, referenceId)
        );
        const { version } = await this.#run(
          {
            kind: 'prepare',
            input: { referenceId, material: bytes, metadata, committedVersion },
          },
          bytes
        );
        const [committed] = await Promise.allSettled([commit(version!)]);
        if (committed.status === 'rejected') {
          if (!isUnknownVaultEnd(committed.reason))
            await this.#run({ kind: 'discard', input: { referenceId, version: version! } }).catch(
              // Nobody can use it, and the next change or unlock discards it.
              (error) => logRedactedErrorCause('vault_files_unsettled', error)
            );
          throw committed.reason;
        }
        await this.#publish(committed.value);
        return committed.value;
      } finally {
        if (bytes.byteLength) bytes.fill(0);
      }
    });
  }

  /** Makes the version that a change stored the current one in its files. A repetition is harmless. */
  async #publish(reference: VaultReferenceRecord): Promise<void> {
    const { referenceId, currentVersion: version } = reference;
    for (let attempt = 1; ; attempt += 1) {
      try {
        this.#learn(await this.#run({ kind: 'publish', input: { referenceId, version } }));
        return;
      } catch (cause) {
        logRedactedErrorCause('vault_files_unsettled', cause);
        if (attempt === PUBLISH_ATTEMPTS)
          throw new VaultChangeUnpublishedError(reference, { cause });
      }
    }
  }

  async #readAll(): Promise<void> {
    this.#known = null;
    if (this.#key.isActive)
      await this.listReferences().catch((cause) =>
        logRedactedErrorCause('vault_references_unread', cause)
      );
  }

  /** Takes over what a step wrote. */
  #learn({ references = [] }: VaultStepAnswer): void {
    if (!this.#known) return;
    const known = new Map(this.#known);
    for (const entry of references) known.set(entry.referenceId, entry);
    this.#known = known;
  }

  #know({ references }: VaultStepAnswer): void {
    this.#known = references
      ? new Map(references.map((entry) => [entry.referenceId, entry]))
      : null;
  }

  /** Runs one step with a copy of the key. */
  async #run(use: VaultUse, material?: Uint8Array<ArrayBuffer>): Promise<VaultStepAnswer> {
    const { dataRoot, now, rotationGraceMs } = this.#input;
    const run = () => {
      const masterKey = this.#key.copy();
      return ask(
        { ...use, storeDir: vaultStoreDir(dataRoot), masterKey, rotationGraceMs, nowIso: now?.() },
        material ? [masterKey, material] : [masterKey]
      );
    };
    try {
      // A copy of the whole deployment holds a change with all that belongs to it, or nothing of it.
      if (changesVault(use))
        // What was changed stays true when the Vault was locked meanwhile.
        return granted(await getCoreStorageClient(dataRoot).asFileWriter(run));
      const answer = await run();
      if (!this.#key.isActive) {
        answer.secret?.fill(0);
        throw new VaultBackendError('vault-locked', LOCKED);
      }
      if (answer.expired) this.#endExpired(answer.expired);
      return granted(answer);
    } finally {
      if (material?.byteLength) material.fill(0);
    }
  }

  /**
   * Destroys expired versions after a read found them. The read does not wait for it: nobody can use
   * them any more, and a copy of the deployment can hold the change back. What fails here is found by
   * the next read.
   */
  #endExpired(referenceIds: readonly string[]): void {
    if (this.#isEndingExpired) return;
    this.#isEndingExpired = true;
    void this.#run({ kind: 'end-expired', referenceIds })
      .catch((error) => logRedactedErrorCause('vault_expired_versions_kept', error))
      .finally(() => {
        this.#isEndingExpired = false;
      });
  }
}

/** Hands one step to the file worker. The secrets of the step are gone here afterwards. */
async function ask(
  step: VaultStep,
  secrets: readonly Uint8Array<ArrayBuffer>[] = []
): Promise<VaultStepAnswer> {
  try {
    return await fileWorkerVault(step, secrets);
  } catch (cause) {
    throw new VaultBackendError('backend-unavailable', 'The Vault files cannot be reached.', {
      cause,
    });
  } finally {
    // A buffer that moved to the worker is empty here.
    for (const secret of secrets) if (secret.byteLength > 0) secret.fill(0);
  }
}

function granted(answer: VaultStepAnswer): VaultStepAnswer {
  if (answer.refused) throw new VaultBackendError(answer.refused.code, answer.refused.reason);
  return answer;
}

/** The bytes of a secret in a buffer that one step owns. */
const bytesOf = (material: VaultSecretMaterial): Uint8Array<ArrayBuffer> =>
  typeof material === 'string' ? new TextEncoder().encode(material) : new Uint8Array(material);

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
