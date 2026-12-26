import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  type KnownServerSecret,
  VaultBackendError,
  type VaultBackendErrorCode,
  type VaultEraseInput,
  type VaultListReferencesInput,
  type VaultReferenceInventoryEntry,
  type VaultResolveInput,
} from './vault-backend.js';
import {
  createEncryptedFileVaultBackend,
  type VaultFilesInspection,
  type VaultPrepareInput,
  type VaultVersion,
} from './vault-encrypted-file-backend.js';
import { verifyEncryptedFileVaultKey } from './vault-encrypted-file-store.js';
import {
  inspectEncryptedFileVaultKeyFileMode,
  loadEncryptedFileVaultKeyFile,
  type VaultKeyFileModeInspection,
} from './vault-key-file.js';

/*
 * What the file worker does for the Vault. Each step opens the store, does one thing and ends without
 * a wait, so no other change of a secret comes between its check and its write.
 */

/** Where the store is, and how it is used. */
export interface VaultStorePlace {
  readonly storeDir: string;
  /** A copy for this step alone. The worker wipes it. */
  readonly masterKey: Uint8Array;
  readonly rotationGraceMs?: number | undefined;
  /** The time of the step, when it is not the time of the system. */
  readonly nowIso?: string | undefined;
}

/** One use of a store with its key. */
export type VaultUse =
  /** Makes the store when there is none, and removes what interrupted writes left. */
  | { readonly kind: 'open' }
  | { readonly kind: 'resolve'; readonly input: VaultResolveInput }
  /** Refuses as `resolve` does, and gives no secret. */
  | { readonly kind: 'check'; readonly input: VaultResolveInput }
  /** Checks each of these secrets, and says for each what `check` says. */
  | { readonly kind: 'check-all'; readonly inputs: readonly VaultResolveInput[] }
  | { readonly kind: 'list'; readonly input: VaultListReferencesInput }
  /** Tells what the files of every reference say, for a comparison with what Core knows. */
  | { readonly kind: 'inspect' }
  /** Writes a version that nobody can use yet. */
  | { readonly kind: 'prepare'; readonly input: VaultPrepareInput }
  /** Makes a version that Core committed the current one. */
  | { readonly kind: 'publish'; readonly input: VaultVersion }
  /** Destroys what was prepared and not committed. */
  | { readonly kind: 'discard'; readonly input: VaultVersion }
  /** Destroys the material of a withdrawn reference. */
  | { readonly kind: 'erase'; readonly input: VaultEraseInput }
  /** Destroys expired versions that a read left in place. */
  | { readonly kind: 'end-expired'; readonly referenceIds: readonly string[] };

/** One thing that Core asks of the Vault files. */
export type VaultStep =
  /** Takes the key out of its file. */
  | { readonly kind: 'load-key'; readonly dataRoot: string; readonly keyFilePath: string }
  /** Proves that the key in a file opens the store. */
  | {
      readonly kind: 'check-key';
      readonly dataRoot: string;
      readonly keyFilePath: string;
      readonly storeDir: string;
    }
  | {
      readonly kind: 'inspect-key-file';
      readonly dataRoot: string;
      readonly keyFilePath: string;
    }
  | (VaultUse & VaultStorePlace);

/** What a step answers. */
export interface VaultStepAnswer {
  readonly refused?: { readonly code: VaultBackendErrorCode; readonly reason: string };
  /** A key or the material of a secret, in a buffer of its own that moves to the asking thread. */
  readonly secret?: Uint8Array<ArrayBuffer>;
  readonly references?: readonly VaultReferenceInventoryEntry[];
  readonly checked?: readonly KnownServerSecret[];
  /** The number of a prepared version. */
  readonly version?: number;
  readonly inspection?: VaultFilesInspection;
  /** Redacted external key-file permission observation. */
  readonly keyFileMode?: VaultKeyFileModeInspection;
  /** References with versions that are expired and still have a file. */
  readonly expired?: readonly string[];
}

/** Whether a step writes files. */
export const changesVault = ({ kind }: Pick<VaultStep, 'kind'>): boolean =>
  kind !== 'load-key' &&
  kind !== 'check-key' &&
  kind !== 'inspect-key-file' &&
  kind !== 'resolve' &&
  kind !== 'check' &&
  kind !== 'check-all' &&
  kind !== 'list' &&
  kind !== 'inspect';

