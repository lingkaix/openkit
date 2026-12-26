import { fileWorkerVault } from '../storage/file-worker-client.js';
import type { VaultKeyFileModeInspection } from './vault-key-file.js';

/** Redacted Vault key-file permission observation owned by the Vault module. */
export interface VaultKeyFilePostureObservation {
  readonly state: 'not-configured' | VaultKeyFileModeInspection['state'];
  readonly observedMode: string | null;
}

/** Observes Vault external key-file permissions off-Main through the shared file worker. */
export async function inspectVaultKeyFilePostureOffMain(input: {
  readonly dataRoot: string;
  readonly keyFilePath: string | null;
  readonly signal?: AbortSignal | undefined;
}): Promise<VaultKeyFilePostureObservation> {
  if (input.keyFilePath === null) {
    return { state: 'not-configured', observedMode: null };
  }
  const answer = await fileWorkerVault(
    {
      kind: 'inspect-key-file',
      dataRoot: input.dataRoot,
      keyFilePath: input.keyFilePath,
    },
    [],
    input.signal
  );
  if (!answer.keyFileMode) {
    throw new Error('Vault key-file inspection returned no result.');
  }
  return answer.keyFileMode;
}
