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
