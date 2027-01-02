import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import {
  disableCanonicalUserOffMain,
  lookupCanonicalUserOffMain,
  readBootstrapAuthorityOffMain,
  readSignInFactsOffMain,
} from '../auth/identity-storage.js';
import { publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { readAdmittedServerPolicy } from '../policy/admitted-document.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Live owners of Worker runs and NanoHost transport Tokens, joined here from their modules. */
type CredentialRunOwners = Omit<
  Parameters<typeof createCredentialOperationImplementations>[0],
  'coreDb' | 'mode'
>;

/** Identity: people, sessions and access tokens. */
export function createIdentityModule(
  { admission, dataRoot, mode, signInLimiter }: CoreServices,
  credentialRunOwners: CredentialRunOwners = {}
): CoreModule {
  return {
    owner: 'Identity',
    operations: {
      ...createCredentialOperationImplementations({
        coreDb: { dataRoot },
        mode,
        ...credentialRunOwners,
      }),
      'user.lookup': async (input) => {
        const user = await lookupCanonicalUserOffMain(dataRoot, input.selector);
        if (!user) {
          throw new OperationError('not_found', 'No unique account matches this selector.', 404);
        }
        return user;
      },
      'user.sign-in-read': async (input) => {
        const { email, ...facts } = await readSignInFactsOffMain(dataRoot, input.selector);
        const recent = email
          ? signInLimiter.recent(email)
          : { waitSeconds: null, lastRefusal: null };
        return { ...facts, ...recent };
      },
      'user.disable': async (input, context) => {
        try {
          const serverPolicy = readAdmittedServerPolicy(admission);
          const { value } = await disableCanonicalUserOffMain(dataRoot, {
            actor: publicOperationActor(context),
            targetUserId: input.targetUserId,
            requestId: input.requestId,
            serverMode: mode === 'server',
            ...(serverPolicy ? { serverPolicy } : {}),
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
