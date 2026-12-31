import { runVaultStep, type VaultStep } from './vault-steps.js';

export const vaultFileHandlers = {
  vault(request: { readonly step: VaultStep }) {
    return runVaultStep(request.step);
  },
};
