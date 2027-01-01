import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, repeatLabel, unknownOutcome } from '../../test/sent-change';

import {
  DISABLED,
  makeClient,
  POISON,
  RECOVERY,
  renderScreen,
} from './admin-recovery-test-support';

/** Load a deliberately named fixture through the visible form. */
async function chooseWorkspace() {
  await userEvent.click(await screen.findByRole('button', { name: /Workspace/ }));
  await userEvent.click(
    await screen.findByRole('option', {
      name: `Research (${RECOVERY.recovery.workspaceId})`,
    })
  );
}

async function loadRecovery() {
  await chooseWorkspace();
  await userEvent.click(screen.getByRole('button', { name: 'Load recovery state' }));
  await screen.findByText('Recovery state');
}

async function confirmMembership() {
  await userEvent.click(screen.getByRole('button', { name: 'Add myself as member' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm membership' }));
}

async function waitForTarget(id: string) {
  if (id === 'disable-user' || id === 'user.disable')
    await screen.findByLabelText('Exact display name');
  else await screen.findByRole('button', { name: /Workspace/ });
}

/** Confirm one fixture user explicitly; production identities never enter these tests. */
async function confirmDisable() {
  await userEvent.type(await screen.findByLabelText('Exact display name'), 'Robin');
  await userEvent.click(screen.getByRole('button', { name: 'Find account' }));
  await screen.findByText(/Verified account/);
  await userEvent.type(screen.getByLabelText('Confirm display name'), 'Robin');
  await userEvent.click(screen.getByRole('button', { name: 'Disable user' }));
}

describe('Web admin recovery and user disable', () => {
  it('loads only on request and recovers with the loaded revision and generated request ID', async () => {
    const client = makeClient();
    const { container, queryClient } = renderScreen(client);
    expect(await screen.findByRole('button', { name: 'Load recovery state' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add myself as member' })).toBeDisabled();
    expect(client.operations['workspace.access-recovery-read']).not.toHaveBeenCalled();
    await loadRecovery();
    expect(client.operations['workspace.access-recovery-read']).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'ws_00000000-0000-7981-ab18-24cc470147b4',
    });
    for (const value of ['No active membership', '7'])
      expect(screen.getByText(value)).toBeInTheDocument();
    await confirmMembership();
    await screen.findByText('active');
    expect(client.operations['workspace.access-recover']).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'ws_00000000-0000-7981-ab18-24cc470147b4',
      ...{
        action: 'add-self-as-member',
        expectedRegistryRevision: 7,
        requestId: expect.any(String),
      },
    });
    expect(screen.getByText('8')).toBeInTheDocument();
    expect(container.innerHTML).not.toContain(POISON);
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.data)
      )
    ).not.toContain(POISON);
  });

  it('blocks recovery effects while the current administrator read is paused', async () => {
    const client = makeClient();
    const { queryClient, unmount } = renderScreen(client);
    const wasOnline = onlineManager.isOnline();
    const authorityKey = ['settings', 'workspace-access-recovery', 'admin-access'];
    try {
      await loadRecovery();
      await userEvent.type(
        screen.getByLabelText('Confirm Workspace name'),
        `Research (${RECOVERY.recovery.workspaceId})`
      );
      const member = screen.getByRole('button', { name: 'Add myself as member' });
      const transfer = screen.getByRole('button', { name: 'Transfer ownership to myself' });
      expect(member).toBeEnabled();
      expect(transfer).toBeEnabled();
      const mutationCount = queryClient.getMutationCache().getAll().length;

      await act(async () => {
        onlineManager.setOnline(false);
        void queryClient.invalidateQueries({ queryKey: authorityKey, exact: true });
      });
      await waitFor(() =>
        expect(queryClient.getQueryState(authorityKey)?.fetchStatus).toBe('paused')
      );
      await waitFor(() => expect(member).toBeDisabled());
      expect(transfer).toBeDisabled();
      await userEvent.click(member);
      await userEvent.click(transfer);
      expect(queryClient.getMutationCache().getAll()).toHaveLength(mutationCount);
      expect(client.operations['workspace.access-recover']).not.toHaveBeenCalled();
    } finally {
      unmount();
      queryClient.clear();
      onlineManager.setOnline(wasOnline);
    }
  });

  async function findRobin(client: CoreClient) {
    const page = renderScreen(client, 'disable-user');
    await userEvent.type(await screen.findByLabelText('Exact display name'), 'Robin');
    await userEvent.click(screen.getByRole('button', { name: 'Find account' }));
    expect(await screen.findByText('Verified account · Robin')).toBeVisible();
    return page;
  }

  it('an account that the form no longer holds is not shown as verified', async () => {
    const client = makeClient();
    const entered = deferred<void>();
    const answer = deferred<typeof DISABLED>();
    const disable = vi.mocked(client.operations['user.disable']);
    disable.mockImplementationOnce(() => {
      entered.resolve();
      return answer.promise;
    });
    await findRobin(client);
    await userEvent.type(screen.getByLabelText('Confirm display name'), 'Robin');
    const send = () => screen.getByRole('button', { name: 'Disable user' });
    expect(send()).toBeEnabled();
    vi.useFakeTimers();
    try {
      fireEvent.click(send());
      await act(async () => {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(30_000);
      });
    } finally {
      vi.useRealTimers();
    }
    await screen.findByText(unknownOutcome.disable);
    await leaveChange(userEvent);
    expect(screen.getByText('Verified account · Robin')).toBeVisible();
    await act(async () => answer.resolve(DISABLED));
    await waitFor(() => expect(screen.queryByText(/Verified account/)).not.toBeInTheDocument());
    expect(send()).toBeDisabled();
    expect(disable).toHaveBeenCalledExactlyOnceWith({
      targetUserId: DISABLED.user.userId,
      requestId: expect.any(String),
    });
  });

  it('a verified account is still shown after the page was left and opened again', async () => {
    const client = makeClient();
    const page = await findRobin(client);
    page.unmount();
    renderScreen(client, 'disable-user');
    expect(await screen.findByText('Verified account · Robin')).toBeVisible();
    expect(client.operations['user.lookup']).toHaveBeenCalledOnce();
    await userEvent.type(screen.getByLabelText('Confirm display name'), 'Robin');
    await userEvent.click(screen.getByRole('button', { name: 'Disable user' }));
    await screen.findByText('disabled');
    expect(client.operations['user.disable']).toHaveBeenCalledExactlyOnceWith({
      targetUserId: DISABLED.user.userId,
      requestId: expect.any(String),
    });
  });

  it('starts disable dry, requires matching confirmation, and projects only lifecycle fields', async () => {
    const client = makeClient();
    const { container, queryClient } = renderScreen(client, 'disable-user');
    const input = await screen.findByLabelText('Exact display name');
    expect(input).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Disable user' })).toBeDisabled();
    await userEvent.type(input, 'Robin');
    await userEvent.click(screen.getByRole('button', { name: 'Find account' }));
    await screen.findByText(/Verified account/);
    expect(screen.getByRole('button', { name: 'Disable user' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Confirm display name'), 'wrong');
    expect(screen.getByRole('button', { name: 'Disable user' })).toBeDisabled();
    await userEvent.clear(screen.getByLabelText('Confirm display name'));
    await userEvent.type(screen.getByLabelText('Confirm display name'), 'Robin');
    expect(client.operations['user.disable']).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Disable user' }));
    await screen.findByText('disabled');
    expect(client.operations['user.disable']).toHaveBeenCalledExactlyOnceWith({
      targetUserId: 'usr_00000000-0000-7696-8ea8-dab52c9a8217',
      ...{
        requestId: expect.any(String),
      },
    });
    expect(screen.getByText('Robin')).toBeVisible();
    for (const value of [DISABLED.user.disabledAt])
      expect(screen.getByText(value)).toBeInTheDocument();
    expect(screen.getByLabelText('Confirm display name')).toHaveValue('');
    expect(container.innerHTML).not.toContain(POISON);
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.data)
      )
    ).not.toContain(POISON);
    await userEvent.type(input, '2');
    expect(screen.queryByText('disabled')).not.toBeInTheDocument();
  });

  describe.each(['workspace-access-recovery', 'disable-user'])('%s authority', (id) => {
    it.each([401, 403])('handles initial %s and probes again without mutations', async (status) => {
      const client = makeClient();
      vi.mocked(client.operations['credential.list']).mockRejectedValueOnce(
        new ApiCallError(status, POISON)
      );
      const { container } = renderScreen(client, id);
      await screen.findByText('Access denied');
      expect(container.querySelector('input')).toBeNull();
      expect(container.innerHTML).not.toContain(POISON);
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitForTarget(id);
      expect(client.operations['credential.list']).toHaveBeenCalledTimes(2);
      expect(client.operations['workspace.access-recover']).not.toHaveBeenCalled();
      expect(client.operations['user.disable']).not.toHaveBeenCalled();
    });

    it('hides prior results on session refetch denial and clears them on retry', async () => {
      const client = makeClient();
      const { container, queryClient } = renderScreen(client, id);
      if (id === 'disable-user') {
        await confirmDisable();
        await screen.findByText('disabled');
      } else await loadRecovery();
      vi.mocked(client.operations['credential.list']).mockRejectedValueOnce(
        new ApiCallError(403, POISON)
      );
      await act(() =>
        queryClient.invalidateQueries({ queryKey: ['settings', id, 'admin-access'] })
      );
      await screen.findByText('Access denied');
      expect(container.innerHTML).not.toContain(
        id === 'disable-user'
          ? 'usr_00000000-0000-7696-8ea8-dab52c9a8217'
          : 'usr_00000000-0000-7011-88df-c2b1e8466b6f'
      );
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(screen.queryByText('disabled')).not.toBeInTheDocument();
      expect(
        screen.queryByText('usr_00000000-0000-7011-88df-c2b1e8466b6f')
      ).not.toBeInTheDocument();
    });
  });

  it.each(['workspace.access-recovery-read', 'workspace.access-recover', 'user.disable'] as const)(
    'denies %s and never replays on Retry',
    async (method) => {
      const client = makeClient();
      const { container } = renderScreen(
        client,
        method === 'user.disable' ? 'disable-user' : 'workspace-access-recovery'
      );
      vi.mocked(client.operations[method]).mockRejectedValueOnce(
        await coreFailure(401, 'unauthorized', POISON)
      );
      if (method === 'user.disable') await confirmDisable();
      else if (method === 'workspace.access-recover') {
        await loadRecovery();
        await confirmMembership();
      } else {
        await chooseWorkspace();
        await userEvent.click(screen.getByRole('button', { name: 'Load recovery state' }));
      }
      await screen.findByText('Access denied');
      expect(container.innerHTML).not.toContain(POISON);
      expect(
        screen.queryByText('usr_00000000-0000-7011-88df-c2b1e8466b6f')
      ).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitForTarget(method);
      expect(client.operations[method]).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['workspace.access-recover', 'user.disable'] as const)(
    'leaves an unanswered %s without replaying or retaining confirmation',
    async (method) => {
      const client = makeClient();
      vi.mocked(client.operations[method]).mockRejectedValueOnce(new TypeError(POISON));
      const { container } = renderScreen(
        client,
        method === 'user.disable' ? 'disable-user' : 'workspace-access-recovery'
      );
      if (method === 'user.disable') await confirmDisable();
      else {
        await loadRecovery();
        await confirmMembership();
      }
      await screen.findByText(
        method === 'user.disable' ? unknownOutcome.disable : unknownOutcome.restoreAccess
      );
      expect(container.innerHTML).not.toContain(POISON);
      expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
      await leaveChange(userEvent);
      expect(client.operations[method]).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole('button', {
          name: method === 'user.disable' ? 'Disable user' : 'Add myself as member',
        })
      ).toBeDisabled();
    }
  );
  it('requires a fresh revision after conflict and a new request ID for another explicit recovery', async () => {
    const client = makeClient();
    vi.mocked(client.operations['workspace.access-recover']).mockRejectedValueOnce(
      await coreFailure(409, 'revision_conflict', POISON)
    );
    renderScreen(client);
    await loadRecovery();
    await confirmMembership();
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'Add myself as member' })).toBeDisabled();
    const firstRequest = vi.mocked(client.operations['workspace.access-recover']).mock.calls[0][0];
    expect(firstRequest.requestId).toMatch(/^[0-9a-f-]{36}$/);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    vi.mocked(client.operations['workspace.access-recovery-read']).mockResolvedValueOnce({
      recovery: { ...RECOVERY.recovery, registryRevision: 9 },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Load recovery state' }));
    await screen.findByText('9');
    await confirmMembership();
    await screen.findByText('active');
    const secondRequest = vi.mocked(client.operations['workspace.access-recover']).mock.calls[1][0];
    expect(secondRequest.expectedRegistryRevision).toBe(9);
    expect(secondRequest.requestId).not.toBe(firstRequest.requestId);
  });

  it.each(['workspace-access-recovery', 'disable-user'])(
    'recovers a safe probe error on %s',
    async (id) => {
      const client = makeClient();
      vi.mocked(client.operations['credential.list']).mockRejectedValueOnce(new Error(POISON));
      const { container } = renderScreen(client, id);
      await screen.findByRole('alert');
      expect(container.innerHTML).not.toContain(POISON);
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitForTarget(id);
      expect(client.operations['user.disable']).not.toHaveBeenCalled();
      expect(client.operations['workspace.access-recover']).not.toHaveBeenCalled();
    }
  );

  it.each(['workspace.access-recovery-read', 'workspace.access-recover', 'user.disable'] as const)(
    'blocks all target edits and overlapping actions while %s is pending',
    async (method) => {
      const client = makeClient();
      let finish = () => {};
      vi.mocked(client.operations[method]).mockImplementationOnce(
        () =>
          new Promise<never>((resolve) => {
            finish = () => resolve((method === 'user.disable' ? DISABLED : RECOVERY) as never);
          })
      );
      renderScreen(
        client,
        method === 'user.disable' ? 'disable-user' : 'workspace-access-recovery'
      );
      if (method === 'user.disable') await confirmDisable();
      else if (method === 'workspace.access-recover') {
        await loadRecovery();
        await confirmMembership();
      } else {
        await chooseWorkspace();
        await userEvent.click(screen.getByRole('button', { name: 'Load recovery state' }));
      }
      await screen.findByRole('status');
      for (const input of screen.getAllByRole('textbox')) expect(input).toBeDisabled();
      for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
      await act(async () => finish());
      expect(client.operations[method]).toHaveBeenCalledTimes(1);
    }
  );
});
