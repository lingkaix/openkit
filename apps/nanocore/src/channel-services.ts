import type { CommunicationCredentials } from './auth/credential-operations.js';
import type { createDiscordOwner } from './channels/discord-owner.js';
import { discordStorage } from './channels/discord-storage.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import { coreTarget } from './storage/workspace-target.js';

export interface ChannelServices {
  readonly discord: ReturnType<typeof createDiscordOwner> | null;
  readonly recoverAttention?: () => Promise<void>;
}

export function createCommunicationCredentials(dataRoot: string): CommunicationCredentials {
  const db = () => getCoreStorageClient(dataRoot);
  const target = coreTarget(dataRoot);
  const caller = (userId: string) => ({
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
  });
  return {
    async readBinding(userId) {
      const binding = await db().read(target, discordStorage.ops.mine, { caller: caller(userId) });
      return {
        state: 'ready',
        value: binding && { revision: binding.revision, pairedAt: binding.pairedAt },
      };
    },
    async unbind({ actor, bindingRevision }) {
      await db().write(target, discordStorage.ops.revoke, {
        caller: caller(actor.userId),
        revision: bindingRevision,
      });
      return { state: 'ready', value: undefined };
    },
  };
}
