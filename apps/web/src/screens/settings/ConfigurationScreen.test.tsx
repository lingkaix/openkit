import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { ConfigurationScreen } from './ConfigurationScreen';

const TIMESTAMP = '2026-08-30T00:00:00.000Z';
const PLAN = {
  previousVersion: 1,
  nextVersion: 2,
  applied: [],
  deferred: [],
  requiresRestart: [],
  rejected: [],
  warnings: [],
};
const RUNTIME_CONFIG = {
  currentVersion: 1,
  loadedAt: TIMESTAMP,
  lastReload: null,
  lastFailedReload: null,
  pendingRestart: [],
};
const FILES = {
  files: [
    {
      id: 'server.jsonc',
      kind: 'server' as const,
      path: 'server.jsonc',
      exists: true,
      revision: 'revision-1',
      updatedAt: TIMESTAMP,
    },
    {
      id: 'providers/openai.provider.jsonc',
      kind: 'provider' as const,
      path: 'providers/openai.provider.jsonc',
      exists: true,
      revision: 'provider-revision-1',
      updatedAt: TIMESTAMP,
    },
  ],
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

function makeClient(listFiles: CoreClient['operations']['runtime.file-list']): CoreClient {
  return {
    operations: {
      'runtime.file-list': listFiles,
      'runtime.schemas': vi.fn().mockResolvedValue({
        schemas: [
          {
            kind: 'server',
            title: 'Server configuration',
            schema: { type: 'object', properties: { bind: { type: 'object' } } },
          },
          {
            kind: 'provider',
            title: 'Provider configuration',
            schema: { type: 'object', properties: { baseUrl: { type: 'string' } } },
          },
        ],
      }),
      'runtime.file-read': vi.fn().mockResolvedValue({
        file: FILES.files[0],
        content: '{\n  // Public URL\n  "mode": "server"\n}\n',
      }),
      'runtime.validate': vi.fn().mockResolvedValue({
        valid: true,
        diagnostics: [],
        plan: PLAN,
        runtimeConfig: RUNTIME_CONFIG,
      }),
      'runtime.file-update': vi.fn().mockResolvedValue({
        file: { ...FILES.files[0], revision: 'revision-2' },
        diagnostics: [],
      }),
      'runtime.reload': vi.fn().mockResolvedValue({
        status: 'applied',
        plan: PLAN,
        runtimeConfig: RUNTIME_CONFIG,
      }),
    },
  } as unknown as CoreClient;
}

function renderScreen(client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <ConfigurationScreen />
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
    const path = 'agents/reports.agent.jsonc';
    const file = { ...FILES.files[0], kind: 'agent' as const, id: path, path };
    const client = makeClient(vi.fn().mockResolvedValue({ files: [file] }));
    const source = JSON.stringify(
      {
        schemaVersion: 1,
        id: 'reports',
        displayName: 'Reports',
        models: { preferredLogicalModelId: 'main', allowedLogicalModelIds: ['main'] },
        runtime: {
          kind: 'future',
          adapter: 'future',
          image: { kind: 'reference', ref: 'fixture:1', pullPolicy: 'if-not-present' },
          binaries: [{ id: 'node', path: '/usr/local/bin/node' }],
        },
        ...(confirmed ? { requiredFeatures: ['openkit.agent-connectors.v1'] } : {}),
      },
      null,
      2
    ).replace(/^\{/, '{\n  // Keep this list.\n  "connectors": ["ledger"],');
    vi.mocked(client.operations['runtime.file-read']).mockResolvedValue({ file, content: source });
    const update = vi.mocked(client.operations['runtime.file-update']);
    update.mockResolvedValue({ file: { ...file, revision: 'next-revision' }, diagnostics: [] });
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
    const editor = await screen.findByRole('textbox', { name: `${path} source` });
    const warning = screen.queryByText(/listed but not in use/i);
    expect(update).not.toHaveBeenCalled();
    const content = source.replace('Reports', 'Daily reports');
    fireEvent.change(editor, { target: { value: content } });
    await userEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0]).toMatchObject({
      id: path,
      expectedRevision: file.revision,
      content,
    });
    if (confirmed) expect(warning).toBeNull();
    else expect(warning).not.toBeNull();
  }
);

