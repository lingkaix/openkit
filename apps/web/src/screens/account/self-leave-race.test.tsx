import { type CoreClient, createCoreClient, type GetArtifactResponse } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeStatus } from '../../app/ChangeStatus';
import { CoreClientProvider, useCoreClient } from '../../app/core-client';
import { ToastProvider, toastQueue } from '../../primitives';
import { deferred } from '../../test/deferred';
import { automationKeys, useAutomationHistory } from '../automations/data';
import { useCreateThread, useWorkspaces } from '../chat/data';
import { TimelineToasts } from '../chat/timeline/TimelineToasts';
import { resetToastPolicy } from '../chat/timeline/toast-policy';
import { useMaterialProposalText } from '../material/data';
import { useWorkspaceStore } from '../workspace-store';
import { AccountScope } from './AccountScope';
import { useSelfLeave } from './data';
import { advanceAccountGeneration } from './generation';
import { bindWorkspaceFetch, workspaceReadsHalted } from './leave-scope';
import { accountAdmissionKey, useAccountAdmission, useAccountMutation } from './session';

const WORKSPACE = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const OTHER = 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6';
const THREAD = 'th_00000000-0000-70a0-9cde-4561f64881c6';
const TURN = 'tu_00000000-0000-7da3-a7fc-80982f9b215e';
const ARTIFACT = 'ar_00000000-0000-78f7-9fad-58a15c7011af';
const AUTOMATION = allocateEntityId('auto');
const TIMESTAMP = '2026-08-04T00:00:00.000Z';
const JSON_HEADERS = { 'content-type': 'application/json' };

const REMOVED_MEMBER = {
  workspaceId: WORKSPACE,
  userId: 'usr_00000000-0000-732c-ad36-35686dc3d29f',
  invitationId: 'inv_00000000-0000-78ae-a7e0-8c4d9c853643',
  joinedAt: TIMESTAMP,
  revision: 18,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  status: 'removed',
  isOwner: false,
  removedAt: TIMESTAMP,
};

