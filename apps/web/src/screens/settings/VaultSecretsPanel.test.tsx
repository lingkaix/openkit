import {
  CreateWorkspaceVaultGrantRequestSchema,
  NarrowWorkspaceVaultGrantRequestSchema,
} from '@openkit/app-api-schemas';
import { type CoreClient, createCoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { VaultSecretsPanel } from './VaultSecretsPanel';

const SECRET = 'ghp_fake_test_only_canary';
const reference = {
  referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
  secretKind: 'github-token',
  currentVersion: 1,
  status: 'active',
};
const grant = {
  grantId: 'grant_00000000-0000-7304-a220-7c8803035355',
  vaultReferenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
  status: 'active',
  targetAgentId: 'agent_review',
  targetLaunchId: null,
  targetCapabilityId: null,
  allowedInjectionPaths: ['gateway-only'],
  lifetime: 'workspace',
  expiresAt: '2099-01-01T00:00:00.000Z',
  approvalId: null,
  policyDecisionId: null,
};

/** Render the production secret form with observable network and cache boundaries. */
function setup() {
  const operations = {
    'workspace.resources': vi.fn().mockResolvedValue({
      agents: [
        { id: 'agent_review', name: 'Reviewer', status: 'enabled' },
        { id: 'agent_selected', name: 'Selected reviewer', status: 'enabled' },
      ],
    }),
    'vault.reference-list': vi.fn().mockResolvedValue({ items: [reference] }),
    'vault.grant-list': vi.fn().mockResolvedValue({
      items: [grant],
    }),
    'vault.secret-create': vi.fn().mockResolvedValue({ ...reference, material: SECRET }),
    'vault.secret-rotate': vi.fn().mockResolvedValue(reference),
    'vault.secret-revoke': vi
      .fn()
      .mockResolvedValue({ ...reference, status: 'revoked', keptByTurns: [] }),
    'vault.grant-create': vi
      .fn()
      .mockResolvedValue({ grantId: 'grant_00000000-0000-7384-bb27-4e38ade00776' }),
    'vault.grant-revoke': vi.fn().mockResolvedValue({ status: 'revoked', keptByTurns: [] }),
    'vault.grant-narrow': vi.fn().mockResolvedValue({}),
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider
        client={{ core: { meta: async () => ({}) }, operations } as unknown as CoreClient}
      >
        <VaultSecretsPanel workspaceId="ws_00000000-0000-7000-8000-000000000001" />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { operations, cache, ...view };
}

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
      expect(operations['vault.grant-create']).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        referenceId: reference.referenceId,
        targetAgentId: 'agent_selected',
        expiresAt: '2098-01-01T00:00:00.000Z',
      })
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
    await screen.findByText(/Vault request failed/);
    expect(cacheBytes(cache)).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain(SECRET);
    expect(
      screen.getByRole('button', {
        name: 'Narrow grant',
      })
    ).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }));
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
      expect(operations['vault.grant-narrow']).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        grantId: grant.grantId,
        constraints: { expiresAt: '2098-01-01T00:00:00.000Z' },
      })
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
      expect(operations['vault.secret-create']).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        secretKind: 'github-token',
        material: SECRET,
      })
    );
    expect(field).toHaveValue('');
    expect(document.body.textContent).not.toContain(SECRET);
    expect(cacheBytes(cache)).not.toContain(SECRET);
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
      expect(operations['vault.secret-rotate']).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
        material: SECRET,
      })
    );
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Create grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-create']).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
      })
    );
    await userEvent.click(screen.getByRole('button', { name: 'Revoke credential' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.secret-revoke']).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
      })
    );
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Revoke grant',
      })
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-revoke']).toHaveBeenCalledWith({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        grantId: 'grant_00000000-0000-7304-a220-7c8803035355',
      })
    );
    expect(cacheBytes(cache)).not.toContain(SECRET);
  });
  it('names the Turns whose Worker keeps a withdrawn credential', async () => {
    const { operations } = setup();
    const turnId = 'tu_00000000-0000-7000-8000-000000000003';
    const threadId = 'th_00000000-0000-7000-8000-000000000002';
    operations['vault.grant-revoke'].mockResolvedValue({
      status: 'revoked',
      keptByTurns: [{ threadId, turnId }],
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke grant' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      `keeps it until its Sandbox stops: Turn ${turnId} of Thread ${threadId}. If a Turn is still running, you can stop it. After the end of a Turn, OpenKit stops its Sandbox by itself when the Host is connected.`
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
    await screen.findByText(/Vault request failed/);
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
});

it.each([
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
    expect(screen.getByLabelText('Grant expiry (UTC)')).toHaveValue('');
    expect(screen.getByLabelText('Secret value')).toHaveValue('');
    expect(document.body.textContent).not.toContain(SECRET);
  }
);
