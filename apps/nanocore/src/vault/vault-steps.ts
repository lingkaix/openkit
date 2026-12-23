import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  VaultBackendError,
  type VaultBackendErrorCode,
  type VaultListReferencesInput,
  type VaultReferenceInventoryEntry,
  type VaultResolveInput,
  type VaultRevokeInput,
  type VaultRotateInput,
  type VaultStoreInput,
} from './vault-backend.js';
import { createEncryptedFileVaultBackend } from './vault-encrypted-file-backend.js';
import { verifyEncryptedFileVaultKey } from './vault-encrypted-file-store.js';
import { loadEncryptedFileVaultKeyFile } from './vault-key-file.js';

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
  | { readonly kind: 'resolve' | 'assert-current'; readonly input: VaultResolveInput }
  | { readonly kind: 'list'; readonly input: VaultListReferencesInput }
  | { readonly kind: 'store'; readonly input: VaultStoreInput }
  | { readonly kind: 'rotate'; readonly input: VaultRotateInput }
  | { readonly kind: 'revoke'; readonly input: VaultRevokeInput }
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
  | (VaultUse & VaultStorePlace);

/** What a step answers. */
export interface VaultStepAnswer {
  readonly refused?: { readonly code: VaultBackendErrorCode; readonly reason: string };
  /** A key or the material of a secret, in a buffer of its own that moves to the asking thread. */
  readonly secret?: Uint8Array<ArrayBuffer>;
  /** What the step read or wrote. Not there when the files of the store cannot be read. */
  readonly references?: readonly VaultReferenceInventoryEntry[];
  /** References with versions that are expired and still have a file. */
  readonly expired?: readonly string[];
}

/** Whether a step writes files. */
export const changesVault = ({ kind }: Pick<VaultStep, 'kind'>): boolean =>
  kind === 'open' ||
  kind === 'store' ||
  kind === 'rotate' ||
  kind === 'revoke' ||
  kind === 'end-expired';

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
  const refusalOr = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      logRedactedErrorCause('vault_reference_unreadable', error);
      return undefined;
    }
  };
  switch (step.kind) {
    case 'open': {
      // A damaged secret does not lock the others.
      const references = refusalOr(() => files.listReferences());
      return references ? { references } : {};
    }
    case 'resolve':
      return withExpired(files, () => ({ secret: ownBuffer(files.resolve(step.input)) }));
    case 'assert-current':
      return withExpired(files, () => {
        files.assertResolutionCurrent(step.input);
        return {};
      });
    case 'list':
      return withExpired(files, () => ({ references: files.listReferences(step.input) }));
    case 'store':
      return { references: [files.store(step.input)] };
    case 'rotate':
      return { references: [files.rotate(step.input)] };
    case 'revoke':
      return { references: [files.revoke(step.input)] };
    case 'end-expired':
      for (const referenceId of step.referenceIds)
        refusalOr(() => files.listReferences({ referenceId }));
      return {};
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
