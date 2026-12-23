import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { VaultReferenceFiles } from './vault-encrypted-file-backend.js';
import type { VaultReferenceRecord } from './vault-references.js';
import type { VaultStepAnswer, VaultUse } from './vault-steps.js';
import { listVaultReferencesOffMain } from './vault-storage.js';

/**
 * Brings the files of the Vault to what Core stored, after a crash or a file step that failed. The
 * metadata has decided each change: a committed version is published, a prepared one that was never
 * committed is discarded, and the material of a withdrawn reference is erased.
 *
 * It guesses nothing. Material that Core has no reference for, or whose files are ahead of Core, stays
 * as it is and is named in the log. Nobody can use it: a use needs the active reference and its version.
 *
 * @param run Does one step with the files.
 * @returns Whether a file changed.
 */
export async function settleVaultFiles(
  dataRoot: string,
  run: (use: VaultUse) => Promise<VaultStepAnswer>
): Promise<boolean> {
  const { readable, unreadable } = (await run({ kind: 'inspect' })).inspection!;
  const byOwner = new Map<string, VaultReferenceFiles[]>();
  for (const files of readable) {
    const { ownerScope, workspaceId = '', userId = '' } = files.owner;
    const key = JSON.stringify([ownerScope, workspaceId, userId]);
    byOwner.set(key, [...(byOwner.get(key) ?? []), files]);
  }
  const kept = [...unreadable];
  let isChanged = false;
  for (const files of byOwner.values()) {
    let known: Map<string, VaultReferenceRecord>;
    try {
      const references = await listVaultReferencesOffMain(dataRoot, files[0]!.owner);
      known = new Map(references.map((reference) => [reference.referenceId, reference]));
    } catch (error) {
      // Without the metadata of the owner nothing is decided about the secrets of the owner.
      logRedactedErrorCause('vault_files_unsettled', error);
      kept.push(...files.map(({ referenceId }) => referenceId));
      continue;
    }
    for (const file of files) {
      const step = settlementOf(file, known.get(file.referenceId));
      if (step === 'settled') continue;
      try {
        if (step === 'kept') throw new Error('The files do not match what Core stored.');
        await run(step);
        isChanged = true;
      } catch (error) {
        logRedactedErrorCause('vault_files_unsettled', error);
        kept.push(file.referenceId);
      }
    }
  }
  if (kept.length > 0)
    logRedactedErrorCause(
      'vault_references_need_inspection',
      new Error(`Stored secrets that nobody can use: ${kept.join(', ')}`)
    );
  return isChanged;
}

/** What is left to do with the files of one reference. `reference` is what Core stored about it. */
function settlementOf(
  { referenceId, publishedVersion, isPrepared, isRevoked, isErased }: VaultReferenceFiles,
  reference: VaultReferenceRecord | undefined
): VaultUse | 'settled' | 'kept' {
  const committedVersion =
    reference && reference.status !== 'unbound' ? reference.currentVersion : 0;
  if (reference?.status === 'revoked')
    return isErased ? 'settled' : { kind: 'erase', input: { referenceId } };
  if (isRevoked || publishedVersion > committedVersion) return 'kept';
  if (publishedVersion < committedVersion)
    return { kind: 'publish', input: { referenceId, version: committedVersion } };
  return isPrepared
    ? { kind: 'discard', input: { referenceId, version: publishedVersion + 1 } }
    : 'settled';
}
