import { ApiCallError } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import {
  baseSet,
  configRead,
  makeClient,
  REV_1,
} from '../settings/__fixtures__/provider-test-support';
import { SharedMcpPanel } from './SharedMcpPanel';
import { WorkspaceMcpRules } from './WorkspaceMcpRules';

const workspaceId = allocateEntityId('ws');
const key = {
  scopeKind: 'workspace',
  ownerId: workspaceId,
  kind: 'workspace.settings',
  instanceId: 'default',
} as const;
const settings = {
  schemaVersion: 2,
  defaultAgentId: 'mapper',
  channels: 'off',
  agents: [
    { agentId: 'mapper', profileId: 'field', mcp: [{ id: 'roads' }] },
    { agentId: 'editor', mcp: [{ id: 'atlas' }] },
  ],
};
const row = {
  id: 'atlas',
  displayName: 'Atlas',
  availability: 'available',
  enabled: true,
  shadowed: false,
  disabled: false,
  allowedTools: [],
  usedByAgents: [],
};
function setup({
  local = false,
  failed = false,
  disabled = false,
  denied = false,
  usedByAgents = [],
  shadowed = false,
}: {
  local?: boolean;
  failed?: boolean;
  disabled?: boolean;
  denied?: boolean;
  usedByAgents?: { agentId: string; name: string }[];
  shadowed?: boolean;
} = {}) {
  const supply = vi.fn().mockResolvedValue({
    readSet: baseSet(REV_1),
    items: [{ ...row, disabled, shadowed, usedByAgents }],
  });
  const restore = vi.fn().mockImplementation(async () => {
    supply.mockResolvedValue({ readSet: baseSet(REV_1), items: [row] });
    return { revision: 8 };
  });
  const read = vi.fn().mockResolvedValue(configRead(key, REV_1, settings));
  if (denied) read.mockRejectedValue(new ApiCallError(403, 'private detail'));
  const client = makeClient({
    operations: {
      'catalog.shared-mcp-list': supply,
      'catalog.shared-mcp-set-disabled': restore,
      'config.read': read,
      'workspace.resources': vi.fn().mockResolvedValue({
        agents: [
          { id: 'mapper', name: 'Mapper' },
          { id: 'editor', name: 'Editor' },
          { id: 'writer', name: 'Writer' },
        ],
      }),
    },
  });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const summary = { mcp: [{ ...row, usedByAgents }], readSet: baseSet(REV_1) };
  render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        {local ? (
          <WorkspaceMcpRules
            workspaceId={workspaceId}
            summary={summary as unknown as Parameters<typeof WorkspaceMcpRules>[0]['summary']}
            blocked={failed}
            failed={failed}
          />
        ) : (
          <SharedMcpPanel workspaceId={workspaceId} blocked={false} />
        )}
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { supply, restore, read, apply: vi.mocked(client.operations['config.apply']) };
}

