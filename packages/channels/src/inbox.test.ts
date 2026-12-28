import { expect, it, vi } from 'vitest';
import { Inbox, type InboxItem, type InboxReader } from './inbox.js';
import type { Channel, Configuration } from './records.js';
import { occurrence } from './records.js';

function setup(workspaces: string[] | null, reader: Omit<InboxReader, 'release'>) {
  const channel: Channel = {
    id: 'personal',
    state: 'open',
    binding: 'first',
    owner: 'person',
    since: new Date().toISOString(),
    ends: [
      { kind: 'program', connection: 'program', outside: { place: 'room', sender: 'recipient' } },
      { kind: 'inbox', workspaces },
    ],
  };
  const configuration: Configuration = {
    version: 2,
    set: 'test',
    channels: [channel],
    connections: [
      {
        id: 'program',
        name: 'A program',
        program: 'own',
        by: 'person',
        account: null,
        settings: {},
        held: null,
        enabled: true,
        owner: { kind: 'user', id: 'person' },
      },
    ],
  };
  const offer = vi.fn();
  const inbox = new Inbox(() => configuration, reader, offer);
  return {
    channel,
    inbox,
    offer,
    wake: () => inbox.wake(),
    items: () => [...inbox.items(channel)],
  };
}
const waiting = (workspace: string): InboxItem => ({
  workspace,
  generation: 1,
  id: 'approval:one',
});

it.each([false, true])(
  'offers a healthy Workspace without waiting for a held one (selected: %s)',
  async (selected) => {
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const names = ['held', 'free'];
    const workspaces = vi.fn(async () => names);
    const { wake, items, offer } = setup(selected ? names : null, {
      workspaces,
      attention: async (_, workspace) => {
        if (workspace === 'held') await held;
        return [waiting(workspace)];
      },
    });
    const scan = wake();
    try {
      await vi.waitFor(() => expect(offer).toHaveBeenCalledWith('program'));
      expect(items()).toEqual([waiting('free')]);
      expect(workspaces).toHaveBeenCalledTimes(selected ? 0 : 1);
    } finally {
      resume();
      await scan;
    }
    expect(items()).toHaveLength(2);
  }
);

it('coalesces wakes, bounds concurrent reads, and retries a failed read without erasing its previous item', async () => {
  let active = 0;
  let peak = 0;
  let failed = false;
  const names = Array.from({ length: 12 }, (_, i) => String(i));
  const attention = vi.fn(async (_, workspace: string, signal: AbortSignal) => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
    signal.throwIfAborted();
    if (failed && workspace === '1') throw new Error('held');
    return [waiting(workspace)];
  });
  const { wake, items } = setup(names, { workspaces: vi.fn(), attention });
  await Promise.all(Array.from({ length: 20 }, wake));
  expect(peak).toBe(4);
  expect(attention).toHaveBeenCalledTimes(24);
  failed = true;
  await wake();
  expect(items()).toContainEqual(waiting('1'));
  failed = false;
  await wake();
  expect(attention).toHaveBeenCalledTimes(48);
  expect(items()).toHaveLength(12);
});

it('only a successful answer in the claimed Workspace can disprove the waiting source', async () => {
  let gone = false;
  const { inbox, channel, wake } = setup(['one', 'two'], {
    workspaces: vi.fn(),
    attention: async (_, id) => {
      if (id === 'two') throw new Error('Unavailable');
      return gone ? [] : [waiting(id)];
    },
  });
  await wake();
  expect(inbox.superseded(channel, waiting('one'))).toBe(false);
  expect(inbox.superseded(channel, { ...waiting('one'), generation: 2 })).toBe(true);
  gone = true;
  await wake();
  expect(inbox.superseded(channel, waiting('one'))).toBe(true);
  expect(inbox.superseded(channel, waiting('two'))).toBe(false);
});

it('does not move an offer to a new binding or count a restored request twice', async () => {
  const item = waiting('one');
  const { wake, items, channel } = setup(['one'], {
    workspaces: vi.fn(),
    attention: async () => [item],
  });
  await wake();
  expect(items()).toEqual([item]);
  channel.binding = 'second';
  expect(items()).toEqual([]);
  expect(occurrence(item)).toBe(occurrence({ ...item, generation: 2 }));
  expect(occurrence(item)).not.toBe(occurrence({ ...item, workspace: 'two' }));
});