const FILE_PROPOSAL_ARTIFACT: GetArtifactResponse = {
  id: ARTIFACT,
  workspaceId: WORKSPACE,
  threadId: THREAD,
  turnId: TURN,
  kind: 'report',
  title: 'Proposal',
  status: 'ready',
  summary: null,
  version: 1,
  content: { format: 'file', mediaType: 'text/markdown', byteLength: 8 },
  contentDigest: 'sha256:7016ac7cb4a4f6358bed70b70eb9b64ad285a8d036402de53562c347db2025ad',
  lastMutationRequestId: 'req_proposal',
  origin: {
    kind: 'turn-output',
    threadId: THREAD,
    turnId: TURN,
    requestId: 'req_proposal',
  },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

const CREATED_THREAD = {
  id: THREAD,
  owner: { kind: 'workspace', workspaceId: WORKSPACE },
  name: 'Keep my thread',
  preview: 'Keep my thread',
  entryPath: 'conversation',
  visibility: 'workspace',
  status: 'active',
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
};

const BLOCKING_DECISION_ROW = {
  id: 'approval:ap_1',
  kind: 'approval',
  severity: 'blocked',
  blocking: true,
  workspaceId: WORKSPACE,
  threadId: THREAD,
  turnId: TURN,
  title: 'Review the draft',
  summary: 'Needs approval',
  ageSeconds: 5,
  createdAt: TIMESTAMP,
  actions: [{ kind: 'grant_approval', label: 'Approve' }],
  source: {
    type: 'approval',
    approvalRequestId: 'ap_1',
    workspaceId: WORKSPACE,
    threadId: THREAD,
    turnId: TURN,
  },
};

function activeWorkspaceAdmission(id: string, name: string) {
  return {
    membershipStatus: 'active' as const,
    accessCause: 'membership' as const,
    isOwner: false,
    membershipRevision: 19,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    registryRevision: 2,
    workspace: {
      id,
      name,
      kind: 'general' as const,
      status: 'active' as const,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      counts: { artifactCount: 0, knowledgeEntryCount: 0, threadCount: 0 },
    },
  };
}

interface TransportControls {
  leaveStatus?: 200 | 403 | 'hold';
  onCustom?: (url: URL, init: RequestInit | undefined) => Promise<Response> | undefined;
}

/** Instruments fetch behind bindWorkspaceFetch to inspect signals, starts, and settlements. */
function installFetch(controls: 200 | 403 | TransportControls = 200) {
  const options: TransportControls =
    typeof controls === 'number' ? { leaveStatus: controls } : controls;
  const leaveStatus = options.leaveStatus ?? 200;
  const started: string[] = [];
  const held = new Map<string, AbortSignal | undefined>();
  const resolvers = new Map<string, (response: Response) => void>();
  let resolveLeave: (() => void) | null = null;

  const fetchImpl: typeof fetch = (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://openkit.invalid');
    if (url.pathname === '/api/meta') {
      return Promise.resolve(
        new Response(
          JSON.stringify({ protocolVersion: '0.7.0', capabilities: [], eventFamilies: [] }),
          { status: 200, headers: JSON_HEADERS }
        )
      );
    }
    const custom = options.onCustom?.(url, init);
    if (custom) return custom;

    if (url.pathname === '/api/app/operations/workspace.leave') {
      started.push(`workspace.leave:${WORKSPACE}`);
      const respond = () => {
        const status = leaveStatus === 'hold' ? 200 : leaveStatus;
        const body =
          status === 200
            ? { member: REMOVED_MEMBER }
            : {
                protocolVersion: '0.7.0',
                code: 'workspace_access_denied',
                message: 'Workspace access denied.',
              };
        return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
      };
      if (leaveStatus === 'hold') {
        return new Promise<Response>((resolve) => {
          resolveLeave = () => resolve(respond());
        });
      }
      return Promise.resolve(respond());
    }

    const operation = url.pathname.startsWith('/api/app/operations/')
      ? url.pathname.slice('/api/app/operations/'.length)
      : 'other';
    const parsedBody =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as { workspaceId?: string; automationId?: string })
        : undefined;
    const target =
      parsedBody?.workspaceId ??
      url.searchParams.get('workspaceId') ??
      parsedBody?.automationId ??
      '';
    const key = `${operation}:${target}`;
    started.push(key);
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) {
        abort();
        return;
      }
      held.set(key, signal);
      resolvers.set(key, resolve);
      signal?.addEventListener('abort', abort, { once: true });
    });
  };

  return {
    started,
    held,
    resolvers,
    get settleLeave() {
      return resolveLeave ?? (() => undefined);
    },
    client: createCoreClient({
      baseUrl: 'http://openkit.invalid',
      fetch: bindWorkspaceFetch(fetchImpl),
    }),
  };
}

/** The leave owner plus the two protected reads and one sibling Workspace. */
function Probe() {
  const core = useCoreClient();
  const { leave } = useSelfLeave();
  useQuery({
    queryKey: ['attention', WORKSPACE],
    queryFn: () => core.operations['attention.list']({ workspaceId: WORKSPACE }),
    retry: false,
  });
  useQuery({
    queryKey: ['settings', 'workspace', WORKSPACE],
    queryFn: () => core.operations['workspace.read']({ workspaceId: WORKSPACE }),
    retry: false,
  });
  useQuery({
    queryKey: ['attention', OTHER],
    queryFn: () => core.operations['attention.list']({ workspaceId: OTHER }),
    retry: false,
  });
  return (
    <button
      type="button"
      onClick={() => leave.mutate({ expectedRevision: 17, workspaceId: WORKSPACE })}
    >
      Leave
    </button>
  );
}

function NewSignIn() {
  const change = useAccountMutation();
  return (
    <button
      type="button"
      onClick={() => change.mutate({ operation: 'signIn', email: '', password: '', name: '' })}
    >
      Sign in
    </button>
  );
}

function DownloadAndHistoryProbe() {
  const { leave } = useSelfLeave();
  useMaterialProposalText(WORKSPACE, FILE_PROPOSAL_ARTIFACT);
  useAutomationHistory(WORKSPACE, AUTOMATION);
  return (
    <button
      type="button"
      onClick={() => leave.mutate({ expectedRevision: 17, workspaceId: WORKSPACE })}
    >
      Leave
    </button>
  );
}

