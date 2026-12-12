import { closeVaultReaders, sizeVaultReaderPool } from './vault-home-readers.js';
import { type CoreDb, warmVaultHomes } from './vault-homes.js';

/** Warm the serving root before readiness. Report pressure without exposing tenant identities. */
export async function prepareVaultHomes(
  core: CoreDb,
  admission: { closed: (workspaceId: string) => boolean; unavailable: () => Error }
) {
  const poolSize = await sizeVaultReaderPool();
  let reason: string | undefined;
  try {
    const detach = await warmVaultHomes(core, {
      ...admission,
      inventory(homes) {
        if (homes <= poolSize) {
          reason = undefined;
          return;
        }
        if (!reason)
          console.warn(JSON.stringify({ event: 'openkit.vault.reader_overflow', homes, poolSize }));
        reason = `Vault inventory uses on-demand readers: homes=${homes}, poolSize=${poolSize}.`;
      },
    });
    return {
      get reason() {
        return reason;
      },
      close() {
        detach();
        closeVaultReaders(core.dataRoot);
      },
    };
  } catch (error) {
    closeVaultReaders(core.dataRoot);
    throw error;
  }
}