it('uses live administration.connector-worker-check, preserves JSONC comments on confirmation, and rechecks after apply', async () => {
  const path = 'agents/ops.agent.jsonc';
  const file = { ...FILES.files[0], kind: 'agent' as const, id: path, path };
  const client = makeClient(vi.fn().mockResolvedValue({ files: [file] }));
  const source =
    '{\n  // Preserve operator comment\n  "schemaVersion": 1,\n  "id": "ops",\n  "displayName": "Ops Worker",\n  "connectors": ["stale-system"]\n}\n';
  vi.mocked(client.operations['runtime.file-read']).mockResolvedValue({ file, content: source });
  const update = vi.mocked(client.operations['runtime.file-update']);
  update.mockResolvedValue({ file: { ...file, revision: 'next-revision' }, diagnostics: [] });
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
  expect(await screen.findByText(/stale-system is unavailable to Workers in Alpha/i)).toBeVisible();
  expect(screen.getByText('Available to Workers')).toBeVisible();
  expect(screen.getByText(/These systems are listed but not in use/i)).toBeVisible();

  await userEvent.click(screen.getByRole('switch', { name: 'stale-system' }));
  await userEvent.click(screen.getByRole('switch', { name: 'orders' }));
  await userEvent.click(screen.getByRole('button', { name: 'Confirm these systems' }));
  await userEvent.click(screen.getByRole('button', { name: 'Save file' }));

  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  const saved = update.mock.calls[0]?.[0]?.content ?? '';
  expect(saved).toContain('// Preserve operator comment');
  expect(saved).toContain('"orders"');
  expect(saved).not.toContain('"stale-system"');
  expect(saved).toContain('"openkit.agent-connectors.v1"');

  await userEvent.click(screen.getByRole('button', { name: 'Apply saved configuration' }));
  await waitFor(() => expect(workerCheck).toHaveBeenCalledTimes(2));
});

