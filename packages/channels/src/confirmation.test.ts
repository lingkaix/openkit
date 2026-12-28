import { expect, it } from 'vitest';
import { Confirmations } from './confirmation.js';
import type { ProgramChannel as Channel } from './records.js';

const now = Date.parse('2026-12-26T08:00:00Z');
const channel: Channel = {
  id: 'one',
  binding: 'binding',
  owner: 'owner',
  ends: [
    { kind: 'program', connection: 'bot', outside: null },
    { kind: 'inbox', workspaces: null },
  ],
  state: 'waiting',
  since: new Date(now).toISOString(),
};
const outside = { place: 'conversation', sender: 'person' };

it('a code arriving on one connection identifies only its first sender and still needs the signed-in owner', () => {
  const confirmations = new Confirmations();
  const code = confirmations.issue(channel, now);
  if (!code) throw new Error('Expected incoming confirmation');
  expect(confirmations.receive('other', outside, code, now)).toBe(false);
  expect(confirmations.confirm(channel, 'owner', outside, now)).toBeNull();
  expect(confirmations.receive('bot', outside, code, now)).toBe(true);
  expect(confirmations.receive('bot', { ...outside, sender: 'other' }, code, now)).toBe(false);
  expect(confirmations.candidate(channel, now)).toEqual(outside);
  expect(confirmations.confirm(channel, 'other', outside, now)).toBeNull();
  expect(confirmations.confirm(channel, 'owner', { ...outside, place: 'other' }, now)).toBeNull();
  expect(confirmations.confirm(channel, 'owner', { ...outside, sender: 'other' }, now)).toBeNull();
  expect(confirmations.confirm({ ...channel, binding: 'new' }, 'owner', outside, now)).toBeNull();
  expect(confirmations.confirm(channel, 'owner', outside, now)).toEqual(outside);
  expect(confirmations.confirm(channel, 'owner', outside, now)).toBeNull();
});

it('a send-only challenge identifies its one destination without granting a sender a reply', () => {
  const confirmations = new Confirmations();
  const destination = 'delivery-place';
  const end = { place: destination, sender: destination };
  confirmations.issue(channel, now, destination);
  expect(confirmations.candidate(channel, now)).toEqual(end);
  expect(confirmations.confirm(channel, channel.owner, end, now)).toBeNull();
  expect(confirmations.candidate(channel, now + 600000)).toBeNull();
});

it('a send-only place receives the code and the owner enters it once before expiry', () => {
  const confirmations = new Confirmations();
  expect(confirmations.issue(channel, now, outside.place) === null).toBe(true);
  const delivery = confirmations.outgoing(channel, now);
  const code = delivery?.text.match(/okc_[a-zA-Z0-9_-]+/u)?.[0];
  if (!code) throw new Error('Expected outgoing confirmation');
  expect(delivery?.place).toBe(outside.place);
  expect(confirmations.receive('bot', outside, code, now)).toBe(false);
  expect(confirmations.confirm(channel, 'owner', outside, now)).toBeNull();
  expect(confirmations.confirm(channel, 'owner', code, now + 599999)).toEqual({
    place: outside.place,
    sender: outside.place,
  });
  expect(confirmations.confirm(channel, 'owner', code, now + 599999)).toBeNull();
  expect(confirmations.outgoing(channel, now) === null).toBe(true);
});

it('cancelling, replacing, restarting or reaching ten minutes invalidates a waiting code', () => {
  const confirmations = new Confirmations();
  confirmations.issue(channel, now, outside.place);
  confirmations.cancel(channel.id);
  expect(confirmations.outgoing(channel, now) === null).toBe(true);
  confirmations.issue(channel, now, outside.place);
  expect(confirmations.outgoing({ ...channel, binding: 'new' }, now) === null).toBe(true);
  expect(new Confirmations().outgoing(channel, now) === null).toBe(true);
  expect(confirmations.outgoing(channel, now + 600000) === null).toBe(true);
});

it('a direction change cancels unpresented codes only on that connection, even after a change back', () => {
  const proofs = new Confirmations();
  const other: Channel = {
    ...channel,
    id: 'two',
    ends: [{ ...channel.ends[0], connection: 'other' }, channel.ends[1]],
  };
  const old = proofs.issue(channel, now);
  const peer = proofs.issue(other, now);
  if (!old || !peer) throw new Error('Expected incoming confirmations');
  const { connection } = channel.ends[0];
  proofs.acceptDirection(connection, false);
  proofs.acceptDirection(connection, true);
  expect(proofs.receive(connection, outside, old, now)).toBe(false);
  expect(proofs.receive(other.ends[0].connection, outside, peer, now)).toBe(true);
  expect(proofs.confirm(other, other.owner, outside, now)).toEqual(outside);
  const fresh = proofs.issue(channel, now);
  if (!fresh) throw new Error('Expected a fresh code');
  expect(proofs.receive(connection, outside, fresh, now)).toBe(true);
});

it('limits outgoing confirmations by person across destinations', () => {
  const confirmations = new Confirmations();
  for (let n = 0; n < 5; n++) confirmations.issue(channel, now, String(n));
  expect(() => confirmations.issue({ ...channel, id: 'other' }, now + 1, outside.place)).toThrow(
    'Too many'
  );
  expect(
    confirmations.issue({ ...channel, id: 'other', owner: 'other' }, now, outside.place) === null
  ).toBe(true);
  expect(confirmations.issue(channel, now + 3_600_000, outside.place) === null).toBe(true);
});
