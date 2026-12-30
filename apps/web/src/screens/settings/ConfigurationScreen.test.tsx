import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { ConfigurationScreen } from './ConfigurationScreen';
import {
  type ConfigEntityKey,
  configKeyId,
  serverConfigKey,
  workspaceConfigKey,
} from './config-draft';

const TIMESTAMP = '2026-12-28T00:00:00.000Z';
const TARGET_GEN = 'sha256:0000000000000000000000000000000000000000000000000000000000000001';
const REV_1 = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const REV_2 = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
const REV_PROVIDER_1 = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
const REV_OTHER = 'sha256:4444444444444444444444444444444444444444444444444444444444444444';
const REV_ACK = 'sha256:5555555555555555555555555555555555555555555555555555555555555555';

const SERVER_KEY = serverConfigKey('server.runtime');
const PROVIDER_KEY = serverConfigKey('provider', 'openai');

function summaryFor(key: ConfigEntityKey, revisionId: string, removed = false) {
  const version = key.kind === 'provider' || key.kind === 'agent' ? 2 : 1;
  return {
    key,
    revisionId,
    predecessorId: null,
    documentDigest: revisionId,
    documentVersion: version,
    schemaVersion: version,
    origin: 'publication' as const,
    removed,
    publishedAt: TIMESTAMP,
    decisionId: 'dec_1',
    auditEventId: 'aud_1',
    reason: null,
  };
}

function readResponse(
  key: ConfigEntityKey,
  revisionId: string | null,
  document: Record<string, unknown> | null,
  targetGeneration = TARGET_GEN
) {
  return {
    key,
    targetGeneration,
    currentRevisionId: revisionId,
    readSet: { expectedRevision: revisionId, targetGeneration, dependencies: [] },
    selectedRevision: revisionId ? summaryFor(key, revisionId, false) : null,
    document,
  };
}

function applyResponse(
  key: ConfigEntityKey,
  revisionId: string,
  extra?: {
    horizons?: Array<{
      fieldPath: string;
      horizon: 'immediate' | 'turn-admission' | 'sandbox-quiescence' | 'process-restart';
    }>;
    warnings?: Array<{ path: string; key: string; message: string }>;
  }
) {
  return {
    outcome: 'active' as const,
    key,
    revisionId,
    predecessorId: REV_1,
    documentDigest: revisionId,
    readSet: { expectedRevision: revisionId, targetGeneration: TARGET_GEN, dependencies: [] },
    removed: false,
    decisionId: 'dec_2',
    auditEventId: 'aud_2',
    publishedAt: TIMESTAMP,
    horizons: extra?.horizons ?? [{ fieldPath: 'defaults', horizon: 'immediate' as const }],
    warnings: extra?.warnings ?? [],
    replayed: false,
  };
}

const DEFAULT_LIST = {
  targetGeneration: TARGET_GEN,
  items: [summaryFor(SERVER_KEY, REV_1), summaryFor(PROVIDER_KEY, REV_PROVIDER_1)],
};

const DEFAULT_SERVER_DOC = {
  schemaVersion: 1,
  defaults: { defaultAgentId: 'pi' },
};

const DEFAULT_PROVIDER_DOC = {
  schemaVersion: 2,
  id: 'openai',
  displayName: 'OpenAI',
  kind: 'direct',
  models: ['gpt-5'],
  credentialSource: { kind: 'vault-key', secretRef: 'vault://vault_1' },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeClient(
  listConfigs: CoreClient['operations']['config.list'] = vi.fn().mockResolvedValue(DEFAULT_LIST)
): CoreClient {
  return {
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({ items: [] }),
      'config.list': listConfigs,
      'config.read': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => {
        if (key.kind === 'provider') {
          return readResponse(key, REV_PROVIDER_1, DEFAULT_PROVIDER_DOC);
        }
        return readResponse(key, REV_1, DEFAULT_SERVER_DOC);
      }),
      'config.validate': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) => ({
        valid: true,
        key,
        targetGeneration: TARGET_GEN,
        documentDigest: REV_2,
        warnings: [],
        horizons: [{ fieldPath: 'defaults', horizon: 'immediate' as const }],
        unavailableDependents: [],
        widening: false,
        nonLockoutOk: true,
        errors: [],
      })),
      'config.apply': vi
        .fn()
        .mockImplementation(async ({ key }: { key: ConfigEntityKey }) => applyResponse(key, REV_2)),
      'runtime.schemas': vi.fn().mockResolvedValue({
        schemas: [
          {
            kind: 'server.runtime',
            title: 'Server runtime configuration',
            schema: { type: 'object', properties: { defaults: { type: 'object' } } },
          },
          {
            kind: 'provider',
            title: 'Provider profile configuration',
            schema: { type: 'object', properties: { kind: { type: 'string' } } },
          },
        ],
      }),
    },
  } as unknown as CoreClient;
}

function renderScreen(client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <ConfigurationScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...rendered, queryClient };
}

beforeEach(() => {
  localStorage.clear();
});

const WORKSPACE_ALPHA_ID = 'ws_00000000-0000-7000-8000-000000000001';
const WORKSPACE_BETA_ID = 'ws_00000000-0000-7000-8000-000000000002';

