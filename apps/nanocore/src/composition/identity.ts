import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import { readBootstrapAuthorityOffMain } from '../auth/identity-storage.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Identity: people, sessions and access tokens. */
export function createIdentityModule({ dataRoot, mode }: CoreServices): CoreModule {
  return {
    owner: 'Identity',
    operations: createCredentialOperationImplementations({ coreDb: { dataRoot }, mode }),
    readers: {
      bootstrapAuthority: (actor) => readBootstrapAuthorityOffMain(dataRoot, actor),
    },
  };
}
