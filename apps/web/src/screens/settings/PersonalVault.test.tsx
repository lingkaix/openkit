import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { VaultScreen } from './VaultScreen';

function setup({ visible = true, share = false, workspace = false, workersMayHold = false } = {}) {
  const referenceId = 'vault_00000000-0000-7665-b682-3d8ade3ac72a';
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const item = {
    referenceId,
    displayName: 'Publishing',
    status: 'active',
    secretKind: 'api-key',
    peopleMaySee: visible,
    workersMayHold,
    fields: [{ id: 'value', type: 'concealed' }],
  };
  const operations = {
    'workspace.list': vi.fn().mockResolvedValue({
      items: [
        {
          workspace: {
            id: workspaceId,
            name: 'Team',
            kind: 'general',
            status: 'active',
            counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
          },
          membershipStatus: 'active',
          accessCause: 'membership',
          role: 'member',
        },
      ],
    }),
    'vault.reference-list': vi.fn().mockResolvedValue({
      workspaceId,
      items: workspace
        ? [
            {
              ...item,
              peopleMaySee: true,
              ownerScope: 'workspace',
              workspaceId,
              currentVersion: 1,
            },
          ]
        : [],
    }),
    'vault.secret-reveal': vi.fn().mockResolvedValue({
      fields: [{ id: 'value', type: 'concealed', value: 'workspace-dialog' }],
    }),
    'vault.workspace-share-list': vi.fn().mockResolvedValue({ items: [] }),
    'vault.grant-list': vi.fn().mockResolvedValue({ workspaceId, items: [] }),
    'vault.use-list': vi.fn().mockResolvedValue({ workspaceId, vaultUseRecords: [] }),
    'vault.grant-request-list': vi.fn().mockResolvedValue({ workspaceId, items: [] }),
    'vault.user-reference-list': vi.fn().mockResolvedValue({ items: [item] }),
    'vault.user-use-list': vi.fn().mockResolvedValue({ vaultUseRecords: [] }),
    'vault.share-list': vi.fn().mockResolvedValue({
      items: share
        ? [
            {
              shareId: 'consent',
              referenceId,
              workspaceId,
              status: 'workspace-deleted',
              audience: 'own-work',
              workersMayHold: false,
              endedAt: null,
            },
          ]
        : [],
    }),
    'vault.share-revoke': vi
      .fn()
      .mockResolvedValue({ keptByTurns: { turns: [], hiddenCount: 1, complete: false } }),
    'vault.user-secret-revoke': vi.fn().mockResolvedValue({
      storedValueErased: true,
      keptByTurns: { turns: [], hiddenCount: 0, complete: true, shownToPerson: true },
    }),
    'vault.user-secret-emergency-revoke': vi.fn().mockResolvedValue({
      storedValueErased: false,
      stoppedTurns: { turns: [], hiddenCount: 0, complete: true },
      stillMayHave: { turns: [], hiddenCount: 2, complete: false, shownToPerson: true },
    }),
    'vault.share-create': vi.fn().mockResolvedValue({ shareId: 'consent' }),
    'vault.user-secret-reveal': vi
      .fn()
      .mockResolvedValue({ fields: [{ id: 'value', type: 'concealed', value: 'only-in-dialog' }] }),
    'vault.user-withdrawal-preview': vi.fn().mockResolvedValue({
      workersWithValue: {
        shownToPerson: true,
        turns: [],
        hiddenCount: 2,
        complete: false,
        programs: [{ connectionId: 'reporting', sessionId: 'daily' }],
      },
    }),
    'vault.user-secret-create': vi.fn().mockResolvedValue(item),
    'vault.user-secret-edit': vi.fn().mockResolvedValue(item),
    'vault.user-secret-rotate': vi.fn().mockResolvedValue(item),
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider
        client={{ core: { meta: async () => ({}) }, operations } as unknown as CoreClient}
      >
        <VaultScreen />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { cache, operations, referenceId, workspaceId };
}

it('requires confirmation and drops shown fields on dismissal without caching them', async () => {
  const { operations, cache } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Show value' }));
  expect(operations['vault.user-secret-reveal']).not.toHaveBeenCalled();
  expect(screen.getByText(/cannot be taken back/i)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Show once' }));
  expect(await screen.findByText('only-in-dialog')).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByText('only-in-dialog')).toBeNull());
  expect(
    JSON.stringify([
      cache
        .getQueryCache()
        .getAll()
        .map((x) => x.state),
      cache
        .getMutationCache()
        .getAll()
        .map((x) => x.state),
    ])
  ).not.toContain('only-in-dialog');
});

it('shares only the selected item for my work by default', async () => {
  const { operations, referenceId, workspaceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Share' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm share' }));
  await waitFor(() =>
    expect(operations['vault.share-create']).toHaveBeenCalledWith({
      workspaceId,
      referenceId,
      audience: 'own-work',
      workersMayHold: false,
    })
  );
});

