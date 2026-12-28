import type { WorkspaceRecords } from '../storage/workspace-copy.js';
import { deleteAllChannelMessageSourcesInTx } from './channel-message-sources-sql.js';

/**
 * Temporary pending desktop Channel message text excluded from backups, exports and restores
 * (A-STO-30, A-STO-123, A-STO-124).
 */
const pendingChannelText: WorkspaceRecords = {
  name: 'temporary Channel message text',
  tables: ['channel_message_sources'],
  paths: [],
  verify: (copy) => {
    const row = copy.tx.get<{ readonly count: number }>(
      'SELECT COUNT(*) AS count FROM channel_message_sources'
    );
    if ((row?.count ?? 0) !== 0) {
      throw new Error('Workspace copy must not retain temporary Channel message text.');
    }
  },
  restore: ({ copy }) => {
    deleteAllChannelMessageSourcesInTx(copy.tx);
  },
  exports: {
    leftOut: {
      channel_message_sources:
        'Temporary pending desktop Channel message text is excluded from backups and exports.',
    },
  },
};

export const channelCopy: readonly WorkspaceRecords[] = [pendingChannelText];
