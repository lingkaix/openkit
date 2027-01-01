import { GRANT_VALUE_HANDOUT_DISCLOSURE } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreFailure } from '../../test/operation-failure';
import { lookAgain, repeatLabel, unknownOutcome } from '../../test/sent-change';
import {
  AT,
  approval,
  client,
  dashboard,
  Harness,
  ITEM,
  queryOwner,
  THREAD,
  TURN,
  WS,
} from '../chat/timeline/__fixtures__/tw57fix';
import { VaultGrantRequestsPanel } from './VaultGrantRequestsPanel';
import { VaultSecretsPanel } from './VaultSecretsPanel';

const reference = {
  referenceId: allocateEntityId('vault'),
  secretKind: 'github-token',
  currentVersion: 2,
  status: 'active',
};
const caches: ReturnType<typeof queryOwner>[] = [];
afterEach(() => {
  for (const cache of caches.splice(0)) cache.clear();
});

function open({
  admin = false,
  duplicate = false,
  approved = false,
  canApprove = true,
  canIssue = true,
  changed = false,
  loseAuthority = false,
  readFails = false,
  canRespond = true,
} = {}) {
  const cache = queryOwner();
  caches.push(cache);
  const scope = { workspaceId: WS, threadId: THREAD, turnId: TURN };
  const terms = {
    referenceId: reference.referenceId,
    ownerScope: 'workspace',
    lifetime: 'workspace',
    injectionPath: 'gateway-only',
    targetAgentId: 'agent_review',
  };
  const effect = {
    status: 'available',
    summary: 'Use credential',
    detail: JSON.stringify({ operation: 'vault.grant-issue', terms }),
  };
  const record = {
    ...scope,
    terms,
    effect,
    raisingTurnId: TURN,
    createdAt: AT,
    state: approved ? 'resolved' : 'pending',
    resolution: approved ? 'granted' : null,
    claim: 'unclaimed',
    delivery: 'undelivered',
    canApprove,
    canIssue,
    approvalRequestId: 'approval-one',
  };
  const references = duplicate
    ? [reference, { ...reference, referenceId: allocateEntityId('vault') }]
    : [reference];
  const respond = vi.fn().mockResolvedValue({});
  const issue = vi.fn().mockRejectedValue(new Error('Reply lost'));
  const create = vi.fn().mockResolvedValue({});
  const request = vi.fn().mockResolvedValue({});
  const resources = vi
    .fn()
    .mockResolvedValue({ agents: [{ name: 'Reviewer', id: 'agent_review', status: 'enabled' }] });
  const catalog = vi.fn().mockResolvedValue({
    items: [{ name: 'Outside this Workspace', id: 'agent_outside', status: 'enabled' }],
  });
  const listRequests = vi.fn(async () => {
    if (readFails && respond.mock.calls.length) throw new TypeError('Failed to fetch');
    return {
      items: [
        loseAuthority && respond.mock.calls.length ? { ...record, canApprove: false } : record,
      ],
    };
  });
  const api = client({
    'agent.list': catalog,
    'workspace.resources': resources,
    'thread.list': async () => ({ items: [{ id: THREAD, name: 'Release', status: 'active' }] }),
    'vault.reference-list': async () => ({ items: references }),
    'vault.grant-list': async () => ({ items: [] }),
    'vault.grant-request-list': listRequests,
    'attention.list': async () => ({
      items: [
        {
          ...scope,
          id: 'waiting',
          itemId: ITEM,
          kind: 'approval',
          createdAt: AT,
          source: { ...scope, type: 'approval', approvalRequestId: 'approval-one', itemId: ITEM },
          actions: [
            { kind: 'grant_approval' },
            { kind: 'deny_approval' },
            { kind: 'withdraw_request' },
          ],
        },
      ],
    }),
    'thread.item-body': async () => ({ ...scope, item: approval() }),
    'thread.dashboard': async () => ({
      ...dashboard(),
      pendingRequests: [
        {
          requestId: 'approval-one',
          state: 'pending',
          canRespond,
          approvalEffect: changed ? { ...effect, detail: '{"operation":"changed"}' } : effect,
        },
      ],
    }),
    'approval.respond': respond,
    'vault.grant-issue': issue,
    'vault.grant-create': create,
    'vault.grant-request': request,
  });
  const { unmount } = render(
    <Harness api={api} cache={cache}>
      {admin ? (
        <VaultSecretsPanel workspaceId={WS} />
      ) : (
        <VaultGrantRequestsPanel workspaceId={WS} references={references} />
      )}
    </Harness>
  );
  return {
    api,
    cache,
    unmount,
    respond,
    listRequests,
    issue,
    create,
    request,
    resources,
    catalog,
    user: userEvent.setup(),
  };
}

