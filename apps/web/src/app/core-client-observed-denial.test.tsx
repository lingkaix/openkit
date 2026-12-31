import { ApiCallError, type CoreClient, createCoreClient } from '@openkit/core-client';
import { PROTOCOL_VERSION } from '@openkit/protocol';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ObservedState, useObservedQueries, useObservedQuery } from '../primitives';
import { deferred } from '../test/deferred';
import { bindObservedCommands, CoreClientProvider, useCoreClient } from './core-client';

const WORKSPACE_A = 'ws_00000000-0000-7000-8000-00000000000a';
const WORKSPACE_B = 'ws_00000000-0000-7000-8000-00000000000b';

type Scope = { kind: 'server' } | { kind: 'user' } | { kind: 'workspace'; workspaceId?: string };

function ObservedProbe({
  queryKey,
  queryFn,
  scope,
  enabled = true,
}: {
  queryKey: QueryKey;
  queryFn: () => Promise<unknown>;
  scope: Scope | readonly Scope[];
  enabled?: boolean;
}) {
  const observed = useObservedQuery(
    {
      queryKey,
      queryFn,
      enabled,
      retry: false,
    },
    { staleAfterMs: 60_000, scope }
  );
  return (
    <section data-testid={`probe-${String(queryKey[0])}`}>
      <p data-testid="kind">{observed.kind}</p>
      {observed.kind === 'observed' ? (
        <>
          <p data-testid="value">{JSON.stringify(observed.data)}</p>
          <ObservedState
            observedAt={observed.observedAt}
            retained={observed.retained}
            staleAfterMs={60_000}
          />
        </>
      ) : null}
      <button type="button" onClick={() => void observed.refetch()}>
        Retry read
      </button>
    </section>
  );
}

function ObservedFanoutProbe({
  queryKey,
  queryFn,
  scope,
}: {
  queryKey: QueryKey;
  queryFn: () => Promise<unknown>;
  scope: Scope | readonly Scope[];
}) {
  const [observed] = useObservedQueries([{ queryKey, queryFn, retry: false }], {
    staleAfterMs: 60_000,
    scope,
  });
  return (
    <section data-testid="fanout-probe">
      <p data-testid="fanout-kind">{observed?.kind}</p>
      {observed?.kind === 'observed' ? (
        <p data-testid="fanout-value">{JSON.stringify(observed.data)}</p>
      ) : null}
    </section>
  );
}

function CommandButton({ operation, input }: { operation: string; input: unknown }) {
  const client = useCoreClient();
  return (
    <button
      type="button"
      onClick={() => {
        void (client.operations as unknown as Record<string, (value: unknown) => Promise<unknown>>)[
          operation
        ]!(input).catch(() => undefined);
      }}
    >
      Run command
    </button>
  );
}

function renderOwner({
  command,
  input,
  operations = {},
  probes,
  queryClient = new QueryClient(),
  status = 403,
}: {
  command: string;
  input: unknown;
  operations?: Record<string, unknown>;
  probes: ReactNode;
  queryClient?: QueryClient;
  status?: 401 | 403;
}) {
  const send = bindObservedCommands(async () => new Response('{}', { status }), queryClient);
  const commandMock = vi.fn(async (value: unknown) => {
    const response = await send(`/api/app/operations/${command}`, {
      method: 'POST',
      body: JSON.stringify(value),
    });
    throw new ApiCallError(response.status, 'private command denial');
  });
  const client = {
    operations: {
      [command]: commandMock,
      ...operations,
    },
  } as unknown as CoreClient;
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        {probes}
        <CommandButton operation={command} input={input} />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { client: commandMock, queryClient };
}

function CaptureCoreClient({ capture }: { capture: (client: CoreClient) => void }) {
  capture(useCoreClient());
  return null;
}

function DiagnosticsProbe() {
  const client = useCoreClient();
  return (
    <ObservedProbe
      queryKey={['diagnostics-owner']}
      queryFn={() => client.operations['diagnostics.app']({})}
      scope={{ kind: 'server' }}
    />
  );
}

