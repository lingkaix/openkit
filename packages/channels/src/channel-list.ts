import type { Confirmations } from './confirmation.js';
import type { Configuration } from './records.js';
import type { Sessions } from './sessions.js';

interface ListContext {
  user: string;
  sessions: Pick<Sessions, 'availability'>;
  observe(connection: string): { problem: string | null; lastRequestAt: string | null };
}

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
    .filter((channel) => channel.owner === user)
    .map((channel) => {
      const { id, connection, inside, state, since } = channel;
      // A move can leave a former end on the record. Only the live proof names a waiting end.
      const { outside, expiresAt } =
        state === 'waiting'
          ? confirmations.waitingEnd(channel, now)
          : { outside: channel.outside, expiresAt: null };
      return { id, connection, inside, outside, state, since, expiresAt };
    });
  const connections = configuration.connections.flatMap((connection) => {
    const { id, name, program, owner, enabled, account, held, keyHash } = connection;
    if (owner.kind === 'user' && owner.id !== user) return [];
    const { ready, input } = sessions.availability(connection, now);
    const { problem, lastRequestAt } = observe(id);
    const seen = { account, problem: held ?? problem, lastRequestAt };
    // OpenKit starts every other program itself, so only an own program has a key.
    const needsKey = program === 'own' && keyHash === undefined;
    return [{ id, name, program, owner, enabled, ready, input, needsKey, ...seen }];
  });
  return { channels, connections };
}