describe('Vault credential authority', () => {
  it('rechecks inventory and agent choices when reopening a recently visited Vault', async () => {
    const { api, cache, resources, unmount, user } = open({ admin: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create grant' })).toBeEnabled());
    unmount();
    cache.setDefaultOptions({ queries: { staleTime: 5000, retry: false } });
    resources.mockResolvedValueOnce({
      agents: [{ name: 'New reviewer', id: 'agent_next', status: 'enabled' }],
    });
    render(
      <Harness api={api} cache={cache}>
        <VaultSecretsPanel workspaceId={WS} />
      </Harness>
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create grant' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Grant target Agent/ }));
    expect(await screen.findByRole('option', { name: 'New reviewer' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Reviewer' })).toBeNull();
  });
  it('limits grant recipients to agents of the selected Workspace', async () => {
    const { user, resources, catalog } = open({ admin: true });
    await screen.findByRole('button', { name: 'Create grant' });
    await user.click(screen.getByRole('button', { name: /Grant target Agent/ }));
    expect(await screen.findByRole('option', { name: 'Reviewer' })).toBeVisible();
    expect(screen.queryByText('Outside this Workspace')).toBeNull();
    expect(resources.mock.calls[0]?.[0]).toEqual({ workspaceId: WS });
    expect(catalog).not.toHaveBeenCalled();
  });
  it('withholds edits when two credentials have the same visible name and version', async () => {
    const { create } = open({ admin: true, duplicate: true });
    expect(await screen.findAllByText(/do not have distinct names/)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Create grant' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rotate' })).toBeNull();
    expect(document.body.textContent).not.toContain(reference.referenceId);
    expect(create).not.toHaveBeenCalled();
  });
  it('previews the selected recipient and delivery and issues only the reviewed grant', async () => {
    const { user, create } = open({ admin: true });
    await screen.findByRole('button', { name: 'Create grant' });
    await user.click(screen.getByRole('button', { name: /Grant target Agent/ }));
    await user.click(await screen.findByRole('option', { name: 'Reviewer' }));
    await user.click(screen.getByRole('button', { name: /New grant delivery/ }));
    await user.click(await screen.findByRole('option', { name: 'Worker file' }));
    await user.click(screen.getByRole('button', { name: 'Create grant' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/Reviewer/)).toBeInTheDocument();
    expect(dialog.getByText(GRANT_VALUE_HANDOUT_DISCLOSURE)).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        {
          workspaceId: WS,
          referenceId: reference.referenceId,
          targetAgentId: 'agent_review',
          injectionPath: 'runtime-file',
        },
        { requestId: expect.any(String) }
      )
    );
  });
  it.each([{ canApprove: false }, { canRespond: false }, { changed: true }, { duplicate: true }])(
    'cannot approve when current authority or terms are missing %o',
    async (options) => {
      const { user, respond } = open(options);
      await user.click(await screen.findByRole('button', { name: 'Review exact effect' }));
      if (options.canRespond === false)
        expect(await screen.findByText(/Approval actions are unavailable/)).toBeInTheDocument();
      else {
        expect(await screen.findByRole('button', { name: 'Approve' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled();
      }
      expect(respond).not.toHaveBeenCalled();
    }
  );
  it('records a confirmed approval for the raising Turn without issuing or delivering', async () => {
    const { user, respond, issue } = open();
    await user.click(await screen.findByRole('button', { name: 'Review exact effect' }));
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve).toBeEnabled());
    await user.click(approve);
    expect(respond).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Confirm approval' }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith({
        workspaceId: WS,
        threadId: THREAD,
        turnId: TURN,
        approvalRequestId: 'approval-one',
        requestId: expect.any(String),
        decision: 'granted',
      })
    );
    expect(issue).not.toHaveBeenCalled();
  });
  it.each(['authority lost', 'read failed'])(
    'withholds an uncertain approval retry after a fresh read: %s',
    async (result) => {
      const { user, respond, listRequests } = open({
        loseAuthority: result === 'authority lost',
        readFails: result === 'read failed',
      });
      respond.mockRejectedValueOnce(new TypeError('Lost response'));
      await user.click(await screen.findByRole('button', { name: 'Review exact effect' }));
      const approve = await screen.findByRole('button', { name: 'Approve' });
      await waitFor(() => expect(approve).toBeEnabled());
      await user.click(approve);
      const before = listRequests.mock.calls.length;
      await user.click(await screen.findByRole('button', { name: 'Confirm approval' }));
      await waitFor(() => expect(listRequests.mock.calls.length).toBeGreaterThan(before));
      if (result === 'authority lost') {
        await screen.findByText(/Current administrator authority/);
        await screen.findByRole('button', { name: 'Deny' });
        expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      }
      function expectHeld() {
        const button = screen.queryByRole('button', { name: 'Approve' });
        if (button) expect(button).toBeDisabled();
        expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
        expect(respond).toHaveBeenCalledTimes(1);
      }
      await waitFor(expectHeld);
      const refreshed = listRequests.mock.calls.length;
      await lookAgain(user);
      await waitFor(() => expect(listRequests).toHaveBeenCalledTimes(refreshed + 1));
      expectHeld();
    }
  );
  it('withholds issue without separate authority', async () => {
    open({ approved: true, canIssue: false });
    await screen.findByText('Approved, awaiting issue');
    expect(screen.queryByRole('button', { name: 'Issue approved grant' })).toBeNull();
  });
  it('distinguishes explicit refusal from a lost grant reply', async () => {
    const { user, issue } = open({ approved: true });
    issue.mockRejectedValueOnce(await coreFailure(403, 'forbidden', 'Private refusal details'));
    await user.click(await screen.findByRole('button', { name: 'Issue approved grant' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Access denied.');
    expect(document.body.textContent).not.toMatch(/Private refusal details|Couldn’t confirm/);
    expect(issue).toHaveBeenCalledTimes(1);
  });
  it('requires confirmation and blocks repeat issue after a lost response', async () => {
    const { user, issue } = open({ approved: true });
    await user.click(await screen.findByRole('button', { name: 'Issue approved grant' }));
    expect(issue).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Confirm' }));
    await screen.findByText(unknownOutcome.issueGrant);
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(screen.queryByText(/Credential request failed/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Issue approved grant' })).toBeDisabled();
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith(
      {
        workspaceId: WS,
        threadId: THREAD,
        approvalRequestId: 'approval-one',
      },
      { requestId: expect.any(String) }
    );
  });
});