function makeWorkspaceAdmission(id: string, name: string) {
  return {
    membershipStatus: 'active' as const,
    accessCause: 'membership' as const,
    isOwner: true,
    membershipRevision: 1,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    registryRevision: 1,
    workspace: {
      id,
      name,
      kind: 'general' as const,
      status: 'active' as const,
      counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
  };
}

// A-EVO-17, A-SUP-4. Editing a name is not a decision to supply a connector.
it.each([false, true])(
  'keeps the original Agent selection on an unrelated edit (confirmed=%s)',
  async (confirmed) => {
    const key = serverConfigKey('agent', 'reports');
    const doc = {
      schemaVersion: 2,
      id: 'reports',
      displayName: 'Reports',
      connectors: ['ledger'],
      models: { preferredLogicalModelId: 'main', allowedLogicalModelIds: ['main'] },
      runtime: {
        kind: 'future',
        adapter: 'future',
        image: { kind: 'reference', ref: 'fixture:1', pullPolicy: 'if-not-present' },
        binaries: [{ id: 'node', path: '/usr/local/bin/node' }],
      },
      ...(confirmed ? { requiredFeatures: ['openkit.agent-connectors.v1'] } : {}),
    };
    const listConfigs = vi
      .fn()
      .mockImplementation(async ({ scopeKind }: { scopeKind: string }) =>
        scopeKind === 'server'
          ? { targetGeneration: TARGET_GEN, items: [summaryFor(key, REV_1)] }
          : { targetGeneration: TARGET_GEN, items: [] }
      );
    const client = makeClient(listConfigs);
    vi.mocked(client.operations['config.read']).mockResolvedValue(readResponse(key, REV_1, doc));
    const apply = vi.mocked(client.operations['config.apply']);
    apply.mockResolvedValue(applyResponse(key, REV_2));
    renderScreen({
      ...client,
      operations: {
        ...client.operations,
        'workspace.list': vi
          .fn()
          .mockResolvedValue({ items: [makeWorkspaceAdmission(WORKSPACE_ALPHA_ID, 'Alpha')] }),
        'administration.connector-list': vi.fn().mockResolvedValue({ entries: [], revision: 2 }),
        'administration.connector-worker-check': vi.fn().mockResolvedValue({
          workspaceId: WORKSPACE_ALPHA_ID,
          agentId: 'reports',
          selections: confirmed ? [{ entryId: 'ledger', usable: true }] : [],
        }),
      },
    });
    const editor = await screen.findByRole('textbox', { name: 'Agent · reports source' });
    const warning = screen.queryByText(/listed but not in use/i);
    expect(apply).not.toHaveBeenCalled();
    const content = (editor as HTMLTextAreaElement).value.replace('Reports', 'Daily reports');
    fireEvent.change(editor, { target: { value: content } });
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[0]).toMatchObject({
      key,
      expectedReadSet: { expectedRevision: REV_1, targetGeneration: TARGET_GEN, dependencies: [] },
      text: content,
      remove: false,
    });
    if (confirmed) expect(warning).toBeNull();
    else expect(warning).not.toBeNull();
  }
);

