import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../test/deferred';
import { coreFailure } from '../../../test/operation-failure';
import { repeatChange, unknownOutcome } from '../../../test/sent-change';
import { RequestNotSentError } from '../../account/account-visit';
import { ThreadStream } from '../ThreadStream';
import {
  approval,
  client,
  dashboard,
  Harness,
  ITEM,
  page,
  projected,
  queryOwner,
  question,
  THREAD,
  TURN,
  WS,
} from './__fixtures__/tw57fix';

vi.mock('../../../app/AppShell', () => ({ usePersistentNavigation: () => false }));
const caches: ReturnType<typeof queryOwner>[] = [];
beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  for (const cache of caches.splice(0)) cache.clear();
  vi.unstubAllGlobals();
});

function openRequest({
  item = question(),
  state = 'pending',
  canRespond = false,
  effect = false,
  disabled = false,
  noActions = false,
  removeOnAnswer = false,
  anchored = false,
  inline = false,
  operations = {},
}: {
  item?: ReturnType<typeof question>;
  state?: string;
  canRespond?: boolean;
  effect?: boolean;
  disabled?: boolean;
  noActions?: boolean;
  removeOnAnswer?: boolean;
  anchored?: boolean;
  inline?: boolean;
  operations?: Record<string, unknown>;
} = {}) {
  const cache = queryOwner();
  caches.push(cache);
  const scope = { workspaceId: WS, threadId: THREAD, turnId: TURN };
  const approve = item.type === 'approval-request';
  const requestId = approve ? item.approvalRequestId : 'question-one';
  const row = {
    ...scope,
    id: 'opaque-attention-row',
    itemId: anchored ? undefined : ITEM,
    kind: approve ? 'approval' : 'question',
    title: 'Waiting for a decision',
    summary: 'Review this request',
    createdAt: item.createdAt,
    source: approve
      ? {
          ...scope,
          type: 'approval',
          approvalRequestId: requestId,
          itemId: anchored ? undefined : ITEM,
        }
      : { ...scope, type: 'protocol_item', itemType: 'user-input-request', itemId: ITEM },
    actions: noActions
      ? []
      : [
          ...(approve
            ? [{ kind: 'grant_approval' }, { kind: 'deny_approval' }]
            : [{ kind: 'answer_question', disabled }]),
          { kind: 'withdraw_request' },
        ],
  };
  const body = vi.fn().mockResolvedValue({ ...scope, item });
  const answer = vi.fn().mockResolvedValue({ state: 'resolved', resolution: 'answered' });
  const respond = vi.fn().mockResolvedValue({ decision: 'denied' });
  const withdraw = vi.fn().mockResolvedValue({ state: 'ended' });
  const timeline = vi.fn(async ({ anchor }) => {
    const result = page('Earlier work');
    result.runs[0]!.narrative = [];
    if (anchor?.kind === 'approval-request') result.anchor = { turnId: TURN, itemId: ITEM };
    return result;
  });
  const pendingRequests =
    state === 'omitted'
      ? Array.from({ length: 8 }, (_, i) => ({
          requestId: `other-${i}`,
          state: 'pending',
          canRespond: true,
        }))
      : [
          {
            requestId,
            state,
            canRespond,
            approvalEffect: effect
              ? {
                  status: 'available',
                  summary: 'Publish the summary',
                  detail: '{"operation":"publish"}',
                }
              : undefined,
          },
        ];
  const api = client({
    'thread.timeline': timeline,
    'thread.dashboard': async () => ({ ...dashboard(), pendingRequests }),
    'attention.list': async () => ({
      items: removeOnAnswer && answer.mock.calls.length ? [] : [row],
    }),
    'thread.item-body': body,
    'question.answer': answer,
    'approval.respond': respond,
    'pending-request.withdraw': withdraw,
    ...operations,
  });
  render(
    <Harness cache={cache} api={api}>
      <ThreadStream
        workspaceId={WS}
        threadId={THREAD}
        sheets={
          inline
            ? undefined
            : {
                phone: true,
                decisionId: row.id,
                stepsTurnId: null,
                inspectTurnId: null,
                under: null,
                open: vi.fn(),
                close: vi.fn(),
              }
        }
      />
    </Harness>
  );
  return { body, answer, respond, withdraw, timeline, scope };
}