it.each([true, false])(
  'uses the default projection for names but the Workspace entry for Add (local: %s)',
  async (local) => {
    const user = userEvent.setup();
    const { apply } = setup({
      local,
      usedByAgents: [
        { agentId: 'mapper', name: 'Mapper' },
        { agentId: 'editor', name: 'Editor' },
      ],
    });
    expect(await screen.findByText('On. Used by default by Mapper, Editor.')).toBeVisible();
    const add = await screen.findByRole('button', { name: 'Add it to Mapper for everyone here' });
    expect(screen.queryByRole('button', { name: /Add it to Writer/ })).toBeNull();
    expect(add).toHaveAttribute('data-variant', 'secondary');
    const choice = screen.getByRole('button', { name: 'Mapper Agent' });
    expect(choice.compareDocumentPosition(add)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await user.click(add);
    await waitFor(() => expect(apply).toHaveBeenCalledOnce());
    const request = apply.mock.calls[0]![0];
    expect(request.key).toEqual(key);
    expect(request.expectedReadSet).toMatchObject(baseSet(REV_1));
    expect(JSON.parse(request.text!)).toEqual({
      ...settings,
      agents: [
        { ...settings.agents[0], mcp: [{ id: 'roads' }, { id: 'atlas' }] },
        settings.agents[1],
      ],
    });
    expect(await screen.findByText(/It applies from the next run/)).toBeVisible();
  }
);

it('keeps switch-on and an unanswered Agent change separate and rechecks without sending again', async () => {
  const user = userEvent.setup();
  const { supply, restore, apply, read } = setup({ disabled: true });
  apply.mockRejectedValue(new TypeError('private detail'));
  await user.click(await screen.findByRole('button', { name: 'Restore Atlas here' }));
  expect(restore).toHaveBeenCalledOnce();
  expect(await screen.findByText(/On, but no Agent uses it by default/)).toBeVisible();
  expect(apply).not.toHaveBeenCalled();
  const add = await screen.findByRole('button', { name: 'Add it to Mapper for everyone here' });
  supply.mockRejectedValueOnce(new TypeError('private detail'));
  await user.click(add);
  expect(
    await screen.findByText("The server is on. We can't tell whether Mapper was added.")
  ).toBeVisible();
  await waitFor(() => expect(supply.mock.calls.length).toBeGreaterThan(2));
  expect(screen.queryByText(/no Agent uses it|private detail/)).toBeNull();
  expect(screen.getAllByText('Atlas')).toHaveLength(1);
  const before = read.mock.calls.length;
  supply.mockResolvedValue({
    readSet: baseSet(REV_1),
    items: [{ ...row, usedByAgents: [{ agentId: 'mapper', name: 'Mapper' }] }],
  });
  await user.click(screen.getByRole('button', { name: 'Check again' }));
  expect(await screen.findByText('On. Used by default by Mapper.')).toBeVisible();
  expect(screen.getAllByText('Atlas')).toHaveLength(1);
  // Mapper may have been added by somebody else, so this is no answer to the lost request.
  expect(screen.queryByText(/^Mapper was added/)).toBeNull();
  expect(read.mock.calls.length).toBeGreaterThan(before);
  expect(apply).toHaveBeenCalledOnce();
  expect(restore).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'shows one entry with only the open question while nobody knows whether an Agent was added (local: %s)',
  async (local) => {
    const user = userEvent.setup();
    const { supply, apply } = setup({ local });
    apply.mockRejectedValue(new TypeError('private detail'));
    await user.click(
      await screen.findByRole('button', { name: 'Add it to Mapper for everyone here' })
    );
    const question = await screen.findByText(
      "The server is on. We can't tell whether Mapper was added."
    );
    expect(question).toBeVisible();
    // The list that is read after the lost answer does not name an Agent either.
    if (!local) await waitFor(() => expect(supply.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled());
    expect(screen.getAllByText('Atlas')).toHaveLength(1);
    expect(screen.queryByText(/no Agent uses it|Checking current use/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Add it to|Agent$/ })).toBeNull();
    expect(apply).toHaveBeenCalledOnce();
  }
);

it('offers another Agent without duplicating an existing Workspace entry', async () => {
  const user = userEvent.setup();
  const { apply } = setup();
  expect(
    await screen.findByRole('button', { name: 'Add it to Mapper for everyone here' })
  ).toHaveAttribute('data-variant', 'accent');
  await user.click(screen.getByRole('button', { name: 'Mapper Agent' }));
  expect(screen.queryByRole('option', { name: 'Editor' })).toBeNull();
  await user.click(await screen.findByRole('option', { name: 'Writer' }));
  expect(apply).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Add it to Writer for everyone here' }));
  await waitFor(() => expect(apply).toHaveBeenCalledOnce());
  expect(JSON.parse(apply.mock.calls[0]![0].text!).agents).toEqual([
    ...settings.agents,
    { agentId: 'writer', mcp: [{ id: 'atlas' }] },
  ]);
});

it('withholds stale Agent names when the local catalog refresh failed', async () => {
  setup({ local: true, failed: true, usedByAgents: [{ agentId: 'mapper', name: 'Mapper' }] });
  expect(await screen.findByText("On. We can't tell which Agents use it.")).toBeVisible();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  expect(screen.queryByText(/Used by default|Mapper/)).toBeNull();
});

it('offers no write without configuration access', async () => {
  setup({ denied: true });
  expect(await screen.findByText('Ask a person who may configure this Workspace.')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Add it to/ })).toBeNull();
  expect(screen.queryByText(/private detail/)).toBeNull();
});

it('never assigns a shadowed shared server to the local users of its name', async () => {
  const { read } = setup({ shadowed: true });
  await screen.findByText('Atlas');
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByText(/by default/)).toBeNull();
});