it.each([
  ['plain duplicate', '"connectors": ["alpha"],\n  "connectors": ["beta"]'],
  ['escaped duplicate', '"connectors": ["alpha"],\n  "connec\\u0074ors": ["beta"]'],
])(
  'refuses structured outside-systems confirmation on %s connectors key, keeps the draft untouched, and lets the admin repair it',
  async (_label, duplicateLine) => {
    const path = 'agents/dup.agent.jsonc';
    const file = { ...FILES.files[0], kind: 'agent' as const, id: path, path };
    const client = makeClient(vi.fn().mockResolvedValue({ files: [file] }));
    const source = `{\n  // Keep operator comment\n  "schemaVersion": 1,\n  "id": "dup",\n  "displayName": "Duplicate Agent",\n  ${duplicateLine}\n}\n`;
    vi.mocked(client.operations['runtime.file-read']).mockResolvedValue({ file, content: source });
    const update = vi.mocked(client.operations['runtime.file-update']);
    update.mockResolvedValue({ file: { ...file, revision: 'next-revision' }, diagnostics: [] });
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

    await screen.findByText('Outside systems for Duplicate Agent');
    expect(await screen.findByText(/defines connectors more than once/i)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /Confirm no systems|Confirm these systems/i })
    ).not.toBeInTheDocument();

    const editor = screen.getByRole('textbox', { name: `${path} source` }) as HTMLTextAreaElement;
    expect(editor.value).toBe(source);
    expect(update).not.toHaveBeenCalled();

    // Once the administrator removes the duplicate key in the raw editor, confirmation works cleanly.
    const repaired =
      '{\n  // Keep operator comment\n  "schemaVersion": 1,\n  "id": "dup",\n  "displayName": "Duplicate Agent",\n  "connectors": ["beta"]\n}\n';
    fireEvent.change(editor, { target: { value: repaired } });
    await userEvent.click(await screen.findByRole('switch', { name: 'beta' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm no systems' }));
    expect(editor.value).toContain('"connectors": []');
    expect(editor.value).toContain('"openkit.agent-connectors.v1"');
    expect(editor.value).not.toContain('"beta"');
  }
);

it('never guesses Worker availability from connector-list when administration.connector-worker-check fails', async () => {
  const path = 'agents/ops.agent.jsonc';
  const file = { ...FILES.files[0], kind: 'agent' as const, id: path, path };
  const client = makeClient(vi.fn().mockResolvedValue({ files: [file] }));
  const source =
    '{\n  "schemaVersion": 1,\n  "id": "ops",\n  "displayName": "Ops Worker",\n  "connectors": ["orders"],\n  "requiredFeatures": ["openkit.agent-connectors.v1"]\n}\n';
  vi.mocked(client.operations['runtime.file-read']).mockResolvedValue({ file, content: source });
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
  expect(screen.queryByText('Available to Workers')).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Unavailable to Workers')).toBeVisible();
  expect(screen.getByText(/orders is unavailable to Workers in Alpha/i)).toBeVisible();
});

it('allows confirming an explicit empty outside-systems list and keeps selection unchanged if connector listing fails', async () => {
  const path = 'agents/empty.agent.jsonc';
  const file = { ...FILES.files[0], kind: 'agent' as const, id: path, path };
  const client = makeClient(vi.fn().mockResolvedValue({ files: [file] }));
  const source = '{\n  "schemaVersion": 1,\n  "id": "empty",\n  "displayName": "Empty Agent"\n}\n';
  vi.mocked(client.operations['runtime.file-read']).mockResolvedValue({ file, content: source });
  const listConnectors = vi
    .fn()
    .mockRejectedValueOnce(new ApiCallError(503, 'Unavailable'))
    .mockResolvedValue({ revision: 2, entries: [] });
  const update = vi.mocked(client.operations['runtime.file-update']);
  update.mockResolvedValue({ file: { ...file, revision: 'next-revision' }, diagnostics: [] });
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
  await userEvent.click(screen.getByRole('button', { name: 'Save file' }));

  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  const saved = update.mock.calls[0]?.[0]?.content ?? '';
  expect(saved).toContain('"connectors": []');
  expect(saved).toContain('"openkit.agent-connectors.v1"');
});

describe('Configuration settings', () => {
  it('preserves edits made after a save without replacing them from a background file read', async () => {
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const { queryClient } = renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
    fireEvent.change(editor, { target: { value: '{"mode":"local"}' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(client.operations['runtime.file-read']).toHaveBeenCalledTimes(1);
    fireEvent.change(editor, { target: { value: '{"mode":"local","futureOption":true}' } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(editor).toHaveValue('{"mode":"local","futureOption":true}');
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
  });

  it('does not publish a late save into a replacement account file cache', async () => {
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    let finish!: (
      value: Awaited<ReturnType<CoreClient['operations']['runtime.file-update']>>
    ) => void;
    vi.mocked(client.operations['runtime.file-update']).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { unmount, queryClient } = renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
    fireEvent.change(editor, { target: { value: '{"mode":"local"}' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const pending = queryClient
      .getMutationCache()
      .getAll()
      .find((item) => item.state.status === 'pending');
    unmount();
    queryClient.removeQueries({ queryKey: ['settings'] });
    const key = ['settings', 'configuration', 'file', 'server.jsonc'];
    const current = { file: { ...FILES.files[0], revision: 'current-account' }, content: '{}' };
    queryClient.setQueryData(key, current);
    await act(async () => {
      finish({ file: { ...FILES.files[0]!, revision: 'old-account-save' }, diagnostics: [] });
    });
    await waitFor(() => expect(pending?.state.status).toBe('success'));
    expect(queryClient.getQueryData(key)).toEqual(current);
    expect(queryClient.getMutationCache().getAll()).toContain(pending);
  });

  it('shows located warnings after applying otherwise valid configuration', async () => {
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const message = 'DATA_ROOT/config/server.jsonc: Unknown key futureOption is ignored.';
    vi.mocked(client.operations['runtime.reload']).mockResolvedValue({
      status: 'applied',
      plan: { ...PLAN, warnings: [{ code: 'authored_config.unknown_key', message }] },
      runtimeConfig: RUNTIME_CONFIG,
    });
    renderScreen(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Apply saved configuration' }));
    expect(await screen.findByText('Configuration applied')).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('lists config files as a tree and validates, saves, and applies one JSONC draft', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const { container } = renderScreen(client);

    expect(
      await screen.findByRole('treegrid', { name: 'Configuration files' })
    ).toBeInTheDocument();
    expect(screen.getByText('providers')).toBeInTheDocument();
    const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
    expect(container.querySelector('[data-jsonc-token="comment"]')).not.toBeNull();

    const draft = '{\n  "mode": "local"\n}\n';
    fireEvent.change(editor, { target: { value: draft } });
    await user.click(screen.getByRole('button', { name: 'Validate draft' }));
    await waitFor(() =>
      expect(client.operations['runtime.validate']).toHaveBeenLastCalledWith({
        files: [{ id: 'server.jsonc', content: draft }],
        mode: 'safe',
      })
    );
    expect(await screen.findByText('Draft is valid')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() =>
      expect(client.operations['runtime.file-update']).toHaveBeenCalledWith({
        id: 'server.jsonc',
        kind: 'server',
        content: draft,
        expectedRevision: 'revision-1',
      })
    );
    expect(await screen.findByText('Saved')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Apply saved configuration' }));
    await waitFor(() =>
      expect(client.operations['runtime.reload']).toHaveBeenCalledWith({
        dryRun: false,
        mode: 'safe',
      })
    );
    expect(await screen.findByText('Configuration applied')).toBeInTheDocument();
  });

  it('collapses folders by mouse and keyboard without disturbing the draft', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
    fireEvent.change(editor, { target: { value: '// Keep this draft\n{}' } });

    await user.click(screen.getByRole('button', { name: 'Collapse providers' }));
    expect(screen.getByRole('row', { name: 'providers' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(screen.queryByRole('row', { name: 'openai.provider.jsonc' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Expand providers' }));
    expect(screen.getByRole('row', { name: 'openai.provider.jsonc' })).toBeInTheDocument();

    screen.getByRole('row', { name: 'providers' }).focus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('row', { name: 'providers' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    await user.keyboard('{ArrowRight}{ArrowDown}');
    expect(screen.getByRole('row', { name: 'openai.provider.jsonc' })).toHaveFocus();
    expect(editor).toHaveValue('// Keep this draft\n{}');
    expect(client.operations['runtime.file-read']).toHaveBeenCalledTimes(1);
    expect(client.operations['runtime.file-update']).not.toHaveBeenCalled();
  });

  it('hides and restores the file pane while retaining folder state and the draft', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
    fireEvent.change(editor, { target: { value: '// Unsaved\n{}' } });
    await user.click(screen.getByRole('button', { name: 'Collapse providers' }));
    await user.click(screen.getByRole('button', { name: 'Hide files' }));
    expect(screen.queryByRole('treegrid', { name: 'Configuration files' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show files' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(screen.getByRole('heading', { name: 'server.jsonc' })).toBeInTheDocument();
    expect(editor).toHaveValue('// Unsaved\n{}');
    await user.click(screen.getByRole('button', { name: 'Show files' }));
    expect(screen.getByRole('row', { name: 'providers' })).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    expect(editor).toHaveValue('// Unsaved\n{}');
    expect(client.operations['runtime.file-read']).toHaveBeenCalledTimes(1);
  });

  it('keeps identically named nested folders independent', async () => {
    const user = userEvent.setup();
    const nestedFiles = [
      { ...FILES.files[1], id: 'agents/shared/config.jsonc', path: 'agents/shared/config.jsonc' },
      {
        ...FILES.files[1],
        id: 'providers/shared/config.jsonc',
        path: 'providers/shared/config.jsonc',
      },
    ];
    const client = makeClient(
      vi.fn().mockResolvedValue({ files: [FILES.files[0], ...nestedFiles] })
    );
    vi.mocked(client.operations['runtime.file-read']).mockImplementation(async ({ id }) => ({
      file: [FILES.files[0], ...nestedFiles].find((file) => file.id === id)!,
      content: '{}',
    }));
    renderScreen(client);
    await screen.findByRole('textbox', { name: 'server.jsonc source' });
    await user.click(screen.getAllByRole('button', { name: 'Collapse shared' })[0]);
    expect(screen.getAllByRole('row', { name: 'config.jsonc' })).toHaveLength(1);
    await user.click(screen.getByRole('row', { name: 'config.jsonc' }));
    expect(
      await screen.findByRole('textbox', { name: 'providers/shared/config.jsonc source' })
    ).toBeInTheDocument();
    expect(client.operations['runtime.file-read']).toHaveBeenLastCalledWith({
      id: 'providers/shared/config.jsonc',
    });
    await user.click(screen.getByRole('button', { name: 'Expand shared' }));
    expect(screen.getAllByRole('row', { name: 'config.jsonc' })).toHaveLength(2);
  });

  it('keeps selection when discarding is cancelled and opens the exact nested file after confirmation', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    vi.mocked(client.operations['runtime.file-read']).mockImplementation(async ({ id }) => ({
      file: FILES.files.find((file) => file.id === id)!,
      content: id === 'server.jsonc' ? '{}' : '// Provider\n{}',
    }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
    fireEvent.change(editor, { target: { value: '// Draft\n{}' } });
    await user.click(screen.getByRole('row', { name: 'openai.provider.jsonc' }));
    expect(confirm).toHaveBeenCalledWith('Discard the unsaved configuration draft?');
    expect(editor).toHaveValue('// Draft\n{}');
    expect(screen.getByRole('row', { name: 'server.jsonc' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(client.operations['runtime.file-read']).toHaveBeenCalledTimes(1);

    confirm.mockReturnValue(true);
    await user.click(screen.getByRole('row', { name: 'openai.provider.jsonc' }));
    expect(
      await screen.findByRole('textbox', { name: 'providers/openai.provider.jsonc source' })
    ).toHaveValue('// Provider\n{}');
    expect(
      screen.getByRole('heading', { name: 'providers/openai.provider.jsonc' })
    ).toBeInTheDocument();
    expect(screen.getByRole('row', { name: 'openai.provider.jsonc' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(client.operations['runtime.file-read']).toHaveBeenLastCalledWith({
      id: 'providers/openai.provider.jsonc',
    });
    expect(screen.getByRole('link', { name: 'Open Administration' })).toHaveAttribute(
      'href',
      '/settings/administration'
    );
    expect(screen.getByText(/Server Operation Agent/)).toBeInTheDocument();
  });

  it('shows access denied with retry and never asks for a server-admin token', async () => {
    const user = userEvent.setup();
    const listFiles = vi.fn().mockRejectedValue(
      new ApiCallError(403, 'Current deployment administrator authority is required.', {
        code: 'deployment_admin_required',
      })
    );
    const client = makeClient(listFiles);
    renderScreen(client);

    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show schema' })).not.toBeInTheDocument();
    expect(client.operations['runtime.schemas']).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(listFiles).toHaveBeenCalledTimes(2));
  });

  // A-STO-43 and DESIGN.md §9.12. A read cannot discard work or change its base.
  it('keeps a conflicting draft until the person reviews and explicitly accepts the latest file', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const read = vi.mocked(client.operations['runtime.file-read']);
    const update = vi.mocked(client.operations['runtime.file-update']);
    const latest = {
      file: { ...FILES.files[0], revision: 'other-editor' },
      content: '{"mode":"server","futureOption":42}',
    };
    update.mockRejectedValueOnce(
      new ApiCallError(409, 'conflict', { code: 'config_file_revision_conflict' })
    );
    const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(true);
    renderScreen(client);
    const editor = () => screen.getByRole('textbox', { name: 'server.jsonc source' });
    await screen.findByRole('textbox', { name: 'server.jsonc source' });
    const draft = '{"mode":"local"}';
    fireEvent.change(editor(), { target: { value: draft } });
    read.mockResolvedValue(latest);
    const save = () => screen.getByRole('button', { name: 'Save file' });
    await user.click(save());
    expect(await screen.findByText(/file changed/i)).toBeVisible();
    expect(editor()).toHaveValue(draft);
    expect(update.mock.calls[0]?.[0]).toMatchObject({
      content: draft,
      expectedRevision: 'revision-1',
    });
    expect(save()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Reload file' }));
    const discard = await screen.findByRole('button', { name: /discard edits and use latest/i });
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText(/latest version/i)).toBeVisible();
    expect(document.body).toHaveTextContent('futureOption');
    expect(editor()).toHaveValue(draft);
    expect(save()).toBeDisabled();
    expect(update).toHaveBeenCalledTimes(1);
    await user.click(discard);
    await waitFor(() => expect(editor()).toHaveValue(latest.content));
    const edited = latest.content.replace('server', 'local');
    fireEvent.change(editor(), { target: { value: edited } });
    await user.click(save());
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0]).toMatchObject({
      content: edited,
      expectedRevision: 'other-editor',
    });
  });

  it.each(['clean', 'dirty'])(
    'keeps typing that starts after Reload file on a %s editor',
    async (initial) => {
      const user = userEvent.setup();
      const client = makeClient(vi.fn().mockResolvedValue(FILES));
      const read = vi.mocked(client.operations['runtime.file-read']);
      const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(true);
      const { queryClient } = renderScreen(client);
      const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
      if (initial === 'dirty') fireEvent.change(editor, { target: { value: '// First\n{}' } });
      const pending = deferred<Awaited<ReturnType<typeof read>>>();
      read.mockReturnValueOnce(pending.promise);
      await user.click(screen.getByRole('button', { name: 'Reload file' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      const draft = '// Later typing\n{}';
      fireEvent.change(editor, { target: { value: draft } });
      await act(async () =>
        pending.resolve({
          file: { ...FILES.files[0], revision: 'newer' },
          content: '// Other person\n{}',
        })
      );
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      await waitFor(() => {
        expect(screen.getByRole('textbox', { name: 'server.jsonc source' })).toHaveValue(draft);
        expect(screen.getByText(/file changed/i)).toBeVisible();
      });
      expect(screen.getByRole('button', { name: 'Save file' })).toBeDisabled();
      expect(confirm).not.toHaveBeenCalled();
      expect(client.operations['runtime.file-update']).not.toHaveBeenCalled();
    }
  );

  it.each(['old content', 'error'])(
    'ignores a superseded refresh that returns %s after the newer file',
    async (outcome) => {
      const user = userEvent.setup();
      const client = makeClient(vi.fn().mockResolvedValue(FILES));
      const read = vi.mocked(client.operations['runtime.file-read']);
      const { queryClient } = renderScreen(client);
      const name = 'server.jsonc source';
      const original = ((await screen.findByRole('textbox', { name })) as HTMLTextAreaElement)
        .value;
      const slow = deferred<Awaited<ReturnType<typeof read>>>();
      read.mockReturnValueOnce(slow.promise).mockResolvedValue({
        file: { ...FILES.files[0], revision: 'current' },
        content: '// Latest\n{}',
      });
      // The first background refresh resolves after the second one.
      const earlier = queryClient.refetchQueries();
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      await act(async () => queryClient.refetchQueries());
      await waitFor(() =>
        expect(screen.getByRole('textbox', { name })).toHaveValue('// Latest\n{}')
      );
      const draft = '// Edit of latest\n{}';
      fireEvent.change(screen.getByRole('textbox', { name }), { target: { value: draft } });
      await act(async () => {
        if (outcome === 'error') slow.reject(new ApiCallError(503, 'late'));
        else slow.resolve({ file: FILES.files[0], content: original });
        await earlier;
      });
      expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save file' }));
      await waitFor(() =>
        expect(client.operations['runtime.file-update']).toHaveBeenCalledWith({
          id: 'server.jsonc',
          kind: 'server',
          content: draft,
          expectedRevision: 'current',
        })
      );
    }
  );

  it('keeps edits and blocks Save when a refreshed file is missing and the next check fails', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const read = vi.mocked(client.operations['runtime.file-read']);
    const { queryClient } = renderScreen(client);
    const name = 'server.jsonc source';
    const draft = '// Keep me\n{}';
    fireEvent.change(await screen.findByRole('textbox', { name }), { target: { value: draft } });
    read
      .mockRejectedValueOnce(new ApiCallError(404, 'gone'))
      .mockRejectedValueOnce(new ApiCallError(503, 'offline'));
    await act(async () => queryClient.refetchQueries());
    const retry = await screen.findByRole('button', { name: /try again|check file/i });
    expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
    expect(screen.getByRole('button', { name: 'Save file' })).toBeDisabled();
    await user.click(retry);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
    expect(screen.getByRole('button', { name: 'Save file' })).toBeDisabled();
    expect(client.operations['runtime.file-update']).not.toHaveBeenCalled();
  });

  it('saves only the submitted text and keeps later typing on the acknowledged revision', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const update = vi.mocked(client.operations['runtime.file-update']);
    const pending = deferred<Awaited<ReturnType<typeof update>>>();
    update.mockReturnValueOnce(pending.promise);
    const { queryClient } = renderScreen(client);
    const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
    const save = () => screen.getByRole('button', { name: 'Save file' });
    const submitted = '// Submitted\n{}';
    const later = '// Typed later\n{}';
    fireEvent.change(editor, { target: { value: submitted } });
    await user.click(save());
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(save()).toBeDisabled();
    fireEvent.change(editor, { target: { value: later } });
    await act(async () =>
      pending.resolve({ file: { ...FILES.files[0], revision: 'ack' }, diagnostics: [] })
    );
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByRole('textbox', { name: 'server.jsonc source' })).toHaveValue(later);
    expect(screen.getByText('Unsaved')).toBeVisible();
    await user.click(save());
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(
      update.mock.calls.map(([{ content, expectedRevision }]) => [content, expectedRevision])
    ).toEqual([
      [submitted, 'revision-1'],
      [later, 'ack'],
    ]);
  });

  it.each(['acknowledged', 'unknown'])(
    'protects a return to the original text during a save whose outcome is %s',
    async (outcome) => {
      const user = userEvent.setup();
      const client = makeClient(vi.fn().mockResolvedValue(FILES));
      const original = '{}';
      const submitted = '// Submitted\n{}';
      vi.mocked(client.operations['runtime.file-read']).mockImplementation(async ({ id }) => ({
        file: FILES.files.find((file) => file.id === id)!,
        content: id === 'server.jsonc' ? original : '// Provider\n{}',
      }));
      const update = vi.mocked(client.operations['runtime.file-update']);
      const pending = deferred<Awaited<ReturnType<typeof update>>>();
      update.mockReturnValueOnce(pending.promise);
      const { queryClient } = renderScreen(client);
      const source = { name: 'server.jsonc source' };
      const editor = await screen.findByRole('textbox', source);
      expect(editor).toHaveValue(original);
      fireEvent.change(editor, { target: { value: submitted } });
      await user.click(screen.getByRole('button', { name: 'Save file' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      expect(update.mock.calls[0][0]).toMatchObject({
        content: submitted,
        expectedRevision: 'revision-1',
      });
      fireEvent.change(editor, { target: { value: original } });
      if (outcome === 'unknown') {
        await act(async () => pending.reject(new Error('connection lost')));
        expect(await screen.findByRole('button', { name: 'Check file' })).toBeVisible();
        expect(screen.queryByText('Saved')).not.toBeInTheDocument();
        expect(screen.getByRole('textbox', source)).toHaveValue(original);
        expect(screen.getByRole('button', { name: 'Save file' })).toBeDisabled();
        expect(update).toHaveBeenCalledTimes(1);
        return;
      }

      const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValue(false);
      await user.click(screen.getByRole('row', { name: 'openai.provider.jsonc' }));
      await act(async () =>
        pending.resolve({ file: { ...FILES.files[0], revision: 'ack' }, diagnostics: [] })
      );
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('textbox', source)).toHaveValue(original);
      expect(screen.getByText('Unsaved')).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Save file' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
      expect(update.mock.calls[1][0]).toMatchObject({
        id: 'server.jsonc',
        content: original,
        expectedRevision: 'ack',
      });
    }
  );

  it('keeps the selected file and its revision when a save of another file finishes late', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const [server, provider] = FILES.files;
    vi.mocked(client.operations['runtime.file-read']).mockImplementation(async ({ id }) => ({
      file: id === server.id ? server : provider,
      content: id === server.id ? '{}' : '// Provider\n{}',
    }));
    const update = vi.mocked(client.operations['runtime.file-update']);
    const pending = deferred<Awaited<ReturnType<typeof update>>>();
    update
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ file: { ...provider, revision: 'saved-provider' }, diagnostics: [] });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { queryClient } = renderScreen(client);
    fireEvent.change(await screen.findByRole('textbox', { name: 'server.jsonc source' }), {
      target: { value: '// Server\n{}' },
    });
    await user.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('row', { name: 'openai.provider.jsonc' }));
    const name = `${provider.path} source`;
    const draft = '// My provider\n{}';
    fireEvent.change(await screen.findByRole('textbox', { name }), { target: { value: draft } });
    await act(async () =>
      pending.resolve({
        file: { ...FILES.files[0], revision: 'late-server-save' },
        diagnostics: [],
      })
    );
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByRole('textbox', { name })).toHaveValue(draft);
    await user.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0]).toMatchObject({
      id: provider.id,
      kind: provider.kind,
      expectedRevision: provider.revision,
      content: draft,
    });
  });

  it('checks an unknown save without replaying the write or discarding the draft', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    const update = vi
      .mocked(client.operations['runtime.file-update'])
      .mockRejectedValueOnce(new Error('connection lost'));
    const read = vi.mocked(client.operations['runtime.file-read']);
    renderScreen(client);
    const draft = '// My draft\n{}';
    fireEvent.change(await screen.findByRole('textbox', { name: 'server.jsonc source' }), {
      target: { value: draft },
    });
    await user.click(screen.getByRole('button', { name: 'Save file' }));
    expect(
      await screen.findByText(/could not confirm|couldn't confirm|unknown|not sure/i)
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save file' })).toBeDisabled();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    read.mockResolvedValue({
      file: { ...FILES.files[0], revision: 'different' },
      content: '// Different\n{}',
    });
    await user.click(screen.getByRole('button', { name: 'Check file' }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/file changed/i)).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'server.jsonc source' })).toHaveValue(draft);
    expect(screen.getByRole('button', { name: 'Save file' })).toBeDisabled();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('loads the server-owned schema on demand and follows the selected file kind', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    renderScreen(client);

    await screen.findByRole('textbox', { name: 'server.jsonc source' });
    expect(client.operations['runtime.schemas']).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Show schema' }));
    expect(
      await screen.findByRole('heading', { name: 'Server configuration' })
    ).toBeInTheDocument();
    expect(screen.getByLabelText('server JSON Schema')).toHaveTextContent('"bind"');
    expect(client.operations['runtime.schemas']).toHaveBeenCalledWith({});

    vi.mocked(client.operations['runtime.file-read']).mockResolvedValue({
      file: FILES.files[1],
      content: '{}',
    });
    await user.click(screen.getByRole('row', { name: 'openai.provider.jsonc' }));
    expect(
      await screen.findByRole('heading', { name: 'Provider configuration' })
    ).toBeInTheDocument();
    expect(screen.getByLabelText('provider JSON Schema')).toHaveTextContent('"baseUrl"');
    expect(screen.queryByLabelText('server JSON Schema')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Hide schema' }));
    expect(screen.queryByLabelText('provider JSON Schema')).not.toBeInTheDocument();
    expect(client.operations['runtime.file-update']).not.toHaveBeenCalled();
    expect(client.operations['runtime.reload']).not.toHaveBeenCalled();
  });

  it.each([403, 500])(
    'retries a schema failure (%s) without losing the configuration draft',
    async (status) => {
      const user = userEvent.setup();
      const client = makeClient(vi.fn().mockResolvedValue(FILES));
      vi.mocked(client.operations['runtime.schemas']).mockRejectedValueOnce(
        new ApiCallError(status, 'Unavailable')
      );
      renderScreen(client);

      const editor = await screen.findByRole('textbox', { name: 'server.jsonc source' });
      fireEvent.change(editor, { target: { value: '{"mode":"local"}' } });
      await user.click(screen.getByRole('button', { name: 'Show schema' }));
      expect(
        await screen.findByText(
          status === 403
            ? 'Schema access denied. Deployment-admin authority is required.'
            : "Couldn't load configuration schemas."
        )
      ).toBeInTheDocument();
      expect(screen.queryByLabelText('server JSON Schema')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText('server JSON Schema')).toHaveTextContent('"bind"');
      expect(editor).toHaveValue('{"mode":"local"}');
      expect(client.operations['runtime.schemas']).toHaveBeenCalledTimes(2);
    }
  );

  it('reports a missing file-kind schema without inventing one', async () => {
    const user = userEvent.setup();
    const client = makeClient(vi.fn().mockResolvedValue(FILES));
    vi.mocked(client.operations['runtime.schemas']).mockResolvedValue({ schemas: [] });
    renderScreen(client);
    await user.click(await screen.findByRole('button', { name: 'Show schema' }));
    expect(await screen.findByText('No schema available for server.')).toBeInTheDocument();
    expect(screen.queryByLabelText('server JSON Schema')).not.toBeInTheDocument();
  });
});
