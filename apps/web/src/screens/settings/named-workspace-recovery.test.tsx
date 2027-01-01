import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { WorkspaceAccessRecoveryScreen } from './WorkspaceAccessRecoveryScreen';

const workspaceId = 'ws_00000000-0000-7981-ab18-24cc470147b4';
/** A Workspace shows with its name and its id, because two Workspaces can have the same name. */
const RESEARCH = `Research (${workspaceId})`;
const PLANNING = 'Planning (ws_00000000-0000-7981-ab18-24cc470147b1)';
const DUPLICATES = [
  'Duplicate (ws_00000000-0000-7981-ab18-24cc470147b2)',
  'Duplicate (ws_00000000-0000-7981-ab18-24cc470147b3)',
];
const recovery = {
  workspaceId,
  ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
  administratorMembershipStatus: null,
  registryRevision: 7,
};
const workspaces = ['Research', 'Planning', 'Duplicate', 'Duplicate'].map((name, index) => ({
  workspace: {
    name,
    id: index ? `ws_00000000-0000-7981-ab18-24cc470147b${index}` : workspaceId,
    kind: 'general',
  },
  membershipStatus: null,
  accessCause: 'administrator',
  registryRevision: 7,
}));

async function openRecovery() {
  const operations = {
    'credential.list': vi.fn().mockResolvedValue({ canManageServerCredentials: true }),
    'workspace.list': vi.fn().mockResolvedValue({ items: workspaces }),
    'workspace.access-recovery-read': vi
      .fn()
      .mockResolvedValue({ recovery: { ...recovery, extra: 'private' } }),
    'workspace.access-recover': vi.fn().mockResolvedValue({
      recovery: {
        ...recovery,
        administratorMembershipStatus: 'active',
        registryRevision: 8,
        extra: 'private',
      },
    }),
  };
  const client = {
    operations,
    core: { meta: vi.fn().mockResolvedValue({}) },
  } as unknown as CoreClient;
  const queryClient = new QueryClient();
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <WorkspaceAccessRecoveryScreen />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const user = userEvent.setup();
  const inspect = await screen.findByRole('button', { name: 'Load recovery state' });
  expect(inspect).toBeDisabled();
  expect(operations['workspace.access-recovery-read']).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: /Workspace/ }));
  const list = within(screen.getByRole('listbox'));
  expect(list.queryByRole('option', { name: 'Duplicate' })).toBeNull();
  for (const name of DUPLICATES) expect(list.getByRole('option', { name })).toBeVisible();
  await user.click(list.getByRole('option', { name: RESEARCH }));
  await user.click(inspect);
  expect(await screen.findByText('No active membership')).toBeVisible();
  expect(operations['workspace.access-recovery-read']).toHaveBeenCalledExactlyOnceWith({
    workspaceId,
  });
  expect(screen.getByText('7')).toBeVisible();
  expect(container.textContent?.replaceAll(RESEARCH, '')).not.toContain(workspaceId);
  expect(container.textContent).not.toContain(recovery.ownerUserId);
  return { operations, user, container, queryClient };
}

describe('workspace.access-recovery-read and workspace.access-recover · named target and inspected revision', () => {
  it('confirms self membership only after inspection and retains only the recovery projection', async () => {
    const { operations, user, container, queryClient } = await openRecovery();
    await user.click(screen.getByRole('button', { name: 'Add myself as member' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(
      dialog.getByText(`Join ${RESEARCH} as a full member? The current owner will not change.`)
    ).toBeVisible();
    expect(operations['workspace.access-recover']).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Confirm membership' }));
    await screen.findByText('active');
    expect(operations['workspace.access-recover']).toHaveBeenCalledExactlyOnceWith({
      workspaceId,
      action: 'add-self-as-member',
      expectedRegistryRevision: 7,
      requestId: expect.any(String),
    });
    expect(screen.getByText('8')).toBeVisible();
    expect(container.innerHTML).not.toContain('private');
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((m) => m.state.data)
      )
    ).not.toContain('private');
  });

  it('requires the exact name for transfer and discards the observation and confirmation when switching', async () => {
    const { operations, user } = await openRecovery();
    const transfer = screen.getByRole('button', { name: 'Transfer ownership to myself' });
    const name = screen.getByLabelText('Confirm Workspace name');
    expect(transfer).toBeDisabled();
    for (const wrong of ['Research', RESEARCH.toLowerCase()]) {
      await user.type(name, wrong);
      expect(transfer).toBeDisabled();
      await user.clear(name);
    }
    await user.type(name, RESEARCH);
    expect(transfer).toBeEnabled();
    await user.click(transfer);
    await screen.findByText('active');
    expect(operations['workspace.access-recover']).toHaveBeenCalledExactlyOnceWith({
      workspaceId,
      action: 'transfer-ownership-to-self',
      expectedRegistryRevision: 7,
      requestId: expect.any(String),
    });
    expect(name).toHaveValue('');
    await user.type(name, RESEARCH);
    await user.click(screen.getByRole('button', { name: /Workspace/ }));
    await user.click(screen.getByRole('option', { name: PLANNING }));
    expect(name).toHaveValue('');
    expect(screen.queryByText('active')).toBeNull();
    expect(transfer).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add myself as member' })).toBeDisabled();
  });
});
