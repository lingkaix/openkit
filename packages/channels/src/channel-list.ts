import { sha256Hex } from '@openkit/protocol/digest';
import type { Confirmations } from './confirmation.js';
import { type Configuration, type Connection, isProgramChannel } from './records.js';
import type { Sessions } from './sessions.js';

interface ListContext {
  user: string;
  sessions: Pick<Sessions, 'availability'>;
  observe(connection: string): { problem: string | null; lastRequestAt: string | null };
}

/** Names one issued key outside the extension. It opens nothing, and nobody can get the hash from it. */
export const keyIdOf = ({ keyHash }: Connection) =>
  keyHash === undefined ? null : sha256Hex(`openkit.channels.key-id:${keyHash}`).slice(0, 32);

/**
 * The Channels of one person and the connections that can be open to them. Core reads this before it
 * reads the rights, and then leaves out what the person may not see at that moment.
 */
export function channelList(
  configuration: Configuration,
  confirmations: Confirmations,
  { user, sessions, observe }: ListContext,
  now: number
) {
  const channels = configuration.channels
    .filter(isProgramChannel)
    .filter((channel) => channel.owner === user)
    .map((channel) => {
      const {
        id,
        ends: [{ connection }, inside],
        state,
        since,
      } = channel;
      // A move can leave a former end on the record. Only the live proof names a waiting end.
      const { outside, expiresAt } =
        state === 'waiting'
          ? confirmations.waitingEnd(channel, now)
          : { outside: channel.ends[0].outside, expiresAt: null };
      return { id, connection, inside, outside, state, since, expiresAt };
    });
  const connections = configuration.connections.flatMap((connection) => {
    const { id, name, program, owner, enabled, account, held } = connection;
    if (owner.kind === 'user' && owner.id !== user) return [];
    const { ready, input } = sessions.availability(connection, now);
    const { problem, lastRequestAt } = observe(id);
    const seen = { account, problem: held ?? problem, lastRequestAt };
    return [
      { id, name, program, owner, enabled, ready, input, keyId: keyIdOf(connection), ...seen },
    ];
  });
  return { channels, connections };
}
