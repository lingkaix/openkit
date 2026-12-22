import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import {
  disableCanonicalUserOffMain,
  lookupCanonicalUserOffMain,
  readBootstrapAuthorityOffMain,
} from '../auth/identity-storage.js';
import { createCommunicationCredentials } from '../channel-services.js';
import { publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Identity: people, sessions and access tokens. */
export function createIdentityModule({ dataRoot, mode }: CoreServices): CoreModule {
  return {
    owner: 'Identity',
    operations: {
      ...createCredentialOperationImplementations({
        coreDb: { dataRoot },
        mode,
        communicationCredentials: createCommunicationCredentials(dataRoot),
      }),
      'user.lookup': async (input) => {
        const user = await lookupCanonicalUserOffMain(dataRoot, input.selector);
        if (!user) {
          throw new OperationError('not_found', 'No unique account matches this selector.', 404);
        }
        return user;
      },
      'user.disable': async (input, context) => {
        try {
          const { value } = await disableCanonicalUserOffMain(dataRoot, {
            actor: publicOperationActor(context),
            targetUserId: input.targetUserId,
            requestId: input.requestId,
          });
          return { user: value };
        } catch (error) {
          if (error instanceof StorageOperationRefusalError) {
            throw new OperationError(error.code, error.message, error.status, { cause: error });
          }
          throw error;
        }
      },
    },
    readers: {
      bootstrapAuthority: (actor) => readBootstrapAuthorityOffMain(dataRoot, actor),
    },
  };
}