async function decision() {
  return within(await screen.findByRole('dialog', { name: 'Decision' }));
}

// DESIGN.md §9.12 and §9.13.
describe('Pending Request authority in the Thread decision sheet', () => {
  it('answers the exact unloaded Item by keyboard when the approval flag is false', async () => {
    const user = userEvent.setup();
    const { body, answer, scope } = openRequest();
    const dialog = await decision();
    const field = await dialog.findByRole('textbox', { name: 'Value' });
    expect(body.mock.calls[0]?.[0]).toEqual({ ...scope, itemId: ITEM });
    field.focus();
    await user.keyboard('Friday');
    await user.tab();
    expect(dialog.getByRole('button', { name: 'Submit answers' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    expect(answer.mock.calls[0]?.[0]).toEqual({
      workspaceId: WS,
      threadId: THREAD,
      userInputRequestId: 'question-one',
      requestId: expect.any(String),
      answers: { value: ['Friday'] },
    });
  });

  it('resolves an approval anchor and withholds both decisions from a denied viewer', async () => {
    const { timeline, respond } = openRequest({ item: approval(), anchored: true, effect: true });
    const dialog = await decision();
    expect(await dialog.findByText(/unavailable for this viewer/i)).toBeVisible();
    expect(
      timeline.mock.calls.some(([input]) => input.anchor?.approvalRequestId === 'approval-one')
    ).toBe(true);
    expect(dialog.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Deny' })).not.toBeInTheDocument();
    expect(respond).not.toHaveBeenCalled();
  });

  it('allows denial without granting an approval with missing effect detail', async () => {
    const { respond, scope } = openRequest({ item: approval(), canRespond: true });
    const dialog = await decision();
    expect(await dialog.findByRole('button', { name: 'Approve' })).toBeDisabled();
    await userEvent.click(dialog.getByRole('button', { name: 'Deny' }));
    expect(respond).toHaveBeenCalledWith({
      ...scope,
      approvalRequestId: 'approval-one',
      decision: 'denied',
      requestId: expect.any(String),
    });
  });

  it('rechecks a newly visible question when the opening dashboard predates the request', async () => {
    const fresh = deferred<unknown>();
    const read = vi
      .fn()
      .mockResolvedValueOnce({ ...dashboard(), pendingRequests: [] })
      .mockReturnValue(fresh.promise);
    const { answer } = openRequest({ operations: { 'thread.dashboard': read } });
    const dialog = await decision();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(dialog.queryByRole('button', { name: 'Submit answers' })).toBeNull();
    fresh.resolve({
      ...dashboard(),
      pendingRequests: [
        {
          requestId: 'question-one',
          state: 'pending',
          resolution: null,
          ending: null,
          disposition: null,
          canRespond: false,
        },
      ],
    });
    expect(await dialog.findByRole('button', { name: 'Submit answers' })).toBeDisabled();
    expect(answer).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps a ninth request inspectable without treating a historical Item as current authority', async () => {
    const { answer } = openRequest({ state: 'omitted' });
    const dialog = await decision();
    expect(await dialog.findByText(/request status is unavailable/i)).toBeVisible();
    expect(dialog.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(dialog.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
    expect(answer).not.toHaveBeenCalled();
  });

  it('explains secret refusal, collects nothing and can withdraw only the displayed request', async () => {
    const { withdraw, answer } = openRequest({ item: question(true), disabled: true });
    const dialog = await decision();
    expect(await dialog.findByText(/can't send secret answers/i)).toBeVisible();
    expect(dialog.queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Withdraw' }));
    expect(withdraw).toHaveBeenCalledWith({
      workspaceId: WS,
      threadId: THREAD,
      pendingRequestId: 'question-one',
      requestId: expect.any(String),
    });
    expect(answer).not.toHaveBeenCalled();
  });

  it('does not show or submit a different Turn returned for the requested Item', async () => {
    const other = { ...question(), turnId: 'another-turn' };
    openRequest({
      operations: {
        'thread.item-body': async () => ({
          workspaceId: WS,
          threadId: THREAD,
          turnId: TURN,
          item: other,
        }),
      },
    });
    const dialog = await decision();
    expect(await dialog.findByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(dialog.queryByRole('textbox')).not.toBeInTheDocument();
    expect(dialog.queryByText('Which value should be used?')).not.toBeInTheDocument();
  });

  it('keeps Close reachable while loading and retries a failed read without submitting', async () => {
    const pending = deferred<unknown>();
    const body = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ workspaceId: WS, threadId: THREAD, turnId: TURN, item: question() });
    const { answer } = openRequest({ operations: { 'thread.item-body': body } });
    const dialog = await decision();
    expect(await dialog.findByText(/Loading request/)).toBeVisible();
    expect(dialog.getByRole('button', { name: /Close/ })).toBeEnabled();
    pending.reject(new Error('Lost reply'));
    await userEvent.click(await dialog.findByRole('button', { name: 'Try again' }));
    expect(await dialog.findByRole('textbox', { name: 'Value' })).toBeEnabled();
    expect(answer).not.toHaveBeenCalled();
  });

  it('stops a refused answer without offering another write', async () => {
    const answer = vi
      .fn()
      .mockRejectedValue(await coreFailure(403, 'workspace_access_denied', 'Denied'));
    openRequest({ operations: { 'question.answer': answer } });
    const dialog = await decision();
    await userEvent.type(await dialog.findByRole('textbox', { name: 'Value' }), 'Friday');
    await userEvent.click(dialog.getByRole('button', { name: 'Submit answers' }));
    expect(await dialog.findByText(/answer was refused/i)).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it('keeps the answers when the request was not sent', async () => {
    const answer = vi
      .fn()
      .mockRejectedValueOnce(new RequestNotSentError())
      .mockResolvedValue({ state: 'resolved' });
    openRequest({ operations: { 'question.answer': answer } });
    const dialog = await decision();
    await userEvent.type(await dialog.findByRole('textbox', { name: 'Value' }), 'Friday');
    await userEvent.click(dialog.getByRole('button', { name: 'Submit answers' }));
    expect(
      await dialog.findByText('Request not sent. Check which account is signed in and try again.')
    ).toBeVisible();
    expect(dialog.queryByText(/refused/i)).toBeNull();
    const field = dialog.getByRole('textbox', { name: 'Value' });
    expect(field).toHaveValue('Friday');
    expect(field).toBeEnabled();
    expect(field).not.toHaveAttribute('readonly');
    expect(answer).toHaveBeenCalledOnce();
    const first = structuredClone(answer.mock.calls[0]![0]);
    expect(first).toMatchObject({
      userInputRequestId: 'question-one',
      requestId: expect.any(String),
      answers: { value: ['Friday'] },
    });
    await userEvent.click(dialog.getByRole('button', { name: 'Submit answers' }));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    const second = answer.mock.calls[1]![0];
    expect(second).toEqual({ ...first, requestId: expect.any(String) });
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.requestId).not.toBe(first.userInputRequestId);
  });

  it('shows a lost answer response and retries only the original map and command identity', async () => {
    const answer = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Lost response'))
      .mockResolvedValue({ state: 'resolved' });
    openRequest({ operations: { 'question.answer': answer } });
    const dialog = await decision();
    await userEvent.type(await dialog.findByRole('textbox', { name: 'Value' }), 'Friday');
    await userEvent.click(dialog.getByRole('button', { name: 'Submit answers' }));
    expect(await dialog.findByText(unknownOutcome.answers)).toBeVisible();
    expect(dialog.getByRole('textbox', { name: 'Value' })).toHaveValue('Friday');
    const first = structuredClone(answer.mock.calls[0]!);
    expect(first[0]).toMatchObject({
      userInputRequestId: 'question-one',
      requestId: expect.any(String),
      answers: { value: ['Friday'] },
    });
    expect(first[0].requestId).not.toBe(first[0].userInputRequestId);
    await repeatChange(userEvent, dialog);
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(answer.mock.calls[1]).toEqual(first);
  });

  it('does not use an approval flag to override a disabled answer action', async () => {
    const { answer } = openRequest({ canRespond: true, disabled: true });
    const dialog = await decision();
    expect(await dialog.findByText(/answers are unavailable/i)).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
    expect(answer).not.toHaveBeenCalled();
  });

  it('names the external effect and what cannot be recalled before granting permission', async () => {
    const { respond } = openRequest({
      item: approval(),
      canRespond: true,
      effect: true,
    });
    const dialog = await decision();
    await userEvent.click(await dialog.findByRole('button', { name: 'Approve' }));
    expect(dialog.getByText(/Confirm “Publish the summary”/)).toHaveTextContent(
      /reverse charges or take back information already shared/
    );
    expect(respond).not.toHaveBeenCalled();
  });

  it('requires confirmation of the exact destructive effect and lets Back cancel it', async () => {
    const item = approval();
    if (item.type !== 'approval-request') throw new Error('Approval fixture');
    const { respond, scope } = openRequest({
      item: { ...item, kind: 'destructive-action' },
      canRespond: true,
      effect: true,
    });
    const dialog = await decision();
    await userEvent.click(await dialog.findByRole('button', { name: 'Approve' }));
    expect(dialog.getByText(/cannot be undone/i)).toBeVisible();
    expect(dialog.getByRole('region', { name: 'Complete exact effect' })).toHaveTextContent(
      'publish'
    );
    await userEvent.click(dialog.getByRole('button', { name: 'Back' }));
    expect(respond).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole('button', { name: 'Approve' }));
    await userEvent.click(dialog.getByRole('button', { name: 'Confirm approval' }));
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith({
      ...scope,
      approvalRequestId: 'approval-one',
      decision: 'granted',
      requestId: expect.any(String),
    });
  });

  it('blocks another answer or withdrawal until the current command settles', async () => {
    const result = deferred<unknown>();
    const answer = vi.fn().mockReturnValue(result.promise);
    const { withdraw } = openRequest({ operations: { 'question.answer': answer } });
    const dialog = await decision();
    await userEvent.type(await dialog.findByRole('textbox', { name: 'Value' }), 'Friday');
    await userEvent.click(dialog.getByRole('button', { name: 'Submit answers' }));
    expect(await dialog.findByRole('button', { name: 'Submitting answers' })).toBeDisabled();
    expect(dialog.getByRole('button', { name: 'Withdraw' })).toBeDisabled();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(withdraw).not.toHaveBeenCalled();
    result.resolve({ state: 'resolved', resolution: 'answered' });
    expect(await dialog.findByText('Answers submitted.')).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
  });

  it('withholds answers and withdrawal when the row offers neither operation', async () => {
    const { answer, withdraw } = openRequest({ canRespond: true, noActions: true });
    const dialog = await decision();
    expect(await dialog.findByText(/answers are unavailable/i)).toBeVisible();
    expect(dialog.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument();
    expect(answer).not.toHaveBeenCalled();
    expect(withdraw).not.toHaveBeenCalled();
  });

  it('announces a recorded answer even when the refreshed list drops the row', async () => {
    const { answer } = openRequest({ removeOnAnswer: true });
    const dialog = await decision();
    await userEvent.type(await dialog.findByRole('textbox', { name: 'Value' }), 'Friday');
    await userEvent.click(dialog.getByRole('button', { name: 'Submit answers' }));
    expect(await dialog.findByText('Answers submitted.')).toBeVisible();
    expect(dialog.queryByRole('textbox')).not.toBeInTheDocument();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(dialog.getByRole('button', { name: 'Close' })).toBeEnabled();
  });
});

it('opens a pending approval from its card even when the original request exceeds the preview budget', async () => {
  const item = approval();
  if (item.type !== 'approval-request') throw new Error('Approval fixture');
  item.description = 'Publication detail. '.repeat(250);
  const text = JSON.stringify(item);
  const result = page('Earlier work');
  result.runs[0]!.narrative = [
    {
      ...projected(''),
      type: item.type,
      detail: {
        kind: 'preview',
        field: 'json',
        text: text.slice(0, 100),
        sizeBytes: text.length,
        side: 'head',
        truncated: true,
      },
    },
  ];
  openRequest({
    inline: true,
    item,
    canRespond: true,
    effect: true,
    operations: { 'thread.timeline': async () => result },
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Review: Publish the summary' }));
  const dialog = await decision();
  expect(await dialog.findByRole('button', { name: 'Approve' })).toBeEnabled();
  expect(dialog.getByRole('button', { name: 'Deny' })).toBeEnabled();
  expect(document.body).not.toHaveTextContent(text.slice(0, 100));
});
