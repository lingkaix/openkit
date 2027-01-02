import {
  CreateWorkspaceVaultGrantRequestSchema,
  GRANT_VALUE_HANDOUT_DISCLOSURE,
  NarrowWorkspaceVaultGrantRequestSchema,
} from '@openkit/app-api-schemas';
import { type CoreClient, createCoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import {
  failedResultRead,
  leaveChange,
  repeatChange,
  repeatLabel,
  retryResultRead,
  unknownOutcome,
} from '../../test/sent-change';
import { hasUrlCredentials, redactSecretShapedText } from './secret-safe';
import { VaultScreen } from './VaultScreen';
import { VaultSecretsPanel } from './VaultSecretsPanel';

import {
  emptyHolders,
  emptyPreview,
  grant,
  reference,
  SECRET,
  setup,
} from './vault-panel-test-support';

/** Inspect query and mutation state including non-enumerable error messages. */
function cacheBytes(cache: QueryClient) {
  return JSON.stringify(
    [
      ...cache
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
      ...cache
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ],
    (_key, value) =>
      value instanceof Error ? { message: value.message, stack: value.stack } : value
  );
}

describe('Vault secret administration', () => {
  it('waits for a complete destination before reviewing a grant', async () => {
    setup();
    const field = await screen.findByLabelText('Grant destination (scheme://host[:port])');
    await waitFor(() => expect(field).toBeEnabled());
    await userEvent.type(field, 'https://tools.example.test:port');
    const create = screen.getByRole('button', { name: 'Create grant' });
    expect(create).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, 'https://tools.example.test:8443');
    expect(create).toBeEnabled();
  });

  const destinationGuidance =
    "The grant wasn't created. Check the destination: it must be one exact address without a path, for example https://api.example.com.";
  it('does not advise changing the grant destination after an access refusal', async () => {
    const { operations } = setup();
    operations['vault.grant-create'].mockRejectedValueOnce(
      await coreFailure(403, 'forbidden', 'Private refusal')
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create grant' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await screen.findByRole('alert');
    expect(document.body).not.toHaveTextContent(destinationGuidance);
    expect(operations['vault.grant-create']).toHaveBeenCalledOnce();
  });
  it('sends the exact destination for Gateway-only grants, shows Core 400 refusals cleanly, and hides destination on other delivery paths', async () => {
    const { operations, cache } = setup();
    const { ApiCallError } = await import('@openkit/core-client');
    const destination = await screen.findByLabelText('Grant destination (scheme://host[:port])');
    await waitFor(() => expect(destination).toBeEnabled());

    const create = operations['vault.grant-create'];
    const reason =
      'Tool-server grants require one exact destination origin (scheme://host[:port]).';
    create.mockRejectedValueOnce(await coreFailure(400, 'invalid_request', reason));
    await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
    const blankDialog = within(await screen.findByRole('dialog'));
    expect(blankDialog.getByText('Destination: Not entered')).toBeInTheDocument();
    await userEvent.click(blankDialog.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(destinationGuidance);
    expect(document.body).not.toHaveTextContent(reason);
    expect(destination).toBeEnabled();

    // 2. Malformed destination refused by Core keeps the draft in place for correction.
    await userEvent.type(destination, 'https://tools.example.test/mcp');
    operations['vault.grant-create'].mockRejectedValueOnce(
      await coreFailure(400, 'invalid_request', 'Invalid grant destination.')
    );
    await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]![1].requestId).not.toBe(create.mock.calls[0]![1].requestId);
    expect(await screen.findByRole('alert')).toHaveTextContent(destinationGuidance);
    expect(document.body).not.toHaveTextContent('Invalid grant destination.');
    expect(destination).toHaveValue('https://tools.example.test/mcp');

    // An untyped response does not confirm refusal.
    operations['vault.grant-create'].mockRejectedValueOnce(new ApiCallError(400, SECRET));
    await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await screen.findByText(unknownOutcome.createGrant);
    expect(cacheBytes(cache)).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(SECRET);
    await userEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
    expect(screen.getByRole('button', { name: 'Create grant' })).toBeDisabled();
    expect(screen.getByText(unknownOutcome.createGrant)).toBeVisible();
    expect(
      screen.getByText('If the first request arrives, another press could create two.')
    ).toBeVisible();
    await leaveChange(userEvent.setup());
    await waitFor(() => expect(destination).toBeEnabled());

    // 4. Valid exact origin succeeds, shows in the confirmation dialog, and clears on success.
    await userEvent.clear(destination);
    await userEvent.type(destination, 'https://tools.example.test:8443');
    await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
    const confirmDialog = within(await screen.findByRole('dialog'));
    expect(
      confirmDialog.getByText('Destination: https://tools.example.test:8443')
    ).toBeInTheDocument();
    await userEvent.click(confirmDialog.getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-create']).toHaveBeenLastCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: reference.referenceId,
          destination: 'https://tools.example.test:8443',
        },
        { requestId: expect.any(String) }
      )
    );
    expect(destination).toHaveValue('');

    // 5. Switching away from Gateway only hides and clears the destination field.
    await userEvent.type(destination, 'https://tools.example.test');
    await userEvent.click(screen.getByRole('button', { name: /New grant delivery/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Worker file' }));
    expect(screen.queryByLabelText('Grant destination (scheme://host[:port])')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-create']).toHaveBeenLastCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: reference.referenceId,
          injectionPath: 'runtime-file',
        },
        { requestId: expect.any(String) }
      )
    );
  });

  it('shows outcome unknown when a grant creation reply is lost and refreshes inventory without replaying', async () => {
    const { operations, cache } = setup();
    const savedGrant = {
      ...grant,
      grantId: 'grant_00000000-0000-7384-bb27-4e38ade00999',
      destination: 'https://tools.example.test:8443',
      handsOutSecretValue: false,
      valueDisclosure: null,
    };
    const destination = await screen.findByLabelText('Grant destination (scheme://host[:port])');
    await waitFor(() => expect(destination).toBeEnabled());

    // Simulate a lost reply (even with secret-shaped error text) after Core already persisted the grant.
    operations['vault.grant-create'].mockRejectedValueOnce(new Error(`socket hang up ${SECRET}`));
    operations['vault.grant-list'].mockResolvedValue({
      items: [{ ...grant, handsOutSecretValue: false, valueDisclosure: null }, savedGrant],
    });

    await userEvent.type(destination, 'https://tools.example.test:8443');
    await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));

    await screen.findByText(unknownOutcome.createGrant);
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Vault request failed/i);
    expect(cacheBytes(cache)).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(SECRET);

    expect(screen.getByRole('button', { name: 'Create grant' })).toBeDisabled();
    const refreshButton = screen.getByRole('button', { name: 'Refresh inventory' });
    expect(refreshButton).toBeEnabled();
    const inventoryReads = operations['vault.grant-list'].mock.calls.length;
    await userEvent.click(refreshButton);

    await waitFor(() =>
      expect(operations['vault.grant-list'].mock.calls.length).toBeGreaterThan(inventoryReads)
    );
    await screen.findByText(/https:\/\/tools\.example\.test:8443/);
    expect(screen.getByRole('button', { name: 'Create grant' })).toBeDisabled();
    expect(screen.getByText(unknownOutcome.createGrant)).toBeVisible();
    expect(
      screen.getByText('If the first request arrives, another press could create two.')
    ).toBeVisible();
    await leaveChange(userEvent.setup());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create grant' })).toBeEnabled());
    // Refreshing never replays the grant creation request.
    expect(operations['vault.grant-create']).toHaveBeenCalledTimes(1);
  });

  it('withholds and clears credential-bearing destination URLs before preview or mutation', async () => {
    const { operations, cache } = setup();
    const destination = await screen.findByLabelText('Grant destination (scheme://host[:port])');
    await waitFor(() => expect(destination).toBeEnabled());

    // Shared URL credential parser detects ordinary userinfo/password without relying on prefixes.
    const userPassUrl = ['https://', 'alice', ':', 'fixturePass', '@tools.example.test'].join('');
    const userOnlyUrl = ['https://', 'alice', '@tools.example.test'].join('');
    const passOnlyUrl = ['https://', ':', 'fixturePass', '@tools.example.test:8443'].join('');
    const schemelessCredUrl = ['alice', ':', 'fixturePass', '@tools.example.test:8443'].join('');
    expect(hasUrlCredentials(userPassUrl)).toBe(true);
    expect(hasUrlCredentials(userOnlyUrl)).toBe(true);
    expect(hasUrlCredentials(passOnlyUrl)).toBe(true);
    expect(hasUrlCredentials(schemelessCredUrl)).toBe(true);
    expect(hasUrlCredentials('https://tools.example.test:8443')).toBe(false);
    expect(hasUrlCredentials('https://tools.example.test/users/alice@example.test')).toBe(false);
    expect(redactSecretShapedText(`Failed at ${userPassUrl}/mcp`)).toBe('Failed at [redacted]');
    expect(redactSecretShapedText('Contact admin@example.test')).toBe('Contact admin@example.test');

    for (const credentialUrl of [userPassUrl, userOnlyUrl, passOnlyUrl]) {
      await userEvent.click(destination);
      await userEvent.paste(credentialUrl);

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Destination addresses cannot include a username or password. Enter only scheme://host[:port].'
      );
      expect(destination).toHaveValue('');
      expect(document.body.textContent).not.toContain('alice');
      expect(document.body.textContent).not.toContain('fixturePass');
      expect(cacheBytes(cache)).not.toContain('alice');
      expect(cacheBytes(cache)).not.toContain('fixturePass');

      // Opening the preview dialog never previews the rejected credential-bearing URL.
      await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
      const previewDialog = within(await screen.findByRole('dialog'));
      expect(previewDialog.getByText('Destination: Not entered')).toBeInTheDocument();
      expect(previewDialog.queryByText(/alice|fixturePass/)).toBeNull();
      await userEvent.click(previewDialog.getByRole('button', { name: 'Cancel' }));
    }

    expect(operations['vault.grant-create']).not.toHaveBeenCalled();
    expect(cache.getMutationCache().getAll()).toHaveLength(0);
  });

  it('issues exact entered restrictions instead of first creating a broad grant', async () => {
    const { operations } = setup();
    const agent = await screen.findByRole('button', { name: /Grant target Agent/ });
    await waitFor(() => expect(agent).toBeEnabled());
    await userEvent.click(agent);
    await userEvent.click(await screen.findByRole('option', { name: 'Selected reviewer' }));
    await userEvent.type(screen.getByLabelText('Grant expiry (UTC)'), '2098-01-01T00:00:00.000Z');
    await userEvent.click(
      screen.getByRole('button', {
        name: 'Create grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-create']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: reference.referenceId,
          targetAgentId: 'agent_selected',
          expiresAt: '2098-01-01T00:00:00.000Z',
        },
        { requestId: expect.any(String) }
      )
    );
    expect(operations['vault.grant-create']).toHaveBeenCalledTimes(1);
    expect(operations['vault.grant-narrow']).not.toHaveBeenCalled();
  });
  it('sanitizes an unknown narrowing failure and refreshes without replay', async () => {
    const { operations, cache } = setup();
    operations['vault.grant-narrow'].mockRejectedValue(new Error(SECRET));
    const expiry = await screen.findByLabelText('Grant expiry (UTC)');
    await waitFor(() => expect(expiry).toBeEnabled());
    await userEvent.type(expiry, '2098-01-01T00:00:00.000Z');
    await userEvent.click(
      screen.getByRole('button', {
        name: 'Narrow grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await screen.findByText(unknownOutcome.replaceGrant);
    expect(cacheBytes(cache)).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(SECRET);
    expect(
      screen.getByRole('button', {
        name: 'Narrow grant',
      })
    ).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
    expect(screen.getByRole('button', { name: 'Narrow grant' })).toBeDisabled();
    await leaveChange(userEvent.setup());
    await waitFor(() =>
      expect(
        screen.getByRole('button', {
          name: 'Narrow grant',
        })
      ).toBeEnabled()
    );
    expect(operations['vault.grant-narrow']).toHaveBeenCalledTimes(1);
    expect(operations['vault.grant-create']).not.toHaveBeenCalled();
  });
  it('shows retained constraints and narrows only through an explicit replacement action', async () => {
    const { operations } = setup();
    expect(await screen.findByText(/Reviewer · Any launch/)).toBeInTheDocument();
    expect(screen.getByText(/Any launch/)).toBeInTheDocument();
    expect(screen.getByText(/gateway-only/)).toBeInTheDocument();
    expect(screen.getByText(/active · workspace/)).toBeInTheDocument();
    expect(
      screen.getByText((text) => text.includes(new Date(grant.expiresAt).toLocaleString()))
    ).toBeInTheDocument();
    const narrow = screen.getByRole('button', {
      name: 'Narrow grant',
    });
    expect(narrow).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Grant expiry (UTC)'), '2098-01-01T00:00:00.000Z');
    await userEvent.click(narrow);
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-narrow']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          grantId: grant.grantId,
          constraints: { expiresAt: '2098-01-01T00:00:00.000Z' },
        },
        { requestId: expect.any(String) }
      )
    );
    expect(screen.getByLabelText('Grant expiry (UTC)')).toHaveValue('');
    expect(operations['vault.grant-create']).not.toHaveBeenCalled();
  });
  it('requires an entered secret kind before creating a credential', async () => {
    const { operations } = setup();
    const kind = await screen.findByLabelText('Secret kind');
    await waitFor(() => expect(kind).toBeEnabled());
    expect(kind).toHaveValue('');
    await userEvent.type(screen.getByLabelText('Secret value'), SECRET);
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeDisabled();
    expect(operations['vault.secret-create']).not.toHaveBeenCalled();
  });
  it('clears password on submit and excludes material from caches and rendered results', async () => {
    const { operations, cache } = setup();
    const field = await screen.findByLabelText('Secret value');
    expect(field).toHaveAttribute('type', 'password');
    await waitFor(() => expect(field).toBeEnabled());
    await userEvent.type(screen.getByLabelText('Secret kind'), 'github-token');
    await userEvent.type(field, SECRET);
    await userEvent.click(screen.getByRole('button', { name: 'Add secret' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.secret-create']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          secretKind: 'github-token',
          material: SECRET,
        },
        { requestId: expect.any(String) }
      )
    );
    expect(field).toHaveValue('');
    expect(document.body.textContent).not.toContain(SECRET);
    expect(cacheBytes(cache)).not.toContain(SECRET);
  });
  it('keeps grant creation held until the visible Workspace secrets list is read again', async () => {
    const user = userEvent.setup();
    const { operations } = setup();
    const create = operations['vault.grant-create'];
    const list = operations['vault.grant-list'];
    const pending = deferred<unknown>();
    const button = () => screen.getByRole('button', { name: 'Create grant' });
    await waitFor(() => expect(button()).toBeEnabled());
    const destination = 'https://tools.example.test';
    await user.type(screen.getByLabelText('Grant destination (scheme://host[:port])'), destination);
    await user.click(button());
    const confirm = await screen.findByRole('button', { name: 'Confirm' });
    const before = list.mock.calls.length;
    list.mockReturnValueOnce(pending.promise);
    await user.click(confirm);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    expect(create).toHaveBeenCalledOnce();
    expect(button()).toBeDisabled();
    await act(async () => pending.reject(new TypeError('Private grant detail')));
    await screen.findByText(failedResultRead);
    expect(screen.getByRole('alert')).toHaveTextContent(failedResultRead);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(document.body.textContent).not.toContain('Private grant detail');
    for (const action of screen.queryAllByRole('button', { name: 'Create grant' }))
      expect(action).toBeDisabled();

    const attempts = list.mock.calls.length;
    const added = {
      ...grant,
      grantId: 'grant_00000000-0000-7384-bb27-4e38ade00776',
      targetAgentId: null,
      destination,
      expiresAt: null,
    };
    list.mockResolvedValue({ items: [grant, added] });
    await retryResultRead(user);
    await screen.findByText(/Any agent.*https:\/\/tools\.example\.test/);
    expect(list.mock.calls.length).toBeGreaterThan(attempts);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(button()).toBeEnabled();
    expect(create).toHaveBeenCalledOnce();
  });

  it('rotates and revokes explicitly, and creates a gateway grant', async () => {
    const { operations, cache } = setup();
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Rotate',
      })
    );
    await userEvent.type(screen.getByLabelText('Secret value'), SECRET);
    await userEvent.click(screen.getByRole('button', { name: 'Save replacement' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.secret-rotate']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
          material: SECRET,
        },
        { requestId: expect.any(String) }
      )
    );
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Create grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-create']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
        },
        { requestId: expect.any(String) }
      )
    );
    await userEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    const secretDialog = within(await screen.findByRole('dialog'));
    await secretDialog.findByText(/0 Workers already have the value/);
    await userEvent.click(secretDialog.getByRole('button', { name: 'Withdraw' }));
    await waitFor(() =>
      expect(operations['vault.secret-revoke']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
        },
        { requestId: expect.any(String) }
      )
    );
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Withdraw grant',
      })
    );
    const grantDialog = within(await screen.findByRole('dialog'));
    await userEvent.click(grantDialog.getByRole('button', { name: 'Withdraw grant' }));
    await waitFor(() =>
      expect(operations['vault.grant-revoke']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          grantId: 'grant_00000000-0000-7304-a220-7c8803035355',
        },
        { requestId: expect.any(String) }
      )
    );
    expect(cacheBytes(cache)).not.toContain(SECRET);
  });
  it('names the Turns whose Worker keeps a withdrawn credential', async () => {
    const { operations } = setup();
    const turnId = 'tu_00000000-0000-7000-8000-000000000003';
    const threadId = 'th_00000000-0000-7000-8000-000000000002';
    operations['vault.grant-revoke'].mockResolvedValue({
      ...grant,
      status: 'revoked',
      keptByTurns: { turns: [{ threadId, turnId }], hiddenCount: 0, complete: true },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw grant' }));
    const grantDialog = within(await screen.findByRole('dialog'));
    await userEvent.click(grantDialog.getByRole('button', { name: 'Withdraw grant' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      `These Workers already have the value and keep it until their current Turn ends: Turn ${turnId} of Thread ${threadId}.`
    );
  });
  it('shows the single grant disclosure on hand-out paths and hides it on gateway-only', async () => {
    const { operations } = setup();
    await screen.findByRole('button', { name: 'Create grant' });
    expect(screen.queryByText(GRANT_VALUE_HANDOUT_DISCLOSURE)).toBeNull();
    operations['vault.grant-list'].mockResolvedValueOnce({
      items: [
        {
          ...grant,
          allowedInjectionPaths: ['runtime-file'],
          handsOutSecretValue: true,
          valueDisclosure: GRANT_VALUE_HANDOUT_DISCLOSURE,
        },
      ],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
    expect(await screen.findByText(GRANT_VALUE_HANDOUT_DISCLOSURE)).toBeInTheDocument();
  });
  it.each(['on opening', 'after choosing It may have leaked'])(
    'ordinary withdrawal stays ordinary %s',
    async (when) => {
      const { operations } = setup();
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Withdraw' }));
      const dialog = within(await screen.findByRole('dialog'));
      if (when !== 'on opening')
        await user.click(dialog.getByRole('button', { name: 'It may have leaked' }));
      await user.click(dialog.getByRole('button', { name: 'Withdraw' }));
      await waitFor(() => expect(operations['vault.secret-revoke']).toHaveBeenCalledOnce());
      expect(operations['vault.secret-emergency-revoke']).not.toHaveBeenCalled();
    }
  );

  it('keeps emergency withdrawal enabled and never shows 0 Workers when preview fails or is incomplete', async () => {
    const { operations } = setup();
    operations['vault.withdrawal-preview'].mockRejectedValueOnce(new Error('Preview unavailable'));
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText(/Could not load which Workers hold this credential/);
    expect(dialog.queryByText(/0 Workers/)).toBeNull();
    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    const emergencyButton = dialog.getByRole('button', {
      name: /Emergency withdrawal \(Stops every Worker that holds the value now\)/,
    });
    expect(emergencyButton).toBeEnabled();
    expect(dialog.queryByText(/Stops 0 Workers/)).toBeNull();
    await userEvent.click(emergencyButton);
    await waitFor(() =>
      expect(operations['vault.secret-emergency-revoke']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: reference.referenceId,
        },
        { requestId: expect.any(String) }
      )
    );
    await userEvent.click(dialog.getByRole('button', { name: 'Done' }));

    operations['vault.withdrawal-preview'].mockResolvedValueOnce({
      ...emptyPreview,
      workersWithValue: { turns: [], hiddenCount: 0, complete: false },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const incompleteDialog = within(await screen.findByRole('dialog'));
    await incompleteDialog.findByText(/list of Workers holding the value is incomplete/);
    expect(incompleteDialog.queryByText(/0 Workers already have/)).toBeNull();
    await userEvent.click(incompleteDialog.getByRole('button', { name: 'It may have leaked' }));
    expect(
      incompleteDialog.getByRole('button', {
        name: /Emergency withdrawal \(Stops every Worker that holds the value now\)/,
      })
    ).toBeEnabled();
  });
  it('reports a person separately when emergency withdrawal has no Workers to stop', async () => {
    // A-VLT-3, A-VLT-13
    const { operations } = setup();
    const exposure = { ...emptyHolders, shownToPerson: true };
    operations['vault.withdrawal-preview'].mockResolvedValue({
      ...emptyPreview,
      workersWithValue: exposure,
    });
    operations['vault.secret-emergency-revoke'].mockResolvedValue({
      ...reference,
      status: 'revoked',
      storedValueErased: true,
      providerRevocationUrl: null,
      stoppedTurns: emptyHolders,
      stillMayHave: exposure,
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(await dialog.findByText(/A person saw.*Replace.*provider/)).toBeVisible();
    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    await userEvent.click(dialog.getByRole('button', { name: /Stops 0 Workers now/ }));
    await dialog.findByText(/Emergency withdrawal result/);
    expect(dialog.getByText(/A person saw.*Replace.*provider/)).toBeVisible();
    expect(dialog.queryByText(/Stopped:/)).toBeNull();
  });
  it('shows emergency withdrawal answer counts rather than preview counts after emergency withdrawal', async () => {
    const { operations } = setup();
    const previewTurn = {
      threadId: 'th_00000000-0000-7000-8000-000000000010',
      turnId: 'tu_00000000-0000-7000-8000-000000000011',
    };
    const actualStoppedTurn = {
      threadId: 'th_00000000-0000-7000-8000-000000000020',
      turnId: 'tu_00000000-0000-7000-8000-000000000021',
    };
    const actualRemainingTurn = {
      threadId: 'th_00000000-0000-7000-8000-000000000030',
      turnId: 'tu_00000000-0000-7000-8000-000000000031',
    };
    operations['vault.withdrawal-preview'].mockResolvedValue({
      ...emptyPreview,
      workersWithValue: { turns: [previewTurn], hiddenCount: 0, complete: true },
    });
    operations['vault.secret-emergency-revoke'].mockResolvedValue({
      ...reference,
      status: 'revoked',
      storedValueErased: false,
      providerRevocationUrl: 'https://github.com/settings/tokens',
      stoppedTurns: { turns: [actualStoppedTurn], hiddenCount: 0, complete: true },
      stillMayHave: { turns: [actualRemainingTurn], hiddenCount: 0, complete: true },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText(/1 Worker already has the value/);
    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    await userEvent.click(
      dialog.getByRole('button', { name: /Emergency withdrawal \(Stops 1 Worker now\)/ })
    );
    await dialog.findByText(/Emergency withdrawal result/);
    expect(dialog.getByText(new RegExp(actualStoppedTurn.turnId))).toBeInTheDocument();
    expect(dialog.getByText(new RegExp(actualRemainingTurn.turnId))).toBeInTheDocument();
    expect(
      dialog.getByText(
        /The stored value is not erased yet\. Nobody can use it\. Repeat the withdrawal later to check whether OpenKit has erased it\./
      )
    ).toBeInTheDocument();
    expect(dialog.queryByText(new RegExp(previewTurn.turnId))).toBeNull();
  });
  it('refreshes remaining holders while open and never treats a refresh error as an empty list', async () => {
    const { operations } = setup();
    const remainingTurn = {
      threadId: 'th_00000000-0000-7000-8000-000000000040',
      turnId: 'tu_00000000-0000-7000-8000-000000000041',
    };
    operations['vault.withdrawal-preview']
      .mockResolvedValueOnce({
        ...emptyPreview,
        workersWithValue: { turns: [remainingTurn], hiddenCount: 0, complete: true },
      })
      .mockRejectedValueOnce(new Error('Host poll error'))
      .mockResolvedValueOnce({
        ...emptyPreview,
        status: 'revoked',
        workersWithValue: emptyHolders,
      });
    operations['vault.secret-emergency-revoke'].mockResolvedValue({
      ...reference,
      status: 'revoked',
      storedValueErased: true,
      providerRevocationUrl: 'https://github.com/settings/tokens',
      stoppedTurns: emptyHolders,
      stillMayHave: { turns: [remainingTurn], hiddenCount: 0, complete: true },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText(/1 Worker already has the value/);
    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    await userEvent.click(
      dialog.getByRole('button', { name: /Emergency withdrawal \(Stops 1 Worker now\)/ })
    );
    await dialog.findByText(/Emergency withdrawal result/);
    await userEvent.click(dialog.getByRole('button', { name: 'Done' }));
    const region = await screen.findByRole('region', { name: 'Remaining credential holders' });
    await within(region).findByText(/Could not refresh which Workers may still have this secret/);
    expect(within(region).queryByText(/no Worker has it any more/)).toBeNull();
    await waitFor(
      () => expect(within(region).getByText(/no Worker has it any more/)).toBeInTheDocument(),
      { timeout: 6_000 }
    );
  });
  it('sanitizes failures and refreshes without replaying a secret', async () => {
    const { operations, cache } = setup();
    operations['vault.secret-create'].mockRejectedValue(new Error(SECRET));
    const field = await screen.findByLabelText('Secret value');
    await waitFor(() => expect(field).toBeEnabled());
    await userEvent.type(screen.getByLabelText('Secret kind'), 'github-token');
    await userEvent.type(field, SECRET);
    await userEvent.click(screen.getByRole('button', { name: 'Add secret' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await screen.findByText(unknownOutcome.saveSecret);
    expect(cacheBytes(cache)).not.toContain(SECRET);
    expect(screen.getByLabelText('Secret value')).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
    expect(operations['vault.secret-create']).toHaveBeenCalledTimes(1);
  });
  it('does not expose AgentSession input and sends no session value on grant create or narrow', async () => {
    const { operations } = setup();
    await screen.findByText(/Reviewer · Any launch/);
    expect(screen.queryByLabelText('Grant target AgentSession')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Grant target Agent/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Selected reviewer' }));
    await userEvent.click(
      screen.getByRole('button', {
        name: 'Create grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(operations['vault.grant-create']).toHaveBeenCalled());
    expect(operations['vault.grant-create'].mock.calls[0][0]).not.toHaveProperty('targetLaunchId');
    await userEvent.type(screen.getByLabelText('Grant expiry (UTC)'), '2098-01-01T00:00:00.000Z');
    await userEvent.click(
      screen.getByRole('button', {
        name: 'Narrow grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(operations['vault.grant-narrow']).toHaveBeenCalled());
    expect(operations['vault.grant-narrow'].mock.calls[0][0].constraints).not.toHaveProperty(
      'targetLaunchId'
    );
  });

  // KH #1a: already-withdrawn secret still offers remaining-holders check and emergency withdrawal.
  it('offers holder inspection and emergency withdrawal for a secret already withdrawn ordinarily', async () => {
    const { operations } = setup();
    operations['vault.reference-list'].mockResolvedValue({
      items: [{ ...reference, status: 'revoked' }],
    });
    operations['vault.withdrawal-preview'].mockResolvedValue({
      ...emptyPreview,
      status: 'revoked',
      workersWithValue: {
        turns: [
          {
            threadId: 'th_00000000-0000-7000-8000-000000000051',
            turnId: 'tu_00000000-0000-7000-8000-000000000052',
          },
        ],
        hiddenCount: 0,
        complete: true,
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
    const checkBtn = await screen.findByRole('button', {
      name: /Check holders|Emergency withdrawal/i,
    });
    await userEvent.click(checkBtn);
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText(/tu_00000000-0000-7000-8000-000000000052/);
    const emergencyBtn = dialog.getByRole('button', {
      name: /Emergency withdrawal \(Stops 1 Worker now\)/,
    });
    expect(emergencyBtn).toBeEnabled();
    await userEvent.click(emergencyBtn);
    await waitFor(() =>
      expect(operations['vault.secret-emergency-revoke']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: reference.referenceId,
        },
        { requestId: expect.any(String) }
      )
    );
  });

  // KH #1b: two secrets with the same kind and version still allow withdrawal and emergency withdrawal.
  it('allows withdrawal when two secrets share the same kind and version', async () => {
    const { operations } = setup();
    const secondRef = {
      ...reference,
      referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72b',
    };
    operations['vault.reference-list'].mockResolvedValue({
      items: [reference, secondRef],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
    const withdrawButtons = await screen.findAllByRole('button', { name: 'Withdraw' });
    expect(withdrawButtons).toHaveLength(2);
    await userEvent.click(withdrawButtons[1]!);
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText(/#2/);
    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    await userEvent.click(
      dialog.getByRole('button', { name: /Emergency withdrawal \(Stops 0 Workers now\)/ })
    );
    await waitFor(() =>
      expect(operations['vault.secret-emergency-revoke']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: secondRef.referenceId,
        },
        { requestId: expect.any(String) }
      )
    );
  });

  it('warns that a replacement may arrive after a newer secret before leaving it', async () => {
    const { operations } = setup();
    const user = userEvent.setup();
    const rotate = operations['vault.secret-rotate'];
    rotate.mockRejectedValueOnce(new TypeError('Reply lost'));
    await user.click(await screen.findByRole('button', { name: 'Rotate' }));
    await user.type(screen.getByLabelText('Secret value'), SECRET);
    await user.click(screen.getByRole('button', { name: 'Save replacement' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm' }));
    await screen.findByText(unknownOutcome.replaceSecret);
    expect(screen.getByText('The earlier change could still replace a newer one.')).toBeVisible();
    await leaveChange(user);
    expect(rotate).toHaveBeenCalledOnce();
  });

  it.each(['lost answer', 'recovery required', 'unknown storage outcome'])(
    'repeats the same emergency withdrawal after %s',
    async (outcome) => {
      const { operations } = setup();
      const user = userEvent.setup();
      const withdraw = operations['vault.secret-emergency-revoke'];
      withdraw.mockRejectedValueOnce(
        outcome === 'lost answer'
          ? new TypeError('Failed to fetch')
          : await coreFailure(
              409,
              'recovery_required',
              outcome === 'unknown storage outcome'
                ? 'Nobody knows whether this change of the Vault was made. Inspect the inventory before a new request.'
                : 'The credential is withdrawn, and no Worker gets it any more. A later step or the record of the withdrawal is missing.'
            )
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
      const dialog = within(await screen.findByRole('dialog'));
      await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
      const emergencyBtn = dialog.getByRole('button', {
        name: /Emergency withdrawal \(Stops 0 Workers now\)/,
      });
      await userEvent.click(emergencyBtn);
      await screen.findByText(unknownOutcome.emergency);
      expect(dialog.getByRole('button', { name: 'Close' })).toBeEnabled();
      const original = structuredClone(withdraw.mock.calls[0]);
      expect(
        dialog.queryByText(/The credential is withdrawn|A later step is not finished/i)
      ).toBeNull();
      const ordinary = dialog.queryByRole('button', { name: /Emergency withdrawal/ });
      if (ordinary) expect(ordinary).toBeDisabled();
      expect(withdraw).toHaveBeenCalledOnce();
      await repeatChange(user);
      await screen.findByText('The credential is withdrawn.');
      expect(withdraw.mock.calls).toEqual([original, original]);
      expect(screen.queryByText(unknownOutcome.emergency)).toBeNull();
      expect(screen.queryByText(/Stopped:|no Workers? (?:was|were) stopped/i)).toBeNull();
    }
  );

  // A 403 preview refusal tells the user access is denied instead of inviting withdrawal.
  it('shows access denied instead of inviting withdrawal when preview returns 403', async () => {
    const { operations } = setup();
    const { ApiCallError } = await import('@openkit/core-client');
    operations['vault.withdrawal-preview'].mockRejectedValue(
      new ApiCallError(403, 'Access denied.', { code: 'forbidden' })
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText(/Access denied.*permission to inspect holders or withdraw/i);
    expect(dialog.queryByText(/You can still withdraw or use emergency withdrawal/i)).toBeNull();
  });

  // KH #4 & KH #6: incomplete stop wish does not promise OpenKit goes on stopping; files warning only shown when true.
  it('hides the files warning when hasUncollectedOrActiveValueHolders is false and asks to retry when stillMayHave is incomplete', async () => {
    const { operations } = setup();
    operations['vault.secret-emergency-revoke'].mockResolvedValue({
      ...reference,
      status: 'revoked',
      storedValueErased: true,
      providerRevocationUrl: 'https://github.com/settings/tokens',
      stoppedTurns: emptyHolders,
      stillMayHave: { turns: [], hiddenCount: 0, complete: false },
    });

    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText(/0 Workers already have the value/);
    expect(dialog.queryByText(/If OpenKit has not taken the files/)).toBeNull();

    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    await userEvent.click(
      dialog.getByRole('button', { name: /Emergency withdrawal \(Stops 0 Workers now\)/ })
    );
    await dialog.findByText(/Emergency withdrawal result/);
    expect(dialog.getByText(/Send the emergency withdrawal request again/i)).toBeInTheDocument();
    expect(dialog.queryByText(/OpenKit goes on stopping them/i)).toBeNull();
  });

  // KH #1c: locked Vault still permits inspecting holders and ordinary/emergency withdrawal.
  it('permits withdrawal and emergency withdrawal while the Vault is locked', async () => {
    const operations = {
      'workspace.resources': vi.fn().mockResolvedValue({
        agents: [{ id: 'agent_review', name: 'Reviewer', status: 'enabled' }],
      }),
      'vault.reference-list': vi.fn().mockResolvedValue({ items: [reference] }),
      'vault.grant-list': vi.fn().mockResolvedValue({
        items: [{ ...grant, handsOutSecretValue: false, valueDisclosure: null }],
      }),
      'vault.withdrawal-preview': vi.fn().mockResolvedValue(emptyPreview),
      'vault.secret-emergency-revoke': vi.fn().mockResolvedValue({
        ...reference,
        status: 'revoked',
        storedValueErased: false,
        providerRevocationUrl: 'https://github.com/settings/tokens',
        stoppedTurns: emptyHolders,
        stillMayHave: emptyHolders,
      }),
    };
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={cache}>
        <CoreClientProvider
          client={{ core: { meta: async () => ({}) }, operations } as unknown as CoreClient}
        >
          <VaultSecretsPanel workspaceId="ws_00000000-0000-7000-8000-000000000001" vaultLocked />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText(/The Vault is locked/i)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Rotate' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create grant' })).toBeDisabled();
    const withdrawBtn = screen.getByRole('button', { name: 'Withdraw' });
    expect(withdrawBtn).toBeEnabled();
    await userEvent.click(withdrawBtn);
    const dialog = within(await screen.findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    expect(dialog.queryByRole('button', { name: 'Replace the value instead' })).toBeNull();
    await userEvent.click(
      dialog.getByRole('button', { name: /Emergency withdrawal \(Stops 0 Workers now\)/ })
    );
    await waitFor(() =>
      expect(operations['vault.secret-emergency-revoke']).toHaveBeenCalledWith(
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          referenceId: reference.referenceId,
        },
        { requestId: expect.any(String) }
      )
    );
  });

  // KH #1d: Workspace owner without server-admin rights can withdraw and emergency-withdraw on VaultScreen.
  it('offers ordinary and emergency withdrawal on the Workspace Vault screen for Workspace owners', async () => {
    const wsId = 'ws_00000000-0000-7000-8000-000000000001';
    const operations = {
      'workspace.list': vi.fn().mockResolvedValue({
        items: [
          {
            workspace: {
              id: wsId,
              name: 'Team Workspace',
              kind: 'general',
              status: 'active',
              counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
              createdAt: '2026-12-25T00:00:00.000Z',
              updatedAt: '2026-12-25T00:00:00.000Z',
            },
            membershipStatus: 'active',
            accessCause: 'membership',
            role: 'owner',
          },
        ],
      }),
      'vault.reference-list': vi.fn().mockResolvedValue({ workspaceId: wsId, items: [reference] }),
      'vault.grant-list': vi.fn().mockResolvedValue({
        workspaceId: wsId,
        items: [
          {
            ...grant,
            subjectSummary: 'Reviewer',
            handsOutSecretValue: false,
            valueDisclosure: null,
          },
        ],
      }),
      'vault.use-list': vi.fn().mockResolvedValue({ workspaceId: wsId, vaultUseRecords: [] }),
      'vault.grant-request-list': vi.fn().mockResolvedValue({ workspaceId: wsId, items: [] }),
      'vault.withdrawal-preview': vi.fn().mockResolvedValue(emptyPreview),
      'vault.secret-emergency-revoke': vi.fn().mockResolvedValue({
        ...reference,
        status: 'revoked',
        storedValueErased: true,
        providerRevocationUrl: 'https://github.com/settings/tokens',
        stoppedTurns: emptyHolders,
        stillMayHave: emptyHolders,
      }),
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
    const refs = await screen.findByRole('region', { name: 'References' });
    await userEvent.click(within(refs).getByRole('button', { name: 'Records' }));
    const withdrawBtn = await within(refs).findByRole('button', { name: 'Withdraw' });
    await userEvent.click(withdrawBtn);
    const dialog = within(await screen.findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'It may have leaked' }));
    await userEvent.click(
      dialog.getByRole('button', { name: /Emergency withdrawal \(Stops 0 Workers now\)/ })
    );
    await waitFor(() =>
      expect(operations['vault.secret-emergency-revoke']).toHaveBeenCalledWith(
        {
          workspaceId: wsId,
          referenceId: reference.referenceId,
        },
        { requestId: expect.any(String) }
      )
    );
  });
});

it.each([
  ['create', 'Grant destination (scheme://host[:port])', 'destination'],
  ['create', 'Grant expiry (UTC)', 'targetAgentId'],
  ['narrow', 'Grant expiry (UTC)', 'targetAgentId'],
] as const)(
  'rejects a pasted credential in %s %s before transport or mutation retention',
  async (action, label, field) => {
    const { operations, cache } = setup();
    const transport = vi.fn(async () => new Response('{}', { status: 500 }));
    const realClient = createCoreClient({
      baseUrl: 'https://vault-exposure.invalid',
      fetch: transport,
    });
    operations['vault.grant-create'].mockImplementation(
      realClient.operations['vault.grant-create']
    );
    operations['vault.grant-narrow'].mockImplementation(
      realClient.operations['vault.grant-narrow']
    );
    const constraints = { [field]: SECRET };
    const parsed =
      action === 'create'
        ? CreateWorkspaceVaultGrantRequestSchema.safeParse({
            referenceId: reference.referenceId,
            ...constraints,
          })
        : NarrowWorkspaceVaultGrantRequestSchema.shape.constraints.safeParse(constraints);
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(
        parsed.error.issues.some(
          (issue) => issue.message === 'Response contains a raw-secret-shaped string.'
        )
      ).toBe(true);
    const input = await screen.findByLabelText(label);
    await waitFor(() => expect(input).toBeEnabled());
    await userEvent.type(screen.getByLabelText('Secret value'), SECRET);
    await userEvent.type(input, SECRET);
    await userEvent.click(
      screen.getByRole('button', {
        name: action === 'create' ? 'Create grant' : 'Narrow grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Grant restriction fields are invalid. Enter exact supported bounds only.'
    );
    expect(transport).not.toHaveBeenCalled();
    expect(operations['vault.grant-create']).not.toHaveBeenCalled();
    expect(operations['vault.grant-narrow']).not.toHaveBeenCalled();
    expect(cache.getMutationCache().getAll()).toHaveLength(0);
    expect(cacheBytes(cache)).not.toContain(SECRET);
    expect(screen.getByLabelText(label)).toHaveValue('');
    expect(screen.getByLabelText('Secret value')).toHaveValue('');
    expect(document.body.textContent).not.toContain(SECRET);
  }
);

it('narrows an unchanged grant without consuming the new grant destination', async () => {
  const { operations } = setup();
  const user = userEvent.setup();
  const label = 'Grant destination (scheme://host[:port])';
  const destination = 'https://tools.example.com';
  const field = await screen.findByLabelText(label);
  await waitFor(() => expect(field).toBeEnabled());
  await user.type(field, destination);
  const list = operations['vault.reference-list'];
  list.mockResolvedValue({ items: [{ ...reference, currentVersion: 2 }] });
  const reads = list.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Refresh inventory' }));
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
  await screen.findAllByText(/version 2/i);
  const expiresAt = '2098-01-01T00:00:00.000Z';
  await user.type(screen.getByLabelText('Grant expiry (UTC)'), expiresAt);
  await user.click(screen.getByRole('button', { name: 'Narrow grant' }));
  await user.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(operations['vault.grant-narrow']).toHaveBeenCalledExactlyOnceWith(
      { workspaceId: emptyPreview.workspaceId, grantId: grant.grantId, constraints: { expiresAt } },
      { requestId: expect.any(String) }
    )
  );
  expect(operations['vault.grant-create']).not.toHaveBeenCalled();
  expect(screen.getByLabelText(label)).toHaveValue(destination);
});
