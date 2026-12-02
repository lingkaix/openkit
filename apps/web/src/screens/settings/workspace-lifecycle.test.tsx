import { ApiCallError, type CoreClient, type WorkspaceRecord } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { chatKeys } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { settingsKeys } from './data';
import { GeneralSettingsScreen } from './GeneralSettingsScreen';

const TIMESTAMP = '2026-07-21T12:00:00.000Z';
const WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const OTHER_WORKSPACE_ID = 'ws_00000000-0000-7b10-9af8-12fd37a880e1';
const OWNER_ID = 'usr_00000000-0000-7000-8000-000000000001';
const RECOVERY_BACKUP_ID = 'wsbak_00000000-0000-7000-8000-000000000001';
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const REQUEST_ID_2 = '00000000-0000-4000-8000-000000000002';

const WORKSPACE = {
  id: WORKSPACE_ID,
  name: 'Market research',
  kind: 'general' as const,
  status: 'active' as const,
  counts: { threadCount: 2, artifactCount: 0, knowledgeEntryCount: 3 },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};
const OTHER_WORKSPACE: WorkspaceRecord = {
  ...WORKSPACE,
  id: OTHER_WORKSPACE_ID,
  name: 'Operations research',
};

const META = {
  protocolVersion: '0.4.0',
  capabilities: ['core.questions', 'core.artifacts'],
  eventFamilies: [],
};

function workspaceSummary(workspace: WorkspaceRecord = WORKSPACE, registryRevision = 3) {
  return {
    membershipStatus: 'active' as const,
    accessCause: 'membership' as const,
    workspace,
    isOwner: true,
    membershipRevision: 1,
    ownerUserId: OWNER_ID,
    registryRevision,
  };
}

function deletionState(requestId: string, phase: 'cleaned' | 'blocked' = 'cleaned') {
  return {
    workspaceId: WORKSPACE_ID,
    requestId,
    recoveryBackupId: phase === 'cleaned' ? RECOVERY_BACKUP_ID : null,
    closureId: phase === 'cleaned' ? 'closure-1' : null,
    retainedStaging: false,
    status: phase === 'cleaned' ? ('deleted' as const) : ('active' as const),
    phase,
  };
}

function recoveryReport(requestId: string) {
  return {
    command: 'restore' as const,
    disposition: 'restored' as const,
    workspaceId: WORKSPACE_ID,
    currentRevision: 4,
    selection: { kind: 'admission' as const, requestId },
    droppedSourceMemberIds: [],
    restrictedRecovery: false,
    nextAction: 'none' as const,
  };
}

function makeClient(operations: Record<string, unknown> = {}): CoreClient {
  return {
    core: { meta: vi.fn().mockResolvedValue(META) },
    app: {},
    auth: { email: { signUp: vi.fn(), signIn: vi.fn(), signOut: vi.fn(), getSession: vi.fn() } },
    capabilities: {
      refresh: vi.fn(),
      snapshot: vi.fn().mockReturnValue(META),
      supports: vi.fn().mockReturnValue(true),
      require: vi.fn(),
    },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({ items: [workspaceSummary()] }),
      'workspace.read': vi.fn().mockResolvedValue(WORKSPACE),
      'workspace.update': vi.fn().mockResolvedValue(WORKSPACE),
      'workspace.delete': vi.fn(),
      'workspace.deleted-recover': vi.fn(),
      ...operations,
    },
  } as unknown as CoreClient;
}

function renderSettings(client: CoreClient) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={['/settings/general']}>{children}</MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  render(<GeneralSettingsScreen />, { wrapper });
  return { queryClient };
}

async function prepareDeleteConfirmation(user: ReturnType<typeof userEvent.setup>) {
  expect(await screen.findByLabelText('Display name')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Delete Workspace' }));
  const dialog = await screen.findByRole('dialog', { name: 'Delete Workspace' });
  const confirmation = within(dialog).getByLabelText('Type the Workspace name');
  const action = within(dialog).getByRole('button', { name: 'Permanently delete' });
  expect(action).toBeDisabled();
  await user.type(confirmation, 'Wrong name');
  expect(action).toBeDisabled();
  await user.clear(confirmation);
  await user.type(confirmation, WORKSPACE.name);
  expect(action).toBeEnabled();
  return { action, dialog };
}

async function confirmDelete(user: ReturnType<typeof userEvent.setup>) {
  const prepared = await prepareDeleteConfirmation(user);
  await user.click(prepared.action);
  return prepared.dialog;
}

function lifecycleRegion(name = 'Lifecycle') {
  return screen.getByRole('region', { name });
}

beforeEach(() => {
  useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null });
});

