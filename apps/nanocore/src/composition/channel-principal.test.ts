import type { Channel, Connection } from '@openkit/channels';
import { describe, expect, it } from 'vitest';
import type { OpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { channelActor, channelBinding } from './channel-principal.js';

const connection: Connection = {
  id: 'one',
  owner: { kind: 'server' },
  by: 'person',
  name: 'chat',
  account: 'account',
  settings: {},
  program: 'own',
  held: null,
  enabled: true,
};
const outside = { place: 'conversation', sender: 'writer' };
const inside = {
  kind: 'agent',
  workspace: 'workspace',
  thread: 'thread',
  target: 'agent',
} as const;
const channel: Channel = {
  id: 'channel',
  owner: 'person',
  connection: connection.id,
  binding: 'first',
  outside,
  inside,
  state: 'open',
  since: '2026-12-25T04:00:00Z',
};
const at = { operation: 'conversation.submit', connection: 'one', ...outside } as const;
const now = new Date('2026-12-26T12:00:00Z');
function token(id: string, route: Channel = channel): OpenKitAccessTokenRecord {
  return {
    tokenId: id,
    ownerUserId: route.owner,
    issuerRef: { kind: 'user', id: route.owner },
    principalRef: { kind: 'integration', id, channel: channelBinding(route, connection) },
    runSubject: null,
    scope: 'user',
    workspaceIds: [],
    status: 'active',
    issuedAt: route.since,
    expiresAt: '2027-12-25T04:00:00Z',
    revokedAt: null,
    predecessorTokenId: null,
    rotatedGraceExpiresAt: null,
    lastUsedAt: null,
    lastUsedChannel: null,
    lastUsedSource: null,
  };
}
const first = token('first');

describe('Channel principal selection before admission', () => {
  it('keeps the registered principal_ref_json.channel.ends digest for both confirmed ends', () => {
    // Literal V1 values computed independently from sorted compact JSON, not by the issuer.
    expect(channelBinding(channel, connection).ends).toBe(
      'sha256:d2861c550cb1104d691473dd09633b413deaa0f6aa95540225f6e027fcc3650e'
    );
    const inbox: Channel = { ...channel, inside: { kind: 'inbox', workspaces: null } };
    expect(channelBinding(inbox, connection).ends).toBe(
      'sha256:15ad5a8404ed307d40ef1f265bbb84e582c79ab0b55df7fc0d16c7bad6e4ae82'
    );
  });

  it('uses the confirmed ends, not the label or a coincidental owner and scope', () => {
    expect(channelActor(channel, { ...connection, name: 'renamed' }, at, [first], now)).toEqual({
      kind: 'token',
      userId: 'person',
      tokenId: 'first',
      tokenScope: 'user',
      tokenWorkspaceIds: [],
    });
    expect(channelActor(channel, connection, at, [first, token('second')], now)).toBeNull();
    expect(channelActor(channel, connection, at, [], now)).toBeNull();
    for (const change of [
      { scope: 'server-admin' },
      { ownerUserId: 'other' },
      { principalRef: null },
      { principalRef: { kind: 'integration', id: 'first' } },
      { status: 'revoked' },
      { expiresAt: now.toISOString() },
    ] as const)
      expect(channelActor(channel, connection, at, [{ ...first, ...change }], now)).toBeNull();
    expect(
      channelActor(channel, connection, at, [first, { ...token('old'), status: 'revoked' }], now)
        ?.tokenId
    ).toBe('first');
  });
  it('refuses a moved or paused end, account change, or a different speaker on the same chat', () => {
    for (const route of [
      { ...channel, state: 'paused' },
      { ...channel, state: 'waiting' },
      { ...channel, id: 'other' },
      { ...channel, owner: 'other' },
      { ...channel, binding: 'new' },
      { ...channel, inside: { ...inside, target: 'other' } },
      { ...channel, inside: { ...inside, thread: 'other' } },
      { ...channel, inside: { ...inside, workspace: 'other' } },
      { ...channel, outside: { ...outside, sender: 'other' } },
    ] as Channel[])
      expect(channelActor(route, connection, at, [first], now)).toBeNull();
    for (const other of [
      { ...connection, enabled: false },
      { ...connection, held: 'refused' },
      { ...connection, id: 'two' },
      { ...connection, account: 'another' },
      { ...connection, owner: { kind: 'user' as const, id: channel.owner } },
    ])
      expect(channelActor(channel, other, at, [first], now)).toBeNull();
    for (const source of [
      { ...at, sender: 'other' },
      { ...at, place: 'other' },
      { ...at, connection: 'two' },
    ])
      expect(channelActor(channel, connection, source, [first], now)).toBeNull();
  });
  it('cannot use an inbox to submit or read a Turn, or an agent to list attention', () => {
    const inbox: Channel = { ...channel, inside: { kind: 'inbox', workspaces: null } };
    const credential = token('inbox', inbox);
    expect(channelActor(inbox, connection, at, [credential], now)).toBeNull();
    expect(
      channelActor(inbox, connection, { ...at, operation: 'turn.read' }, [credential], now)
    ).toBeNull();
    for (const operation of ['attention.list', 'workspace.list'] as const) {
      expect(
        channelActor(inbox, connection, { ...at, operation }, [credential], now)?.tokenId
      ).toBe('inbox');
      expect(channelActor(channel, connection, { ...at, operation }, [first], now)).toBeNull();
    }
  });
});