/** Does one step. A refusal is an answer, and its cause stays in the log of this thread. */
export function runVaultStep(step: VaultStep): VaultStepAnswer {
  try {
    return run(step);
  } catch (error) {
    const refusal =
      error instanceof VaultBackendError
        ? error
        : new VaultBackendError('backend-unavailable', 'Encrypted-file vault files failed.');
    const cause = refusal === error ? refusal.cause : error;
    if (cause !== undefined) logRedactedErrorCause('vault_refused', cause, { code: refusal.code });
    return { refused: { code: refusal.code, reason: refusal.reason } };
  } finally {
    if ('masterKey' in step) step.masterKey.fill(0);
    if ('input' in step && 'material' in step.input && typeof step.input.material !== 'string')
      step.input.material.fill(0);
  }
}

function run(step: VaultStep): VaultStepAnswer {
  if (step.kind === 'load-key') return { secret: ownBuffer(loadEncryptedFileVaultKeyFile(step)) };
  if (step.kind === 'inspect-key-file') {
    return { keyFileMode: inspectEncryptedFileVaultKeyFileMode(step) };
  }
  if (step.kind === 'check-key') {
    const key = loadEncryptedFileVaultKeyFile(step);
    try {
      verifyEncryptedFileVaultKey(step.storeDir, key);
    } finally {
      key.fill(0);
    }
    return {};
  }

  const { storeDir, masterKey, rotationGraceMs, nowIso } = step;
  const files = createEncryptedFileVaultBackend({
    storeDir,
    masterKey,
    ...(rotationGraceMs === undefined ? {} : { rotationGraceMs }),
    ...(nowIso === undefined ? {} : { now: () => nowIso }),
    use: step.kind === 'open' ? 'open' : changesVault(step) ? 'change' : 'read',
  });
  switch (step.kind) {
    case 'open':
      return {};
    case 'resolve':
      return withExpired(files, () => ({ secret: ownBuffer(files.resolve(step.input)) }));
    case 'check':
      return withExpired(files, () => {
        files.check(step.input);
        return {};
      });
    case 'check-all':
      return withExpired(files, () => ({ checked: step.inputs.map((it) => checked(files, it)) }));
    case 'list':
      return withExpired(files, () => ({ references: files.listReferences(step.input) }));
    case 'inspect':
      return { inspection: files.inspect() };
    case 'prepare':
      return { version: files.prepare(step.input) };
    case 'publish':
      files.publish(step.input);
      return {};
    case 'discard':
      files.discard(step.input);
      return {};
    case 'erase':
      files.erase(step.input);
      return {};
    case 'end-expired':
      for (const referenceId of step.referenceIds)
        try {
          files.listReferences({ referenceId });
        } catch (error) {
          logRedactedErrorCause('vault_reference_unreadable', error);
        }
      return {};
  }
}

/** What a use of one secret gets. A secret that is refused hides no other. */
function checked(
  files: ReturnType<typeof createEncryptedFileVaultBackend>,
  input: VaultResolveInput
): KnownServerSecret {
  const { referenceId } = input;
  try {
    files.check(input);
    const [entry] = files.listReferences({ referenceId });
    const account = entry?.providerSubscriptionAccount;
    return { referenceId, refusal: null, ...(account ? { account } : {}) };
  } catch (error) {
    logRedactedErrorCause('vault_reference_unreadable', error);
    const refusal = error instanceof VaultBackendError ? error.code : 'backend-unavailable';
    return { referenceId, refusal };
  }
}

/** Adds what a read left in place, also to its refusal. */
function withExpired(
  files: ReturnType<typeof createEncryptedFileVaultBackend>,
  read: () => VaultStepAnswer
): VaultStepAnswer {
  let answer: VaultStepAnswer;
  try {
    answer = read();
  } catch (error) {
    if (!(error instanceof VaultBackendError) || files.expired.size === 0) throw error;
    answer = { refused: { code: error.code, reason: error.reason } };
  }
  return files.expired.size === 0 ? answer : { ...answer, expired: [...files.expired] };
}

/** Moves bytes to a buffer that holds nothing else, so that it can go to another thread. */
export function ownBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const own = new Uint8Array(bytes);
  bytes.fill(0);
  return own;
}
