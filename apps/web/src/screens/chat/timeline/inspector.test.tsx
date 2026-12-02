import { ItemSchema } from '@openkit/protocol';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Inspector } from './Inspector';

const owner = {
  kind: 'workspace' as const,
  workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
};
const base = {
  owner,
  threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
  turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
  type: 'user-message' as const,
  status: 'completed' as const,
  actor: { kind: 'user' as const, id: 'usr_00000000-0000-7609-aed5-db4b5c95e76c' },
  createdAt: '2026-07-21T00:00:00.000Z',
  completedAt: '2026-07-21T00:00:00.000Z',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Inspector raw outputs', () => {
  it('keys raw output rows by their item identity', () => {
    const errors: unknown[][] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args);
    });
    const items = [
      ItemSchema.parse({
        ...base,
        id: 'it_00000000-0000-785f-a82d-59daa7b54760',
        text: 'First raw output',
      }),
      ItemSchema.parse({
        ...base,
        id: 'it_00000000-0000-785f-a82d-59daa7b54761',
        text: 'Second raw output',
      }),
    ];
    render(
      <MemoryRouter>
        <Inspector turnId={base.turnId} items={items} onClose={() => {}} />
      </MemoryRouter>
    );
    const keyWarnings = errors.filter((args) =>
      args.some((value) => typeof value === 'string' && value.includes('unique "key" prop'))
    );
    expect(keyWarnings).toEqual([]);
  });

  it('withholds an over-1 MB raw output body inline', () => {
    const large = 'x'.repeat(1_000_001);
    const item = ItemSchema.parse({
      ...base,
      id: 'it_00000000-0000-785f-a82d-59daa7b54762',
      text: large,
    });
    render(
      <MemoryRouter>
        <Inspector turnId={base.turnId} items={[item]} onClose={() => {}} />
      </MemoryRouter>
    );
    expect(screen.getByText('This output is over 1 MB.')).toBeInTheDocument();
    expect(screen.queryByText(large)).not.toBeInTheDocument();
  });
});
