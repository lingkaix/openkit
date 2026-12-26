import type { Channel, Connection } from '@openkit/channels';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';

/** Core computes the same identity at issue and use. A connection label or a retry is not a new end. */
export function channelBinding(channel: Channel, connection: Connection) {
  if (channel.connection !== connection.id || !channel.outside) {
    throw new Error('Channel has no confirmed end on this connection.');
  }
  const { id, owner, inside, outside, binding } = channel;
  const ends = sha256CanonicalJson({
    id,
    owner,
    inside,
    outside,
    binding,
    connection: { id: connection.id, owner: connection.owner, account: connection.account },
  });
  return { id, ends: `sha256:${ends}` };
}

/** The actual endpoint is captured at the program boundary, before any Channel lookup. */
type At = { connection: string; place: string } & (
  | { operation: 'conversation.submit'; sender: string }
  | { operation: 'turn.read' | 'workspace.list' | 'attention.list' }
);

/** A-IDN-13: select one principal, not an authorization decision. Ordinary admission still follows. */
export function channelActor(
  channel: Channel,
  connection: Connection,
  at: At,
  records: Iterable<OpenKitAccessTokenRecord>,
  now: Date
): Actor | null {
  if (
    channel.state !== 'open' ||
    !channel.outside ||
    !connection.enabled ||
    connection.held !== null ||
    channel.connection !== connection.id ||
    connection.id !== at.connection ||
    channel.outside.place !== at.place
  )
    return null;
  if (at.operation === 'conversation.submit' && at.sender !== channel.outside.sender) return null;
  const inbox = at.operation === 'workspace.list' || at.operation === 'attention.list';
  if (inbox !== (channel.inside.kind === 'inbox')) return null;
  const binding = channelBinding(channel, connection);
  let selected: Actor | null = null;
  for (const record of records) {
    const bound = record.principalRef?.channel;
    if (
      bound?.id !== binding.id ||
      bound.ends !== binding.ends ||
      record.status !== 'active' ||
      !evaluateOpenKitAccessTokenUsability(record, now).usable
    )
      continue;
    if (selected || record.ownerUserId !== channel.owner || record.scope === 'server-admin')
      return null;
    selected = {
      kind: 'token',
      userId: record.ownerUserId,
      tokenId: record.tokenId,
      tokenScope: record.scope,
      tokenWorkspaceIds: record.workspaceIds,
    };
  }
  return selected;
}
