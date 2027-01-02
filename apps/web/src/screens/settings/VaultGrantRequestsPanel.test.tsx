import type { VaultGrantRequestView } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { unknownOutcome } from '../../test/sent-change';
import { AccountScope } from '../account/AccountScope';
import { useAccountMutation } from '../account/session';
import { useInterruptTurn } from '../chat/data';
import {
  GRANT_ID,
  REQUESTED_REFERENCE_ID,
  references,
  request,
  setup,
  THREAD_ID,
  TURN_ID,
  terms,
  WORKSPACE_ID,
} from './grant-requests-test-support';
import { VaultGrantRequestsPanel } from './VaultGrantRequestsPanel';

function StopRun() {
  const stop = useInterruptTurn();
  const target = { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, turnId: TURN_ID };
  return (
    <>
      <button type="button" onClick={() => stop.mutate(target)}>
        Stop the run elsewhere
      </button>
      <output aria-label="Stop phase">{stop.state(WORKSPACE_ID, THREAD_ID, TURN_ID)?.phase}</output>
    </>
  );
}

describe('Vault grant request and review controls', () => {
  it('discloses complete captured terms before enabling the exact approval', async () => {
    const { operations } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Review exact effect' }));
    const evidence = await screen.findByRole('region', { name: 'Complete exact effect' });
    for (const part of ['vault.grant-issue', ...Object.values(terms)])
      expect(evidence.textContent).toContain(part);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm approval' }));
    await waitFor(() =>
      expect(operations['approval.respond']).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          turnId: TURN_ID,
          approvalRequestId: 'apr_fixture',
          decision: 'granted',
        })
      )
    );
    expect(operations['vault.grant-issue']).not.toHaveBeenCalled();
  });
  it('reviews a corrected request with the exact destination and port', async () => {
    setup();
    await screen.findByRole('button', { name: 'Review exact effect' });
    await userEvent.click(screen.getByRole('button', { name: /Requested credential/ }));
    await userEvent.click(await screen.findByRole('option', { name: /service · version 1/ }));
    const field = screen.getByLabelText('Destination origin');
    await userEvent.type(field, 'https://tools.example.test:port');
    const request = screen.getByRole('button', { name: 'Request credential-use grant' });
    expect(request).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, 'https://tools.example.test:8443');
    await userEvent.click(request);
    expect(await screen.findByRole('dialog')).toHaveTextContent('https://tools.example.test:8443');
  });

  it('sends supported exact requested terms without creating a grant or collecting secret material', async () => {
    const { operations } = setup();
    await screen.findByRole('button', { name: 'Review exact effect' });
    await userEvent.click(screen.getByRole('button', { name: /Requested credential/ }));
    await userEvent.click(await screen.findByRole('option', { name: /service · version 1/ }));
    await userEvent.click(screen.getByRole('button', { name: /Requested Agent/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Selected reviewer' }));
    await userEvent.click(screen.getByRole('button', { name: 'Request credential-use grant' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(operations['vault.grant-request']).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          threadId: THREAD_ID,
          terms: {
            referenceId: REQUESTED_REFERENCE_ID,
            ownerScope: 'workspace',
            lifetime: 'workspace',
            injectionPath: 'gateway-only',
            targetAgentId: 'agent_selected',
          },
        })
      )
    );
    expect(screen.queryByLabelText('Secret value')).not.toBeInTheDocument();
    expect(operations['vault.grant-issue']).not.toHaveBeenCalled();
  });
});

