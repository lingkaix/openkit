import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';

/** P10: the governed Vault binding operation. Only its receipt crosses this port. */
export interface VaultPort<Authority> {
  useProtectedCredential(
    command: OperationInput<'vault.binding-deliver'>,
    authority: Authority
  ): Promise<OperationOutput<'vault.binding-deliver'>>;
}
