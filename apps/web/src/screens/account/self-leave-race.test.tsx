import { createCoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { CoreClientProvider, useCoreClient } from '../../app/core-client';
import { useWorkspaceStore } from '../workspace-store';
import { useSelfLeave } from './data';
import { bindWorkspaceFetch, resumeWorkspaceReads, workspaceReadsHalted } from './leave-scope';

const WORKSPACE = 'ws_00000000-0000-7b10-9af8-12fd37a880e0';
const OTHER = 'ws_00000000-0000-7ec6-8e33-a3b1d758efc6';
const JSON_HEADERS = { 'content-type': 'application/json' };

const REMOVED_MEMBER = {
  workspaceId: WORKSPACE,
  userId: 'usr_00000000-0000-732c-ad36-35686dc3d29f',
  invitationId: 'inv_00000000-0000-78ae-a7e0-8c4d9c853643',
  joinedAt: '2026-08-04T00:00:00.000Z',
  revision: 18,
  createdAt: '2026-08-04T00:00:00.000Z',
  updatedAt: '2026-08-04T00:00:00.000Z',
  status: 'removed',
  isOwner: false,
  removedAt: '2026-08-04T00:00:00.000Z',
};

/** Holds Workspace reads until leave aborts them, and lets the leave call itself finish. */
function installFetch(leaveStatus: 200 | 403) {
  const started: string[] = [];
  const held = new Map<string, AbortSignal>();
  const fetchImpl: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/meta')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ protocolVersion: '0.7.0', capabilities: [], eventFamilies: [] }),
          { status: 200, headers: JSON_HEADERS }
        )
      );
    }
    if (url.includes('/operations/workspace.leave')) {
      const body =
        leaveStatus === 200
          ? { member: REMOVED_MEMBER }
          : {
              protocolVersion: '0.7.0',
              code: 'workspace_access_denied',
              message: 'Workspace access denied.',
            };
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: leaveStatus, headers: JSON_HEADERS })
      );
    }
    const operation = url.includes('workspace.read')
      ? 'workspace.read'
      : url.includes('attention.list')
        ? 'attention.list'
        : 'other';
    const workspaceId =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as { workspaceId?: string }).workspaceId
        : undefined;
    const key = `${operation}:${workspaceId ?? ''}`;
    started.push(key);
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (!signal) return;
      if (signal.aborted) {
        abort();
        return;
      }
      held.set(key, signal);
      signal.addEventListener('abort', abort, { once: true });
    });
  };
  return {
    started,
    held,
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

function renderProbe(client: ReturnType<typeof installFetch>['client']) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <Probe />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return queryClient;
}

describe('self-leave race', () => {
  beforeEach(() => {
    resumeWorkspaceReads(WORKSPACE);
    resumeWorkspaceReads(OTHER);
    useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null });
    useWorkspaceStore.setState({ currentWorkspaceId: WORKSPACE, selectionUserKey: null });
  });

  it('cancels in-flight Workspace reads, refuses their refetch, and drops the cache after leave', async () => {
    const transport = installFetch(200);
    const queryClient = renderProbe(transport.client);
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
    await waitFor(() => expect(queryClient.getQueryData(['attention', WORKSPACE])).toBeUndefined());
    expect(scopedStarts()).toHaveLength(startedBeforeLeave);
    expect(queryClient.getQueryState(['attention', OTHER])?.fetchStatus).toBe('fetching');
  });

  it('resumes Workspace reads when leave fails', async () => {
    const transport = installFetch(403);
    const queryClient = renderProbe(transport.client);
    await waitFor(() => expect(transport.held.has(`attention.list:${WORKSPACE}`)).toBe(true));
    const attentionStarts = () =>
      transport.started.filter((key) => key === `attention.list:${WORKSPACE}`).length;
    const startedBeforeLeave = attentionStarts();

    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(workspaceReadsHalted(WORKSPACE)).toBe(false));
    await waitFor(() => expect(attentionStarts()).toBeGreaterThan(startedBeforeLeave));
    expect(queryClient.getQueryCache().find({ queryKey: ['attention', WORKSPACE] })).toBeDefined();
  });
});
