import { type Channel, type Connection, isProgramChannel } from '@openkit/channels';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';

/** Core computes the same identity at issue and use. A connection label or a retry is not a new end. */
export function channelBinding(channel: Channel, connection?: Connection) {
  const { id, owner, binding } = channel;
  const digest = sha256CanonicalJson({ id, owner, binding, ...confirmedEnds(channel, connection) });
  return { id, ends: `sha256:${digest}` };
}

function confirmedEnds(channel: Channel, connection?: Connection) {
  if (!isProgramChannel(channel)) return { ends: channel.ends, sendLimit: channel.sendLimit };
  const [program, inside] = channel.ends;
  if (!connection || program.connection !== connection.id || !program.outside) {
    throw new Error('Channel has no confirmed end on this connection.');
  }
  const resolved = { id: connection.id, owner: connection.owner, account: connection.account };
  return { ends: [{ ...program, connection: resolved }, inside] };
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
  if (!isProgramChannel(channel)) return null;
  const [{ connection: on, outside }, inside] = channel.ends;
  if (
    channel.state !== 'open' ||
    !outside ||
    !connection.enabled ||
    connection.held !== null ||
    on !== connection.id ||
    connection.id !== at.connection ||
    outside.place !== at.place
  )
    return null;
  if (at.operation === 'conversation.submit' && at.sender !== outside.sender) return null;
  const inbox = at.operation === 'workspace.list' || at.operation === 'attention.list';
  if (inbox !== (inside.kind === 'inbox')) return null;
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