describe('client-level command denial invalidation', () => {
  it.each([
    {
      surface: 'AI interface account command',
      operation: 'provider-subscription.account-delete',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface account create command',
      operation: 'provider-subscription.account-create',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface account update command',
      operation: 'provider-subscription.account-update',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface login start command',
      operation: 'provider-subscription.login-start',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface login cancel command',
      operation: 'provider-subscription.login-cancel',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface logout command',
      operation: 'provider-subscription.account-logout',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface Codex settings command',
      operation: 'provider-subscription.codex-settings',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface use reset command',
      operation: 'provider-subscription.account-use-reset',
      input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'AI interface profile credential command',
      operation: 'vault.provider-api-key-set',
      input: { providerId: 'provider_demo' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'Configuration apply command',
      operation: 'config.apply',
      input: {
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'model-catalog',
          instanceId: 'default',
        },
      },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'Configuration bundle apply command',
      operation: 'config.bundle-apply',
      input: { scopeKind: 'server', ownerId: 'server' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'Local AI command',
      operation: 'local-ai.enable',
      input: { backendId: 'llama-cpp' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'Local AI disable command',
      operation: 'local-ai.disable',
      input: { backendId: 'llama-cpp' },
      scope: { kind: 'server' } as const,
    },
    {
      surface: 'Administration sandbox server command',
      operation: 'worker-environment.activate',
      input: { confirmation: 'confirmed' },
      scope: [{ kind: 'server' }, { kind: 'workspace', workspaceId: WORKSPACE_A }] as const,
    },
    {
      surface: 'Administration sandbox prepare command',
      operation: 'worker-environment.prepare',
      input: { administrationThreadId: 'thread' },
      scope: [{ kind: 'server' }, { kind: 'workspace', workspaceId: WORKSPACE_A }] as const,
    },
    {
      surface: 'Administration sandbox recover command',
      operation: 'worker-environment.recover',
      input: { administrationThreadId: 'thread' },
      scope: [{ kind: 'server' }, { kind: 'workspace', workspaceId: WORKSPACE_A }] as const,
    },
    {
      surface: 'Administration sandbox workspace command',
      operation: 'worker-environment.purge',
      input: { workspaceId: WORKSPACE_A, storageRef: 'store-1' },
      scope: [{ kind: 'server' }, { kind: 'workspace', workspaceId: WORKSPACE_A }] as const,
    },
    {
      surface: 'Administration submit command',
      operation: 'administration.conversation-submit',
      input: { administrationThreadId: 'thread' },
      scope: [{ kind: 'server' }, { kind: 'workspace', workspaceId: WORKSPACE_A }] as const,
    },
    {
      surface: 'Agents health command',
      operation: 'agent.health-refresh',
      input: { workspaceId: WORKSPACE_A },
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A } as const,
    },
    {
      surface: 'Recovery worker command',
      operation: 'recovery.checkpoint-retry',
      input: { workspaceId: WORKSPACE_A, threadId: 'thread', turnId: 'turn' },
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A } as const,
    },
    {
      surface: 'Recovery cancel admission command',
      operation: 'scheduler.cancel',
      input: { workspaceId: WORKSPACE_A, queueEntryId: 'queue-1' },
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A } as const,
    },
    {
      surface: 'Vault backend command',
      operation: 'vault.lock',
      input: {},
      scope: [{ kind: 'server' }, { kind: 'workspace' }] as const,
    },
    {
      surface: 'Vault grant withdrawal mutation-target command',
      operation: 'vault.grant-withdraw',
      input: { workspaceId: WORKSPACE_A, grantId: 'grant-1' },
      scope: [{ kind: 'server' }, { kind: 'workspace' }] as const,
    },
    {
      surface: 'Workspace Vault secret command',
      operation: 'vault.secret-create',
      input: { workspaceId: WORKSPACE_A },
      scope: [{ kind: 'server' }, { kind: 'workspace' }] as const,
    },
    {
      surface: 'Server Vault secret command',
      operation: 'vault.server-mcp-secret-create',
      input: {},
      scope: [{ kind: 'server' }, { kind: 'workspace' }] as const,
    },
    {
      surface: 'Generative submit command',
      operation: 'generative-ui.action',
      input: { workspaceId: WORKSPACE_A, presentationId: 'presentation' },
      scope: { kind: 'workspace', workspaceId: WORKSPACE_A } as const,
    },
  ])(
    '$surface marks its observed owner unverified and refetches it',
    async ({ operation, input, scope }) => {
      const user = userEvent.setup();
      const value = { surface: operation };
      const refetch = deferred<typeof value>();
      const queryFn = vi
        .fn()
        .mockResolvedValueOnce(value)
        .mockImplementationOnce(() => refetch.promise)
        .mockResolvedValue(value);
      const queryKey = ['observed-surface', operation];
      renderOwner({
        command: operation,
        input,
        probes: <ObservedProbe queryKey={queryKey} queryFn={queryFn} scope={scope} />,
      });

      expect(await screen.findByTestId('value')).toBeInTheDocument();
      expect(screen.getByText('Fresh')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Run command' }));

      await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
      expect(screen.queryByTestId('value')).not.toBeInTheDocument();
      expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
      expect(screen.queryByText('Retained')).not.toBeInTheDocument();

      await act(async () => refetch.resolve(value));
      expect(await screen.findByTestId('value')).toBeInTheDocument();
      expect(screen.getByText('Fresh')).toBeInTheDocument();
    }
  );

  it('does not refetch observed owners outside a workspace command scope', async () => {
    const user = userEvent.setup();
    const operation = 'agent.health-refresh';
    const input = { workspaceId: WORKSPACE_A };
    const matching = vi.fn().mockResolvedValue({ owner: 'matching' });
    const otherWorkspace = vi.fn().mockResolvedValue({ owner: 'other workspace' });
    const server = vi.fn().mockResolvedValue({ owner: 'server' });
    const userScope = vi.fn().mockResolvedValue({ owner: 'user' });
    renderOwner({
      command: operation,
      input,
      probes: (
        <>
          <ObservedProbe
            queryKey={['matching-workspace']}
            queryFn={matching}
            scope={{ kind: 'workspace', workspaceId: WORKSPACE_A }}
          />
          <ObservedProbe
            queryKey={['other-workspace']}
            queryFn={otherWorkspace}
            scope={{ kind: 'workspace', workspaceId: WORKSPACE_B }}
          />
          <ObservedProbe queryKey={['server-owner']} queryFn={server} scope={{ kind: 'server' }} />
          <ObservedProbe queryKey={['user-owner']} queryFn={userScope} scope={{ kind: 'user' }} />
        </>
      ),
    });
    await waitFor(() => {
      expect(matching).toHaveBeenCalledTimes(1);
      expect(otherWorkspace).toHaveBeenCalledTimes(1);
      expect(server).toHaveBeenCalledTimes(1);
      expect(userScope).toHaveBeenCalledTimes(1);
    });

    await user.click(screen.getByRole('button', { name: 'Run command' }));

    await waitFor(() => expect(matching).toHaveBeenCalledTimes(2));
    expect(otherWorkspace).toHaveBeenCalledTimes(1);
    expect(server).toHaveBeenCalledTimes(1);
    expect(userScope).toHaveBeenCalledTimes(1);
  });

  it('refetches a disabled owner that has cached observed data', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient();
    const operation = 'app-update.start';
    const queryKey = ['settings', 'app-update', 'status', 'request-1'];
    queryClient.setQueryData(queryKey, { stage: 'launching' });
    const refetch = deferred<{ stage: string }>();
    const queryFn = vi.fn().mockImplementation(() => refetch.promise);
    renderOwner({
      command: operation,
      input: { requestId: 'request-1' },
      queryClient,
      probes: (
        <ObservedProbe
          queryKey={queryKey}
          queryFn={queryFn}
          scope={{ kind: 'server' }}
          enabled={false}
        />
      ),
    });
    expect(await screen.findByTestId('value')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Run command' }));

    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('value')).not.toBeInTheDocument();
    expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
  });

  it('marks a homogeneous observed fan-out unverified through the same rule', async () => {
    const user = userEvent.setup();
    const operation = 'config.apply';
    const refetch = deferred<{ account: string }>();
    const queryFn = vi
      .fn()
      .mockResolvedValueOnce({ account: 'primary' })
      .mockImplementationOnce(() => refetch.promise)
      .mockResolvedValue({ account: 'primary' });
    renderOwner({
      command: operation,
      input: {
        key: {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'model-catalog',
          instanceId: 'default',
        },
      },
      probes: (
        <ObservedFanoutProbe
          queryKey={['account-fanout']}
          queryFn={queryFn}
          scope={{ kind: 'server' }}
        />
      ),
    });
    expect(await screen.findByTestId('fanout-value')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Run command' }));

    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('fanout-value')).not.toBeInTheDocument();
    expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
  });

  it('treats HTTP 401 as session-wide and refetches server, user, and workspace owners', async () => {
    const user = userEvent.setup();
    const operation = 'agent.health-refresh';
    const workspace = vi.fn().mockResolvedValue({ owner: 'workspace' });
    const server = vi.fn().mockResolvedValue({ owner: 'server' });
    const userScope = vi.fn().mockResolvedValue({ owner: 'user' });
    renderOwner({
      command: operation,
      input: { workspaceId: WORKSPACE_A },
      status: 401,
      probes: (
        <>
          <ObservedProbe
            queryKey={['workspace-owner-401']}
            queryFn={workspace}
            scope={{ kind: 'workspace', workspaceId: WORKSPACE_A }}
          />
          <ObservedProbe
            queryKey={['server-owner-401']}
            queryFn={server}
            scope={{ kind: 'server' }}
          />
          <ObservedProbe
            queryKey={['user-owner-401']}
            queryFn={userScope}
            scope={{ kind: 'user' }}
          />
        </>
      ),
    });
    await waitFor(() => {
      expect(workspace).toHaveBeenCalledTimes(1);
      expect(server).toHaveBeenCalledTimes(1);
      expect(userScope).toHaveBeenCalledTimes(1);
    });

    await user.click(screen.getByRole('button', { name: 'Run command' }));

    await waitFor(() => {
      expect(workspace).toHaveBeenCalledTimes(2);
      expect(server).toHaveBeenCalledTimes(2);
      expect(userScope).toHaveBeenCalledTimes(2);
    });
  });

  it('preserves request options when forwarding a command', async () => {
    const operation = 'agent.health-refresh';
    const method = vi.fn().mockResolvedValue({});
    let wrapped: CoreClient | null = null;
    const client = { operations: { [operation]: method } } as unknown as CoreClient;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CoreClientProvider client={client}>
          <CaptureCoreClient capture={(current) => (wrapped = current)} />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    const input = { workspaceId: WORKSPACE_A };
    const options = { signal: new AbortController().signal };
    await (
      wrapped!.operations as unknown as Record<
        string,
        (value: unknown, options: unknown) => Promise<unknown>
      >
    )[operation]!(input, options);
    expect(method).toHaveBeenCalledExactlyOnceWith(input, options);
  });

  it.each([
    [401, false, true],
    [403, false, true],
    [401, true, true],
    [403, true, true],
    [503, false, false],
  ] as const)(
    'checks canonical conversation.submit denial HTTP %i, binary=%s',
    async (status, binary, shouldClear) => {
      const fetcher = vi.fn().mockImplementation(async (url: string) =>
        url.endsWith('/api/meta')
          ? Response.json({
              protocolVersion: PROTOCOL_VERSION,
              capabilities: [],
              eventFamilies: [],
            })
          : new Response('{}', { status })
      );
      const queryClient = new QueryClient();
      const client = createCoreClient({
        baseUrl: 'http://127.0.0.1',
        fetch: bindObservedCommands(fetcher, queryClient),
      });
      let wrapped: CoreClient | null = null;
      const key = ['review-owner-a'];
      const otherKey = ['review-owner-b'];
      const refetch = deferred<unknown>();
      const queryA = vi
        .fn()
        .mockResolvedValueOnce({ owner: 'A' })
        .mockImplementation(() => refetch.promise);
      const queryB = vi
        .fn()
        .mockResolvedValueOnce({ owner: 'B' })
        .mockImplementation(() => refetch.promise);
      render(
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <CaptureCoreClient capture={(current) => (wrapped = current)} />
            <ObservedProbe
              queryKey={key}
              queryFn={queryA}
              scope={{ kind: 'workspace', workspaceId: WORKSPACE_A }}
            />
            <ObservedProbe
              queryKey={otherKey}
              queryFn={queryB}
              scope={{ kind: 'workspace', workspaceId: WORKSPACE_B }}
            />
          </CoreClientProvider>
        </QueryClientProvider>
      );
      await waitFor(() => {
        expect(queryClient.getQueryData(key)).toEqual({ owner: 'A' });
        expect(queryClient.getQueryData(otherKey)).toEqual({ owner: 'B' });
      });
      const input = {
        workspaceId: WORKSPACE_A,
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        input: 'test submission',
        requestId: 'review-denial-submit',
        targetRef: 'internal-role:assistant',
        artifactRefs: [],
      };
      const file = new Blob(['test']);
      const fileInputs = [
        {
          name: 'input.txt',
          mediaType: 'text/plain',
          sizeBytes: file.size,
          contentDigest: `sha256:${'a'.repeat(64)}`,
        },
      ];
      await act(async () => {
        const send = binary
          ? wrapped!.conversationFiles.submit({ ...input, fileInputs }, [file])
          : wrapped!.operations['conversation.submit'](input);
        await expect(send).rejects.toMatchObject({ status });
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(String(fetcher.mock.calls[1]?.[0])).toContain(
        '/api/app/operations/conversation.submit'
      );
      expect(new Headers(fetcher.mock.calls[1]?.[1].headers).get('content-type')).toBe(
        binary ? 'application/vnd.openkit.conversation-files' : 'application/json'
      );
      expect({
        a: queryClient.getQueryData(key),
        b: queryClient.getQueryData(otherKey),
        reads: [queryA.mock.calls.length, queryB.mock.calls.length],
      }).toEqual({
        a: shouldClear ? undefined : { owner: 'A' },
        b: status === 401 ? undefined : { owner: 'B' },
        reads: [shouldClear ? 2 : 1, status === 401 ? 2 : 1],
      });
    }
  );

  it.each(['import', 'commitVersion'] as const)(
    'routes binary artifact.%s denial through the same command scope',
    async (method) => {
      const operation = method === 'import' ? 'artifact.import' : 'artifact.version-file-commit';
      const command = vi.fn(async ({ workspaceId }: { workspaceId: string }, body: Blob) => {
        const send = bindObservedCommands(
          async () => new Response('{}', { status: 403 }),
          queryClient
        );
        const response = await send(`/api/app/operations/${operation}?workspaceId=${workspaceId}`, {
          method: 'POST',
          body,
        });
        throw new ApiCallError(response.status, 'private command denial');
      });
      const artifactFiles = {
        import: vi.fn(),
        commitVersion: vi.fn(),
        browserDownloadUrl: vi.fn(),
        download: vi.fn(),
        [method]: command,
      };
      const client = { artifactFiles } as unknown as CoreClient;
      let wrapped: CoreClient | null = null;
      const queryClient = new QueryClient();
      const key = ['binary-artifact-owner'];
      const refetch = deferred<unknown>();
      const queryFn = vi
        .fn()
        .mockResolvedValueOnce({ owner: 'artifact' })
        .mockImplementation(() => refetch.promise);
      render(
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <CaptureCoreClient capture={(current) => (wrapped = current)} />
            <ObservedProbe
              queryKey={key}
              queryFn={queryFn}
              scope={{ kind: 'workspace', workspaceId: WORKSPACE_A }}
            />
          </CoreClientProvider>
        </QueryClientProvider>
      );
      await waitFor(() => expect(queryClient.getQueryData(key)).toEqual({ owner: 'artifact' }));

      await act(async () => {
        const write = wrapped!.artifactFiles[method] as (
          input: unknown,
          body: Blob
        ) => Promise<unknown>;
        await expect(write({ workspaceId: WORKSPACE_A }, new Blob(['test']))).rejects.toMatchObject(
          {
            status: 403,
          }
        );
      });

      expect(command).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryData(key)).toBeUndefined();
      expect(queryFn).toHaveBeenCalledTimes(2);
      await act(async () => refetch.resolve({ owner: 'verified' }));
      await waitFor(() => expect(queryClient.getQueryData(key)).toEqual({ owner: 'verified' }));
    }
  );

  it('cancels an in-flight read so its stale value cannot win verification', async () => {
    const user = userEvent.setup();
    const operation = 'agent.health-refresh';
    const first = deferred<{ state: string }>();
    const second = deferred<{ state: string }>();
    const queryFn = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    renderOwner({
      command: operation,
      input: { workspaceId: WORKSPACE_A },
      probes: (
        <ObservedProbe
          queryKey={['in-flight-owner']}
          queryFn={queryFn}
          scope={{ kind: 'workspace', workspaceId: WORKSPACE_A }}
        />
      ),
    });
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: 'Run command' }));

    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    first.resolve({ state: 'stale' });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.queryByText(/stale/)).not.toBeInTheDocument();
    second.resolve({ state: 'verified' });
    expect(await screen.findByText(/verified/)).toBeInTheDocument();
    expect(screen.queryByText(/stale/)).not.toBeInTheDocument();
  });

  it('does not turn a denied verification read into a refetch loop, and Retry is one read', async () => {
    const user = userEvent.setup();
    const operation = 'app-update.start';
    const diagnostics = vi
      .fn()
      .mockResolvedValueOnce({ readiness: 'ready' })
      .mockRejectedValueOnce(new ApiCallError(403, 'private read denial'))
      .mockResolvedValue({ readiness: 'ready' });
    const { client: command } = renderOwner({
      command: operation,
      input: { requestId: 'request-1' },
      operations: { 'diagnostics.app': diagnostics },
      probes: <DiagnosticsProbe />,
    });
    expect(await screen.findByTestId('value')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Run command' }));
    await waitFor(() => expect(screen.getByTestId('kind')).toHaveTextContent('denied'));
    expect(diagnostics).toHaveBeenCalledTimes(2);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
    expect(diagnostics).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry read' }));
    expect(await screen.findByTestId('value')).toBeInTheDocument();
    expect(diagnostics).toHaveBeenCalledTimes(3);
    expect(command).toHaveBeenCalledTimes(1);
  });
});
