import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import type { BootPhaseOutcome } from './phases.js';

/**
 * Checks the boot-time vault backend availability.
 *
 * @param input Process vault state and optional encrypted-file key source.
 * @returns Ready when the backend is available, otherwise non-critical degraded readiness.
 */
export async function checkBootVaultBackend(input: {
  readonly keyFilePath?: string;
  readonly vaultUnlockState: VaultUnlockState;
}): Promise<BootPhaseOutcome> {
  const { keyFilePath, vaultUnlockState } = input;
  if (vaultUnlockState.backend().health().state !== 'available' && keyFilePath)
    // Vault key failures remain a redacted, non-critical degraded boot condition.
    await vaultUnlockState.unlock({ keyFilePath }).catch(() => undefined);

  if (vaultUnlockState.backend().health().state === 'available') {
    return { status: 'ok' };
  }

  return {
    status: 'degraded',
    reason: {
      code: 'vault.locked',
      message: 'Vault backend is locked until an unlock source is configured or supplied.',
      blocks: ['vault.read', 'vault.use', 'secret.inject'],
    },
  };
}
