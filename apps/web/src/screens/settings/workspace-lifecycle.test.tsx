import { ApiCallError, type WorkspaceRecord } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { AppShell } from '../../app/AppShell';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { expectOpenerExplains } from '../../test/form-check';
import { coreFailure } from '../../test/operation-failure';
import {
  holdDeadline,
  leaveChange,
  lookAgain,
  pressPastDeadline,
  repeatChange,
  repeatLabel,
  unknownOutcome,
} from '../../test/sent-change';
import { chatKeys } from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { settingsKeys } from './data';
import { GeneralSettingsScreen } from './GeneralSettingsScreen';

import {
  deletionState,
  EARLIER_BACKUP_NEW,
  EARLIER_BACKUP_OLD,
  makeClient,
  OTHER_WORKSPACE,
  OTHER_WORKSPACE_ID,
  OWNER_ID,
  RECOVERY_BACKUP_ID,
  REQUEST_ID,
  renderSettings,
  WORKSPACE,
  WORKSPACE_ID,
  workspaceSummary,
} from './workspace-lifecycle-test-support';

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

it('says the knowledge number is not available and keeps the Workspace', async () => {
  const unknown = {
    ...WORKSPACE,
    counts: { threadCount: 2, artifactCount: 0, knowledgeEntryCount: null },
  };
  const client = makeClient({
    'workspace.list': vi.fn().mockResolvedValue({
      items: [{ ...workspaceSummary(), workspace: unknown }],
    }),
    'workspace.read': vi.fn().mockResolvedValue(unknown),
  });
  useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
  renderSettings(client);
  expect(await screen.findByLabelText('Display name')).toHaveValue('Market research');
  expect(screen.getByRole('heading', { name: 'Knowledge & Memory' })).toBeInTheDocument();
  expect(screen.getByText('The number is not available.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Open Knowledge' })).toHaveAttribute(
    'href',
    '/knowledge'
  );
  expect(screen.queryByText('No knowledge entries yet.')).not.toBeInTheDocument();
  expect(screen.queryByText(/0 entr/)).not.toBeInTheDocument();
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
    expect(outcome.queryByRole('button', { name: /recover/i })).toBeNull();
    await waitFor(() => expect(listWorkspaces.mock.calls.length).toBeGreaterThan(1));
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
    const deleteWorkspace = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(409, 'workspace_blocked', 'Workspace deletion is not admitted.', refusal)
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
    const deleteWorkspace = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(
          409,
          'workspace_deletion_blocked',
          'Workspace deletion is blocked by retention policy.',
          { holdRecordIds: ['hold_legal_review'] }
        )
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
        await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.')
      );
    renderSettings(makeClient({ 'workspace.delete': deleteWorkspace }));

    const dialog = await confirmDelete(user);

    expect(await within(dialog).findByText('Workspace access denied.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Permanently delete' })).toBeDisabled();
    expect(deleteWorkspace).toHaveBeenCalledTimes(1);
  });

  it('repeats the reviewed deletion and uses a new id after reviewing a changed revision', async () => {
    const user = userEvent.setup();
    const list = vi.fn().mockResolvedValue({ items: [workspaceSummary()] });
    const remove = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Lost answer'))
      .mockRejectedValueOnce(new ApiCallError(500, 'Unavailable'))
      .mockImplementation(({ requestId }) =>
        Promise.resolve({ deletion: deletionState(requestId) })
      );
    renderSettings(makeClient({ 'workspace.list': list, 'workspace.delete': remove }));
    const { action, dialog } = await prepareDeleteConfirmation(user);
    const scope = within(dialog);
    await user.click(action);
    await scope.findByText(unknownOutcome.deleteWorkspace);
    const first = structuredClone(remove.mock.calls[0]);
    expect(first[0]).toMatchObject({ requestId: expect.any(String), expectedRegistryRevision: 3 });
    await repeatChange(user, scope);
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
    expect(remove.mock.calls[1]).toEqual(first);
    list.mockResolvedValue({ items: [workspaceSummary(WORKSPACE, 4)] });
    await lookAgain(user, scope);
    await scope.findByText('Workspace status: Active.');
    expect(action).toBeDisabled();
    await leaveChange(user, scope);
    expect(remove).toHaveBeenCalledTimes(2);
    await user.click(scope.getByRole('button', { name: 'Cancel' }));
    const reviewed = await prepareDeleteConfirmation(user);
    await user.click(reviewed.action);
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(3));
    const third = remove.mock.calls[2][0];
    expect(third.expectedRegistryRevision).toBe(4);
    expect(third.requestId).toEqual(expect.any(String));
    expect(third.requestId).not.toBe(first[0].requestId);
  });

  // A-web-late-answer-P1
  it.each(['answers', 'stalls', 'fails'])(
    'holds nothing again when the first press of a repeated deletion is saved as well and the next read %s',
    async (read) => {
      const user = userEvent.setup();
      const first = deferred<unknown>();
      const pending = { ...WORKSPACE, deletionPending: true };
      const list = vi.fn().mockResolvedValue({ items: [workspaceSummary()] });
      const remove = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockImplementation(async ({ requestId }) => {
          list.mockResolvedValue({ items: [workspaceSummary(pending)] });
          return { deletion: { ...deletionState(requestId), phase: 'deleted' } };
        });
      renderSettings(
        makeClient({
          'workspace.list': list,
          'workspace.delete': remove,
          'workspace.read': vi.fn(async () => (remove.mock.calls.length > 1 ? pending : WORKSPACE)),
        }),
        { admitted: [workspaceSummary()] }
      );
      const { action, dialog } = await prepareDeleteConfirmation(user);
      const passDeadline = holdDeadline();
      await user.click(action);
      await passDeadline();
      await repeatChange(user, within(dialog));
      const careful = 'Permanent deletion is in progress. This Workspace cannot be reopened.';
      expect(await screen.findByText(careful)).toBeVisible();
      await waitFor(() => expect(screen.queryByText(/^Saved|Waiting for the latest/)).toBeNull());

      const reads = list.mock.calls.length;
      if (read === 'stalls') list.mockReturnValue(new Promise(() => {}));
      if (read === 'fails') list.mockRejectedValue(new TypeError('Lost answer'));
      const { requestId } = remove.mock.calls[0]![0];
      expect(remove.mock.calls[1]![0].requestId).toBe(requestId);
      await act(async () => first.resolve({ deletion: deletionState(requestId) }));
      await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
      if (read === 'fails') await screen.findByText(/Counts may be stale/);
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(screen.getByText(careful)).toBeVisible();
      expect(screen.queryByText(/^Saved|Waiting for the latest/)).toBeNull();
      expect(remove).toHaveBeenCalledTimes(2);
    }
  );

  it('offers refresh for revision conflict instead of another delete attempt', async () => {
    const user = userEvent.setup();
    const listWorkspaces = vi.fn().mockResolvedValue({ items: [workspaceSummary()] });
    const deleteWorkspace = vi.fn().mockRejectedValue(
      await coreFailure(409, 'revision_conflict', 'The Workspace registry revision changed.', {
        resource: 'workspace',
        current: workspaceSummary(),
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
    const listReads = listWorkspaces.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: 'Refresh settings' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Delete Workspace' })).toBeNull()
    );
    await waitFor(() => expect(listWorkspaces.mock.calls.length).toBeGreaterThan(listReads));
    expect(deleteWorkspace).toHaveBeenCalledTimes(1);
  });

  it('does not carry a refusal into another Workspace dialog', async () => {
    const user = userEvent.setup();
    const summaries = [workspaceSummary(), workspaceSummary(OTHER_WORKSPACE)];
    const deleteWorkspace = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.')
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

  it('discloses backup retention, encrypted secrets, and removal rights before confirmation and in the result for a non-administrator owner', async () => {
    const user = userEvent.setup();
    const deleteWorkspace = vi.fn().mockResolvedValue({
      deletion: {
        ...deletionState(REQUEST_ID),
        remainingBackupIds: [RECOVERY_BACKUP_ID, EARLIER_BACKUP_NEW, EARLIER_BACKUP_OLD],
      },
    });
    const client = makeClient({
      'workspace.delete': deleteWorkspace,
      'caller.read': vi.fn().mockResolvedValue({
        userId: OWNER_ID,
        credential: { kind: 'session' },
      }),
      'credential.list': vi.fn().mockResolvedValue({
        items: [],
        canManageServerCredentials: false,
      }),
    });
    client.auth.email.getSession = vi
      .fn()
      .mockResolvedValue({ user: { id: OWNER_ID, name: 'Workspace Owner' } });
    const { container } = renderSettings(client, { admitted: [workspaceSummary()] });

    const { action, dialog } = await prepareDeleteConfirmation(user);
    const preNotice = within(dialog).getByRole('region', { name: 'Backups' });
    expect(
      within(preNotice).getByText(
        'Backups are not deleted. Earlier backups of this Workspace stay on this server and can still contain its saved secrets in encrypted form. After deletion, OpenKit shows which backups remain if it can check them.'
      )
    ).toBeInTheDocument();
    expect(
      await within(preNotice).findByText('Only a server administrator can remove them.')
    ).toBeInTheDocument();
    expect(within(preNotice).queryByRole('link')).toBeNull();
    expect(preNotice.textContent).not.toMatch(/Core|master key|workspace\.backup-remove/);
    expect(await axe(container)).toHaveNoViolations();

    await user.click(action);

    const outcome = within(await screen.findByRole('region', { name: 'Workspace lifecycle' }));
    const backups = within(outcome.getByRole('region', { name: 'Backups' }));
    expect(
      backups.getByText(
        'These backups are still on this server and can contain saved secrets in encrypted form:'
      )
    ).toBeInTheDocument();
    const items = within(
      backups.getByRole('list', { name: 'Earlier backups of this Workspace' })
    ).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([EARLIER_BACKUP_NEW, EARLIER_BACKUP_OLD]);
    expect(backups.getByText('Only a server administrator can remove them.')).toBeInTheDocument();
    expect(backups.getByText(/A last copy was made at the deletion:/).textContent).toBe(
      `A last copy was made at the deletion: ${RECOVERY_BACKUP_ID}. It contains no saved secrets.`
    );
    expect(
      backups.getByText(
        'Backups of the whole server are kept separately and can also contain this Workspace.'
      )
    ).toBeInTheDocument();
    expect(backups.queryByRole('link')).toBeNull();
    expect(outcome.getByRole('region', { name: 'Backups' }).textContent).not.toMatch(
      /Core|master key|workspace\.backup-remove/
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    { label: 'server-session administrator', callerKind: 'session' as const },
    { label: 'local account', callerKind: 'local' as const },
  ])(
    'shows administrator backup-removal text and operator-guide link before confirmation and after deletion ($label)',
    async ({ callerKind }) => {
      const user = userEvent.setup();
      const listCredentials = vi.fn().mockResolvedValue({
        items: [],
        canManageServerCredentials: true,
      });
      const deleteWorkspace = vi.fn().mockResolvedValue({
        deletion: {
          ...deletionState(REQUEST_ID),
          phase: 'deleted' as const,
          remainingBackupIds: [RECOVERY_BACKUP_ID, EARLIER_BACKUP_NEW],
        },
      });
      const client = makeClient({
        'workspace.delete': deleteWorkspace,
        'caller.read': vi.fn().mockResolvedValue({
          userId: OWNER_ID,
          credential: { kind: callerKind },
        }),
        'credential.list': listCredentials,
      });
      client.auth.email.getSession = vi
        .fn()
        .mockResolvedValue({ user: { id: OWNER_ID, name: 'Server Admin' } });
      renderSettings(client, { admitted: [workspaceSummary()] });

      const { action, dialog } = await prepareDeleteConfirmation(user);
      const preNotice = within(dialog).getByRole('region', { name: 'Backups' });
      expect(
        await within(preNotice).findByText(/You can remove them afterwards\./)
      ).toBeInTheDocument();
      expect(within(preNotice).getByRole('link', { name: 'Operator guide' })).toHaveAttribute(
        'href',
        'https://github.com/lingkaix/openkit/blob/main/skills/openkit-ops/references/nanocore-operations.en.md#backup-and-restore'
      );
      if (callerKind === 'local') {
        expect(listCredentials).not.toHaveBeenCalled();
      }

      await user.click(action);

      const backups = within(await screen.findByRole('region', { name: 'Backups' }));
      expect(backups.getByText(EARLIER_BACKUP_NEW)).toBeInTheDocument();
      expect(backups.getByText(/You can remove them afterwards\./)).toBeInTheDocument();
      expect(backups.getByRole('link', { name: 'Operator guide' })).toHaveAttribute(
        'href',
        'https://github.com/lingkaix/openkit/blob/main/skills/openkit-ops/references/nanocore-operations.en.md#backup-and-restore'
      );
      expect(backups.getByText(/A last copy was made at the deletion:/).textContent).toBe(
        `A last copy was made at the deletion: ${RECOVERY_BACKUP_ID}. It contains no saved secrets. Do not remove it yet; the deletion is not finished.`
      );
      expect(
        backups.getByText(
          'Backups of the whole server are kept separately and can also contain this Workspace.'
        )
      ).toBeInTheDocument();
    }
  );

  it.each([
    {
      label: 'absent remainingBackupIds (listing failed)',
      deletion: {
        ...deletionState(REQUEST_ID),
        remainingBackupIds: undefined,
      },
    },
    {
      label: 'empty remainingBackupIds (none remaining)',
      deletion: {
        ...deletionState(REQUEST_ID),
        remainingBackupIds: [],
      },
    },
    {
      label: 'final deletion copy only',
      deletion: {
        ...deletionState(REQUEST_ID),
        remainingBackupIds: [RECOVERY_BACKUP_ID],
      },
    },
    {
      label: 'deletion still in progress',
      deletion: {
        workspaceId: WORKSPACE_ID,
        requestId: REQUEST_ID,
        recoveryBackupId: null,
        closureId: null,
        retainedStaging: true,
        status: 'deleting' as const,
        phase: 'exported' as const,
      },
    },
  ])(
    'fails closed on unknown administrator authority and reports $label truthfully',
    async ({ deletion }) => {
      const user = userEvent.setup();
      useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
      const client = makeClient({
        'workspace.delete': vi.fn().mockResolvedValue({ deletion }),
        'caller.read': vi.fn().mockResolvedValue({
          userId: OWNER_ID,
          credential: { kind: 'session' },
        }),
        'credential.list': vi.fn().mockRejectedValue(new ApiCallError(503, 'Unavailable')),
      });
      client.auth.email.getSession = vi
        .fn()
        .mockResolvedValue({ user: { id: OWNER_ID, name: 'Workspace Owner' } });
      const { container } = renderSettings(client, { admitted: [workspaceSummary()] });
      const { action, dialog } = await prepareDeleteConfirmation(user);
      const preNotice = within(dialog).getByRole('region', { name: 'Backups' });
      expect(
        within(preNotice).getByText('Only a server administrator can remove them.')
      ).toBeInTheDocument();
      expect(within(preNotice).queryByRole('link')).toBeNull();
      await user.click(action);

      const backups = within(await screen.findByRole('region', { name: 'Backups' }));
      expect(backups.queryByRole('link')).toBeNull();
      expect(
        backups.getByText(
          'Backups of the whole server are kept separately and can also contain this Workspace.'
        )
      ).toBeInTheDocument();
      if (deletion.status === 'deleting') {
        expect(
          backups.getByText('The deletion is not finished. No backup list is available yet.')
        ).toBeInTheDocument();
      } else if (deletion.remainingBackupIds === undefined) {
        expect(
          backups.getByText('OpenKit could not check which backups are left. Some may still exist.')
        ).toBeInTheDocument();
        expect(backups.getByText(/A last copy was made at the deletion:/).textContent).toContain(
          RECOVERY_BACKUP_ID
        );
        expect(
          backups.getByText('Only a server administrator can remove them.')
        ).toBeInTheDocument();
      } else if (deletion.remainingBackupIds.length === 0) {
        expect(
          backups.getByText('No earlier backups of this Workspace are left on this server.')
        ).toBeInTheDocument();
        expect(container.textContent).not.toContain(RECOVERY_BACKUP_ID);
      } else {
        expect(
          backups.getByText('No earlier backups of this Workspace are left on this server.')
        ).toBeInTheDocument();
        expect(backups.getByText(/A last copy was made at the deletion:/).textContent).toContain(
          RECOVERY_BACKUP_ID
        );
        expect(
          backups.getByText('Only a server administrator can remove them.')
        ).toBeInTheDocument();
      }
      expect(await axe(container)).toHaveNoViolations();
    }
  );

  it('reviews Core cascade numbers, handles changed-digest conflicts, and replays the same request id after an unknown archive outcome', async () => {
    const user = userEvent.setup();
    const firstDigest = `sha256:${'1'.repeat(64)}`;
    const secondDigest = `sha256:${'2'.repeat(64)}`;
    let previewReads = 0;
    let currentWorkspace: WorkspaceRecord = WORKSPACE;
    const previewCascade = vi.fn().mockImplementation(() => {
      previewReads += 1;
      const digest = previewReads === 1 ? firstDigest : secondDigest;
      return Promise.resolve({
        workspaceId: WORKSPACE_ID,
        action: 'workspace.archive' as const,
        confirmationRequired: true,
        confirmationDigest: digest,
        affected: {
          goals: [
            {
              goalId: 'goal_1',
              threadId: 'th_00000000-0000-7000-8000-000000000011',
              intent: 'Ship Q4 launch plan',
              running: true,
            },
          ],
          cards: [],
          tasks: [
            {
              taskId: 'task_1',
              threadId: 'th_00000000-0000-7000-8000-000000000012',
              cardId: 'card_1',
              name: 'Compile customer notes',
              running: true,
            },
          ],
          threads: [],
          turns: [
            {
              turnId: 'tu_00000000-0000-7000-8000-000000000013',
              threadId: 'th_00000000-0000-7000-8000-000000000012',
              status: 'running',
              agentId: 'agent_scout',
              running: true,
            },
          ],
          workers: [
            {
              workerId: 'wrk_1',
              threadId: 'th_00000000-0000-7000-8000-000000000011',
              turnId: null,
              role: 'coordinator' as const,
              running: true,
            },
          ],
          pendingRequests: [
            {
              requestId: 'req_1',
              threadId: 'th_00000000-0000-7000-8000-000000000012',
              kind: 'approval',
              label: 'Approve external post',
            },
          ],
          totalAffectedCount: 5,
          runningCount: 2,
          hasRunningDescendants: true,
          enabledAutomationCount: 3,
        },
      });
    });
    const changed = await coreFailure(
      409,
      'cascade_confirmation_required',
      'Affected work changed since preview.'
    );
    const archiveCalls: { input: unknown; options: { requestId?: string } | undefined }[] = [];
    const archiveWorkspace = vi
      .fn()
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        archiveCalls.push({ input, options });
        return Promise.reject(changed);
      })
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        archiveCalls.push({ input, options });
        return Promise.reject(new ApiCallError(503, 'Connection lost'));
      })
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        archiveCalls.push({ input, options });
        currentWorkspace = { ...WORKSPACE, status: 'archived' };
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'archived' as const });
      });

    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const { container } = renderSettings(
      makeClient({
        'work.cascade-preview': previewCascade,
        'workspace.archive': archiveWorkspace,
        'workspace.list': vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve({ items: [workspaceSummary(currentWorkspace)] })
          ),
        'workspace.read': vi.fn().mockImplementation(() => Promise.resolve(currentWorkspace)),
      })
    );

    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Archive Workspace' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive Workspace' });
    const summary = await within(dialog).findByRole('region', { name: 'What archiving changes' });
    expect(
      within(summary).getByText(
        '1 running Goal, 1 running Task, and 2 running work items will stop, and open Sandboxes will close.'
      )
    ).toBeInTheDocument();
    expect(within(summary).getByText('1 waiting request will end.')).toBeInTheDocument();
    expect(
      within(summary).getByText(
        '3 enabled Automations will stop. The number of connected Channels is not known; connected Channels will also stop.'
      )
    ).toBeInTheDocument();
    expect(summary.textContent).not.toMatch(/0 connected Channel/i);
    expect(
      within(summary).getByText(
        /archived, read only.*earlier Threads, Knowledge pages, and Artifacts/i
      )
    ).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();

    const confirmButton = within(dialog).getByRole('button', { name: 'Archive Workspace' });
    await user.click(confirmButton);
    expect(
      await within(dialog).findByText(
        'Affected work in this Workspace changed. Review the updated summary before confirming.'
      )
    ).toBeInTheDocument();
    await waitFor(() => expect(previewCascade).toHaveBeenCalledTimes(2));
    expect(archiveCalls[0]?.input).toEqual({
      workspaceId: WORKSPACE_ID,
      confirmCascadeDigest: firstDigest,
    });

    await user.click(within(dialog).getByRole('button', { name: 'Archive Workspace' }));
    expect(await within(dialog).findByText(unknownOutcome.archiveWorkspace)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Archive Workspace' })).toBeDisabled();

    const firstAttempt = structuredClone(archiveCalls[1]);
    await lookAgain(user, within(dialog));
    await within(dialog).findByText('Workspace status: Active.');
    expect(archiveCalls).toHaveLength(2);
    expect(within(dialog).getByText(unknownOutcome.archiveWorkspace)).toBeVisible();
    await repeatChange(user, within(dialog));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Archive Workspace' })).toBeNull()
    );
    expect(archiveCalls).toHaveLength(3);
    expect(archiveCalls[2]).toEqual(firstAttempt);
    expect(archiveCalls[1]?.input).toEqual({
      workspaceId: WORKSPACE_ID,
      confirmCascadeDigest: secondDigest,
    });
    expect(archiveCalls[2]?.input).toEqual({
      workspaceId: WORKSPACE_ID,
      confirmCascadeDigest: secondDigest,
    });
    expect(archiveCalls[1]?.options?.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(archiveCalls[2]?.options?.requestId).toBe(archiveCalls[1]?.options?.requestId);
    expect(archiveCalls[1]?.options?.requestId).not.toBe(archiveCalls[0]?.options?.requestId);
    expect(await within(lifecycleRegion()).findByText('Archived, read only')).toBeInTheDocument();
    expect(
      within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' })
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Display name')).toBeDisabled();
  });

  it('offers Reopen while archiving is draining and discloses non-restarting work and enabled Automations before reopening', async () => {
    const user = userEvent.setup();
    let currentWorkspace: WorkspaceRecord = WORKSPACE;
    const listAutomations = vi.fn();
    const previewCascade = vi.fn().mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      action: 'workspace.archive' as const,
      confirmationRequired: false,
      confirmationDigest: `sha256:${'3'.repeat(64)}`,
      affected: {
        goals: [],
        cards: [],
        tasks: [],
        threads: [],
        turns: [],
        workers: [],
        pendingRequests: [],
        totalAffectedCount: 0,
        runningCount: 0,
        hasRunningDescendants: false,
        enabledAutomationCount: 2,
      },
    });
    const archiveWorkspace = vi
      .fn()
      .mockResolvedValue({ workspaceId: WORKSPACE_ID, state: 'archiving' as const });
    const unarchiveCalls: { input: unknown; options: { requestId?: string } | undefined }[] = [];
    const unarchiveWorkspace = vi
      .fn()
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        unarchiveCalls.push({ input, options });
        return Promise.reject(new ApiCallError(502, 'Gateway timeout'));
      })
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        unarchiveCalls.push({ input, options });
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'active' as const });
      })
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        unarchiveCalls.push({ input, options });
        return Promise.reject(new ApiCallError(502, 'Gateway timeout'));
      })
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        unarchiveCalls.push({ input, options });
        currentWorkspace = { ...WORKSPACE, status: 'active' };
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'active' as const });
      });

    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const { queryClient } = renderSettings(
      makeClient({
        'automation.list': listAutomations,
        'work.cascade-preview': previewCascade,
        'workspace.archive': archiveWorkspace,
        'workspace.unarchive': unarchiveWorkspace,
        'workspace.list': vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve({ items: [workspaceSummary(currentWorkspace)] })
          ),
        'workspace.read': vi.fn().mockImplementation(() => Promise.resolve(currentWorkspace)),
      })
    );

    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Archive Workspace' }));
    const archiveDialog = await screen.findByRole('dialog', { name: 'Archive Workspace' });
    await waitFor(() =>
      expect(within(archiveDialog).getByRole('button', { name: 'Archive Workspace' })).toBeEnabled()
    );
    await user.click(within(archiveDialog).getByRole('button', { name: 'Archive Workspace' }));

    expect(await within(lifecycleRegion()).findByText('Archiving Workspace')).toBeInTheDocument();
    expect(
      within(lifecycleRegion()).getByText(/Work in this Workspace is stopping/i)
    ).toBeVisible();
    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' }));
    const drainingDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    await user.click(within(drainingDialog).getByRole('button', { name: 'Reopen Workspace' }));
    expect(
      await within(drainingDialog).findByText(unknownOutcome.reopenWorkspace)
    ).toBeInTheDocument();
    expect(within(drainingDialog).getByRole('button', { name: 'Reopen Workspace' })).toBeDisabled();
    expect(unarchiveCalls).toHaveLength(1);
    const drainingRequestId = unarchiveCalls[0]?.options?.requestId;
    expect(drainingRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(unarchiveCalls[0]?.input).toEqual({ workspaceId: WORKSPACE_ID });

    await user.click(within(drainingDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Reopen Workspace' })).toBeNull()
    );
    expect(within(lifecycleRegion()).getByText('Archiving Workspace')).toBeInTheDocument();

    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' }));
    const reopenedDrainingDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    expect(
      within(reopenedDrainingDialog).getByRole('button', { name: 'Reopen Workspace' })
    ).toBeDisabled();
    expect(unarchiveCalls).toHaveLength(1);

    const draining = structuredClone(unarchiveCalls[0]);
    await repeatChange(user, within(reopenedDrainingDialog));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Reopen Workspace' })).toBeNull()
    );
    expect(unarchiveCalls).toHaveLength(2);
    expect(unarchiveCalls[1]).toEqual(draining);
    expect(unarchiveCalls[1]?.input).toEqual({ workspaceId: WORKSPACE_ID });
    expect(unarchiveCalls[1]?.options?.requestId).toBe(drainingRequestId);
    expect(
      await within(lifecycleRegion()).findByRole('button', { name: 'Archive Workspace' })
    ).toBeInTheDocument();

    currentWorkspace = { ...WORKSPACE, status: 'archived' };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: settingsKeys.workspace(WORKSPACE_ID) });
      await queryClient.invalidateQueries({ queryKey: chatKeys.workspaces });
    });
    expect(await within(lifecycleRegion()).findByText('Archived, read only')).toBeInTheDocument();

    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' }));
    const reopenDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    expect(
      await within(reopenDialog).findByText(
        /2 Automations are enabled and will run again at their next scheduled time\. Runs missed while archived do not all run at once\./
      )
    ).toBeInTheDocument();
    expect(
      within(reopenDialog).getByText(
        /Work that stopped and requests that ended when this Workspace was archived do not restart on their own\./
      )
    ).toBeInTheDocument();
    expect(within(reopenDialog).getByRole('link', { name: 'Open Automations' })).toHaveAttribute(
      'href',
      '/automations'
    );
    expect(listAutomations).not.toHaveBeenCalled();

    await user.click(within(reopenDialog).getByRole('button', { name: 'Reopen Workspace' }));
    expect(
      await within(reopenDialog).findByText(unknownOutcome.reopenWorkspace)
    ).toBeInTheDocument();
    expect(within(reopenDialog).getByRole('button', { name: 'Reopen Workspace' })).toBeDisabled();

    const archived = structuredClone(unarchiveCalls[2]);
    await repeatChange(user, within(reopenDialog));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Reopen Workspace' })).toBeNull()
    );
    expect(unarchiveCalls).toHaveLength(4);
    expect(unarchiveCalls[3]).toEqual(archived);
    expect(unarchiveCalls[2]?.input).toEqual({ workspaceId: WORKSPACE_ID });
    expect(unarchiveCalls[2]?.options?.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(unarchiveCalls[2]?.options?.requestId).not.toBe(drainingRequestId);
    expect(unarchiveCalls[3]?.options?.requestId).toBe(unarchiveCalls[2]?.options?.requestId);
    expect(
      await within(lifecycleRegion()).findByRole('button', { name: 'Archive Workspace' })
    ).toBeInTheDocument();
  });

  it('shares one unresolved Reopen request across the shell banner and General settings after an unknown outcome', async () => {
    const user = userEvent.setup();
    let currentWorkspace: WorkspaceRecord = { ...WORKSPACE, status: 'archived' };
    const unarchiveCalls: { input: unknown; options: { requestId?: string } | undefined }[] = [];
    const unarchiveWorkspace = vi
      .fn()
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        unarchiveCalls.push({ input, options });
        return Promise.reject(new ApiCallError(502, 'Gateway timeout'));
      })
      .mockImplementationOnce((input: unknown, options?: { requestId?: string }) => {
        unarchiveCalls.push({ input, options });
        currentWorkspace = { ...WORKSPACE, status: 'active' };
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'active' as const });
      });

    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const client = makeClient({
      'attention.list': vi.fn().mockResolvedValue({ items: [] }),
      'caller.read': vi.fn().mockResolvedValue({
        kind: 'local',
        userId: OWNER_ID,
        name: 'Owner',
      }),
      'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),
      'credential.list': vi.fn().mockResolvedValue({
        items: [],
        canManageServerCredentials: false,
      }),
      'thread.list': vi.fn().mockResolvedValue({ items: [] }),
      'work.cascade-preview': vi.fn().mockResolvedValue({
        workspaceId: WORKSPACE_ID,
        action: 'workspace.archive' as const,
        confirmationRequired: false,
        confirmationDigest: `sha256:${'7'.repeat(64)}`,
        affected: {
          goals: [],
          cards: [],
          tasks: [],
          threads: [],
          turns: [],
          workers: [],
          pendingRequests: [],
          totalAffectedCount: 0,
          runningCount: 0,
          hasRunningDescendants: false,
          enabledAutomationCount: 1,
        },
      }),
      'workspace.dashboard': vi.fn().mockResolvedValue({ recentCompletions: [] }),
      'workspace.list': vi
        .fn()
        .mockImplementation(() => Promise.resolve({ items: [workspaceSummary(currentWorkspace)] })),
      'workspace.read': vi.fn().mockImplementation(() => Promise.resolve(currentWorkspace)),
      'workspace.unarchive': unarchiveWorkspace,
    });

    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={['/settings/general']}>
            <Routes>
              <Route element={<AppShell />}>
                <Route path="/settings/general" element={<GeneralSettingsScreen />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );

    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    const banner = await screen.findByRole('region', { name: 'Archived Workspace' });
    await user.click(within(banner).getByRole('button', { name: 'Reopen' }));
    const bannerDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    await user.click(within(bannerDialog).getByRole('button', { name: 'Reopen Workspace' }));

    expect(
      await within(bannerDialog).findByText(unknownOutcome.reopenWorkspace)
    ).toBeInTheDocument();
    expect(unarchiveCalls).toHaveLength(1);
    expect(within(bannerDialog).getByRole('button', { name: 'Reopen Workspace' })).toBeDisabled();
    const sent = structuredClone(unarchiveCalls[0]);
    const firstRequestId = unarchiveCalls[0]?.options?.requestId;
    expect(firstRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(unarchiveCalls[0]?.input).toEqual({ workspaceId: WORKSPACE_ID });

    await user.click(within(bannerDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Reopen Workspace' })).toBeNull()
    );

    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' }));
    const settingsDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    expect(within(settingsDialog).getByText(unknownOutcome.reopenWorkspace)).toBeInTheDocument();
    expect(within(settingsDialog).getByRole('button', { name: 'Reopen Workspace' })).toBeDisabled();
    expect(unarchiveCalls).toHaveLength(1);

    currentWorkspace = { ...WORKSPACE, status: 'active' };
    await lookAgain(user, within(settingsDialog));
    await screen.findByText('Market research is active now. You can leave it.');
    expect(screen.getByText(unknownOutcome.reopenWorkspace)).toBeVisible();
    expect(unarchiveCalls).toHaveLength(1);
    await repeatChange(user);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Reopen Workspace' })).toBeNull()
    );
    expect(unarchiveCalls).toHaveLength(2);
    expect(unarchiveCalls[1]).toEqual(sent);
    expect(unarchiveCalls[1]?.input).toEqual({ workspaceId: WORKSPACE_ID });
    expect(unarchiveCalls[1]?.options?.requestId).toBe(firstRequestId);
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Archived Workspace' })).toBeNull()
    );
    expect(
      await within(lifecycleRegion()).findByRole('button', { name: 'Archive Workspace' })
    ).toBeInTheDocument();
  });

  // A-web-late-answer-P2
  it.each([
    { path: '/knowledge', left: false },
    { path: '/knowledge', left: true },
    { path: '/settings/general', left: false },
    { path: '/settings/general', left: true },
  ])(
    'explains a Reopen from the archived banner on $path after its dialog was closed and the banner is gone (left: $left)',
    async ({ path, left }) => {
      const user = userEvent.setup();
      let workspace: WorkspaceRecord = { ...WORKSPACE, status: 'archived' };
      const late = deferred<{ workspaceId: string; state: 'active' }>();
      const reopen = vi.fn().mockReturnValue(late.promise);
      useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
      const client = makeClient({
        'attention.list': vi.fn().mockResolvedValue({ items: [] }),
        'caller.read': vi
          .fn()
          .mockResolvedValue({ kind: 'local', userId: OWNER_ID, name: 'Owner' }),
        'conversation.navigation': vi.fn().mockResolvedValue({ items: [] }),
        'workspace.list': vi.fn(async () => ({ items: [workspaceSummary(workspace)] })),
        'workspace.read': vi.fn(async () => workspace),
        'workspace.unarchive': reopen,
      });
      render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <CoreClientProvider client={client}>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route element={<AppShell />}>
                  <Route path="/settings/general" element={<GeneralSettingsScreen />} />
                  <Route path="*" element={<p>Workspace page</p>} />
                </Route>
              </Routes>
            </MemoryRouter>
          </CoreClientProvider>
        </QueryClientProvider>
      );
      const banner = await screen.findByRole('region', { name: 'Archived Workspace' });
      await user.click(await within(banner).findByRole('button', { name: 'Reopen' }));
      const dialog = within(await screen.findByRole('dialog', { name: 'Reopen Workspace' }));
      await pressPastDeadline(dialog.getByRole('button', { name: 'Reopen Workspace' }));
      expect(await dialog.findByText(unknownOutcome.reopenWorkspace)).toBeVisible();
      await user.click(dialog.getByRole('button', { name: 'Cancel' }));

      await expectOpenerExplains(user, {
        notice: unknownOutcome.reopenWorkspace,
        left,
        save() {
          workspace = { ...WORKSPACE, status: 'active' };
          late.resolve({ workspaceId: WORKSPACE_ID, state: 'active' });
        },
      });
      await waitFor(() =>
        expect(screen.queryByRole('region', { name: 'Archived Workspace' })).toBeNull()
      );
      expect(screen.getAllByText(/^(The earlier change was saved|Saved)\./)).toHaveLength(1);
      expect(reopen).toHaveBeenCalledOnce();
    }
  );

  it('withholds Archive and Reopen actions from non-owner members while allowing deployment administrators', async () => {
    const activeMemberSummary = {
      ...workspaceSummary(WORKSPACE),
      isOwner: false,
      accessCause: 'membership' as const,
    };
    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const activeMemberView = renderSettings(
      makeClient({
        'workspace.list': vi.fn().mockResolvedValue({ items: [activeMemberSummary] }),
        'workspace.read': vi.fn().mockResolvedValue(WORKSPACE),
      })
    );
    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    expect(within(lifecycleRegion()).getByText('Owner or administrator only')).toBeInTheDocument();
    expect(
      within(lifecycleRegion()).queryByRole('button', { name: 'Archive Workspace' })
    ).toBeNull();
    activeMemberView.queryClient.clear();

    document.body.innerHTML = '';
    const activeAdminSummary = {
      ...workspaceSummary(WORKSPACE),
      isOwner: false,
      membershipStatus: null,
      accessCause: 'administrator' as const,
    };
    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const activeAdminView = renderSettings(
      makeClient({
        'workspace.list': vi.fn().mockResolvedValue({ items: [activeAdminSummary] }),
        'workspace.read': vi.fn().mockResolvedValue(WORKSPACE),
      })
    );
    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    expect(
      await within(lifecycleRegion()).findByRole('button', { name: 'Archive Workspace' })
    ).toBeInTheDocument();
    activeAdminView.queryClient.clear();

    document.body.innerHTML = '';
    const archivedRecord: WorkspaceRecord = { ...WORKSPACE, status: 'archived' };
    const memberSummary = {
      ...workspaceSummary(archivedRecord),
      isOwner: false,
      accessCause: 'membership' as const,
    };
    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const memberView = renderSettings(
      makeClient({
        'workspace.list': vi.fn().mockResolvedValue({ items: [memberSummary] }),
        'workspace.read': vi.fn().mockResolvedValue(archivedRecord),
      })
    );

    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    expect(within(lifecycleRegion()).getAllByText('Archived, read only').length).toBeGreaterThan(0);
    expect(
      within(lifecycleRegion()).queryByRole('button', { name: 'Reopen Workspace' })
    ).toBeNull();
    expect(
      within(lifecycleRegion()).queryByRole('button', { name: 'Archive Workspace' })
    ).toBeNull();
    memberView.queryClient.clear();

    document.body.innerHTML = '';
    const adminSummary = {
      ...workspaceSummary(archivedRecord),
      isOwner: false,
      membershipStatus: null,
      accessCause: 'administrator' as const,
    };
    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    renderSettings(
      makeClient({
        'workspace.list': vi.fn().mockResolvedValue({ items: [adminSummary] }),
        'workspace.read': vi.fn().mockResolvedValue(archivedRecord),
      })
    );

    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    expect(
      await within(lifecycleRegion()).findByRole('button', { name: 'Reopen Workspace' })
    ).toBeInTheDocument();
  });

  it('omits zero-count archive lines, reports connected Channel count when present, states in one sentence when nothing is running, and disables repository fields while archived', async () => {
    const user = userEvent.setup();
    const repositoryReadSet = {
      expectedRevision: `sha256:${'3'.repeat(64)}`,
      targetGeneration: `sha256:${'f'.repeat(64)}`,
      dependencies: [],
    };
    const repositorySupply = {
      state: 'empty' as const,
      revision: repositoryReadSet.expectedRevision,
      readSet: repositoryReadSet,
    };
    let currentWorkspace: WorkspaceRecord = WORKSPACE;
    const previewCascade = vi
      .fn()
      .mockResolvedValueOnce({
        workspaceId: WORKSPACE_ID,
        action: 'workspace.archive' as const,
        confirmationRequired: false,
        confirmationDigest: `sha256:${'4'.repeat(64)}`,
        affected: {
          goals: [],
          cards: [],
          tasks: [],
          threads: [],
          turns: [],
          workers: [],
          pendingRequests: [],
          totalAffectedCount: 0,
          runningCount: 0,
          hasRunningDescendants: false,
          enabledAutomationCount: 0,
          connectedChannelCount: 0,
        },
      })
      .mockResolvedValueOnce({
        workspaceId: WORKSPACE_ID,
        action: 'workspace.archive' as const,
        confirmationRequired: false,
        confirmationDigest: `sha256:${'5'.repeat(64)}`,
        affected: {
          goals: [],
          cards: [],
          tasks: [],
          threads: [],
          turns: [],
          workers: [],
          pendingRequests: [],
          totalAffectedCount: 0,
          runningCount: 0,
          hasRunningDescendants: false,
          enabledAutomationCount: 2,
          connectedChannelCount: 1,
        },
      })
      .mockResolvedValue({
        workspaceId: WORKSPACE_ID,
        action: 'workspace.archive' as const,
        confirmationRequired: false,
        confirmationDigest: `sha256:${'6'.repeat(64)}`,
        affected: {
          goals: [],
          cards: [],
          tasks: [],
          threads: [],
          turns: [],
          workers: [],
          pendingRequests: [],
          totalAffectedCount: 0,
          runningCount: 0,
          hasRunningDescendants: false,
          enabledAutomationCount: 0,
          connectedChannelCount: 0,
        },
      });
    const archiveWorkspace = vi.fn().mockImplementation(() => {
      currentWorkspace = { ...WORKSPACE, status: 'archived' };
      return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'archived' as const });
    });

    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    renderSettings(
      makeClient({
        'work.cascade-preview': previewCascade,
        'workspace.archive': archiveWorkspace,
        'workspace.list': vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve({ items: [workspaceSummary(currentWorkspace)] })
          ),
        'workspace.read': vi
          .fn()
          .mockImplementation(() => Promise.resolve({ ...currentWorkspace, repositorySupply })),
      })
    );

    expect(await screen.findByLabelText('Display name')).toHaveValue(WORKSPACE.name);
    expect(screen.getByLabelText('Repository URL')).toBeEnabled();
    expect(screen.getByLabelText('Branch')).toBeEnabled();
    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Archive Workspace' }));
    const idleDialog = await screen.findByRole('dialog', { name: 'Archive Workspace' });
    const idleSummary = await within(idleDialog).findByRole('region', {
      name: 'What archiving changes',
    });
    expect(
      within(idleSummary).getByText('Nothing is running in this Workspace right now.')
    ).toBeInTheDocument();
    expect(idleSummary.textContent).not.toMatch(/0 running|0 waiting|0 enabled|0 connected/i);
    await user.click(within(idleDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Archive Workspace' })).toBeNull()
    );

    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Archive Workspace' }));
    const countsDialog = await screen.findByRole('dialog', { name: 'Archive Workspace' });
    const countsSummary = await within(countsDialog).findByRole('region', {
      name: 'What archiving changes',
    });
    expect(
      within(countsSummary).getByText('No work or waiting requests are running right now.')
    ).toBeInTheDocument();
    expect(
      within(countsSummary).getByText(
        '2 enabled Automations will stop, and 1 connected Channel will stop.'
      )
    ).toBeInTheDocument();
    expect(countsSummary.textContent).not.toMatch(/0 running|0 waiting/i);

    await user.click(within(countsDialog).getByRole('button', { name: 'Archive Workspace' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Archive Workspace' })).toBeNull()
    );
    await waitFor(() => expect(screen.getByLabelText('Display name')).toBeDisabled());
    expect(screen.getByLabelText('Repository URL')).toBeDisabled();
    expect(screen.getByLabelText('Branch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach repository' })).toBeDisabled();
    await user.click(
      await within(lifecycleRegion()).findByRole('button', { name: 'Reopen Workspace' })
    );
    const reopenDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    expect(
      await within(reopenDialog).findByText(
        /No Automations are enabled right now\. Runs missed while archived do not all run at once\./
      )
    ).toBeInTheDocument();
    expect(reopenDialog.textContent).not.toMatch(/0 Automations/i);
  });

  it('applies one read-only judgment across Display name and Repository under opposite fresh and stale reads and stops failed rename retry after archiving', async () => {
    const user = userEvent.setup();
    const repositoryReadSet = {
      expectedRevision: `sha256:${'7'.repeat(64)}`,
      targetGeneration: `sha256:${'e'.repeat(64)}`,
      dependencies: [],
    };
    const repositorySupply = {
      state: 'empty' as const,
      revision: repositoryReadSet.expectedRevision,
      readSet: repositoryReadSet,
    };
    const idlePreview = {
      workspaceId: WORKSPACE_ID,
      action: 'workspace.archive' as const,
      confirmationRequired: false,
      confirmationDigest: `sha256:${'8'.repeat(64)}`,
      affected: {
        goals: [],
        cards: [],
        tasks: [],
        threads: [],
        turns: [],
        workers: [],
        pendingRequests: [],
        totalAffectedCount: 0,
        runningCount: 0,
        hasRunningDescendants: false,
        enabledAutomationCount: 0,
        connectedChannelCount: 0,
      },
    };
    let listedWorkspace: WorkspaceRecord = {
      ...WORKSPACE,
      status: 'active',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    let directWorkspace: WorkspaceRecord = {
      ...WORKSPACE,
      status: 'archived',
      updatedAt: '2026-12-02T00:00:00.000Z',
    };
    const supplyRepository = vi.fn();
    const updateWorkspace = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'Temporary rename failure.'))
      .mockImplementation((input: { name: string }) => {
        const updated: WorkspaceRecord = {
          ...WORKSPACE,
          name: input.name,
          status: 'active',
          updatedAt: '2026-12-06T00:00:00.000Z',
        };
        listedWorkspace = updated;
        directWorkspace = updated;
        return Promise.resolve(updated);
      });
    let releasePostArchiveReads: (() => void) | null = null;
    let postArchiveGate: Promise<void> | null = null;
    const archiveWorkspace = vi
      .fn()
      .mockImplementationOnce(() => {
        const archived: WorkspaceRecord = {
          ...WORKSPACE,
          status: 'archived',
          updatedAt: '2026-12-05T00:00:00.000Z',
        };
        listedWorkspace = archived;
        directWorkspace = archived;
        postArchiveGate = new Promise<void>((resolve) => {
          releasePostArchiveReads = resolve;
        });
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'archived' as const });
      })
      .mockImplementationOnce(() => {
        listedWorkspace = {
          ...WORKSPACE,
          name: 'Renamed Trail',
          status: 'active',
          updatedAt: '2026-12-09T00:00:00.000Z',
        };
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'archiving' as const });
      });
    const unarchiveWorkspace = vi
      .fn()
      .mockImplementationOnce(() => {
        directWorkspace = {
          ...WORKSPACE,
          status: 'active',
          updatedAt: '2026-12-05T00:10:00.000Z',
        };
        listedWorkspace = {
          ...WORKSPACE,
          status: 'archived',
          updatedAt: '2026-12-05T00:00:00.000Z',
        };
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'active' as const });
      })
      .mockImplementationOnce(() => {
        directWorkspace = {
          ...WORKSPACE,
          name: 'Renamed Trail',
          status: 'active',
          updatedAt: '2026-12-10T00:00:00.000Z',
        };
        listedWorkspace = directWorkspace;
        return Promise.resolve({ workspaceId: WORKSPACE_ID, state: 'active' as const });
      });

    useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE_ID);
    const { queryClient } = renderSettings(
      makeClient({
        'work.cascade-preview': vi.fn().mockResolvedValue(idlePreview),
        'workspace.archive': archiveWorkspace,
        'workspace.unarchive': unarchiveWorkspace,
        'workspace.update': updateWorkspace,
        'workspace.repository-supply': supplyRepository,
        'workspace.list': vi.fn().mockImplementation(async () => {
          if (postArchiveGate) await postArchiveGate;
          return { items: [workspaceSummary(listedWorkspace)] };
        }),
        'workspace.read': vi.fn().mockImplementation(async () => {
          if (postArchiveGate) await postArchiveGate;
          return { ...directWorkspace, repositorySupply };
        }),
      })
    );

    // 1. Newer direct workspace.read is archived while workspace.list is stale active -> both write entries disabled, Reopen available.
    expect(await screen.findByLabelText('Display name')).toBeDisabled();
    expect(screen.getByLabelText('Repository URL')).toBeDisabled();
    expect(screen.getByLabelText('Branch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach repository' })).toBeDisabled();
    expect(
      within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' })
    ).toBeEnabled();

    // 2. Opposite fresh/stale direction: newer workspace.list is archived while direct workspace.read is stale active -> both disabled, Reopen available.
    directWorkspace = {
      ...WORKSPACE,
      status: 'active',
      updatedAt: '2026-12-02T00:00:00.000Z',
    };
    listedWorkspace = {
      ...WORKSPACE,
      status: 'archived',
      updatedAt: '2026-12-03T00:00:00.000Z',
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: settingsKeys.workspace(WORKSPACE_ID) });
      await queryClient.invalidateQueries({ queryKey: chatKeys.workspaces });
    });
    expect(screen.getByLabelText('Display name')).toBeDisabled();
    expect(screen.getByLabelText('Repository URL')).toBeDisabled();
    expect(screen.getByLabelText('Branch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach repository' })).toBeDisabled();
    expect(
      within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' })
    ).toBeEnabled();

    // 3. Active Workspace: an unanswered rename stays held across archive and reopen -> Reopen restores active editing even while list is still stale archived.
    directWorkspace = {
      ...WORKSPACE,
      status: 'active',
      updatedAt: '2026-12-04T00:00:00.000Z',
    };
    listedWorkspace = {
      ...WORKSPACE,
      status: 'active',
      updatedAt: '2026-12-04T00:00:00.000Z',
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: settingsKeys.workspace(WORKSPACE_ID) });
      await queryClient.invalidateQueries({ queryKey: chatKeys.workspaces });
    });
    await waitFor(() => expect(screen.getByLabelText('Display name')).toBeEnabled());
    expect(screen.getByLabelText('Repository URL')).toBeEnabled();

    await user.clear(screen.getByLabelText('Display name'));
    await user.type(screen.getByLabelText('Display name'), 'Renamed Trail');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(unknownOutcome.saveName)).toBeVisible();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(updateWorkspace).toHaveBeenCalledTimes(1);

    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Archive Workspace' }));
    const archiveDialog = await screen.findByRole('dialog', { name: 'Archive Workspace' });
    await waitFor(() =>
      expect(within(archiveDialog).getByRole('button', { name: 'Archive Workspace' })).toBeEnabled()
    );
    await user.click(within(archiveDialog).getByRole('button', { name: 'Archive Workspace' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Archive Workspace' })).toBeNull()
    );

    // Before delayed workspace.read / workspace.list invalidation resolves, the known archived command outcome already blocks both write entries.
    expect(screen.getByLabelText('Display name')).toBeDisabled();
    expect(screen.getByLabelText('Repository URL')).toBeDisabled();
    expect(screen.getByLabelText('Branch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach repository' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(screen.getByLabelText('Display name')).toHaveValue('Renamed Trail');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(
      within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' })
    ).toBeEnabled();
    expect(updateWorkspace).toHaveBeenCalledTimes(1);
    expect(supplyRepository).not.toHaveBeenCalled();

    await act(async () => {
      postArchiveGate = null;
      releasePostArchiveReads?.();
    });
    expect(screen.getByLabelText('Display name')).toBeDisabled();
    expect(screen.getByLabelText('Repository URL')).toBeDisabled();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(screen.getByLabelText('Display name')).toHaveValue('Renamed Trail');

    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' }));
    const reopenDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    await user.click(within(reopenDialog).getByRole('button', { name: 'Reopen Workspace' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Reopen Workspace' })).toBeNull()
    );

    await waitFor(() => expect(screen.getByLabelText('Repository URL')).toBeEnabled());
    expect(updateWorkspace).toHaveBeenCalledOnce();
    expect(screen.getByLabelText('Display name')).toHaveValue('Renamed Trail');
    await leaveChange(user);
    await waitFor(() => expect(screen.getByLabelText('Display name')).toBeEnabled());
    expect(screen.getByLabelText('Repository URL')).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateWorkspace).toHaveBeenCalledTimes(2));

    // 4. Draining archive (W4) with a newer active workspace.list projection keeps both Display name and Repository locked while preserving W9 Reopen.
    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Archive Workspace' }));
    const drainingArchiveDialog = await screen.findByRole('dialog', { name: 'Archive Workspace' });
    await waitFor(() =>
      expect(
        within(drainingArchiveDialog).getByRole('button', { name: 'Archive Workspace' })
      ).toBeEnabled()
    );
    await user.click(
      within(drainingArchiveDialog).getByRole('button', { name: 'Archive Workspace' })
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Archive Workspace' })).toBeNull()
    );
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: chatKeys.workspaces });
    });

    expect(within(lifecycleRegion()).getByText('Archiving Workspace')).toBeInTheDocument();
    expect(
      within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' })
    ).toBeEnabled();
    expect(screen.getByLabelText('Display name')).toBeDisabled();
    expect(screen.getByLabelText('Repository URL')).toBeDisabled();
    expect(screen.getByLabelText('Branch')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Attach repository' })).toBeDisabled();

    await user.click(within(lifecycleRegion()).getByRole('button', { name: 'Reopen Workspace' }));
    const drainingReopenDialog = await screen.findByRole('dialog', { name: 'Reopen Workspace' });
    await user.click(
      within(drainingReopenDialog).getByRole('button', { name: 'Reopen Workspace' })
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Reopen Workspace' })).toBeNull()
    );
    await waitFor(() => expect(screen.getByLabelText('Display name')).toBeEnabled());
    expect(screen.getByLabelText('Repository URL')).toBeEnabled();
  });
});