it('uses live administration.connector-worker-check, preserves JSONC comments on confirmation, and rechecks after save', async () => {
  const key = serverConfigKey('agent', 'ops');
  const doc = {
    schemaVersion: 2,
    id: 'ops',
    displayName: 'Ops Worker',
    connectors: ['stale-system'],
  };
  const listConfigs = vi
    .fn()
    .mockImplementation(async ({ scopeKind }: { scopeKind: string }) =>
      scopeKind === 'server'
        ? { targetGeneration: TARGET_GEN, items: [summaryFor(key, REV_1)] }
        : { targetGeneration: TARGET_GEN, items: [] }
    );
  const client = makeClient(listConfigs);
  vi.mocked(client.operations['config.read']).mockResolvedValue(readResponse(key, REV_1, doc));
  const apply = vi.mocked(client.operations['config.apply']);
  apply.mockResolvedValue(applyResponse(key, REV_2));
  const workerCheck = vi
    .fn()
    .mockResolvedValueOnce({
      workspaceId: WORKSPACE_ALPHA_ID,
      agentId: 'ops',
      selections: [
        { entryId: 'stale-system', usable: false },
        { entryId: 'orders', usable: true },
      ],
    })
    .mockResolvedValue({
      workspaceId: WORKSPACE_ALPHA_ID,
      agentId: 'ops',
      selections: [{ entryId: 'orders', usable: true }],
    });
  renderScreen({
    ...client,
    operations: {
      ...client.operations,
      'workspace.list': vi.fn().mockResolvedValue({
        items: [
          makeWorkspaceAdmission(WORKSPACE_ALPHA_ID, 'Alpha'),
          makeWorkspaceAdmission(WORKSPACE_BETA_ID, 'Beta'),
        ],
      }),
      'administration.connector-list': vi.fn().mockResolvedValue({
        revision: 4,
        entries: [
          {
            id: 'orders',
            currentDigest: `sha256:${'a'.repeat(64)}`,
            removed: false,
            binding: {
              enabled: true,
              revision: 1,
              connection: {
                kind: 'http-openapi',
                connectionId: 'orders-main',
                endpoint: 'https://orders.example.test',
                accountId: 'team',
                connectionValues: {},
                workspaceIds: [WORKSPACE_ALPHA_ID],
                audiences: { people: true, workers: true },
                grants: {},
              },
            },
          },
        ],
      }),
      'administration.connector-worker-check': workerCheck,
    },
  });

  await screen.findByText('Outside systems for Ops Worker');
  await waitFor(() =>
    expect(workerCheck).toHaveBeenCalledWith({
      workspaceId: WORKSPACE_ALPHA_ID,
      agentId: 'ops',
    })
  );
  expect(await screen.findByText(/Not ready for Workers in Alpha: stale-system/i)).toBeVisible();
  expect(screen.getByText('Available to Workers in Alpha')).toBeVisible();
  expect(screen.getByText(/These systems are listed but not in use/i)).toBeVisible();

  const editor = screen.getByRole('textbox', { name: 'Agent · ops source' }) as HTMLTextAreaElement;
  fireEvent.change(editor, {
    target: {
      value:
        '{\n  // Preserve operator comment\n  "schemaVersion": 2,\n  "id": "ops",\n  "displayName": "Ops Worker",\n  "connectors": ["stale-system"]\n}\n',
    },
  });

  await userEvent.click(screen.getByRole('switch', { name: 'stale-system' }));
  await userEvent.click(screen.getByRole('switch', { name: 'orders' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm these systems' }));
  expect(screen.getByText('Confirmed')).toBeVisible();

  // Editing the connector list after confirmation invalidates consent even if openkit.agent-connectors.v1 stays present.
  const tamperedDraft = editor.value.replace('"orders"', '"other-system"');
  fireEvent.change(editor, { target: { value: tamperedDraft } });
  expect(screen.getByText('Needs confirmation')).toBeVisible();
  expect(screen.queryByText('Confirmed')).not.toBeInTheDocument();
  expect(
    screen.getByText(
      'Outside systems changed in this draft. Confirm the listed systems below before saving.'
    )
  ).toBeVisible();
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  expect(apply).not.toHaveBeenCalled();

  // Restore `orders` and re-confirm explicitly before saving.
  await userEvent.click(screen.getByRole('switch', { name: 'other-system' }));
  await userEvent.click(screen.getByRole('switch', { name: 'orders' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm these systems' }));
  expect(screen.getByText('Confirmed')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled();

  // Toggling a confirmed switch off edits the draft directly, invalidates confirmation, and blocks Save.
  await userEvent.click(screen.getByRole('switch', { name: 'orders' }));
  expect(screen.getByRole('switch', { name: 'orders' })).not.toBeChecked();
  expect(editor.value).toContain('"connectors": []');
  expect(editor.value).not.toContain('"openkit.agent-connectors.v1"');
  expect(screen.getByText('Needs confirmation')).toBeVisible();
  expect(screen.queryByText('Confirmed')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  expect(apply).not.toHaveBeenCalled();

  // Switch `orders` back on and confirm before saving.
  await userEvent.click(screen.getByRole('switch', { name: 'orders' }));
  expect(screen.getByRole('switch', { name: 'orders' })).toBeChecked();
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: 'Confirm these systems' }));
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled();
  await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));

  await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  const saved = apply.mock.calls[0]?.[0]?.text ?? '';
  expect(saved).toContain('// Preserve operator comment');
  expect(saved).toContain('"orders"');
  expect(saved).not.toContain('"stale-system"');
  expect(saved).not.toContain('"other-system"');
  expect(saved).toContain('"openkit.agent-connectors.v1"');
  await waitFor(() => expect(workerCheck).toHaveBeenCalledTimes(2));
});

it.each([
  ['plain duplicate', '"connectors": ["alpha"],\n  "connectors": ["beta"]'],
  ['escaped duplicate', '"connectors": ["alpha"],\n  "connec\\u0074ors": ["beta"]'],
])(
  'refuses structured outside-systems confirmation on %s connectors key, keeps the draft untouched, and lets the admin repair it',
  async (_label, duplicateLine) => {
    const key = serverConfigKey('agent', 'dup');
    const doc = {
      schemaVersion: 2,
      id: 'dup',
      displayName: 'Duplicate Agent',
      connectors: ['alpha'],
    };
    const listConfigs = vi
      .fn()
      .mockImplementation(async ({ scopeKind }: { scopeKind: string }) =>
        scopeKind === 'server'
          ? { targetGeneration: TARGET_GEN, items: [summaryFor(key, REV_1)] }
          : { targetGeneration: TARGET_GEN, items: [] }
      );
    const client = makeClient(listConfigs);
    vi.mocked(client.operations['config.read']).mockResolvedValue(readResponse(key, REV_1, doc));
    const apply = vi.mocked(client.operations['config.apply']);
    apply.mockResolvedValue(applyResponse(key, REV_2));
    renderScreen({
      ...client,
      operations: {
        ...client.operations,
        'workspace.list': vi
          .fn()
          .mockResolvedValue({ items: [makeWorkspaceAdmission(WORKSPACE_ALPHA_ID, 'Alpha')] }),
        'administration.connector-list': vi.fn().mockResolvedValue({ revision: 2, entries: [] }),
        'administration.connector-worker-check': vi.fn().mockResolvedValue({
          workspaceId: WORKSPACE_ALPHA_ID,
          agentId: 'dup',
          selections: [],
        }),
      },
    });

    const editor = (await screen.findByRole('textbox', {
      name: 'Agent · dup source',
    })) as HTMLTextAreaElement;
    const duplicateSource = `{\n  // Keep operator comment\n  "schemaVersion": 2,\n  "id": "dup",\n  "displayName": "Duplicate Agent",\n  ${duplicateLine}\n}\n`;
    fireEvent.change(editor, { target: { value: duplicateSource } });

    expect(await screen.findByText(/defines connectors more than once/i)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /Confirm no systems|Confirm these systems/i })
    ).not.toBeInTheDocument();
    expect(editor.value).toBe(duplicateSource);
    expect(apply).not.toHaveBeenCalled();

    const repaired =
      '{\n  // Keep operator comment\n  "schemaVersion": 2,\n  "id": "dup",\n  "displayName": "Duplicate Agent",\n  "connectors": ["beta"]\n}\n';
    fireEvent.change(editor, { target: { value: repaired } });
    await userEvent.click(await screen.findByRole('switch', { name: 'beta' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm no systems' }));
    expect(editor.value).toContain('"connectors": []');
    expect(editor.value).toContain('"openkit.agent-connectors.v1"');
    expect(editor.value).not.toContain('"beta"');
  }
);

it('never guesses Worker availability from connector-list when administration.connector-worker-check fails', async () => {
  const key = serverConfigKey('agent', 'ops');
  const doc = {
    schemaVersion: 2,
    id: 'ops',
    displayName: 'Ops Worker',
    connectors: ['orders'],
    requiredFeatures: ['openkit.agent-connectors.v1'],
  };
  const listConfigs = vi
    .fn()
    .mockImplementation(async ({ scopeKind }: { scopeKind: string }) =>
      scopeKind === 'server'
        ? { targetGeneration: TARGET_GEN, items: [summaryFor(key, REV_1)] }
        : { targetGeneration: TARGET_GEN, items: [] }
    );
  const client = makeClient(listConfigs);
  vi.mocked(client.operations['config.read']).mockResolvedValue(readResponse(key, REV_1, doc));
  const workerCheck = vi
    .fn()
    .mockRejectedValueOnce(new ApiCallError(503, 'Unavailable'))
    .mockResolvedValue({
      workspaceId: WORKSPACE_ALPHA_ID,
      agentId: 'ops',
      selections: [{ entryId: 'orders', usable: false }],
    });
  renderScreen({
    ...client,
    operations: {
      ...client.operations,
      'workspace.list': vi
        .fn()
        .mockResolvedValue({ items: [makeWorkspaceAdmission(WORKSPACE_ALPHA_ID, 'Alpha')] }),
      'administration.connector-list': vi.fn().mockResolvedValue({
        revision: 4,
        entries: [
          {
            id: 'orders',
            currentDigest: `sha256:${'a'.repeat(64)}`,
            removed: false,
            binding: {
              enabled: true,
              revision: 1,
              connection: {
                kind: 'http-openapi',
                connectionId: 'orders-main',
                endpoint: 'https://orders.example.test',
                accountId: 'team',
                connectionValues: {},
                workspaceIds: [WORKSPACE_ALPHA_ID],
                audiences: { people: true, workers: true },
                grants: {},
              },
            },
          },
        ],
      }),
      'administration.connector-worker-check': workerCheck,
    },
  });

  expect(
    await screen.findByText(
      /We couldn’t check which systems are available\. Your selection hasn’t changed\./i
    )
  ).toBeVisible();
  expect(screen.queryByText(/Available to Workers/i)).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Not ready for Workers in Alpha')).toBeVisible();
  expect(screen.getByText(/Not ready for Workers in Alpha: orders/i)).toBeVisible();
});

it('allows confirming an explicit empty outside-systems list and keeps selection unchanged if connector listing fails', async () => {
  const key = serverConfigKey('agent', 'empty');
  const doc = {
    schemaVersion: 2,
    id: 'empty',
    displayName: 'Empty Agent',
  };
  const listConfigs = vi
    .fn()
    .mockImplementation(async ({ scopeKind }: { scopeKind: string }) =>
      scopeKind === 'server'
        ? { targetGeneration: TARGET_GEN, items: [summaryFor(key, REV_1)] }
        : { targetGeneration: TARGET_GEN, items: [] }
    );
  const client = makeClient(listConfigs);
  vi.mocked(client.operations['config.read']).mockResolvedValue(readResponse(key, REV_1, doc));
  const listConnectors = vi
    .fn()
    .mockRejectedValueOnce(new ApiCallError(503, 'Unavailable'))
    .mockResolvedValue({ revision: 2, entries: [] });
  const apply = vi.mocked(client.operations['config.apply']);
  apply.mockResolvedValue(applyResponse(key, REV_2));
  renderScreen({
    ...client,
    operations: {
      ...client.operations,
      'workspace.list': vi
        .fn()
        .mockResolvedValue({ items: [makeWorkspaceAdmission(WORKSPACE_ALPHA_ID, 'Alpha')] }),
      'administration.connector-list': listConnectors,
      'administration.connector-worker-check': vi.fn().mockResolvedValue({
        workspaceId: WORKSPACE_ALPHA_ID,
        agentId: 'empty',
        selections: [],
      }),
    },
  });

  expect(
    await screen.findByText(
      /We couldn’t check which systems are available\. Your selection hasn’t changed\./i
    )
  ).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Confirm no systems' })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm no systems' }));
  await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));

  await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  const saved = apply.mock.calls[0]?.[0]?.text ?? '';
  expect(saved).toContain('"connectors": []');
  expect(saved).toContain('"openkit.agent-connectors.v1"');
});

