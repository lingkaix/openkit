import { OPERATION_METADATA } from '@openkit/protocol/operations';
import { expect, it } from 'vitest';
import { CHANNEL_MANAGEMENT_OPERATIONS as operations } from './index.js';

it('uses one switch for management and never exposes an issuer, binding or credential in a list', () => {
  const ids = Object.keys(operations) as (keyof typeof operations)[];
  const readOnly = new Set<keyof typeof operations>([
    'channel.list',
    'channel.pair-list',
    'channel.receive',
  ]);
  expect(ids).toHaveLength(17);
  for (const id of ids) {
    expect(OPERATION_METADATA[id].exposure).toEqual({
      kind: 'switchable',
      owner: 'channel',
      group: 'channel',
    });
    expect(operations[id].mutating).toBe(!readOnly.has(id));
  }
  expect(operations['channel.receive'].description).toContain('record delivery receipts');
  const connection = {
    id: 'connection',
    name: 'program',
    program: 'own',
    owner: { kind: 'server' },
    enabled: true,
    canManage: false,
    input: null,
    ready: false,
    account: null,
    problem: null,
    lastRequestAt: null,
  };
  const list = operations['channel.list'].outputSchema;
  for (const field of ['key', 'keyHash', 'binding', 'settings', 'secrets', 'by']) {
    expect(
      list.safeParse({
        connectionOwners: [],
        connections: [{ ...connection, [field]: 'not public' }],
        channels: [],
        programs: [],
      }).success
    ).toBe(false);
  }
  const program = { id: 'own', name: 'Own program', fields: [] };
  const view = {
    connectionOwners: [connection.owner],
    connections: [connection],
    channels: [],
    programs: [program],
  };
  expect(list.safeParse(view).success).toBe(true);
  expect(list.safeParse({ ...view, programs: [{ ...program, input: true }] }).success).toBe(false);
  for (const key of ['canManage', 'ready', 'input']) {
    expect(
      list.safeParse({ ...view, connections: [{ ...connection, [key]: undefined }] }).success
    ).toBe(false);
  }
});

it.each(['channel.open', 'channel.update'] as const)(
  'accepts only nonempty destinations within the program limit on %s (A-COM-43)',
  (op) => {
    const parse = (place: string) => {
      const connection = 'one';
      const input =
        op === 'channel.open'
          ? { connection, inside: { kind: 'inbox', workspaces: null }, place }
          : { id: 'one', change: { kind: 'outside', connection, place } };
      return operations[op].inputSchema.safeParse(input);
    };
    expect(parse('').success).toBe(false);
    expect(parse('🟦'.repeat(256)).success).toBe(true);
    const refused = parse('🟦'.repeat(257));
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]).toMatchObject({ code: 'too_big', maximum: 256 });
  }
);

it('rejects credentials in ordinary settings before both connection writes', () => {
  const add = operations['channel.connection-add'].inputSchema;
  const update = operations['channel.connection-update'].inputSchema;
  const details = { name: 'bot', settings: {} };
  const initial = { ...details, owner: { kind: 'server' }, program: 'discord' };
  const change = { ...details, kind: 'settings', enabled: true };
  expect(add.safeParse(initial).success).toBe(true);
  expect(update.safeParse({ id: 'one', change }).success).toBe(true);
  for (const settings of [{ token: 'not-a-credential' }, { nested: { value: 'private' } }]) {
    for (const result of [
      add.safeParse({ ...initial, settings }),
      update.safeParse({ id: 'one', change: { ...change, settings } }),
    ]) {
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toContain('Connection settings');
    }
  }
});

it('does not let a caller assert the owner or the binding of a confirmed Channel', () => {
  const confirm = operations['channel.confirm'].inputSchema;
  const input = { id: 'channel', answer: { place: 'chat', sender: 'person' } };
  expect(confirm.safeParse(input).success).toBe(true);
  for (const field of ['owner', 'binding', 'connection', 'principalRef', 'tokenId']) {
    expect(confirm.safeParse({ ...input, [field]: 'other' }).success).toBe(false);
  }
  expect(confirm.safeParse({ id: input.id, answer: { place: 'chat' } }).success).toBe(false);
  expect(
    operations['channel.connection-update'].inputSchema.safeParse({
      id: 'connection',
      change: { kind: 'key', owner: { kind: 'server' } },
    }).success
  ).toBe(false);
});

it('allows optional non-empty or null display labels on desktop pair ends and offers', () => {
  const userA = 'usr_00000000-0000-7000-8000-000000000001';
  const userB = 'usr_00000000-0000-7000-8000-000000000002';
  const grantA = 'tok_00000000-0000-7000-8000-000000000001';
  const grantB = 'tok_00000000-0000-7000-8000-000000000002';
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const when = '2026-05-15T05:17:42.000Z';
  const offer = {
    id: 'pair-1',
    binding: 'bind-1',
    owner: userA,
    workspaceId,
    first: { user: userA, displayName: 'Owner', grant: grantA },
    peerUser: userB,
    peerDisplayName: 'Peer',
    second: { user: userB, displayName: null, grant: grantB },
    sendLimit: 5,
    replacesId: null,
    expiresAt: when,
  };
  const pair = {
    id: 'pair-1',
    binding: 'bind-1',
    owner: userA,
    workspaceId,
    ends: [
      { user: userA, displayName: 'Owner', grant: grantA },
      { user: userB, displayName: null, grant: grantB },
    ],
    state: 'open' as const,
    pausedBy: 'neither' as const,
    sendLimit: 5,
    used: 0,
    remaining: 5,
    uncertain: 0,
    since: when,
    expiresAt: null,
    problem: null,
  };
  const listSchema = operations['channel.pair-list'].outputSchema;
  expect(listSchema.safeParse({ pairs: [pair], offers: [offer] }).success).toBe(true);
  expect(
    listSchema.safeParse({ pairs: [], offers: [{ ...offer, peerDisplayName: '' }] }).success
  ).toBe(false);
  expect(
    listSchema.safeParse({
      pairs: [{ ...pair, ends: [{ user: userA, displayName: '', grant: grantA }, pair.ends[1]] }],
      offers: [],
    }).success
  ).toBe(false);
});