it('explains when other members can get a shared value from their Workers before confirmation', async () => {
  const { operations } = setup({ workersMayHold: true });
  await userEvent.click(await screen.findByRole('button', { name: 'Share' }));
  const all = screen.getByText('Allow work for all members instead of just my work');
  const hold = screen.getByText('Allow Workers to hold this value');
  const warning =
    'If the Workspace grants access, other members can get this value from their Workers.';
  const usual = /It never shows the value to another person/;
  expect(screen.getByText(usual)).toBeVisible();
  await userEvent.click(all);
  expect(screen.queryByText(warning)).toBeNull();
  await userEvent.click(hold);
  expect(screen.queryByText(warning)).toBeVisible();
  expect(screen.queryByText(usual)).toBeNull();
  expect(operations['vault.share-create']).not.toHaveBeenCalled();
  await userEvent.click(all);
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.getByText(usual)).toBeVisible();
});

it('shows hidden holders and says when the list is incomplete', async () => {
  setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Who may still have it' }));
  expect(await screen.findByText(/2 Workers in Threads you cannot read/)).toBeVisible();
  expect(screen.getByText(/reporting.*daily/)).toBeVisible();
  expect(screen.getByText(/incomplete|not complete/)).toBeVisible();
});

it('sends a new personal value only after confirmation and clears the input', async () => {
  const { operations } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Add secret' }));
  await userEvent.type(screen.getByLabelText('Name'), 'Publishing');
  await userEvent.type(screen.getByLabelText('Secret value'), 'entered-in-form');
  await userEvent.click(screen.getByRole('button', { name: 'Save secret' }));
  await waitFor(() => expect(operations['vault.user-secret-create']).toHaveBeenCalledOnce());
  expect(screen.queryByDisplayValue('entered-in-form')).toBeNull();
});

it('shows an eligible Workspace item without showing the personal item', async () => {
  const { operations, referenceId, workspaceId } = setup({ visible: false, workspace: true });
  await screen.findByText('Publishing', { exact: false });
  const references = await screen.findByRole('region', { name: 'References' });
  await userEvent.click(within(references).getByRole('button', { name: 'Records' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Show value' }));
  await userEvent.click(screen.getByRole('button', { name: 'Show once' }));
  expect(await screen.findByText('workspace-dialog')).toBeVisible();
  expect(operations['vault.secret-reveal']).toHaveBeenCalledWith({
    workspaceId,
    referenceId,
    confirmed: true,
  });
  expect(operations['vault.user-secret-reveal']).not.toHaveBeenCalled();
});

it('offers taking back a consent for a deleted Workspace and keeps the incomplete count visible', async () => {
  const { operations } = setup({ share: true });
  expect(await screen.findByText(/Workspace deleted/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Take back' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm take back' }));
  expect(await screen.findByText(/Share ended.*1 Worker.*incomplete/)).toBeVisible();
  expect(operations['vault.share-revoke']).toHaveBeenCalledWith({ shareId: 'consent' });
});

it('asks again before stopping Workers and reports the remaining exposure', async () => {
  const { operations } = setup({ visible: false });
  await userEvent.click(await screen.findByRole('button', { name: 'Who may still have it' }));
  expect(await screen.findByText(/A person saw.*Replace.*provider/)).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Emergency withdrawal' }));
  expect(operations['vault.user-secret-emergency-revoke']).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Confirm emergency withdrawal' }));
  expect(await screen.findByText(/Withdrawn.*not erased.*2 Workers/)).toBeVisible();
  expect(await screen.findByText(/Withdrawn.*A person saw.*Replace.*provider/)).toBeVisible();
  expect(operations['vault.user-secret-revoke']).not.toHaveBeenCalled();
});

it('renames a personal item without submitting unchanged limits as new restrictions', async () => {
  // A-VLT-32
  const { operations, referenceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const name = screen.getByLabelText('Name');
  await userEvent.clear(name);
  await userEvent.type(name, 'Daily');
  await userEvent.click(screen.getByRole('button', { name: 'Save secret' }));
  expect(operations['vault.user-secret-edit']).toHaveBeenCalledWith({
    referenceId,
    displayName: 'Daily',
  });
});

it('replaces the declared fields and dismisses the editor', async () => {
  const { operations, referenceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Replace' }));
  await userEvent.type(screen.getByLabelText('value'), 'replacement');
  await userEvent.click(screen.getByRole('button', { name: 'Save secret' }));
  expect(operations['vault.user-secret-rotate']).toHaveBeenCalledWith({
    referenceId,
    fields: [{ id: 'value', type: 'concealed', value: 'replacement' }],
    peopleMaySee: true,
    workersMayHold: false,
  });
  expect(screen.queryByDisplayValue('replacement')).toBeNull();
});

it('withdraws an item without stopping Workers when ordinary withdrawal is selected', async () => {
  const { operations, referenceId } = setup();
  await userEvent.click(await screen.findByRole('button', { name: 'Who may still have it' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
  expect(await screen.findByText(/Withdrawn.*A person saw.*Replace.*provider/)).toBeVisible();
  expect(operations['vault.user-secret-revoke']).toHaveBeenCalledWith({ referenceId });
  expect(operations['vault.user-secret-emergency-revoke']).not.toHaveBeenCalled();
});
