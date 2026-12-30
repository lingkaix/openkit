import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../test/deferred';
import {
  AT,
  approval,
  client,
  dashboard,
  Harness,
  ITEM,
  queryOwner,
  question,
  THREAD,
  TURN,
  USER,
  WS,
} from '../chat/timeline/__fixtures__/tw57fix';
import { useWorkspaceStore } from '../workspace-store';
import { OverviewScreen } from './OverviewScreen';

const scope = { workspaceId: WS, threadId: THREAD, turnId: TURN };
const caches: ReturnType<typeof queryOwner>[] = [];
afterEach(() => {
  for (const cache of caches.splice(0)) cache.clear();
  vi.unstubAllGlobals();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

function open({
  grant = false,
  proposal = false,
  phone = false,
  missing = false,
  partial = false,
  secret = false,
  denied = false,
} = {}) {
  if (phone)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('799px'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
  const item = grant ? approval() : question(secret);
  const requestId = grant ? 'approval-one' : 'question-one';
  const proposalDecision = vi.fn().mockResolvedValue({});
  const row = proposal
    ? {
        workspaceId: WS,
        id: 'decision',
        kind: 'knowledge_review',
        title: 'Review draft',
        createdAt: AT,
        summary: 'Update notes',
        source: {
          workspaceId: WS,
          ownerScope: { kind: 'workspace', workspaceId: WS },
          type: 'knowledge',
          knowledgeProposalId: 'draft',
          versionNumber: 1,
          baseRevision: 'base',
          candidateRevision: 'candidate',
          status: 'pending',
        },
        actions: [
          { kind: 'accept_knowledge', method: 'POST', label: 'Accept' },
          { kind: 'reject_knowledge', method: 'POST', label: 'Reject' },
        ],
      }
    : {
        ...scope,
        id: 'unrelated-row-key',
        itemId: ITEM,
        kind: grant ? 'approval' : 'question',
        createdAt: AT,
        title: 'Waiting for a decision',
        summary: 'Open this request',
        source: grant
          ? { ...scope, type: 'approval', approvalRequestId: requestId, itemId: ITEM }
          : { ...scope, type: 'protocol_item', itemType: 'user-input-request', itemId: ITEM },
        actions: grant
          ? [{ kind: 'grant_approval' }, { kind: 'deny_approval' }]
          : [{ kind: 'answer_question' }],
      };
  const cache = queryOwner();
  caches.push(cache);
  const answer = vi.fn().mockResolvedValue({ state: 'resolved', resolution: 'answered' });
  const respond = vi.fn().mockResolvedValue({ decision: 'granted' });
  const body = vi.fn().mockResolvedValue({ ...scope, item });
  const attention = vi.fn(async ({ workspaceId }) => {
    if (workspaceId !== WS) throw new Error('Other Workspace unavailable');
    return {
      items:
        answer.mock.calls.length || respond.mock.calls.length || proposalDecision.mock.calls.length
          ? []
          : [row],
    };
  });
  const api = client({
    'workspace.list': async () => ({
      items: (partial ? [WS, 'other'] : [WS]).map((id) => ({
        workspace: { id, name: id === WS ? 'Studio' : 'Other team', kind: 'project' },
        membershipStatus: 'active',
        accessCause: 'membership',
        isOwner: true,
        membershipRevision: 1,
        ownerUserId: USER,
        registryRevision: 1,
      })),
    }),
    'workspace.dashboard': async () => ({ activeWork: [], recentCompletions: [] }),
    'conversation.navigation': async () => ({ items: [], nextCursor: null }),
    'attention.list': attention,
    'thread.item-body': body,
    'thread.dashboard': async () => ({
      ...dashboard(),
      pendingRequests: missing
        ? []
        : [
            {
              requestId,
              state: 'pending',
              canRespond: grant && !denied,
              approvalEffect: grant
                ? {
                    status: 'available',
                    summary: 'Publish report',
                    detail: '{"operation":"publish","target":"Team library"}',
                  }
                : undefined,
            },
          ],
    }),
    'knowledge.proposal.decide': proposalDecision,
    'question.answer': answer,
    'approval.respond': respond,
  });
  render(
    <Harness api={api} cache={cache} entry="/needs-you">
      <OverviewScreen />
    </Harness>
  );
  return { body, answer, respond, attention, proposalDecision };
}

// DESIGN §9.13. Resolve the pending request through the same Core reads used by a Thread.
describe('Needs you decisions', () => {
  it('opens Knowledge in the originating Workspace only on explicit navigation', async () => {
    useWorkspaceStore.setState({ currentWorkspaceId: 'another' });
    open({ proposal: true });
    const link = await screen.findByRole('button', { name: 'Open in Knowledge' });
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe('another');
    await userEvent.click(link);
    expect(useWorkspaceStore.getState().currentWorkspaceId).toBe(WS);
  });
  it('opens a proposal in the phone sheet with acceptance held until inspection', async () => {
    const { proposalDecision } = open({ proposal: true, phone: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Review' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Review' }));
    expect(sheet.getByRole('button', { name: 'Accept' })).toBeDisabled();
    expect(sheet.getByRole('button', { name: 'Inspect changes' })).toBeEnabled();
    await userEvent.click(sheet.getByRole('button', { name: 'Reject' }));
    await waitFor(() =>
      expect(proposalDecision).toHaveBeenCalledExactlyOnceWith({
        workspaceId: WS,
        proposalId: 'draft',
        candidateRevision: 'candidate',
        decision: 'rejected',
        requestId: expect.any(String),
      })
    );
    expect(await screen.findByText('Proposal decision recorded.')).toBeVisible();
  });
  it('loads only the expanded question and answers once despite a false approval flag', async () => {
    const { body, answer, attention } = open();
    const pending = deferred<unknown>();
    answer.mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    const opener = await screen.findByRole('button', { name: 'View request' });
    expect(body).not.toHaveBeenCalled();
    await user.click(opener);
    const field = await screen.findByRole('textbox', { name: 'Value' });
    expect(body.mock.calls[0]?.[0]).toEqual({ ...scope, itemId: ITEM });
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.type(field, 'Friday');
    await user.click(screen.getByRole('button', { name: 'Submit answers' }));
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0]?.[0]).toEqual({
      workspaceId: WS,
      threadId: THREAD,
      userInputRequestId: 'question-one',
      answers: { value: ['Friday'] },
      requestId: expect.any(String),
    });
    expect(screen.getByRole('button', { name: 'Submitting answers' })).toBeDisabled();
    pending.resolve({ state: 'resolved', resolution: 'answered' });
    expect(await screen.findByText("You're all caught up")).toBeVisible();
    expect(attention.mock.calls.length).toBeGreaterThan(1);
    expect(answer).toHaveBeenCalledTimes(1);
  });
  it('opens the complete effect in a single phone sheet and confirms the exact raising Turn', async () => {
    const { respond } = open({ grant: true, phone: true });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'View request' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Decision' }));
    expect(await dialog.findByRole('region', { name: 'Complete exact effect' })).toHaveTextContent(
      'Team library'
    );
    await user.click(dialog.getByRole('button', { name: 'Approve' }));
    expect(respond).not.toHaveBeenCalled();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await user.click(dialog.getByRole('button', { name: 'Confirm approval' }));
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0]?.[0]).toEqual({
      ...scope,
      approvalRequestId: 'approval-one',
      decision: 'granted',
      requestId: expect.any(String),
    });
  });
  it.each([
    [{ missing: true }, /Request status is unavailable/i],
    [{ secret: true }, /Web can't send secret answers/i],
    [{ grant: true, denied: true }, /Approval actions are unavailable/i],
  ] as const)(
    'does not submit when a request is unavailable or restricted %#',
    async (options, message) => {
      const { answer, respond } = open(options);
      await userEvent.click(await screen.findByRole('button', { name: 'View request' }));
      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByRole('button', { name: /Approve|Submit answers/ })).toBeNull();
      expect(answer).not.toHaveBeenCalled();
      expect(respond).not.toHaveBeenCalled();
    }
  );
  it('keeps another Workspace visible and marks incomplete counts after a failed read', async () => {
    open({ partial: true });
    expect(await screen.findByText('Count incomplete')).toBeVisible();
    expect(await screen.findByRole('button', { name: 'View request' })).toBeEnabled();
    expect(screen.queryByText("You're all caught up")).toBeNull();
  });
});
