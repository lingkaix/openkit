import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_RESTORE_NAMESPACE_DIR } from '../storage/fs-layout.js';
import { VaultBackendError } from './vault-backend.js';
import {
  inspectEncryptedFileVaultKeyFileMode,
  loadEncryptedFileVaultKeyFile,
  type VaultKeyFileModeInspection,
} from './vault-key-file.js';

export type VaultStep = { dataRoot: string } & (
  | { kind: 'load-key'; keyFilePath: string }
  | { kind: 'inspect-key-file'; keyFilePath: string }
  | { kind: 'check-restore-copies'; workspaceId: string }
);
export interface VaultStepAnswer {
  secret?: Uint8Array<ArrayBuffer>;
  keyFileMode?: VaultKeyFileModeInspection;
  hasLiveCopy?: boolean;
}
export function runVaultStep(step: VaultStep): VaultStepAnswer {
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
      case 'check-restore-copies': {
        const { workspaceId } = step;
        const restore = join(
          step.dataRoot,
          'workspaces',
          WORKSPACE_RESTORE_NAMESPACE_DIR,
          workspaceId
        );
        return {
          hasLiveCopy: Boolean(
            lstatSync(restore, { throwIfNoEntry: false }) &&
              readdirSync(restore).some((revision) =>
                ['candidate', 'predecessor'].some((name) =>
                  lstatSync(join(restore, revision, name), { throwIfNoEntry: false })
                )
              )
          ),
        };
      }
    }
  } catch (cause) {
    throw new VaultBackendError('backend-unavailable', 'The Vault files cannot be checked.', {
      cause,
    });
  }
}
