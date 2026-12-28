import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { DECLARATION_DIGEST, sampleProposal, WORKSPACE_A } from './outside-systems-test-support';
import { ServerVaultSecretsPanel } from './ServerVaultSecretsPanel';

const REFERENCE_ID = allocateEntityId('vault');
const GRANT_ID = allocateEntityId('grant');
const CANARY = 'ghp_FAKE_f227';
/** Observe credential exposure of secret input and the existing Server administration commands. */
function setup(rotation = false) {
  const reference = {
    referenceId: REFERENCE_ID,
    status: 'active',
    currentVersion: rotation ? 7 : 1,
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
    'administration.connector-list': vi.fn().mockResolvedValue({ revision: 4, entries: [] }),
    'administration.connector-inspect': vi.fn(),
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
        <MemoryRouter>
          <ServerVaultSecretsPanel />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { operations, cache, reference, grant, ...mounted };
}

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

// A-VLT-12, A-VLT-32 and A-MED-8. Replacing a secret does not confirm an account.
function rotationSetup(inspectedRevision = 4) {
  const fixture = setup(true);
  const { operations, grant, reference } = fixture;
  const workers = allocateEntityId('grant');
  const unbound = allocateEntityId('grant');
  const { entryId, endpoint, declaration } = sampleProposal();
  const connection = {
    kind: 'http-openapi',
    connectionId: 'issue-tracker-main',
    endpoint,
    accountId: 'team',
    connectionValues: {},
    workspaceIds: [WORKSPACE_A.id],
  };
  const entry = {
    id: entryId,
    removed: false,
    currentDigest: DECLARATION_DIGEST,
    binding: {
      revision: 2,
      enabled: true,
      connection: {
        ...connection,
        audiences: { people: true, workers: true },
        grants: { people: { secret: GRANT_ID }, workers: { secret: workers } },
      },
    },
  };
  operations['administration.connector-list'].mockResolvedValue({ revision: 4, entries: [entry] });
  operations['administration.connector-inspect'].mockResolvedValue({
    revision: inspectedRevision,
    entry,
    versions: [
      { entryId, digest: DECLARATION_DIGEST, createdAt: '2026-01-01T00:00:00.000Z', declaration },
    ],
  });
  const grants = [grant, { ...grant, grantId: workers }, { ...grant, grantId: unbound }];
  operations['vault.server-mcp-grant-list'].mockResolvedValue({ items: grants });
  const rotate = operations['vault.server-mcp-secret-rotate'];
  const current = { ...reference, currentVersion: 8 };
  function update(ended = [workers, unbound]) {
    operations['vault.server-mcp-reference-list'].mockResolvedValue({ items: [current] });
    operations['vault.server-mcp-grant-list'].mockResolvedValue({
      items: grants.map((item) =>
        ended.includes(item.grantId) ? { ...item, status: 'revoked' } : item
      ),
    });
  }
  return { ...fixture, rotate, update, current, workers, unbound, connection };
}

async function replaceValue() {
  const field = screen.getByLabelText('Shared MCP secret value');
  await userEvent.type(field, CANARY);
  await userEvent.click(screen.getByRole('button', { name: 'Save replacement' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('Replace version 7');
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(field).toHaveValue(''));
}

function noMaterial(cache: QueryClient) {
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
  expect(retained.includes(CANARY)).toBe(false);
  expect(document.body.innerHTML.includes(CANARY)).toBe(false);
  expect(screen.getByLabelText('Shared MCP secret value')).toHaveValue('');
}

it.each(['version changes', 'selection disappears'])(
  'stops the open replacement without saving when the %s',
  async (change) => {
    const { operations, rotate, cache, current } = rotationSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Rotate' }));
    await screen.findByText(/Replacing .*version 7/);
    await userEvent.type(screen.getByLabelText('Shared MCP secret value'), CANARY);
    await userEvent.click(screen.getByRole('button', { name: 'Save replacement' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Replace version 7');
    operations['vault.server-mcp-reference-list'].mockResolvedValue({
      items: change === 'version changes' ? [current] : [],
    });
    await act(() => cache.invalidateQueries({ queryKey: ['settings', 'server-mcp-vault'] }));
    expect(
      await screen.findByText(/This secret changed\. Review the current inventory/)
    ).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save replacement' })).toBeDisabled();
    expect(rotate).not.toHaveBeenCalled();
    expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
    noMaterial(cache);
  }
);

async function expectInventoryAfterReplacement({
  operations,
  rotate,
}: ReturnType<typeof rotationSetup>) {
  expect(await screen.findByText(/version 8.*active/i)).toBeVisible();
  const reads = operations['vault.server-mcp-reference-list'].mock.invocationCallOrder;
  expect(reads.some((order) => order > rotate.mock.invocationCallOrder[0]!)).toBe(true);
  expect(operations['vault.server-mcp-secret-create']).not.toHaveBeenCalled();
}

it('confirms only the reviewed account and identifies ended permissions from current bindings', async () => {
  const fixture = rotationSetup();
  const { rotate, update, current, unbound, workers, connection, cache } = fixture;
  rotate.mockImplementationOnce(async () => {
    update();
    return { ...current, endedConnectorGrantIds: [workers, unbound] };
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Rotate' }));
  const people = await screen.findByRole('switch', {
    name: /account team for issue-tracker \(people\)/i,
  });
  const worker = screen.getByRole('switch', {
    name: /account team for issue-tracker \(workers\)/i,
  });
  expect(people).not.toBeChecked();
  expect(worker).not.toBeChecked();
  expect(screen.getAllByRole('switch', { name: /replacement still use account/i })).toHaveLength(2);
  await userEvent.click(people);
  await replaceValue();
  expect(await screen.findByText(/Permissions ended/i)).toBeVisible();
  expect(screen.getByText(/Secret replaced\. Saved version 8\./)).toBeVisible();
  await expectInventoryAfterReplacement(fixture);
  expect(rotate).toHaveBeenCalledTimes(1);
  const input = rotate.mock.calls[0]![0];
  expect(input.material === CANARY).toBe(true);
  expect(input.expectedVersion).toBe(7);
  expect(input.referenceId).toBe(REFERENCE_ID);
  expect(input.confirmedAccounts).toEqual([
    {
      grantId: GRANT_ID,
      connectorTarget: {
        entryId: 'issue-tracker',
        versionDigest: DECLARATION_DIGEST,
        slot: 'secret',
        audience: 'people',
        authentication: { kind: 'header', headerName: 'Authorization', scheme: 'bearer' },
        connection,
      },
    },
  ]);
  expect(document.body.textContent).toContain(unbound);
  expect(document.body.textContent).toContain('issue-tracker');
  expect(screen.getByRole('link', { name: /Outside systems/i })).toBeVisible();
  noMaterial(cache);
});

it.each(['stale', 'unknown endings', 'lost reply'])(
  'reports %s without replaying the replacement',
  async (outcome) => {
    const fixture = rotationSetup();
    const { rotate, update, current, cache, workers, unbound } = fixture;
    rotate.mockImplementationOnce(async () => {
      update([GRANT_ID, workers, unbound]);
      if (outcome === 'stale')
        throw new ApiCallError(409, CANARY, {
          code: 'vault_version_conflict',
          details: { currentVersion: 8, endedConnectorGrantIds: [] },
        });
      if (outcome === 'lost reply') throw new Error(CANARY);
      return { ...current, endedConnectorGrantIds: null };
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Rotate' }));
    await replaceValue();
    await waitFor(() => expect(rotate).toHaveBeenCalledTimes(1));
    const input = rotate.mock.calls[0]![0];
    if (outcome === 'lost reply') {
      expect(
        await screen.findByText(/outcome unknown|outcome is (?:not known|unknown)/i)
      ).toBeVisible();
      expect(document.body.textContent).toContain(input.requestId);
      await userEvent.click(screen.getByRole('button', { name: /Refresh shared MCP secrets/i }));
      expect(await screen.findByText(/version 8.*active/i)).toBeVisible();
      expect(document.body.textContent).toContain(input.requestId);
      expect(screen.getByText(/outcome unknown|outcome is (?:not known|unknown)/i)).toBeVisible();
    } else if (outcome === 'stale') {
      expect(await screen.findByText(/Someone else replaced this secret\./)).toBeVisible();
      await expectInventoryAfterReplacement(fixture);
      expect(screen.queryByText(/Secret replaced\.|Shared MCP Vault updated/)).toBeNull();
      expect(input.referenceId).toBe(REFERENCE_ID);
      expect(input.material === CANARY).toBe(true);
    } else {
      expect(await screen.findByText(/Which permissions ended is not known\./)).toBeVisible();
    }
    expect(document.body.textContent).not.toMatch(
      /no permissions (?:were )?ended|nothing ended|permissions ended:\s*(?:none|0)/i
    );
    expect(input.expectedVersion).toBe(7);
    expect(input.confirmedAccounts ?? []).toEqual([]);
    expect(rotate).toHaveBeenCalledTimes(1);
    noMaterial(cache);
  }
);

it('does not attribute a permission to a connection when inspection disagrees with the list', async () => {
  const { operations, rotate, update, current, cache, workers, unbound } = rotationSetup(5);
  const inspect = operations['administration.connector-inspect'];
  rotate.mockImplementationOnce(async () => {
    update([GRANT_ID, workers, unbound]);
    return { ...current, endedConnectorGrantIds: [GRANT_ID, workers, unbound] };
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Rotate' }));
  await waitFor(() => expect(inspect).toHaveBeenCalled());
  expect(screen.queryByRole('switch', { name: /replacement still use account/i })).toBeNull();
  await replaceValue();
  expect(await screen.findByText(/Permissions ended/i)).toBeVisible();
  expect(rotate.mock.calls[0]![0].confirmedAccounts ?? []).toEqual([]);
  expect(document.body.textContent).not.toContain('issue-tracker');
  expect(document.body.textContent).toMatch(new RegExp(`${GRANT_ID}|not known`, 'i'));
  noMaterial(cache);
});
