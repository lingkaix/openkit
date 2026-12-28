import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { ServerVaultSecretsPanel } from './ServerVaultSecretsPanel';

const REFERENCE_ID = allocateEntityId('vault');
const GRANT_ID = allocateEntityId('grant');
const CANARY = 'ghp_FAKE_f227';
/** Observe credential exposure of secret input and the existing Server administration commands. */
function setup(currentVersion = 1) {
  const reference = {
    referenceId: REFERENCE_ID,
    status: 'active',
    currentVersion,
    secretKind: 'mcp-credential',
    material: CANARY,
  };
  const grant = {
    grantId: GRANT_ID,
    vaultReferenceId: REFERENCE_ID,
    status: 'active',
    targetAgentId: null,
    targetLaunchId: null,
    targetCapabilityId: null,
    allowedInjectionPaths: ['gateway-only'],
    lifetime: 'server',
    expiresAt: null,
    approvalId: null,
    policyDecisionId: null,
    material: CANARY,
  };
  const operations = {
    'agent.list': vi
      .fn()
      .mockResolvedValue({ items: [{ id: 'agent_review', name: 'Reviewer', status: 'enabled' }] }),
    'vault.server-use-list': vi.fn().mockResolvedValue({ vaultUseRecords: [] }),
    'vault.server-mcp-reference-list': vi.fn().mockResolvedValue({ items: [reference] }),
    'vault.server-mcp-grant-list': vi.fn().mockResolvedValue({ items: [grant] }),
    'vault.server-mcp-secret-create': vi.fn().mockResolvedValue(reference),
    'vault.server-mcp-secret-rotate': vi.fn().mockResolvedValue(reference),
    'vault.server-mcp-secret-revoke': vi
      .fn()
      .mockResolvedValue({ ...reference, status: 'revoked' }),
    'vault.server-mcp-grant-create': vi.fn().mockResolvedValue(grant),
    'vault.server-mcp-grant-narrow': vi.fn().mockResolvedValue({ grant, revokedGrant: grant }),
    'vault.server-mcp-grant-revoke': vi.fn().mockResolvedValue({ ...grant, status: 'revoked' }),
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider
        client={
          { core: { meta: vi.fn().mockResolvedValue({}) }, operations } as unknown as CoreClient
        }
      >
        <ServerVaultSecretsPanel />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { operations, cache, reference, ...mounted };
}

it.each(['accepted', 'stale'])(
  'submits the reviewed Server credential version once and refreshes when the replacement is %s',
  async (outcome) => {
    const { operations, cache, reference } = setup(7);
    const rotate = operations['vault.server-mcp-secret-rotate'];
    const list = operations['vault.server-mcp-reference-list'];
    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: 'Rotate' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    const material = screen.getByLabelText('Shared MCP secret value');
    await user.type(material, CANARY);
    await user.click(screen.getByRole('button', { name: 'Save replacement' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('version 7');

    const latest = { ...reference, currentVersion: 8 };
    list.mockResolvedValue({ items: [latest] });
    if (outcome === 'stale') {
      rotate.mockRejectedValueOnce(
        new ApiCallError(409, CANARY, { code: 'vault_version_conflict', details: latest })
      );
    } else {
      rotate.mockResolvedValueOnce(latest);
    }
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(rotate).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: REFERENCE_ID, expectedVersion: 7, material: CANARY })
    );
    await screen.findByText(/version 8 · active/);
    expect(list).toHaveBeenCalledTimes(2);
    expect(rotate.mock.invocationCallOrder[0]).toBeLessThan(list.mock.invocationCallOrder[1]!);
    expect(rotate).toHaveBeenCalledTimes(1);
    expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
    if (outcome === 'stale') {
      expect(screen.getByText(/credential changed/i)).toBeVisible();
      expect(screen.queryByText(/Shared MCP Vault updated/)).not.toBeInTheDocument();
    } else {
      expect(screen.getByText(/Shared MCP Vault updated/)).toBeVisible();
    }
    expect(material).toHaveValue('');
    expect(document.body.textContent).not.toContain(CANARY);
    for (const store of [cache.getMutationCache(), cache.getQueryCache()]) {
      expect(JSON.stringify(store.getAll().map((entry) => entry.state))).not.toContain(CANARY);
    }
  }
);

it('creates Server material only through transient input and excludes it from caches and rendering', async () => {
  const { operations, cache } = setup();
  await waitFor(() => expect(cache.getQueryState(['core', 'meta'])?.status).toBe('success'));
  const material = await screen.findByLabelText('Shared MCP secret value');
  await waitFor(() => expect(material).toBeEnabled());
  await userEvent.type(material, CANARY);
  await userEvent.click(screen.getByRole('button', { name: 'Add shared MCP secret' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(operations['vault.server-mcp-secret-create']).toHaveBeenCalledWith(
      expect.objectContaining({ material: CANARY })
    )
  );
  await waitFor(() => expect(material).toHaveValue(''));
  const retained = JSON.stringify([
    cache
      .getQueryCache()
      .getAll()
      .map((entry) => entry.state),
    cache
      .getMutationCache()
      .getAll()
      .map((entry) => entry.state),
  ]);
  expect(retained).not.toContain(CANARY);
  expect(document.body.textContent).not.toContain(CANARY);
});

it('uses the existing Server grant narrowing command and requires explicit replacement binding', async () => {
  const { operations } = setup();
  await screen.findByRole('button', { name: 'Narrow grant' });
  await userEvent.click(screen.getByRole('button', { name: /Shared grant Agent/ }));
  await userEvent.click(await screen.findByRole('option', { name: 'Reviewer' }));
  await userEvent.click(screen.getByRole('button', { name: 'Narrow grant' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(operations['vault.server-mcp-grant-narrow']).toHaveBeenCalledWith(
      expect.objectContaining({
        grantId: GRANT_ID,
        constraints: { targetAgentId: 'agent_review' },
      })
    )
  );
});

it('clears submitted material after an uncertain failure and refreshes without replay', async () => {
  const { operations, cache } = setup();
  const material = await screen.findByLabelText('Shared MCP secret value');
  await waitFor(() => expect(material).toBeEnabled());
  operations['vault.server-mcp-secret-create'].mockRejectedValueOnce(new Error(CANARY));
  await userEvent.type(material, CANARY);
  await userEvent.click(screen.getByRole('button', { name: 'Add shared MCP secret' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(operations['vault.server-mcp-secret-create']).toHaveBeenCalledTimes(1)
  );
  await waitFor(() => expect(material).toHaveValue(''));
  expect(await screen.findByRole('button', { name: 'Add shared MCP secret' })).toBeDisabled();
  expect(
    JSON.stringify(
      cache
        .getMutationCache()
        .getAll()
        .map((entry) => entry.state)
    )
  ).not.toContain(CANARY);
  await userEvent.click(screen.getByRole('button', { name: 'Refresh shared MCP secrets' }));
  await waitFor(() =>
    expect(operations['vault.server-mcp-reference-list']).toHaveBeenCalledTimes(2)
  );
  expect(operations['vault.server-mcp-secret-create']).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain(CANARY);
});

it('clears transient material and removes mutation controls after current authority is lost', async () => {
  const { operations, cache } = setup();
  const material = await screen.findByLabelText('Shared MCP secret value');
  await waitFor(() => expect(material).toBeEnabled());
  await userEvent.type(material, CANARY);
  operations['vault.server-mcp-reference-list'].mockRejectedValueOnce(
    new ApiCallError(403, CANARY)
  );
  await cache.invalidateQueries({ queryKey: ['settings', 'server-mcp-vault'] });
  await screen.findByText('Access denied. Current administrator authority is required.');
  expect(screen.queryByLabelText('Shared MCP secret value')).not.toBeInTheDocument();
  expect(
    JSON.stringify(
      cache
        .getQueryCache()
        .getAll()
        .map((entry) => entry.state)
    )
  ).not.toContain(CANARY);
  expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
});

it.each(['Create grant', 'Narrow grant'])(
  'rejects secret-shaped restrictions before %s enters mutation retention',
  async (name) => {
    const { operations, cache } = setup();
    await screen.findByRole('button', { name: 'Narrow grant' });
    const canary = 'ghp_FAKE_2b92';
    await userEvent.type(screen.getByLabelText('Shared grant expiry (UTC)'), canary);
    await userEvent.click(screen.getByRole('button', { name }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Grant restriction fields are invalid.'
    );
    expect(operations['vault.server-mcp-grant-create']).not.toHaveBeenCalled();
    expect(operations['vault.server-mcp-grant-narrow']).not.toHaveBeenCalled();
    expect(cache.getMutationCache().getAll()).toHaveLength(0);
    expect(screen.getByLabelText('Shared grant expiry (UTC)')).toHaveValue('');
    expect(document.body.textContent).not.toContain(canary);
  }
);

it('does not expose AgentSession input and sends no session value on grant create or narrow', async () => {
  const { operations } = setup();
  await screen.findByRole('button', { name: 'Narrow grant' });
  expect(screen.queryByLabelText('Shared grant AgentSession')).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: /Shared grant Agent/ }));
  await userEvent.click(await screen.findByRole('option', { name: 'Reviewer' }));
  await userEvent.click(screen.getByRole('button', { name: 'Create grant' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(operations['vault.server-mcp-grant-create']).toHaveBeenCalled());
  expect(operations['vault.server-mcp-grant-create'].mock.calls[0][0]).not.toHaveProperty(
    'targetLaunchId'
  );
  await userEvent.click(screen.getByRole('button', { name: 'Narrow grant' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(operations['vault.server-mcp-grant-narrow']).toHaveBeenCalled());
  expect(
    operations['vault.server-mcp-grant-narrow'].mock.calls[0][0].constraints
  ).not.toHaveProperty('targetLaunchId');
});
