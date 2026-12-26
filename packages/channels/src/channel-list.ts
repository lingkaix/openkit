import type { Confirmations } from './confirmation.js';
import type { Channel, Configuration, Connection } from './records.js';
import type { Sessions } from './sessions.js';

/** Core supplies current rights and safe display text, never the caller's assertions. */
interface ListContext {
  userId: string;
  /** Exactly the owners allowed by the connection-add check, even if they have no connection yet. */
  connectionOwners: Connection['owner'][];
  sessions: Pick<Sessions, 'availability'>;
  channelStatus(channel: Channel): { expiresAt: string | null; problem: string | null };
  connectionAccess(
    connection: Connection
  ):
    | { kind: 'manage'; problem: string | null; lastRequestAt: string | null }
    | { kind: 'use' }
    | null;
}

/** Project the records for channel.list. The program catalog is independent of the user's records. */
export function channelList(
  configuration: Configuration,
  confirmations: Confirmations,
  access: ListContext,
  now: number
) {
  const channels = configuration.channels
    .filter((channel) => channel.owner === access.userId)
    .map((channel) => {
      const { id, connection, inside, state, since } = channel;
      const { expiresAt: tokenExpiry, problem } = access.channelStatus(channel);
      // A move can leave a former end on the record. Only the live proof names a waiting end.
      const { outside, expiresAt } =
        state === 'waiting'
          ? confirmations.waitingEnd(channel, now)
          : { outside: channel.outside, expiresAt: tokenExpiry };
      return { id, connection, inside, outside, state, since, expiresAt, problem };
    });
  const connections = configuration.connections.flatMap((connection) => {
    const { id, name, program, owner, enabled } = connection;
    if (owner.kind === 'user' && owner.id !== access.userId) return [];
    const rights = access.connectionAccess(connection);
    if (!rights) return [];
    const { ready, input } = access.sessions.availability(connection, now);
    return [
      {
        id,
        name,
        program,
        owner,
        enabled,
        canManage: rights.kind === 'manage',
        ready,
        input,
        account: rights.kind === 'manage' ? connection.account : null,
        problem: rights.kind === 'manage' ? rights.problem : null,
        lastRequestAt: rights.kind === 'manage' ? rights.lastRequestAt : null,
      },
    ];
  });
  return { channels, connections, connectionOwners: access.connectionOwners };
}