describe('Workspace lifecycle settings', () => {
  it('requires the typed Workspace name, deletes with exact input, and drops the deleted Workspace projections', async () => {
    const user = userEvent.setup();
    let deleted = false;
    const listWorkspaces = vi
      .fn()
      .mockImplementation(() => Promise.resolve({ items: deleted ? [] : [workspaceSummary()] }));
    const readWorkspace = vi.fn().mockResolvedValue(WORKSPACE);
    const deleteWorkspace = vi.fn().mockImplementation((input: { requestId?: string }) => {
      deleted = true;
      return Promise.resolve({ deletion: deletionState(input.requestId ?? REQUEST_ID) });
    });
    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const { queryClient } = renderSettings(
      makeClient({
        'workspace.delete': deleteWorkspace,
        'workspace.list': listWorkspaces,
        'workspace.read': readWorkspace,
      })
    );

    await confirmDelete(user);

    const outcome = within(await screen.findByRole('region', { name: 'Workspace lifecycle' }));
    expect(outcome.getByText('Workspace deleted')).toBeInTheDocument();
    expect(deleteWorkspace).toHaveBeenCalledTimes(1);
    const input = deleteWorkspace.mock.calls[0]?.[0] as {
      workspaceId: string;
      expectedRegistryRevision: number;
      confirmation: string;
      requestId: string;
    };
    expect(input).toMatchObject({
      workspaceId: WORKSPACE_ID,
      expectedRegistryRevision: 3,
      confirmation: `permanently-delete-workspace:${WORKSPACE_ID}:3`,
    });
    expect(input.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(outcome.getByRole('button', { name: 'Recover Workspace' })).toBeEnabled();
    await waitFor(() => expect(listWorkspaces).toHaveBeenCalledTimes(2));
    expect(readWorkspace).toHaveBeenCalledTimes(1);
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBeNull();
    expect(queryClient.getQueryData(settingsKeys.workspace(WORKSPACE_ID))).toBeUndefined();
    expect(queryClient.getQueryData(chatKeys.workspaceSummaries)).toEqual([]);
  });

  it('shows the personal-home blocker without calling workspace.delete', async () => {
    const personal = { ...WORKSPACE, kind: 'personal' as const, name: 'Personal home' };
    const deleteWorkspace = vi.fn();
    renderSettings(
      makeClient({
        'workspace.list': vi.fn().mockResolvedValue({ items: [workspaceSummary(personal)] }),
        'workspace.read': vi.fn().mockResolvedValue(personal),
        'workspace.delete': deleteWorkspace,
      })
    );

    expect(await screen.findByLabelText('Display name')).toBeInTheDocument();
    const lifecycle = within(lifecycleRegion());
    expect(lifecycle.getByText(/personal home cannot be deleted/i)).toBeInTheDocument();
    expect(lifecycle.queryByRole('button', { name: 'Delete Workspace' })).toBeNull();
    expect(deleteWorkspace).not.toHaveBeenCalled();
  });

  it('shows structured 409 blockers and disables the destructive action', async () => {
    const user = userEvent.setup();
    const refusal = {
      workspaceId: WORKSPACE_ID,
      operation: 'delete' as const,
      retryable: false,
      blockers: [
        {
          kind: 'turn' as const,
          reason: 'active-work' as const,
          reference: {
            threadId: 'th_00000000-0000-7000-8000-000000000001',
            turnId: 'tu_00000000-0000-7000-8000-000000000001',
          },
          actions: [],
        },
      ],
    };
    const deleteWorkspace = vi.fn().mockRejectedValue(
      new ApiCallError(409, 'Workspace deletion is not admitted.', {
        code: 'workspace_blocked',
        details: refusal,
      })
    );
    renderSettings(makeClient({ 'workspace.delete': deleteWorkspace }));

    const dialog = await confirmDelete(user);

    expect(await within(dialog).findByText('Action blocked')).toBeInTheDocument();
    expect(within(dialog).getByText('Active work')).toBeInTheDocument();
    expect(within(dialog).getByText(/Thread th_00000000/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Permanently delete' })).toBeDisabled();
  });

  it('shows retention holds and disables the destructive action', async () => {
    const user = userEvent.setup();
    const deleteWorkspace = vi.fn().mockRejectedValue(
      new ApiCallError(409, 'Workspace deletion is blocked by retention policy.', {
        code: 'workspace_deletion_blocked',
        details: { holdRecordIds: ['hold_legal_review'] },
      })
    );
    renderSettings(makeClient({ 'workspace.delete': deleteWorkspace }));

    const dialog = await confirmDelete(user);

    expect(await within(dialog).findByText(/retention policy/i)).toBeInTheDocument();
    expect(within(dialog).getByText('hold_legal_review')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Permanently delete' })).toBeDisabled();
  });

  it('shows an explicit denied state and disables the destructive action', async () => {
    const user = userEvent.setup();
    const deleteWorkspace = vi
      .fn()
      .mockRejectedValue(
        new ApiCallError(403, 'Workspace access denied.', { code: 'workspace_access_denied' })
      );
    renderSettings(makeClient({ 'workspace.delete': deleteWorkspace }));

    const dialog = await confirmDelete(user);

    expect(await within(dialog).findByText('Workspace access denied.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Permanently delete' })).toBeDisabled();
    expect(deleteWorkspace).toHaveBeenCalledTimes(1);
  });

  it('keeps the same request id for an unknown same-revision retry but mints one after revision change', async () => {
    const user = userEvent.setup();
    const deleteWorkspace = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'Unavailable'))
      .mockRejectedValueOnce(new ApiCallError(500, 'Unavailable'))
      .mockResolvedValue({ deletion: deletionState(REQUEST_ID_2) });
    const { queryClient } = renderSettings(makeClient({ 'workspace.delete': deleteWorkspace }));

    const { action } = await prepareDeleteConfirmation(user);
    await user.click(action);
    await screen.findByText("Couldn't delete that Workspace.");
    await user.click(action);

    await waitFor(() => expect(deleteWorkspace).toHaveBeenCalledTimes(2));
    const first = deleteWorkspace.mock.calls[0]?.[0] as { requestId: string };
    const second = deleteWorkspace.mock.calls[1]?.[0] as {
      expectedRegistryRevision: number;
      requestId: string;
    };
    expect(second.requestId).toBe(first.requestId);

    act(() => {
      queryClient.setQueryData(chatKeys.workspaceSummaries, [workspaceSummary(WORKSPACE, 4)]);
    });
    await waitFor(() =>
      expect(
        within(screen.getByRole('dialog', { name: 'Delete Workspace' })).getByRole('button', {
          name: 'Permanently delete',
        })
      ).toBeEnabled()
    );
    await user.click(
      within(screen.getByRole('dialog', { name: 'Delete Workspace' })).getByRole('button', {
        name: 'Permanently delete',
      })
    );

    await waitFor(() => expect(deleteWorkspace).toHaveBeenCalledTimes(3));
    const third = deleteWorkspace.mock.calls[2]?.[0] as {
      expectedRegistryRevision: number;
      requestId: string;
    };
    expect(third.expectedRegistryRevision).toBe(4);
    expect(third.requestId).not.toBe(first.requestId);
  });

  it('offers refresh for revision conflict instead of another delete attempt', async () => {
    const user = userEvent.setup();
    const listWorkspaces = vi.fn().mockResolvedValue({ items: [workspaceSummary()] });
    const deleteWorkspace = vi.fn().mockRejectedValue(
      new ApiCallError(409, 'The Workspace registry revision changed.', {
        code: 'revision_conflict',
        details: { resource: 'workspace', current: workspaceSummary() },
      })
    );
    renderSettings(
      makeClient({ 'workspace.delete': deleteWorkspace, 'workspace.list': listWorkspaces })
    );

    const dialog = await confirmDelete(user);

    expect(
      await within(dialog).findByRole('button', { name: 'Refresh settings' })
    ).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Permanently delete' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Refresh settings' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Delete Workspace' })).toBeNull()
    );
    await waitFor(() => expect(listWorkspaces).toHaveBeenCalledTimes(2));
  });

  it('does not carry a refusal into another Workspace dialog', async () => {
    const user = userEvent.setup();
    const summaries = [workspaceSummary(), workspaceSummary(OTHER_WORKSPACE)];
    const deleteWorkspace = vi
      .fn()
      .mockRejectedValue(
        new ApiCallError(403, 'Workspace access denied.', { code: 'workspace_access_denied' })
      );
    const readWorkspace = vi
      .fn()
      .mockImplementation((input: { workspaceId: string }) =>
        Promise.resolve(input.workspaceId === OTHER_WORKSPACE_ID ? OTHER_WORKSPACE : WORKSPACE)
      );
    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    renderSettings(
      makeClient({
        'workspace.delete': deleteWorkspace,
        'workspace.list': vi.fn().mockResolvedValue({ items: summaries }),
        'workspace.read': readWorkspace,
      })
    );

    const dialog = await confirmDelete(user);
    expect(await within(dialog).findByText('Workspace access denied.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(OTHER_WORKSPACE_ID));
    expect(await screen.findByLabelText('Display name')).toHaveValue(OTHER_WORKSPACE.name);
    await user.click(screen.getByRole('button', { name: 'Delete Workspace' }));
    const otherDialog = await screen.findByRole('dialog', { name: 'Delete Workspace' });
    expect(within(otherDialog).queryByText('Workspace access denied.')).toBeNull();
  });

  it('sends one delete request for synchronous double activation and locks cancellation while pending', async () => {
    const user = userEvent.setup();
    let settleDelete: ((value: { deletion: ReturnType<typeof deletionState> }) => void) | undefined;
    const deleteWorkspace = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          settleDelete = resolve;
        })
    );
    renderSettings(makeClient({ 'workspace.delete': deleteWorkspace }));

    const { action, dialog } = await prepareDeleteConfirmation(user);
    const firstPress = user.click(action);
    const secondPress = user.click(action);
    await Promise.all([firstPress, secondPress]);

    expect(deleteWorkspace).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await act(async () => settleDelete?.({ deletion: deletionState(REQUEST_ID) }));
    expect(await screen.findByText('Workspace deleted')).toBeInTheDocument();
  });

  it('recovers with exact deletion identity after discovery settles and sends one recovery for double activation', async () => {
    const user = userEvent.setup();
    let deleted = false;
    let recovered = false;
    let deleteRequestId = REQUEST_ID;
    let settleRecoveredList:
      | ((value: { items: ReturnType<typeof workspaceSummary>[] }) => void)
      | undefined;
    const listWorkspaces = vi.fn().mockImplementation(() => {
      if (!deleted) return Promise.resolve({ items: [workspaceSummary()] });
      if (!recovered) return Promise.resolve({ items: [] });
      return new Promise((resolve) => {
        settleRecoveredList = resolve;
      });
    });
    const deleteWorkspace = vi.fn().mockImplementation((input: { requestId?: string }) => {
      deleted = true;
      deleteRequestId = input.requestId ?? REQUEST_ID;
      return Promise.resolve({ deletion: deletionState(deleteRequestId) });
    });
    let settleRecover: (() => void) | undefined;
    const recoverWorkspace = vi.fn().mockImplementation((input: { requestId?: string }) => {
      recovered = true;
      return new Promise((resolve) => {
        settleRecover = () => resolve(recoveryReport(input.requestId ?? REQUEST_ID_2));
      });
    });
    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    renderSettings(
      makeClient({
        'workspace.delete': deleteWorkspace,
        'workspace.deleted-recover': recoverWorkspace,
        'workspace.list': listWorkspaces,
      })
    );

    await confirmDelete(user);
    const outcome = within(await screen.findByRole('region', { name: 'Workspace lifecycle' }));
    const recoverButton = outcome.getByRole('button', { name: 'Recover Workspace' });
    const firstPress = user.click(recoverButton);
    const secondPress = user.click(recoverButton);
    await Promise.all([firstPress, secondPress]);

    expect(recoverWorkspace).toHaveBeenCalledTimes(1);
    expect(recoverWorkspace.mock.calls[0]?.[0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      deletionRequestId: deleteRequestId,
    });
    await act(async () => settleRecover?.());
    await waitFor(() => expect(settleRecoveredList).toBeTypeOf('function'));
    expect(useWorkspaceStore.getState().currentWorkspaceId).not.toBe(WORKSPACE_ID);
    await act(async () => settleRecoveredList?.({ items: [workspaceSummary()] }));
    await waitFor(() => expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(WORKSPACE_ID));
    expect(outcome.getByText('Workspace recovered')).toBeInTheDocument();
  });
});
