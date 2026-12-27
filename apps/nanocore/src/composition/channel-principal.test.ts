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
  binding: 'first',
  ends: [{ kind: 'program', connection: connection.id, outside }, inside],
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
    lastUsedEntry: null,
    lastUsedSource: null,
  };
}
const first = token('first');

describe('Channel principal selection before admission', () => {
  it('keeps the registered principal_ref_json.channel.ends digest for both confirmed ends', () => {
    // Independent literal values from sorted compact JSON, not the issuer.
    expect(channelBinding(channel, connection).ends).toBe(
      'sha256:55f59037d030cf6c69a75ad7fa2300991a9f43c8dd7a2053f54392efdbeae537'
    );
    const inbox: Channel = {
      ...channel,
      ends: [channel.ends[0], { kind: 'inbox', workspaces: null }],
    };
    expect(channelBinding(inbox, connection).ends).toBe(
      'sha256:e7a37fd25456384a6cf5c3ae1424ba63ae41666ab2300206090d51eb5614afb5'
    );
    const pair: Channel = {
      id: channel.id,
      owner: channel.owner,
      binding: channel.binding,
      since: channel.since,
      pausedBy: 'neither',
      ends: [
        {
          kind: 'desktop',
          workspace: 'workspace',
          user: 'person',
          membership: 'stay-a',
          grant: 'grant-a',
        },
        {
          kind: 'desktop',
          workspace: 'workspace',
          user: 'peer',
          membership: 'stay-b',
          grant: 'grant-b',
        },
      ],
      sendLimit: 3,
    };
    for (const pausedBy of ['neither', 'first', 'second', 'both'] as const) {
      expect(channelBinding({ ...pair, pausedBy }).ends).toBe(
        'sha256:b631926cd6b32b47df00436555a10100486bf488780380a45999ab9c9b1af36d'
      );
    }
    expect(channelActor(pair, connection, at, [first], now)).toBeNull();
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
      { ...channel, ends: [channel.ends[0], { ...inside, target: 'other' }] },
      { ...channel, ends: [channel.ends[0], { ...inside, thread: 'other' }] },
      { ...channel, ends: [channel.ends[0], { ...inside, workspace: 'other' }] },
      {
        ...channel,
        ends: [{ ...channel.ends[0], outside: { ...outside, sender: 'other' } }, inside],
      },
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
    const inbox: Channel = {
      ...channel,
      ends: [channel.ends[0], { kind: 'inbox', workspaces: null }],
    };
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