it('keeps unavailable exact disclosure non-approvable while deny and withdrawal remain available', async () => {
  const unavailable: VaultGrantRequestView = {
    ...request,
    effect: { status: 'unavailable', reason: 'Complete exact effect exceeds the detail limit.' },
  };
  const { operations } = setup(unavailable);
  await userEvent.click(await screen.findByRole('button', { name: 'Review exact effect' }));
  expect(await screen.findByRole('button', { name: 'Approve' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled();
  expect(operations['approval.respond']).not.toHaveBeenCalled();
});

// A-web-late-answer-P2
it('shows the unanswered decision of the reviewed request and nothing else of its conversation', async () => {
  const { operations } = setup(request, <StopRun />);
  operations['approval.respond'].mockRejectedValue(new TypeError('Failed to fetch'));
  await userEvent.click(await screen.findByRole('button', { name: 'Review exact effect' }));
  await userEvent.click(screen.getByRole('button', { name: 'Stop the run elsewhere' }));
  await waitFor(() => expect(screen.getByLabelText('Stop phase')).toHaveTextContent('unknown'));
  await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm approval' }));
  expect(await screen.findAllByText(unknownOutcome.approval)).toHaveLength(1);
  expect(screen.queryByText(unknownOutcome.interrupt)).toBeNull();
});

it('shows actual current grant issue separately from approval and disables issue after an uncertain response', async () => {
  const approved: VaultGrantRequestView = { ...request, state: 'resolved', resolution: 'granted' };
  const { operations } = setup(approved);
  operations['vault.grant-issue'].mockRejectedValueOnce(new Error('Synthetic uncertain issue'));
  await userEvent.click(await screen.findByRole('button', { name: 'Issue approved grant' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(operations['vault.grant-issue']).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole('button', { name: 'Issue approved grant' })).toBeDisabled();
  const list = operations['vault.grant-request-list'];
  const before = list.mock.calls.length;
  await userEvent.click(screen.getByRole('button', { name: 'Refresh credential requests' }));
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
  expect(operations['vault.grant-issue']).toHaveBeenCalledTimes(1);
});

it('rejects secret-shaped request fields before operation or mutation-cache admission', async () => {
  const { operations, cache } = setup();
  await screen.findByRole('button', { name: 'Review exact effect' });
  const canary = 'ghp_FAKE_51e1';
  await userEvent.click(screen.getByRole('button', { name: /Requested credential/ }));
  await userEvent.click(await screen.findByRole('option', { name: /service · version 1/ }));
  await userEvent.type(screen.getByLabelText('Requested expiry (UTC)'), canary);
  const submit = screen.getByRole('button', { name: 'Request credential-use grant' });
  expect(submit).toBeEnabled();
  await userEvent.click(submit);
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'Credential request fields are invalid.'
  );
  expect(operations['vault.grant-request']).not.toHaveBeenCalled();
  expect(cache.getMutationCache().getAll()).toHaveLength(0);
  expect(
    JSON.stringify(
      cache
        .getQueryCache()
        .getAll()
        .map((entry) => entry.state)
    )
  ).not.toContain(canary);
  expect(screen.getByRole('button', { name: /Requested credential/ })).not.toHaveTextContent(
    'service · version 1'
  );
  expect(screen.getByLabelText('Requested expiry (UTC)')).toHaveValue('');
  expect(document.body.textContent).not.toContain(canary);
});

function SignIn() {
  const account = useAccountMutation();
  return (
    <button
      type="button"
      onClick={() => account.mutate({ operation: 'signIn', email: '', password: '', name: '' })}
    >
      Sign in
    </button>
  );
}

it('rechecks private request reads after account transition and cached remount without reviving departed work', async () => {
  const currentThreadId = allocateEntityId('th');
  const previous = {
    ...request,
    approvalRequestId: 'apr_previous_account',
    state: 'resolved' as const,
    resolution: 'granted' as const,
  };
  const current = {
    ...request,
    approvalRequestId: 'apr_current_account',
    threadId: currentThreadId,
  };
  const previousRows = { workspaceId: WORKSPACE_ID, threadId: THREAD_ID, items: [previous] };
  const currentRows = { workspaceId: WORKSPACE_ID, threadId: currentThreadId, items: [current] };
  const previousThreads = {
    items: [{ id: THREAD_ID, name: 'Previous private Thread', status: 'active' }],
  };
  const currentThreads = {
    items: [{ id: currentThreadId, name: 'Current authorized Thread', status: 'active' }],
  };
  const issue = deferred<typeof previous>();
  let threadRead = deferred<typeof currentThreads>();
  let requestRead = deferred<typeof currentRows>();
  let currentAccount = false;
  const operations = {
    'workspace.resources': vi.fn().mockResolvedValue({
      agents: [
        { id: 'agent_review', name: 'Reviewer', status: 'enabled' },
        { id: 'agent_selected', name: 'Selected reviewer', status: 'enabled' },
      ],
    }),
    'thread.list': vi.fn(() =>
      currentAccount ? threadRead.promise : Promise.resolve(previousThreads)
    ),
    'vault.grant-request-list': vi.fn(() =>
      currentAccount ? requestRead.promise : Promise.resolve(previousRows)
    ),
    'vault.grant-issue': vi.fn(() => issue.promise),
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const client = {
    core: { meta: vi.fn().mockResolvedValue({}) },
    auth: {
      email: {
        signIn: vi.fn(async () => {
          currentAccount = true;
        }),
      },
    },
    operations,
  } as unknown as CoreClient;
  const tree = (key: number) => (
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        <AccountScope>
          <SignIn />
          <VaultGrantRequestsPanel key={key} references={references} workspaceId={WORKSPACE_ID} />
        </AccountScope>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const page = render(tree(0));
  await userEvent.click(await screen.findByRole('button', { name: 'Issue approved grant' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(operations['vault.grant-issue']).toHaveBeenCalledTimes(1));
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(screen.queryByText('apr_previous_account')).not.toBeInTheDocument();
  expect(screen.queryByText('Previous private Thread')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Requested credential/ })).toBeDisabled();
  await act(async () => {
    threadRead.resolve(currentThreads);
  });
  await waitFor(() => expect(operations['vault.grant-request-list']).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: /Requested credential/ })).toBeDisabled();

  // A departed pending read cannot satisfy another mount, even with fresh Thread cache data.
  const departedRead = requestRead;
  threadRead = deferred<typeof currentThreads>();
  requestRead = deferred<typeof currentRows>();
  page.rerender(tree(1));
  await waitFor(() => expect(operations['thread.list']).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole('button', { name: 'Review exact effect' })).not.toBeInTheDocument();
  expect(screen.queryByText('apr_current_account')).not.toBeInTheDocument();
  expect(screen.queryByText('Current authorized Thread')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Requested credential/ })).toBeDisabled();
  await act(async () => {
    departedRead.resolve(currentRows);
    await departedRead.promise;
  });
  expect(screen.queryByRole('button', { name: 'Review exact effect' })).not.toBeInTheDocument();
  expect(screen.queryByText('apr_current_account')).not.toBeInTheDocument();
  await act(async () => {
    threadRead.resolve(currentThreads);
  });
  await waitFor(() => expect(operations['vault.grant-request-list']).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole('button', { name: 'Review exact effect' })).not.toBeInTheDocument();
  expect(screen.queryByText('apr_current_account')).not.toBeInTheDocument();
  await act(async () => {
    requestRead.resolve(currentRows);
  });
  await screen.findByRole('button', { name: 'Review exact effect' });
  expect(screen.getByRole('button', { name: /Requested credential/ })).toBeEnabled();
  // The late answer to the person before changes nothing that the current person sees.
  await act(async () => {
    issue.resolve({ ...previous, grantId: GRANT_ID });
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(screen.getByRole('button', { name: 'Review exact effect' })).toBeVisible();
  expect(screen.getByRole('button', { name: /Requested credential/ })).toBeEnabled();
  expect(operations['vault.grant-issue']).toHaveBeenCalledTimes(1);
  expect(operations['vault.grant-request-list']).toHaveBeenCalledTimes(3);
  expect(screen.queryByText('apr_previous_account')).not.toBeInTheDocument();
});