function MutationAndReadProbe() {
  const core = useCoreClient();
  const { leave } = useSelfLeave();
  const createThread = useCreateThread();
  useQuery({
    queryKey: ['settings', 'workspace', WORKSPACE],
    queryFn: () => core.operations['workspace.read']({ workspaceId: WORKSPACE }),
    retry: false,
  });
  return (
    <>
      <button
        type="button"
        onClick={() =>
          createThread.mutate({
            workspaceId: WORKSPACE,
            draft: {
              artifactRefs: [],
              input: 'Keep my thread',
              targetRef: 'assistant',
            },
            visibility: 'workspace',
          })
        }
      >
        Create thread
      </button>
      <button
        type="button"
        onClick={() => leave.mutate({ expectedRevision: 17, workspaceId: WORKSPACE })}
      >
        Leave
      </button>
      <output aria-label="Created thread">{createThread.data?.id ?? createThread.status}</output>
    </>
  );
}

function SelectionAndAdmissionProbe() {
  const { leave } = useSelfLeave();
  useAccountAdmission({ enabled: false });
  return (
    <>
      <button
        type="button"
        onClick={() => leave.mutate({ expectedRevision: 17, workspaceId: WORKSPACE })}
      >
        Leave
      </button>
      <ChangeStatus changes={leave.changes} state={leave.attempts.at(-1)} />
    </>
  );
}

function WorkspaceDiscovery() {
  useWorkspaces();
  return null;
}

function FreshAdmissionMount() {
  useAccountAdmission({ enabled: true });
  return null;
}

function SettingsToastAndLeaveProbe() {
  const { leave } = useSelfLeave();
  return (
    <MemoryRouter initialEntries={['/settings/account']}>
      <ToastProvider />
      <TimelineToasts />
      <button
        type="button"
        onClick={() => leave.mutate({ expectedRevision: 17, workspaceId: WORKSPACE })}
      >
        Leave
      </button>
    </MemoryRouter>
  );
}

function renderWithClient(
  client: ReturnType<typeof installFetch>['client'],
  children: ReactNode
): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>{children}</CoreClientProvider>
    </QueryClientProvider>
  );
  return queryClient;
}

