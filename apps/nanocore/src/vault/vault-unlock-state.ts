import { join } from 'node:path';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { FileWorkerError, fileWorkerVault } from '../storage/file-worker-client.js';
import {
  createLockedVaultBackend,
  type VaultBackend,
  VaultBackendError,
  VaultChangeUnknownError,
  type VaultListReferencesInput,
  type VaultReferenceInventoryEntry,
  type VaultResolveInput,
  type VaultRevokeInput,
  type VaultRotateInput,
  type VaultSecretMaterial,
  type VaultStoreInput,
} from './vault-backend.js';
import {
  changesVault,
  type VaultStep,
  type VaultStepAnswer,
  type VaultUse,
} from './vault-steps.js';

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

class ProcessVaultUnlockState implements VaultUnlockState {
  readonly #input: CreateVaultUnlockStateInput;
  #current: VaultBackend = createLockedVaultBackend({ diagnostic: LOCKED, kind: 'encrypted-file' });
  #key: VaultKey | null = null;
  /** Counts the locks, so that an unlock sees one that arrived while it waited. */
  #locks = 0;
  /** Two unlocks end in the order in which they were asked. */
  #lastUnlock: Promise<unknown> = Promise.resolve();

  constructor(input: CreateVaultUnlockStateInput) {
    this.#input = input;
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
      const vault = new UnlockedVault(this.#input, key);
      await vault.open();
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
  #isEndingExpired = false;
  /** Null after a read that failed. */
  #known: ReadonlyMap<string, VaultReferenceInventoryEntry> | null = null;

  constructor(input: CreateVaultUnlockStateInput, key: VaultKey) {
    this.#input = input;
    this.#key = key;
  }

  /** Opens the store on disk, and makes it when there is none. */
  async open(): Promise<void> {
    this.#know(await this.#run({ kind: 'open' }));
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
    return (await this.#run({ kind: 'resolve', input })).secret!;
  }

  async assertResolutionCurrent(input: VaultResolveInput): Promise<void> {
    await this.#run({ kind: 'assert-current', input });
  }

  async listReferences(
    input: VaultListReferencesInput = {}
  ): Promise<VaultReferenceInventoryEntry[]> {
    const answer = await this.#run({ kind: 'list', input });
    if (Object.keys(input).length === 0) this.#know(answer);
    return [...answer.references!];
  }

  store(input: VaultStoreInput): Promise<VaultReferenceInventoryEntry> {
    const material = bytesOf(input.material);
    return this.#change({ kind: 'store', input: { ...input, material } }, material);
  }

  rotate(input: VaultRotateInput): Promise<VaultReferenceInventoryEntry> {
    const material = bytesOf(input.material);
    return this.#change({ kind: 'rotate', input: { ...input, material } }, material);
  }

  revoke(input: VaultRevokeInput): Promise<VaultReferenceInventoryEntry> {
    return this.#change({ kind: 'revoke', input });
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
   * Changes one secret. When a change did not come to its end, nobody knows what is stored, so Core
   * reads all references again before it answers.
   */
  async #change(
    use: VaultUse,
    material?: Uint8Array<ArrayBuffer>
  ): Promise<VaultReferenceInventoryEntry> {
    try {
      const changed = (await this.#run(use, material)).references![0]!;
      if (this.#known) this.#known = new Map(this.#known).set(changed.referenceId, changed);
      return changed;
    } catch (error) {
      this.#known = null;
      if (this.#key.isActive)
        await this.listReferences().catch((cause) =>
          logRedactedErrorCause('vault_references_unread', cause)
        );
      throw error;
    }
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
    const isUnknown =
      cause instanceof FileWorkerError &&
      cause.code === 'recovery_required' &&
      ['store', 'rotate', 'revoke'].includes(step.kind);
    if (isUnknown) throw new VaultChangeUnknownError({ cause });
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