describe('Configuration settings', () => {
  it('preserves edits made after a save without replacing them from a background read', async () => {
    const client = makeClient();
    const { queryClient } = renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
    fireEvent.change(editor, { target: { value: '{"schemaVersion":1,"defaults":{}}' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(client.operations['config.read']).toHaveBeenCalledTimes(1);
    fireEvent.change(editor, {
      target: { value: '{"schemaVersion":1,"defaults":{"defaultAgentId":"codex"}}' },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(editor).toHaveValue('{"schemaVersion":1,"defaults":{"defaultAgentId":"codex"}}');
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
  });

  it('does not publish a late save into a replacement account cache', async () => {
    const client = makeClient();
    let finish!: (value: Awaited<ReturnType<CoreClient['operations']['config.apply']>>) => void;
    vi.mocked(client.operations['config.apply']).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { unmount, queryClient } = renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
    fireEvent.change(editor, { target: { value: '{"schemaVersion":1}' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const pending = queryClient
      .getMutationCache()
      .getAll()
      .find((item) => item.state.status === 'pending');
    unmount();
    queryClient.removeQueries({ queryKey: ['settings'] });
    const cacheKey = ['settings', 'configuration', 'entity', configKeyId(SERVER_KEY)];
    const current = readResponse(SERVER_KEY, REV_OTHER, { schemaVersion: 1 });
    queryClient.setQueryData(cacheKey, current);
    await act(async () => {
      finish(applyResponse(SERVER_KEY, REV_2));
    });
    await waitFor(() => expect(pending?.state.status).toBe('success'));
    expect(queryClient.getQueryData(cacheKey)).toEqual(current);
    expect(queryClient.getMutationCache().getAll()).toContain(pending);
  });

  it('shows located extension warnings and activation horizons after saving valid settings', async () => {
    const client = makeClient();
    vi.mocked(client.operations['config.apply']).mockResolvedValue(
      applyResponse(SERVER_KEY, REV_2, {
        horizons: [{ fieldPath: 'server', horizon: 'process-restart' }],
        warnings: [
          {
            path: 'extensions.futureOption',
            key: 'futureOption',
            message: 'Unknown key futureOption is ignored.',
          },
        ],
      })
    );
    renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
    fireEvent.change(editor, { target: { value: '{"schemaVersion":1}' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Configuration saved')).toBeInTheDocument();
    expect(screen.getByText('Restart required to take effect')).toBeInTheDocument();
    expect(
      screen.getByText('extensions.futureOption: Unknown key futureOption is ignored.')
    ).toBeInTheDocument();
  });

  it('lists Server and active Workspace settings grouped by scope and validates and saves atomically', async () => {
    const user = userEvent.setup();
    const wsKey = workspaceConfigKey(WORKSPACE_ALPHA_ID, 'workspace.settings');
    const listConfigs = vi
      .fn()
      .mockImplementation(async ({ scopeKind }: { scopeKind: string }) =>
        scopeKind === 'server'
          ? DEFAULT_LIST
          : { targetGeneration: TARGET_GEN, items: [summaryFor(wsKey, REV_1)] }
      );
    const client = makeClient(listConfigs);
    vi.mocked(client.operations['workspace.list']).mockResolvedValue({
      items: [makeWorkspaceAdmission(WORKSPACE_ALPHA_ID, 'Alpha')],
    });
    const { container } = renderScreen(client);

    expect(await screen.findByRole('region', { name: 'Server' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Workspaces' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Workspace settings · Alpha' })).toBeInTheDocument();
    const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });

    const draft = '{\n  // Comment\n  "schemaVersion": 1,\n  "defaults": {}\n}\n';
    fireEvent.change(editor, { target: { value: draft } });
    expect(container.querySelector('[data-jsonc-token="comment"]')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Validate draft' }));
    await waitFor(() =>
      expect(client.operations['config.validate']).toHaveBeenLastCalledWith({
        key: SERVER_KEY,
        expectedRevisionId: REV_1,
        text: draft,
        remove: false,
      })
    );
    expect(await screen.findByText('Draft is valid')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(client.operations['config.apply']).toHaveBeenCalledWith(
        expect.objectContaining({
          key: SERVER_KEY,
          expectedReadSet: {
            expectedRevision: REV_1,
            targetGeneration: TARGET_GEN,
            dependencies: [],
          },
          text: draft,
          remove: false,
          requestId: expect.any(String),
        })
      )
    );
    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.getByText('Configuration saved')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply saved configuration/i })).toBeNull();
  });

  it('keeps selection when discarding is cancelled, retains an unsaved draft across list hide/show, and opens another setting after confirmation', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
    fireEvent.change(editor, { target: { value: '// Draft\n{}' } });

    // Toggle the settings list hidden and visible again without losing the draft or refetching.
    await user.click(screen.getByRole('button', { name: 'Hide settings' }));
    expect(screen.getByRole('button', { name: 'Show settings' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(editor).toHaveValue('// Draft\n{}');
    await user.click(screen.getByRole('button', { name: 'Show settings' }));
    expect(screen.getByRole('button', { name: 'Hide settings' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    expect(editor).toHaveValue('// Draft\n{}');
    expect(client.operations['config.read']).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Provider · openai' }));
    expect(confirm).toHaveBeenCalledWith('Discard the unsaved configuration draft?');
    expect(editor).toHaveValue('// Draft\n{}');
    expect(screen.getByRole('button', { name: 'Server runtime' })).toHaveAttribute(
      'aria-current',
      'true'
    );
    expect(client.operations['config.read']).toHaveBeenCalledTimes(1);

    confirm.mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: 'Provider · openai' }));
    expect(await screen.findByRole('textbox', { name: 'Provider · openai source' })).toHaveValue(
      `${JSON.stringify(DEFAULT_PROVIDER_DOC, null, 2)}\n`
    );
    expect(screen.getByRole('heading', { name: 'Provider · openai' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Provider · openai' })).toHaveAttribute(
      'aria-current',
      'true'
    );
    expect(client.operations['config.read']).toHaveBeenLastCalledWith({
      key: PROVIDER_KEY,
    });
    expect(screen.getByRole('link', { name: 'Open Administration' })).toHaveAttribute(
      'href',
      '/settings/administration'
    );
    expect(screen.getByText(/Server Operation Agent/)).toBeInTheDocument();
  });

  it('shows access denied with retry and never asks for a server-admin token', async () => {
    const user = userEvent.setup();
    const listConfigs = vi.fn().mockRejectedValue(
      new ApiCallError(403, 'Current deployment administrator authority is required.', {
        code: 'deployment_admin_required',
      })
    );
    const client = makeClient(listConfigs);
    renderScreen(client);

    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show schema' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(listConfigs).toHaveBeenCalledTimes(2));
  });

  // A-STO-43 and DESIGN.md §9.12. A read cannot discard work or change its base.
  it('keeps a conflicting draft until the person reviews and explicitly accepts the latest setting', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const read = vi.mocked(client.operations['config.read']);
    const apply = vi.mocked(client.operations['config.apply']);
    const latestDoc = { schemaVersion: 1, defaults: { defaultAgentId: 'codex' } };
    const latest = readResponse(SERVER_KEY, REV_OTHER, latestDoc);
    apply.mockRejectedValueOnce(
      new ApiCallError(409, 'conflict', { code: 'config_revision_conflict' })
    );
    const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(true);
    renderScreen(client);
    const editor = () => screen.getByRole('textbox', { name: 'Server runtime source' });
    await screen.findByRole('textbox', { name: 'Server runtime source' });
    const draft = '{"schemaVersion":1,"defaults":{"defaultAgentId":"local"}}';
    fireEvent.change(editor(), { target: { value: draft } });
    read.mockResolvedValue(latest);
    const save = () => screen.getByRole('button', { name: 'Save settings' });
    await user.click(save());
    expect(await screen.findByText(/setting changed/i)).toBeVisible();
    expect(editor()).toHaveValue(draft);
    expect(apply.mock.calls[0]?.[0]).toMatchObject({
      text: draft,
      expectedReadSet: { expectedRevision: REV_1, targetGeneration: TARGET_GEN, dependencies: [] },
    });
    expect(save()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Reload setting' }));
    const discard = await screen.findByRole('button', { name: /discard edits and use latest/i });
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText(/latest revision/i)).toBeVisible();
    expect(document.body).toHaveTextContent('codex');
    expect(editor()).toHaveValue(draft);
    expect(save()).toBeDisabled();
    expect(apply).toHaveBeenCalledTimes(1);
    await user.click(discard);
    const expectedLatestText = `${JSON.stringify(latestDoc, null, 2)}\n`;
    await waitFor(() => expect(editor()).toHaveValue(expectedLatestText));
    const edited = expectedLatestText.replace('codex', 'edited');
    fireEvent.change(editor(), { target: { value: edited } });
    await user.click(save());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls[1]?.[0]).toMatchObject({
      text: edited,
      expectedReadSet: {
        expectedRevision: REV_OTHER,
        targetGeneration: TARGET_GEN,
        dependencies: [],
      },
    });
  });

  it.each(['clean', 'dirty'])(
    'keeps typing that starts after Reload setting on a %s editor',
    async (initial) => {
      const user = userEvent.setup();
      const client = makeClient();
      const read = vi.mocked(client.operations['config.read']);
      const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(true);
      const { queryClient } = renderScreen(client);
      const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
      if (initial === 'dirty') fireEvent.change(editor, { target: { value: '// First\n{}' } });
      const pending = deferred<Awaited<ReturnType<typeof read>>>();
      read.mockReturnValueOnce(pending.promise);
      await user.click(screen.getByRole('button', { name: 'Reload setting' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      const draft = '// Later typing\n{}';
      fireEvent.change(editor, { target: { value: draft } });
      await act(async () =>
        pending.resolve(readResponse(SERVER_KEY, REV_OTHER, { schemaVersion: 1, defaults: {} }))
      );
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      await waitFor(() => {
        expect(screen.getByRole('textbox', { name: 'Server runtime source' })).toHaveValue(draft);
        expect(screen.getByText(/setting changed/i)).toBeVisible();
      });
      expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
      expect(confirm).not.toHaveBeenCalled();
      expect(client.operations['config.apply']).not.toHaveBeenCalled();
    }
  );

  it.each(['old content', 'error'])(
    'ignores a superseded refresh that returns %s after the newer revision',
    async (outcome) => {
      const user = userEvent.setup();
      const client = makeClient();
      const read = vi.mocked(client.operations['config.read']);
      const { queryClient } = renderScreen(client);
      const name = 'Server runtime source';
      await screen.findByRole('textbox', { name });
      const slow = deferred<Awaited<ReturnType<typeof read>>>();
      const newerDoc = { schemaVersion: 1, defaults: { defaultAgentId: 'latest' } };
      read
        .mockReturnValueOnce(slow.promise)
        .mockResolvedValue(readResponse(SERVER_KEY, REV_OTHER, newerDoc));
      const earlier = queryClient.refetchQueries();
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      await act(async () => queryClient.refetchQueries());
      await waitFor(() =>
        expect(screen.getByRole('textbox', { name })).toHaveValue(
          `${JSON.stringify(newerDoc, null, 2)}\n`
        )
      );
      const draft = '// Edit of latest\n{"schemaVersion":1}';
      fireEvent.change(screen.getByRole('textbox', { name }), { target: { value: draft } });
      await act(async () => {
        if (outcome === 'error') slow.reject(new ApiCallError(503, 'late'));
        else slow.resolve(readResponse(SERVER_KEY, REV_1, DEFAULT_SERVER_DOC));
        await earlier;
      });
      expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() =>
        expect(client.operations['config.apply']).toHaveBeenCalledWith(
          expect.objectContaining({
            key: SERVER_KEY,
            text: draft,
            expectedReadSet: {
              expectedRevision: REV_OTHER,
              targetGeneration: TARGET_GEN,
              dependencies: [],
            },
          })
        )
      );
    }
  );

  it('keeps edits and blocks Save when a refreshed setting is missing and the next check fails', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const read = vi.mocked(client.operations['config.read']);
    const { queryClient } = renderScreen(client);
    const name = 'Server runtime source';
    const draft = '// Keep me\n{"schemaVersion":1}';
    fireEvent.change(await screen.findByRole('textbox', { name }), { target: { value: draft } });
    read
      .mockRejectedValueOnce(new ApiCallError(404, 'gone'))
      .mockRejectedValueOnce(new ApiCallError(503, 'offline'));
    await act(async () => queryClient.refetchQueries());
    const retry = await screen.findByRole('button', { name: /try again|check settings/i });
    expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    await user.click(retry);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('saves only the submitted text and keeps later typing on the acknowledged revision', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const apply = vi.mocked(client.operations['config.apply']);
    const pending = deferred<Awaited<ReturnType<typeof apply>>>();
    apply.mockReturnValueOnce(pending.promise);
    const { queryClient } = renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
    const save = () => screen.getByRole('button', { name: 'Save settings' });
    const submitted = '// Submitted\n{"schemaVersion":1}';
    const later = '// Typed later\n{"schemaVersion":1}';
    fireEvent.change(editor, { target: { value: submitted } });
    await user.click(save());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(save()).toBeDisabled();
    fireEvent.change(editor, { target: { value: later } });
    await act(async () => pending.resolve(applyResponse(SERVER_KEY, REV_ACK)));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByRole('textbox', { name: 'Server runtime source' })).toHaveValue(later);
    expect(screen.getByText('Unsaved')).toBeVisible();
    await user.click(save());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls.map(([{ text, expectedReadSet }]) => [text, expectedReadSet])).toEqual([
      [submitted, { expectedRevision: REV_1, targetGeneration: TARGET_GEN, dependencies: [] }],
      [later, { expectedRevision: REV_ACK, targetGeneration: TARGET_GEN, dependencies: [] }],
    ]);
  });

  it.each(['acknowledged', 'unknown'])(
    'protects a return to the original text during a save whose outcome is %s',
    async (outcome) => {
      const user = userEvent.setup();
      const client = makeClient();
      const original = `${JSON.stringify(DEFAULT_SERVER_DOC, null, 2)}\n`;
      const submitted = '// Submitted\n{"schemaVersion":1}';
      const apply = vi.mocked(client.operations['config.apply']);
      const pending = deferred<Awaited<ReturnType<typeof apply>>>();
      apply.mockReturnValueOnce(pending.promise);
      const { queryClient } = renderScreen(client);
      const source = { name: 'Server runtime source' };
      const editor = await screen.findByRole('textbox', source);
      expect(editor).toHaveValue(original);
      fireEvent.change(editor, { target: { value: submitted } });
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      const firstSubmitted = structuredClone(apply.mock.calls[0]![0]);
      expect(apply.mock.calls[0]?.[0]).toMatchObject({
        text: submitted,
        expectedReadSet: {
          expectedRevision: REV_1,
          targetGeneration: TARGET_GEN,
          dependencies: [],
        },
      });
      fireEvent.change(editor, { target: { value: original } });
      if (outcome === 'unknown') {
        const deferredRepeat = deferred<Awaited<ReturnType<typeof apply>>>();
        apply
          .mockReturnValueOnce(deferredRepeat.promise)
          .mockResolvedValueOnce(applyResponse(PROVIDER_KEY, REV_2));
        await act(async () => pending.reject(new Error('connection lost')));
        expect(
          await screen.findByRole('button', { name: 'Try the same change again' })
        ).toBeVisible();
        expect(screen.getByRole('button', { name: 'Leave unresolved' })).toBeVisible();
        expect(screen.queryByText('Saved')).not.toBeInTheDocument();
        expect(screen.getByRole('textbox', source)).toHaveValue(original);
        expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
        expect(apply).toHaveBeenCalledTimes(1);

        // Start a deferred repeat of Server runtime (A), switch to Provider · openai (B), edit B,
        // and resolve A's late repeat: B's draft, key, and base remain untouched.
        await user.click(screen.getByRole('button', { name: 'Try the same change again' }));
        await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
        expect(apply.mock.calls[1]?.[0]?.requestId).toBe(apply.mock.calls[0]?.[0]?.requestId);
        expect(apply.mock.calls[1]?.[0]?.text).toBe(submitted);
        expect(apply.mock.calls[1]?.[0]).toEqual(firstSubmitted);

        vi.spyOn(window, 'confirm').mockClear().mockReturnValueOnce(true);
        await user.click(screen.getByRole('button', { name: 'Provider · openai' }));
        const providerEditor = await screen.findByRole('textbox', {
          name: 'Provider · openai source',
        });
        const providerEdit = JSON.stringify({ ...DEFAULT_PROVIDER_DOC, displayName: 'Edited B' });
        fireEvent.change(providerEditor, { target: { value: providerEdit } });

        await act(async () =>
          deferredRepeat.resolve({ ...applyResponse(SERVER_KEY, REV_ACK), replayed: true })
        );
        expect(
          await screen.findByText(new RegExp(`Server runtime saved.*${REV_ACK}`))
        ).toBeVisible();
        expect(screen.getByRole('textbox', { name: 'Provider · openai source' })).toHaveValue(
          providerEdit
        );

        await user.click(screen.getByRole('button', { name: 'Save settings' }));
        await waitFor(() => expect(apply).toHaveBeenCalledTimes(3));
        expect(apply.mock.calls[2]?.[0]).toMatchObject({
          key: PROVIDER_KEY,
          expectedReadSet: {
            expectedRevision: REV_PROVIDER_1,
            targetGeneration: TARGET_GEN,
            dependencies: [],
          },
          text: providerEdit,
        });
        return;
      }

      const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(false);
      await user.click(screen.getByRole('button', { name: 'Provider · openai' }));
      await act(async () => pending.resolve(applyResponse(SERVER_KEY, REV_ACK)));
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('textbox', source)).toHaveValue(original);
      expect(screen.getByText('Unsaved')).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
      expect(apply.mock.calls[1]?.[0]).toMatchObject({
        key: SERVER_KEY,
        text: original,
        expectedReadSet: {
          expectedRevision: REV_ACK,
          targetGeneration: TARGET_GEN,
          dependencies: [],
        },
      });
    }
  );

  it('keeps the selected setting and its revision when a save of another setting finishes late', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const apply = vi.mocked(client.operations['config.apply']);
    const pending = deferred<Awaited<ReturnType<typeof apply>>>();
    apply
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(applyResponse(PROVIDER_KEY, REV_2));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { queryClient } = renderScreen(client);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Server runtime source' }), {
      target: { value: '// Server\n{"schemaVersion":1}' },
    });
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Provider · openai' }));
    const name = 'Provider · openai source';
    const draft = '// My provider\n{"schemaVersion":2}';
    fireEvent.change(await screen.findByRole('textbox', { name }), { target: { value: draft } });
    await act(async () => pending.resolve(applyResponse(SERVER_KEY, REV_OTHER)));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls[1]?.[0]).toMatchObject({
      key: PROVIDER_KEY,
      expectedReadSet: {
        expectedRevision: REV_PROVIDER_1,
        targetGeneration: TARGET_GEN,
        dependencies: [],
      },
      text: draft,
    });
  });

  it('loads the server-owned schema on demand and follows the selected setting kind', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const schemas = vi.mocked(client.operations['runtime.schemas']);
    renderScreen(client);

    await screen.findByRole('textbox', { name: 'Server runtime source' });
    expect(schemas).not.toHaveBeenCalled();

    const toggle = screen.getByRole('button', { name: 'Show schema' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);

    expect(
      await screen.findByRole('heading', { name: 'Server runtime configuration' })
    ).toBeVisible();
    expect(screen.getByLabelText('server.runtime JSON Schema')).toHaveTextContent('"defaults"');
    expect(schemas).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Provider · openai' }));
    await screen.findByRole('textbox', { name: 'Provider · openai source' });
    expect(
      await screen.findByRole('heading', { name: 'Provider profile configuration' })
    ).toBeVisible();
    expect(screen.getByLabelText('provider JSON Schema')).toHaveTextContent('"kind"');
    expect(schemas).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Hide schema' }));
    expect(screen.getByRole('button', { name: 'Show schema' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
  });

  it.each([403, 500])(
    'retries a schema failure (%s) without losing the configuration draft',
    async (status) => {
      const user = userEvent.setup();
      const client = makeClient();
      const schemas = vi
        .mocked(client.operations['runtime.schemas'])
        .mockRejectedValueOnce(
          new ApiCallError(status, status === 403 ? 'Forbidden' : 'Server error')
        );
      renderScreen(client);

      const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
      fireEvent.change(editor, { target: { value: '// Keep this draft\n{"schemaVersion":1}' } });

      await user.click(screen.getByRole('button', { name: 'Show schema' }));
      expect(
        await screen.findByText(
          status === 403 ? /schema access denied/i : /couldn't load configuration schemas/i
        )
      ).toBeVisible();
      expect(editor).toHaveValue('// Keep this draft\n{"schemaVersion":1}');

      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(
        await screen.findByRole('heading', { name: 'Server runtime configuration' })
      ).toBeVisible();
      expect(schemas).toHaveBeenCalledTimes(2);
      expect(editor).toHaveValue('// Keep this draft\n{"schemaVersion":1}');
    }
  );

  it('reports a missing setting-kind schema without inventing one', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    vi.mocked(client.operations['runtime.schemas']).mockResolvedValue({ schemas: [] });
    renderScreen(client);

    await screen.findByRole('textbox', { name: 'Server runtime source' });
    await user.click(screen.getByRole('button', { name: 'Show schema' }));
    expect(await screen.findByText('No schema available for server.runtime.')).toBeVisible();
  });

  it('surfaces a revision conflict instead of a draft error when config.validate reports only a stale expected revision', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    vi.mocked(client.operations['config.validate']).mockResolvedValueOnce({
      valid: false,
      key: SERVER_KEY,
      targetGeneration: TARGET_GEN,
      documentDigest: REV_2,
      warnings: [],
      horizons: [],
      unavailableDependents: [],
      widening: false,
      nonLockoutOk: true,
      errors: [`Expected revision ${REV_1} does not match current head ${REV_OTHER}.`],
    });
    vi.mocked(client.operations['config.apply']).mockRejectedValueOnce(
      new ApiCallError(409, 'Operation conflict.', { code: 'conflict' })
    );
    renderScreen(client);

    const draft = '{"schemaVersion":1,"workDataCapture":{"value":"off"}}';
    const editor = await screen.findByRole('textbox', { name: 'Server runtime source' });
    fireEvent.change(editor, { target: { value: draft } });
    await user.click(screen.getByRole('button', { name: 'Save settings' }));

    expect(
      await screen.findByText('This setting changed. Your edits are still here.')
    ).toBeVisible();
    expect(editor).toHaveValue(draft);
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  });

  it('lists Policy, subscription, local AI, and outside-system catalog settings with links to their dedicated pages instead of a raw editor', async () => {
    const user = userEvent.setup();
    const policyKey = serverConfigKey('policy');
    const subscriptionKey = serverConfigKey('subscription', 'openai-codex-primary');
    const localAiKey = serverConfigKey('local-ai', 'speech');
    const supplyKey = serverConfigKey('supply.catalog');
    const client = makeClient(
      vi.fn().mockResolvedValue({
        targetGeneration: TARGET_GEN,
        items: [
          summaryFor(SERVER_KEY, REV_1),
          summaryFor(policyKey, REV_2),
          summaryFor(subscriptionKey, REV_2),
          summaryFor(localAiKey, REV_2),
          summaryFor(supplyKey, REV_2),
        ],
      })
    );
    renderScreen(client);
    await screen.findByRole('textbox', { name: 'Server runtime source' });
    const readsAfterInitial = vi.mocked(client.operations['config.read']).mock.calls.length;

    await user.click(screen.getByRole('button', { name: 'Policy' }));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save settings' })).not.toBeInTheDocument();
    expect(
      screen
        .getAllByRole('link', { name: 'Open Administration' })
        .some((link) => link.getAttribute('href') === '/settings/administration')
    ).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Subscription · openai-codex-primary' }));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Models and providers' })).toHaveAttribute(
      'href',
      '/settings/gateway'
    );

    await user.click(screen.getByRole('button', { name: 'Local AI · speech' }));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Models and providers' })).toHaveAttribute(
      'href',
      '/settings/gateway'
    );

    await user.click(screen.getByRole('button', { name: 'Supply catalog' }));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Outside systems' })).toHaveAttribute(
      'href',
      '/settings/outside-systems'
    );
    expect(screen.getByRole('link', { name: 'Open Shared MCP' })).toHaveAttribute(
      'href',
      '/settings/shared-mcp'
    );

    expect(client.operations['config.read']).toHaveBeenCalledTimes(readsAfterInitial);
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('reports unavailable Workspace setting lists rather than presenting rejected Workspaces as empty', async () => {
    const user = userEvent.setup();
    let betaAvailable = false;
    const alphaKey = workspaceConfigKey(WORKSPACE_ALPHA_ID, 'workspace.settings');
    const betaKey = workspaceConfigKey(WORKSPACE_BETA_ID, 'workspace.settings');
    const listConfigs = vi
      .fn()
      .mockImplementation(
        async ({ scopeKind, ownerId }: { scopeKind: string; ownerId: string }) => {
          if (scopeKind === 'server') return DEFAULT_LIST;
          if (ownerId === WORKSPACE_ALPHA_ID) {
            return { targetGeneration: TARGET_GEN, items: [summaryFor(alphaKey, REV_2)] };
          }
          if (betaAvailable) {
            return { targetGeneration: TARGET_GEN, items: [summaryFor(betaKey, REV_2)] };
          }
          throw new ApiCallError(503, 'Workspace unavailable');
        }
      );
    const client = makeClient(listConfigs);
    renderScreen({
      ...client,
      operations: {
        ...client.operations,
        'workspace.list': vi.fn().mockResolvedValue({
          items: [
            makeWorkspaceAdmission(WORKSPACE_ALPHA_ID, 'Alpha'),
            makeWorkspaceAdmission(WORKSPACE_BETA_ID, 'Beta'),
          ],
        }),
      },
    });
    expect(await screen.findByText("Couldn't load settings for Beta.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Workspace settings · Alpha' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Workspace settings · Beta' })).toBeNull();

    betaAvailable = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Workspace settings · Beta' })).toBeVisible();
    expect(screen.queryByText("Couldn't load settings for Beta.")).toBeNull();
  });
});