describe('self-leave race', () => {
  beforeEach(() => {
    advanceAccountGeneration();
    useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null });
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE, selectionUserKey: null });
  });

  afterEach(() => {
    act(() => {
      resetToastPolicy();
      toastQueue.clear();
    });
  });

  it('cancels in-flight Workspace reads, refuses their refetch, and drops the cache after leave', async () => {
    const transport = installFetch(200);
    const queryClient = renderWithClient(transport.client, <Probe />);
    queryClient.setQueryData(['populated-note', WORKSPACE], { retained: true });
    queryClient.setQueryData(['populated-note', OTHER], { retained: true });
    await waitFor(() =>
      expect(transport.started).toEqual(
        expect.arrayContaining([
          `attention.list:${WORKSPACE}`,
          `workspace.read:${WORKSPACE}`,
          `attention.list:${OTHER}`,
        ])
      )
    );
    const scopedStarts = () => transport.started.filter((key) => key.endsWith(WORKSPACE));
    const startedBeforeLeave = scopedStarts().length;

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(true));
    expect(transport.held.get(`attention.list:${WORKSPACE}`)?.aborted).toBe(true);
    expect(transport.held.get(`workspace.read:${WORKSPACE}`)?.aborted).toBe(true);
    expect(transport.held.get(`attention.list:${OTHER}`)?.aborted).toBe(false);

    void queryClient.refetchQueries({ queryKey: ['attention', WORKSPACE] });
    void queryClient.refetchQueries({ queryKey: ['settings', 'workspace', WORKSPACE] });
    await waitFor(() =>
      expect(queryClient.getQueryData(['populated-note', WORKSPACE])).toBeUndefined()
    );
    expect(queryClient.getQueryData(['populated-note', OTHER])).toEqual({ retained: true });
    expect(scopedStarts().filter((key) => !key.startsWith('workspace.leave:'))).toHaveLength(
      startedBeforeLeave
    );
    expect(queryClient.getQueryState(['attention', OTHER])?.fetchStatus).toBe('fetching');
  });

  it('starts Workspace reads and leave afresh on a new sign-in', async () => {
    const transport = installFetch({ leaveStatus: 'hold' });
    const client = {
      ...transport.client,
      auth: { email: { signIn: async () => undefined } },
    } as unknown as CoreClient;
    renderWithClient(
      client,
      <AccountScope>
        <NewSignIn />
        <Probe />
      </AccountScope>
    );
    const leave = () => userEvent.click(screen.getByRole('button', { name: 'Leave' }));
    const starts = (operation: string) =>
      transport.started.filter((key) => key === `${operation}:${WORKSPACE}`);
    await waitFor(() => expect(starts('workspace.read')).toHaveLength(1));
    await leave();
    await waitFor(() => expect(starts('workspace.leave')).toHaveLength(1));
    expect(workspaceReadsHalted(WORKSPACE)).toBe(true);
    const firstLeave = transport.settleLeave;
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(false));
    await waitFor(() => expect(starts('workspace.read')).toHaveLength(2));
    await leave();
    await waitFor(() => expect(starts('workspace.leave')).toHaveLength(2));
    await act(async () => firstLeave());
    expect(workspaceReadsHalted(WORKSPACE)).toBe(true);
    await act(async () => transport.settleLeave());
  });

  it('resumes Workspace reads when leave fails', async () => {
    const transport = installFetch(403);
    const queryClient = renderWithClient(transport.client, <Probe />);
    await waitFor(() => expect(transport.held.has(`attention.list:${WORKSPACE}`)).toBe(true));
    const attentionStarts = () =>
      transport.started.filter((key) => key === `attention.list:${WORKSPACE}`).length;
    const startedBeforeLeave = attentionStarts();

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(false));
    await waitFor(() => expect(attentionStarts()).toBeGreaterThan(startedBeforeLeave));
    expect(queryClient.getQueryCache().find({ queryKey: ['attention', WORKSPACE] })).toBeDefined();
  });

  it('aborts in-flight Material downloads and automation history reads and refuses new starts during leave', async () => {
    const transport = installFetch({ leaveStatus: 'hold' });
    const queryClient = renderWithClient(transport.client, <DownloadAndHistoryProbe />);
    await waitFor(() =>
      expect(transport.started).toEqual(
        expect.arrayContaining([
          `artifact.download:${WORKSPACE}`,
          `automation.history:${AUTOMATION}`,
        ])
      )
    );

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(true));
    expect(transport.held.get(`artifact.download:${WORKSPACE}`)?.aborted).toBe(true);
    expect(transport.held.get(`automation.history:${AUTOMATION}`)?.aborted).toBe(true);

    await expect(
      transport.client.artifactFiles.download({
        workspaceId: WORKSPACE,
        artifactId: ARTIFACT,
        artifactVersion: 1,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    void queryClient.refetchQueries({ queryKey: automationKeys.history(WORKSPACE, AUTOMATION) });
    void queryClient.refetchQueries({ queryKey: ['material-proposal-text', WORKSPACE] });

    expect(
      transport.started.filter(
        (key) =>
          key === `artifact.download:${WORKSPACE}` || key === `automation.history:${AUTOMATION}`
      )
    ).toHaveLength(2);
    transport.settleLeave();
  });

  it('preserves already-sent Workspace mutations such as thread.create when leave halts reads', async () => {
    const transport = installFetch({ leaveStatus: 'hold' });
    renderWithClient(transport.client, <MutationAndReadProbe />);
    await waitFor(() => expect(transport.held.has(`workspace.read:${WORKSPACE}`)).toBe(true));

    await userEvent.click(screen.getByRole('button', { name: 'Create thread' }));
    await waitFor(() => expect(transport.held.has(`thread.create:${WORKSPACE}`)).toBe(true));

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(true));

    expect(transport.held.get(`workspace.read:${WORKSPACE}`)?.aborted).toBe(true);
    expect(transport.held.get(`thread.create:${WORKSPACE}`)?.aborted).toBe(false);

    transport.resolvers.get(`thread.create:${WORKSPACE}`)?.(
      new Response(JSON.stringify(CREATED_THREAD), { status: 200, headers: JSON_HEADERS })
    );
    await waitFor(() => expect(screen.getByLabelText('Created thread')).toHaveTextContent(THREAD));
    transport.settleLeave();
  });

  function departure() {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const leave = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const here = activeWorkspaceAdmission(WORKSPACE, 'Rejoined');
    const other = activeWorkspaceAdmission(OTHER, 'Other');
    const lists = vi.fn<() => Promise<Response>>(async () => Response.json({ items: [other] }));
    const reads = vi.fn((id: string) => {
      const item = id === WORKSPACE ? here : other;
      return Promise.resolve(Response.json({ ...item, ...item.workspace }));
    });
    const transport = installFetch({
      onCustom(url, init) {
        if (url.pathname.endsWith('/workspace.leave')) return leave();
        if (url.pathname.endsWith('/workspace.list')) return lists();
        if (url.pathname.endsWith('/workspace.read')) {
          const id =
            typeof init?.body === 'string'
              ? JSON.parse(init.body).workspaceId
              : url.searchParams.get('workspaceId');
          return reads(id);
        }
      },
    });
    return {
      client: transport.client,
      first,
      second,
      leave,
      lists,
      reads,
      active: { items: [here, other] },
    };
  }

  it.each([
    ['deadline', 'before'],
    ['deadline', 'after'],
    ['refusal', 'before'],
    ['refusal', 'after'],
  ] as const)(
    'keeps a confirmed departure closed when the second Leave ends by %s and the first succeeds %s it',
    async (end, order) => {
      const { client, first, second, leave, lists, reads, active } = departure();
      const cache = renderWithClient(client, <SelectionAndAdmissionProbe />);
      const read = (workspaceId: string) => client.operations['workspace.read']({ workspaceId });
      const advance = (ms = 0) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const press = () => fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
        press();
        await advance();
        expect(leave).toHaveBeenCalledOnce();
        await advance(30_001);
        fireEvent.click(screen.getByRole('button', { name: 'Leave it' }));
        await advance();
        await expect(read(WORKSPACE)).resolves.toMatchObject({ id: WORKSPACE });
        press();
        await advance();
        expect(leave).toHaveBeenCalledTimes(2);
        const confirm = async () => {
          first.resolve(Response.json({ member: REMOVED_MEMBER }));
          await advance();
        };
        if (order === 'before') await confirm();
        if (end === 'deadline') await advance(30_001);
        else {
          second.resolve(
            Response.json(
              {
                protocolVersion: '0.7.0',
                code: 'workspace_access_denied',
                message: 'Workspace access denied.',
              },
              { status: 403 }
            )
          );
          await advance();
        }
        if (order === 'after') await confirm();
      } finally {
        vi.useRealTimers();
      }

      reads.mockClear();
      await expect(read(OTHER)).resolves.toMatchObject({ id: OTHER });
      await expect(read(WORKSPACE)).rejects.toMatchObject({ name: 'AbortError' });
      expect(reads.mock.calls).toEqual([[OTHER]]);
      const before = lists.mock.calls.length;
      lists.mockImplementation(async () => Response.json(active));
      render(
        <QueryClientProvider client={cache}>
          <CoreClientProvider client={client}>
            <FreshAdmissionMount />
          </CoreClientProvider>
        </QueryClientProvider>
      );
      await waitFor(() => expect(lists.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() => expect(cache.isFetching()).toBe(0));
      await expect(read(WORKSPACE)).resolves.toMatchObject({ id: WORKSPACE });
      expect(reads.mock.calls).toEqual([[OTHER], [WORKSPACE]]);
      expect(leave).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['admission', 'discovery', 'reused admission'] as const)(
    'keeps protected reads closed across older and failed %s results until a fresh membership arrives',
    async (entrance) => {
      const { client, first, second, leave, lists: list, reads, active } = departure();
      const older = deferred<Response>();
      const cache = renderWithClient(client, <SelectionAndAdmissionProbe />);
      const discover = (mode: typeof entrance) =>
        render(
          <QueryClientProvider client={cache}>
            <CoreClientProvider client={client}>
              {mode === 'admission' ? <FreshAdmissionMount /> : <WorkspaceDiscovery />}
            </CoreClientProvider>
          </QueryClientProvider>
        );
      const expectClosed = async () => {
        reads.mockClear();
        await expect(
          client.operations['workspace.read']({ workspaceId: OTHER })
        ).resolves.toMatchObject({ id: OTHER });
        await expect(
          client.operations['workspace.read']({ workspaceId: WORKSPACE })
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(reads.mock.calls).toEqual([[OTHER]]);
      };
      const advance = (ms = 0) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const press = () => fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
        press();
        await advance(30_001);
        fireEvent.click(screen.getByRole('button', { name: 'Leave it' }));
        await advance();
        press();
        await advance();
        expect(leave).toHaveBeenCalledTimes(2);
        second.reject(new TypeError('No answer'));
        await advance();
        const count = list.mock.calls.length;
        list.mockReturnValueOnce(older.promise);
        const reuse = entrance === 'reused admission';
        const prior = discover(reuse ? 'admission' : entrance);
        await advance();
        expect(list.mock.calls.length).toBeGreaterThan(count);
        if (reuse) {
          older.resolve(Response.json(active));
          await advance();
          expect(cache.getQueryData(accountAdmissionKey)).toMatchObject(active);
          prior.unmount();
        }
        first.resolve(Response.json({ member: REMOVED_MEMBER }));
        await advance();
        await expectClosed();
        const stale = reuse ? discover('discovery') : prior;
        if (!reuse) older.resolve(Response.json(active));
        await advance();
        await expectClosed();
        stale.unmount();
      } finally {
        vi.useRealTimers();
      }
      async function readList(answer: () => Promise<Response>) {
        list.mockImplementation(answer);
        const count = list.mock.calls.length;
        const next = discover(entrance);
        await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(count));
        await waitFor(() => expect(cache.isFetching()).toBe(0));
        next.unmount();
      }
      await readList(async () => Response.json({ items: [] }));
      await expectClosed();
      await readList(async () =>
        Response.json(
          { protocolVersion: '0.7.0', code: 'workspace_access_denied', message: 'Access denied.' },
          { status: 403 }
        )
      );
      await expectClosed();
      await readList(async () => Response.json(active));
      await expect(
        client.operations['workspace.read']({ workspaceId: WORKSPACE })
      ).resolves.toMatchObject({ id: WORKSPACE });
    }
  );

  async function checkLeave(reply: 'timely' | 'unknown' | 'dismissed') {
    const prior = activeWorkspaceAdmission(WORKSPACE, 'Prior');
    const prematureRead = vi.fn(() =>
      Promise.resolve(Response.json({ ...prior, ...prior.workspace }))
    );
    let admittedItems = [activeWorkspaceAdmission(OTHER, 'Other')];
    const transport = installFetch({
      leaveStatus: 'hold',
      onCustom: (url) => {
        if (url.pathname === '/api/app/operations/workspace.list') {
          return Promise.resolve(
            new Response(JSON.stringify({ items: admittedItems }), {
              status: 200,
              headers: JSON_HEADERS,
            })
          );
        }
        if (
          url.pathname === '/api/app/operations/workspace.read' &&
          !admittedItems.some((item) => item.workspace.id === WORKSPACE)
        )
          return prematureRead();
        return undefined;
      },
    });

    const queryClient = renderWithClient(transport.client, <SelectionAndAdmissionProbe />);
    const button = screen.getByRole('button', { name: 'Leave' });
    if (reply === 'timely') await userEvent.click(button);
    else {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        fireEvent.click(button);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(transport.started).toContain(`workspace.leave:${WORKSPACE}`);
        expect(workspaceReadsHalted(WORKSPACE)).toBe(true);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_001);
        });
      } finally {
        vi.useRealTimers();
      }
      expect(await screen.findByText("We don't know if you left the Workspace.")).toBeVisible();
      if (reply === 'dismissed')
        await userEvent.click(screen.getByRole('button', { name: 'Leave it' }));
    }
    if (reply === 'timely') {
      await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(true));

      act(() => {
        useWorkspaceStore.getState().setCurrentWorkspaceId(OTHER);
        useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE);
      });
      expect(workspaceReadsHalted(WORKSPACE)).toBe(true);
      await expect(
        transport.client.operations['workspace.read']({ workspaceId: WORKSPACE })
      ).rejects.toMatchObject({ name: 'AbortError' });
    }
    const marker = ['populated-note', WORKSPACE];
    queryClient.setQueryData(marker, { retained: true });
    transport.settleLeave();
    await waitFor(() => expect(transport.started).toContain(`workspace.leave:${WORKSPACE}`));

    await waitFor(() => expect(queryClient.getQueryData(marker)).toBeUndefined());
    act(() => {
      useWorkspaceStore.getState().setCurrentWorkspaceId(OTHER);
      useWorkspaceStore.getState().setCurrentWorkspaceId(WORKSPACE);
    });
    const read = transport.client.operations['workspace.read']({ workspaceId: WORKSPACE });
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    expect(prematureRead).not.toHaveBeenCalled();
    expect(workspaceReadsHalted(WORKSPACE)).toBe(true);
    expect(transport.started.filter((key) => key === `workspace.read:${WORKSPACE}`)).toHaveLength(
      0
    );

    admittedItems = [
      activeWorkspaceAdmission(WORKSPACE, 'Rejoined'),
      activeWorkspaceAdmission(OTHER, 'Other'),
    ];
    await act(async () => {
      await queryClient.resetQueries({ queryKey: accountAdmissionKey, exact: true });
    });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={transport.client}>
          <FreshAdmissionMount />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(false));
    const resumedRead = transport.client.operations['workspace.read']({ workspaceId: WORKSPACE });
    resumedRead.catch(() => undefined);
    await waitFor(() => expect(transport.started).toContain(`workspace.read:${WORKSPACE}`));
    const rejoined = activeWorkspaceAdmission(WORKSPACE, 'Rejoined');
    transport.resolvers.get(`workspace.read:${WORKSPACE}`)?.(
      new Response(JSON.stringify({ ...rejoined, ...rejoined.workspace }), {
        status: 200,
        headers: JSON_HEADERS,
      })
    );
    await expect(resumedRead).resolves.toMatchObject({ id: WORKSPACE });
  }

  it('keeps reads halted across Workspace selection during pending leave and after departure until fresh admission', async () =>
    checkLeave('timely'));

  it.each(['unknown', 'dismissed'] as const)(
    'halts protected reads after a late departure until fresh admission (%s)',
    checkLeave
  );

  it('delivers background decision toasts on /settings/account and cancels the subscription when leaving', async () => {
    let attentionCalls = 0;
    let holdAttention = false;
    let rows: (typeof BLOCKING_DECISION_ROW)[] = [];
    const transport = installFetch({
      leaveStatus: 200,
      onCustom: (url) => {
        if (url.pathname === '/api/app/operations/workspace.list') {
          const departed = transport.started.includes(`workspace.leave:${WORKSPACE}`);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: departed ? [] : [activeWorkspaceAdmission(WORKSPACE, 'Market research')],
              }),
              { status: 200, headers: JSON_HEADERS }
            )
          );
        }
        if (url.pathname === '/api/app/operations/conversation.navigation') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    activity: 'chat',
                    state: 'needs-you',
                    lastActivityAt: TIMESTAMP,
                    unreadCount: 0,
                    thread: {
                      id: THREAD,
                      owner: { kind: 'workspace', workspaceId: WORKSPACE },
                      name: 'Launch notes',
                      preview: 'Launch notes',
                      entryPath: 'conversation',
                      visibility: 'workspace',
                      status: 'active',
                      createdAt: TIMESTAMP,
                      updatedAt: TIMESTAMP,
                    },
                  },
                ],
                nextCursor: null,
              }),
              { status: 200, headers: JSON_HEADERS }
            )
          );
        }
        if (url.pathname === '/api/app/operations/attention.list' && !holdAttention) {
          attentionCalls += 1;
          return Promise.resolve(
            new Response(JSON.stringify({ items: rows }), { status: 200, headers: JSON_HEADERS })
          );
        }
        return undefined;
      },
    });

    document.hasFocus = () => true;
    const queryClient = renderWithClient(transport.client, <SettingsToastAndLeaveProbe />);
    await waitFor(() =>
      expect(queryClient.getQueryState(['attention', WORKSPACE])?.status).toBe('success')
    );

    rows = [BLOCKING_DECISION_ROW];
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['attention', WORKSPACE] });
    });
    expect((await screen.findAllByText(/Review the draft · Launch notes/)).length).toBeGreaterThan(
      0
    );

    holdAttention = true;
    void queryClient.invalidateQueries({ queryKey: ['attention', WORKSPACE] });
    await waitFor(() => expect(transport.held.has(`attention.list:${WORKSPACE}`)).toBe(true));
    const callsBeforeLeave = attentionCalls;

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(true));
    expect(transport.held.get(`attention.list:${WORKSPACE}`)?.aborted).toBe(true);
    expect(attentionCalls).toBe(callsBeforeLeave);
  });
});
