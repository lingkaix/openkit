import type { WorkspaceRestorePreview } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { surfaceById, surfacesInGroup } from '../../app/surfaces';
import {
  BACKUP_ID,
  CANONICAL_CHOICE,
  DAMAGE_DIGEST,
  makeExample1Preview,
  makeExample1Result,
  makeListPreview,
  WORKSPACE_ID,
} from './workspace-restore.fixtures';

function renderScreen(client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        {SURFACE_ELEMENTS['workspace-restore']}
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

describe('Workspace restore screen (Example 1 & safety boundaries)', () => {
  it('registers workspace-restore as a Tier A settings-admin surface', () => {
    expect(surfaceById('workspace-restore')).toMatchObject({
      path: '/settings/workspace-restore',
      tier: 'A',
      nav: 'settings-admin',
    });
    expect(surfacesInGroup('settings-admin').map((s) => s.id)).toContain('workspace-restore');
  });

  it('walks Example 1 end-to-end: Cancel leaves untouched, Confirm submits confirmedChoice and shows After result', async () => {
    const previewOp = vi.fn(async (input: { workspaceId: string; backupId?: string }) =>
      input.backupId ? makeExample1Preview() : makeListPreview()
    );
    const restoreOp = vi.fn().mockResolvedValue(makeExample1Result());
    const inspectOp = vi.fn().mockResolvedValue({ ...makeExample1Result(), command: 'inspect' });
    const client = {
      core: { meta: async () => ({}) },
      operations: {
        'credential.list': vi
          .fn()
          .mockResolvedValue({ items: [], canManageServerCredentials: true }),
        'workspace.list': vi.fn().mockResolvedValue({
          items: [
            {
              workspace: { id: WORKSPACE_ID, name: 'Garden', kind: 'general' },
              accessCause: 'administrator',
              membershipStatus: 'active',
              registryRevision: 6,
            },
          ],
        }),
        'workspace.backup-restore-preview': previewOp,
        'workspace.backup-restore': restoreOp,
        'workspace.recovery-inspect': inspectOp,
      },
    } as unknown as CoreClient;

    renderScreen(client);

    // Select Workspace -> loads candidates
    await userEvent.click(await screen.findByRole('button', { name: /Workspace(?! not listed)/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Garden' }));
    expect(await screen.findByRole('button', { name: /Verified backup/ })).toBeInTheDocument();

    // Select backup -> loads Example 1 comparison
    await userEvent.click(screen.getByRole('button', { name: /Verified backup/ }));
    await userEvent.click(await screen.findByRole('option', { name: /daily/ }));

    expect(
      await screen.findByText('Garden · copy from 20 Dec 2026 10:00 UTC · 7 days old · checked')
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'When Garden reopens, Jo regains access and Lee loses it. Members can read the hidden page again.'
      )
    ).toBeInTheDocument();
    expect(screen.getByText("Today's Garden is saved as a backup.")).toBeInTheDocument();

    // Cancel clears comparison and submits nothing.
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(restoreOp).not.toHaveBeenCalled();
    expect(
      screen.queryByRole('button', { name: 'Replace Garden and lose later changes' })
    ).not.toBeInTheDocument();

    // Select again and confirm -> submits exact canonicalChoice and renders unified After card.
    await userEvent.click(screen.getByRole('button', { name: /Verified backup/ }));
    await userEvent.click(await screen.findByRole('option', { name: /daily/ }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Replace Garden and lose later changes' })
    );

    expect(restoreOp).toHaveBeenCalledOnce();
    expect(restoreOp.mock.calls[0]![0]).toMatchObject({
      workspaceId: WORKSPACE_ID,
      backupId: BACKUP_ID,
      confirmedChoice: CANONICAL_CHOICE,
    });
    expect('acknowledgeLostSafety' in restoreOp.mock.calls[0]![0]).toBe(false);

    expect(
      await screen.findByText("Garden is ready. Today's backup was saved before replacement.")
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Administrator, check the restored pages, schedules, and connections before restarting work.'
      )
    ).toBeInTheDocument();

    // Inspect current status sends exact attempt key + W7 revision.
    await userEvent.click(screen.getByRole('button', { name: 'Inspect current status' }));
    expect(inspectOp).toHaveBeenCalledWith({
      workspaceId: WORKSPACE_ID,
      selection: {
        kind: 'attempt',
        restoreOriginalKey: `workspace-w7:${WORKSPACE_ID}:usr_admin:req_1`,
        w7Revision: 7,
      },
    });
  });

  it('requires ticking the separate damage switch for damaged Workspaces and discards late previews after revocation', async () => {
    let resolveLatePreview!: (value: WorkspaceRestorePreview) => void;
    const damagedPreview: WorkspaceRestorePreview = {
      ...makeExample1Preview(),
      selected: {
        ...makeExample1Preview().selected!,
        live: { ...makeExample1Preview().selected!.live, readable: false },
        comesBack: [{ kind: 'vault-secrets', change: 'returns', label: 'encrypted secrets' }],
        kept: {
          kind: 'sealed_damaged_original',
          damageDigest: DAMAGE_DIGEST,
          failedChecks: ['database'],
          requiresDamageAcceptance: true,
          damageAcceptanceLabel:
            'I understand that nobody can open, download or restore the damaged original.',
        },
        blockers: [
          {
            code: 'live_damage_unaccepted',
            message: 'The live Workspace is damaged and requires explicit acceptance.',
          },
        ],
        canRestore: false,
        canonicalChoice: { ...CANONICAL_CHOICE, predecessorStatus: 'damaged' },
        presentation: {
          ...makeExample1Preview().selected!.presentation,
          comesBack: "Studio's work and encrypted secrets. The secrets need their separate key.",
          savedSecrets: null,
          notKnown:
            'The present settings and the history of secrets cannot be read, so there may be other losses.',
          kept: 'The damaged original is sealed.',
          damageConfirmationPrompt:
            'I understand that nobody can open, download or restore the damaged original.',
          confirmButtonLabel: 'Replace Studio and accept unknown losses',
        },
      },
    };

    let previewCalls = 0;
    const previewOp = vi.fn(async (input: { workspaceId: string; backupId?: string }) => {
      previewCalls += 1;
      if (!input.backupId) return makeListPreview();
      if (previewCalls === 2) return damagedPreview;
      return await new Promise<WorkspaceRestorePreview>((resolve) => {
        resolveLatePreview = resolve;
      });
    });
    const restoreOp = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(403, 'Administrator authority revoked.', {}));

    const client = {
      core: { meta: async () => ({}) },
      operations: {
        'credential.list': vi
          .fn()
          .mockResolvedValue({ items: [], canManageServerCredentials: true }),
        'workspace.list': vi.fn().mockResolvedValue({
          items: [
            {
              workspace: { id: WORKSPACE_ID, name: 'Studio', kind: 'general' },
              accessCause: 'administrator',
              membershipStatus: 'active',
              registryRevision: 6,
            },
          ],
        }),
        'workspace.backup-restore-preview': previewOp,
        'workspace.backup-restore': restoreOp,
      },
    } as unknown as CoreClient;

    renderScreen(client);

    await userEvent.click(await screen.findByRole('button', { name: /Workspace(?! not listed)/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Studio' }));
    await userEvent.click(await screen.findByRole('button', { name: /Verified backup/ }));
    await userEvent.click(await screen.findByRole('option', { name: /daily/ }));

    const confirmBtn = await screen.findByRole('button', {
      name: 'Replace Studio and accept unknown losses',
    });
    expect(confirmBtn).toBeDisabled();

    // Tick separate damage switch -> enables confirm button.
    await userEvent.click(
      screen.getByRole('switch', {
        name: 'I understand that nobody can open, download or restore the damaged original.',
      })
    );
    expect(confirmBtn).toBeEnabled();

    // Revocation on confirm clears displayed state immediately.
    await userEvent.click(confirmBtn);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('The damaged original is sealed.')).not.toBeInTheDocument();

    // Even if an earlier preview resolves later, it stays discarded.
    if (resolveLatePreview) resolveLatePreview(makeExample1Preview());
    await waitFor(() => {
      expect(screen.getByText('Access denied')).toBeInTheDocument();
    });
    expect(
      screen.queryByText('Garden · copy from 20 Dec 2026 10:00 UTC · 7 days old · checked')
    ).not.toBeInTheDocument();
  });
});
