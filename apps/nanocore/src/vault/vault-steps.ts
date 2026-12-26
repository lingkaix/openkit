import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_RESTORE_NAMESPACE_DIR } from '../storage/fs-layout.js';
import {
  convertLegacyValue,
  discardFirstPreparations,
  eraseLegacyEntries,
  inspectLegacyVault,
  removeEmptyLegacyVault,
  withdrawnPair,
} from './legacy-vault.js';
import { VaultBackendError, type VaultEntryMetadata } from './vault-backend.js';
import {
  inspectEncryptedFileVaultKeyFileMode,
  loadEncryptedFileVaultKeyFile,
  type VaultKeyFileModeInspection,
} from './vault-key-file.js';
import type { VaultStoredItem } from './vault-storage.js';

export type VaultStep = { dataRoot: string } & (
  | { kind: 'load-key'; keyFilePath: string }
  | { kind: 'inspect-key-file'; keyFilePath: string }
  | { kind: 'inspect'; masterKey: Uint8Array }
  | { kind: 'convert'; masterKey: Uint8Array; item: VaultStoredItem; now: string }
  | { kind: 'discard'; masterKey: Uint8Array; ids: string[]; owners: VaultEntryMetadata[] }
  | { kind: 'pair'; referenceId: string }
  | { kind: 'erase'; ids: string[]; owner?: VaultEntryMetadata }
  | { kind: 'finish' }
);
export interface VaultStepAnswer {
  secret?: Uint8Array<ArrayBuffer>;
  keyFileMode?: VaultKeyFileModeInspection;
  legacy?: ReturnType<typeof inspectLegacyVault>;
  result?: ReturnType<typeof convertLegacyValue>;
  pair?: ReturnType<typeof withdrawnPair>;
  erased?: boolean;
  discarded?: string[];
}
export const changesVault = ({ kind }: VaultStep) =>
  kind === 'erase' || kind === 'finish' || kind === 'discard';

/** File access ends with the last upgrade entry. The master key remains outside the Data Root. */
export function runVaultStep(step: VaultStep): VaultStepAnswer {
  const dir = join(step.dataRoot, 'server', 'vault');
  try {
    switch (step.kind) {
      case 'load-key': {
        const key = loadEncryptedFileVaultKeyFile(step);
        try {
          return { secret: new Uint8Array(key) };
        } finally {
          key.fill(0);
        }
      }
      case 'inspect-key-file':
        return { keyFileMode: inspectEncryptedFileVaultKeyFileMode(step) };
      case 'inspect':
        return { legacy: inspectLegacyVault(dir, step.masterKey) };
      case 'convert':
        return { result: convertLegacyValue(dir, step.masterKey, step.item, step.now) };
      case 'discard':
        return { discarded: discardFirstPreparations(dir, step.masterKey, step.ids, step.owners) };
      case 'pair':
        return { pair: withdrawnPair(dir, step.referenceId) };
      case 'finish':
        removeEmptyLegacyVault(dir);
        return {};
      case 'erase': {
        eraseLegacyEntries(dir, step.ids, step.owner);
        const workspaceId = step.owner?.workspaceId;
        if (workspaceId) {
          const restore = join(
            step.dataRoot,
            'workspaces',
            WORKSPACE_RESTORE_NAMESPACE_DIR,
            workspaceId
          );
          if (
            lstatSync(restore, { throwIfNoEntry: false }) &&
            readdirSync(restore).some((revision) =>
              ['candidate', 'predecessor'].some((name) =>
                lstatSync(join(restore, revision, name), { throwIfNoEntry: false })
              )
            )
          )
            return { erased: false };
        }
        return { erased: true };
      }
    }
  } catch (cause) {
    throw new VaultBackendError(
      'backend-unavailable',
      'The Vault files cannot be read or removed.',
      { cause }
    );
  } finally {
    if ('masterKey' in step) step.masterKey.fill(0);
  }
}
