import type {
  AutomationFullRecord,
  AutomationHistoryResponse,
  AutomationRecord,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient, type WorkspaceRecord } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { checkForms, type FormCheck, renderForm, textField } from '../../test/form-check';
import { coreFailure } from '../../test/operation-failure';
import {
  failedResultRead,
  leaveChange,
  lookAgain,
  repeatLabel,
  retryResultRead,
  unknownOutcome,
} from '../../test/sent-change';
import { useWorkspaceStore } from '../workspace-store';
import { AutomationsScreen } from './AutomationsScreen';

const connection = vi.hoisted(() => ({ failed: false }));

vi.mock('../../app/core-client', async (original) => ({
  ...(await original<typeof import('../../app/core-client')>()),
  useConnection: () => ({ checking: false, failed: connection.failed }),
}));

const at = '2026-10-16T00:00:00.000Z';
const resumeAt = '2999-01-01T00:00:00.000Z';
const workspace: WorkspaceRecord = {
  id: 'ws1',
  kind: 'general',
  name: 'Project',
  status: 'active',
  createdAt: at,
  updatedAt: at,
  counts: { artifactCount: 0, knowledgeEntryCount: 0, threadCount: 1 },
};
const original: AutomationFullRecord = {
  id: 'auto_one',
  workspaceId: 'ws1',
  threadId: 'th1',
  name: 'Poll status',
  intervalSeconds: 60,
  prompt: 'Inspect the build',
  responsibleUserId: 'user_creator',
  runsForUserId: null,
  actor: { kind: 'automation', id: 'auto_one', responsibleUserId: 'user_creator' },
  status: 'paused',
  revision: 1,
  nextScheduledAt: null,
  greatestAccountedScheduledAt: null,
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
};

type Occurrence = Extract<
  AutomationHistoryResponse['items'][number],
  { kind: 'occurrence' }
>['record'];
/** A returned admission projection, distinct from an actual retained Turn. */
function occurrenceRecord(overrides: Partial<Occurrence> = {}): Occurrence {
  return {
    id: 'occ1',
    source: 'slot',
    scheduleId: original.id,
    workspaceId: 'ws1',
    definitionRevision: 1,
    scheduledAt: at,
    deadline: '2026-10-16T00:10:00.000Z',
    snapshot: original,
    state: 'admission-accepted',
    attempts: [{ number: 1, at, code: 'accepted', summary: 'Accepted' }],
    requestId: '7ac2de20-ea21-4d37-8f16-62532bf2871d',
    queueEntryId: 'queue1',
    turnId: 'turn1',
    createdAt: at,
    terminalAt: at,
    resolvedSelection: { agentId: 'worker', profileId: null, modelId: 'model' },
    schedulerStatus: 'queued',
    publicationIssue: null,
    ...overrides,
  };
}

/** Real typed operation boundary; mutable fixture records model only returned server truth. */
function fixture(
  overrides: Partial<CoreClient['operations']> = {},
  initial: AutomationRecord[] = [original]
) {
  let records = initial;
  const operations = {
    'workspace.list': vi.fn<CoreClient['operations']['workspace.list']>().mockResolvedValue({
      items: [workspace, { ...workspace, id: 'ws2', name: 'Other' }].map((record) => ({
        workspace: record,
        isOwner: true,
        membershipStatus: 'active',
        accessCause: 'membership',
        membershipRevision: 1,
        ownerUserId: 'user_creator',
        registryRevision: 1,
      })),
    }),
    'thread.list': vi
      .fn<CoreClient['operations']['thread.list']>()
      .mockImplementation(async ({ workspaceId }) => ({
        items: [
          {
            id: 'th1',
            owner: { kind: 'workspace', workspaceId: workspaceId },
            name: 'Target thread',
            preview: 'Target',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: at,
            updatedAt: at,
          },
        ],
      })),
    'automation.list': vi
      .fn<CoreClient['operations']['automation.list']>()
      .mockImplementation(async () => ({ items: records })),
    'automation.create': vi
      .fn<CoreClient['operations']['automation.create']>()
      .mockImplementation(async (input) => {
        const record = {
          ...original,
          ...input,
          id: 'auto_new',
          actor: { ...original.actor, id: 'auto_new' },
          status: 'paused' as const,
        };
        if (input.monthlyUtc) Reflect.deleteProperty(record, 'intervalSeconds');
        records = [...records, record];
        return record;
      }),
    'automation.update': vi
      .fn<CoreClient['operations']['automation.update']>()
      .mockImplementation(async ({ automationId, expectedRevision, scheduledAt, ...input }) => {
        const record = records.find((r) => r.id === automationId)!;
        const updated = {
          ...record,
          ...input,
          revision: expectedRevision + 1,
          nextScheduledAt: scheduledAt ?? null,
        } as AutomationRecord;
        if (input.monthlyUtc) Reflect.deleteProperty(updated, 'intervalSeconds');
        if (input.intervalSeconds !== undefined) Reflect.deleteProperty(updated, 'monthlyUtc');
        records = records.map((r) => (r.id === automationId ? updated : r));
        return updated;
      }),
    'automation.delete': vi
      .fn<CoreClient['operations']['automation.delete']>()
      .mockImplementation(async ({ automationId }) => {
        records = records.map((r) => (r.id === automationId ? { ...r, status: 'deleted' } : r));
        return null;
      }),
    'scheduler.cancel': vi
      .fn<CoreClient['operations']['scheduler.cancel']>()
      .mockResolvedValue({ cancelled: true }),
    'automation.history': vi
      .fn<CoreClient['operations']['automation.history']>()
      .mockResolvedValue({ items: [], nextBefore: null }),
    ...overrides,
  };
  const client = { operations } as unknown as CoreClient;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const mounted = renderForm(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <AutomationsScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  return { operations, queryClient, mounted };
}

beforeEach(() => {
  connection.failed = false;
  useWorkspaceStore.setState({ currentWorkspaceId: 'ws1', selectionUserKey: null });
});
afterEach(cleanup);

it.each(['Pause', 'Delete'] as const)(
  'sends %s once while its answer is missing',
  async (action) => {
    const user = userEvent.setup();
    const active = { ...original, status: 'active' as const, nextScheduledAt: resumeAt };
    const peer = {
      ...active,
      id: 'auto_two',
      name: 'Another schedule',
      actor: { ...active.actor, id: 'auto_two' },
    };
    const list = vi.fn().mockResolvedValue({ items: [active, peer] });
    const send = vi.fn().mockRejectedValue(new TypeError('Answer lost'));
    const pause = action === 'Pause';
    fixture({ 'automation.list': list, [pause ? 'automation.update' : 'automation.delete']: send });
    const button = (name: string) => screen.getByRole('button', { name: action + ' ' + name });
    async function submit(n: number, revision: number) {
      await waitFor(() => expect(button(active.name)).toBeEnabled());
      await user.click(button(active.name));
      if (!pause) {
        expect(send).toHaveBeenCalledTimes(n - 1);
        await user.click(
          within(await screen.findByRole('dialog')).getByRole('button', {
            name: 'Delete automation',
          })
        );
      }
      await waitFor(() => expect(send).toHaveBeenCalledTimes(n));
      expect(send.mock.calls[n - 1]).toEqual([
        pause
          ? { automationId: active.id, expectedRevision: revision, status: 'paused' }
          : { automationId: active.id },
        { requestId: expect.any(String) },
      ]);
    }
    await submit(1, 1);
    const notice = pause
      ? "We don't know if automation auto_one was paused."
      : "We don't know if automation auto_one was deleted.";
    await screen.findByText(notice);
    expect(button(active.name)).toBeDisabled();
    expect(button(peer.name)).toBeEnabled();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    const before = list.mock.calls.length;
    list.mockResolvedValue({ items: [{ ...active, revision: 2 }, peer] });
    await lookAgain(user);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    expect(send).toHaveBeenCalledTimes(1);
    expect(button(active.name)).toBeDisabled();
    await leaveChange(user);
    await submit(2, 2);
    expect(send.mock.calls[1]![1].requestId).not.toEqual(send.mock.calls[0]![1].requestId);
  }
);

it('closes event history when a refresh hides the same schedule', async () => {
  const user = userEvent.setup();
  const { name, threadId, actor, prompt, ...metadata } = original;
  const hidden = { ...metadata, detailsHidden: true as const };
  let restricted = false;
  fixture({
    'automation.list': async () => ({ items: [restricted ? hidden : original] }),
    'automation.history': async () => ({
      items: [{ kind: 'occurrence', record: occurrenceRecord({ source: 'event' }) }],
      nextBefore: null,
    }),
  });
  await user.click(await screen.findByRole('button', { name: `History ${name}` }));
  expect(await screen.findByText('Trigger: Event')).toBeInTheDocument();
  expect(screen.getByText('View Turn turn1')).toBeInTheDocument();
  restricted = true;
  await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
  await screen.findByText(`Schedule ${original.id}`);
  expect(screen.queryByText('View Turn turn1')).not.toBeInTheDocument();
  restricted = false;
  await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
  expect(
    await screen.findByRole('button', { name: `History ${name}`, expanded: false })
  ).toBeInTheDocument();
});

it('explains that changing who a schedule runs for does not alter a run already started', async () => {
  const user = userEvent.setup();
  fixture();
  expect(
    await screen.findByText(
      'Changing who a schedule runs for doesn’t change a run that already started.'
    )
  ).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Resume Poll status' }));
  expect(
    screen.getByText(
      /Starting this schedule makes you the person it runs for\. Its runs use your ordinary Workspace rights\. Changing who a schedule runs for doesn’t change a run that already started\./i
    )
  ).toBeVisible();
});

it('exposes whether automation history is expanded', async () => {
  const user = userEvent.setup();
  fixture();
  const history = await screen.findByRole('button', {
    name: 'History Poll status',
    expanded: false,
  });
  await user.click(history);
  expect(
    screen.getByRole('button', { name: 'History Poll status', expanded: true })
  ).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'History Poll status' })).toHaveTextContent(
    'Hide history'
  );
});

it('creates a paused fixed-interval schedule in the selected Workspace and existing Thread', async () => {
  const user = userEvent.setup();
  const { operations } = fixture({}, []);
  expect(await screen.findByText('No automations')).toBeInTheDocument();
  await user.type(screen.getByLabelText('Name'), 'Daily check');
  await user.type(screen.getByLabelText('Worker input'), 'Inspect status');
  await user.click(screen.getByRole('button', { name: /Target Thread/ }));
  await user.click(screen.getByRole('option', { name: 'Target thread' }));
  await user.dblClick(screen.getByRole('button', { name: 'Create paused automation' }));
  await waitFor(() =>
    expect(operations['automation.create']).toHaveBeenCalledWith(
      {
        workspaceId: 'ws1',
        threadId: 'th1',
        name: 'Daily check',
        prompt: 'Inspect status',
        intervalSeconds: 60,
      },
      { requestId: expect.any(String) }
    )
  );
  expect(operations['automation.create']).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('Daily check')).toBeInTheDocument();
  expect(screen.getByText('Target Thread: Target thread')).toBeInTheDocument();
  expect(screen.getByText('Automation created paused.')).toBeInTheDocument();
});

it('keeps the lines of Worker input when a schedule is edited and reopened', async () => {
  const user = userEvent.setup();
  fixture();
  await user.click(await screen.findByRole('button', { name: 'Edit Poll status' }));
  const input = screen.getByLabelText('Edit worker input');
  await user.clear(input);
  await user.type(input, 'Inspect status{Enter}{Enter}List changes{Enter}');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Automation updated.');
  await user.click(screen.getByRole('button', { name: 'Close edit' }));
  await user.click(await screen.findByRole('button', { name: 'Edit Poll status' }));
  expect(screen.getByLabelText('Edit worker input')).toHaveValue(
    'Inspect status\n\nList changes\n'
  );
});

it('edits paused bytes, resumes at an explicit UTC instant, pauses, then confirms deletion using current revisions', async () => {
  const user = userEvent.setup();
  const { operations } = fixture();
  await user.click(await screen.findByRole('button', { name: 'Edit Poll status' }));
  await user.clear(screen.getByLabelText('Edit name'));
  await user.type(screen.getByLabelText('Edit name'), 'Edited schedule');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(operations['automation.update']).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: original.id,
        expectedRevision: 1,
        name: 'Edited schedule',
      }),
      { requestId: expect.any(String) }
    )
  );
  await user.click(await screen.findByRole('button', { name: 'Resume Edited schedule' }));
  await user.type(screen.getByLabelText('Next nominal instant (UTC)'), resumeAt);
  await user.click(screen.getByRole('button', { name: 'Confirm resume' }));
  await waitFor(() =>
    expect(operations['automation.update']).toHaveBeenLastCalledWith(
      {
        automationId: original.id,
        expectedRevision: 2,
        status: 'active',
        scheduledAt: resumeAt,
      },
      { requestId: expect.any(String) }
    )
  );
  await user.click(await screen.findByRole('button', { name: 'Pause Edited schedule' }));
  await waitFor(() =>
    expect(operations['automation.update']).toHaveBeenLastCalledWith(
      {
        automationId: original.id,
        expectedRevision: 3,
        status: 'paused',
      },
      { requestId: expect.any(String) }
    )
  );
  await user.click(await screen.findByRole('button', { name: 'Delete Edited schedule' }));
  const dialog = screen.getByRole('dialog', { name: 'Delete automation' });
  expect(within(dialog).getByText(/Accepted work continues/)).toBeInTheDocument();
  await user.click(within(dialog).getByRole('button', { name: 'Delete automation' }));
  await waitFor(() =>
    expect(operations['automation.delete']).toHaveBeenCalledWith(
      { automationId: original.id },
      { requestId: expect.any(String) }
    )
  );
  const ids = [
    ...vi.mocked(operations['automation.update']).mock.calls,
    ...vi.mocked(operations['automation.delete']).mock.calls,
  ].map((call) => call[1]!.requestId);
  expect(new Set(ids).size).toBe(4);
  expect(await screen.findByText('deleted')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Resume Edited schedule' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Edit Edited schedule' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Delete Edited schedule' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'History Edited schedule' }));
  expect(await screen.findByText('No occurrences recorded.')).toBeInTheDocument();
  expect(operations['automation.history']).toHaveBeenCalledWith(
    {
      automationId: original.id,
      limit: 32,
    },
    { signal: expect.any(AbortSignal) }
  );
});

it('shows accepted-but-queued, typed failed attempts, exact ranges and bounded history pagination', async () => {
  const user = userEvent.setup();
  const occurrence = { kind: 'occurrence' as const, record: occurrenceRecord() };
  const first: AutomationHistoryResponse = {
    items: [
      occurrence,
      {
        ...occurrence,
        record: {
          ...occurrence.record,
          id: 'occ2',
          state: 'admission-failed',
          queueEntryId: null,
          turnId: null,
          schedulerStatus: null,
          attempts: [
            {
              number: 1,
              at,
              code: 'queue_backlog_full',
              summary: 'Do not display raw dependency diagnostics',
            },
          ],
        },
      },
    ],
    nextBefore: at,
  };
  const second: AutomationHistoryResponse = {
    items: [
      {
        kind: 'expired-range',
        record: {
          id: 'range1',
          scheduleId: original.id,
          workspaceId: 'ws1',
          definitionRevision: 1,
          intervalSeconds: 60,
          firstScheduledAt: '2026-10-15T00:00:00.000Z',
          lastScheduledAt: '2026-10-15T00:59:00.000Z',
          count: 60,
          reason: 'deadline_elapsed',
          snapshot: original,
          createdAt: at,
          terminalAt: at,
        },
      },
    ],
    nextBefore: null,
  };
  const history = vi
    .fn<CoreClient['operations']['automation.history']>()
    .mockResolvedValueOnce(first)
    .mockResolvedValue(second);
  fixture({ 'automation.history': history });
  await user.click(await screen.findByRole('button', { name: 'History Poll status' }));
  expect(await screen.findByText('Accepted')).toBeInTheDocument();
  expect(screen.getByText('Scheduler: queued')).toBeInTheDocument();
  expect(screen.getByText(/queue_backlog_full/)).toBeInTheDocument();
  expect(screen.queryByText('Do not display raw dependency diagnostics')).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'View Turn turn1' })).toHaveAttribute(
    'href',
    '/w/ws1/t/th1?turnId=turn1'
  );
  await user.click(screen.getByRole('button', { name: 'Load older history' }));
  expect(await screen.findByText(/60 expired instants/)).toBeInTheDocument();
  expect(screen.getByText(/2026-10-15T00:59:00.000Z/)).toBeInTheDocument();
  expect(history).toHaveBeenLastCalledWith(
    { automationId: original.id, limit: 32, before: at },
    { signal: expect.any(AbortSignal) }
  );
});

it('blocks duplicate pending actions and isolates late responses after a Workspace switch', async () => {
  const user = userEvent.setup();
  let resolve!: (record: AutomationRecord) => void;
  const update = vi.fn<CoreClient['operations']['automation.update']>().mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  fixture({ 'automation.update': update });
  await user.click(await screen.findByRole('button', { name: 'Resume Poll status' }));
  await user.type(screen.getByLabelText('Next nominal instant (UTC)'), resumeAt);
  await user.dblClick(screen.getByRole('button', { name: 'Confirm resume' }));
  expect(update).toHaveBeenCalledTimes(1);
  act(() => useWorkspaceStore.getState().setCurrentWorkspaceId('ws2'));
  await waitFor(() => expect(screen.queryByText('Poll status')).not.toBeInTheDocument());
  await act(async () => resolve({ ...original, status: 'active', revision: 2 }));
  expect(screen.queryByText('Poll status')).not.toBeInTheDocument();
  expect(screen.queryByText('Automation resumed.')).not.toBeInTheDocument();
});

it.each([
  { kind: 'transport', failure: new TypeError('private transport detail') },
  { kind: 'HTTP 500', failure: new ApiCallError(500, 'private transport detail') },
])(
  '$kind: hides denied reads, keeps errors safe and prevents blind retry after an unknown create outcome',
  async ({ failure }) => {
    const user = userEvent.setup();
    const denied = new ApiCallError(403, 'private dependency diagnostics', {
      code: 'workspace_access_denied',
    });
    const listed = vi
      .fn<CoreClient['operations']['automation.list']>()
      .mockRejectedValueOnce(denied)
      .mockResolvedValue({ items: [] });
    const create = vi
      .fn<CoreClient['operations']['automation.create']>()
      .mockRejectedValue(failure);
    fixture({ 'automation.list': listed, 'automation.create': create }, []);
    expect(await screen.findByText('Access denied.')).toBeInTheDocument();
    expect(screen.queryByText('No automations')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
    await user.type(await screen.findByLabelText('Name'), 'Check');
    await user.type(screen.getByLabelText('Worker input'), 'Inspect');
    await user.click(screen.getByRole('button', { name: /Target Thread/ }));
    await user.click(screen.getByRole('option', { name: 'Target thread' }));
    await user.click(screen.getByRole('button', { name: 'Create paused automation' }));
    expect(await screen.findByText(unknownOutcome.automationCreated)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create paused automation' })).toBeDisabled();
    await lookAgain(user);
    await waitFor(() => expect(listed.mock.calls.length).toBeGreaterThan(2));
    expect(screen.getByRole('button', { name: 'Create paused automation' })).toBeDisabled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByText(/private transport detail|private dependency diagnostics/)
    ).not.toBeInTheDocument();
  }
);

it('isolates a late collection response after the selected Workspace changes', async () => {
  let resolve!: (value: { items: AutomationRecord[] }) => void;
  const listed = vi
    .fn<CoreClient['operations']['automation.list']>()
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    )
    .mockResolvedValue({
      items: [{ ...original, id: 'auto_other', workspaceId: 'ws2', name: 'Other schedule' }],
    });
  fixture({ 'automation.list': listed });
  await waitFor(() => expect(listed).toHaveBeenCalledTimes(1));
  act(() => useWorkspaceStore.getState().setCurrentWorkspaceId('ws2'));
  expect(await screen.findByText('Other schedule')).toBeInTheDocument();
  await act(async () => resolve({ items: [original] }));
  expect(screen.queryByText('Poll status')).not.toBeInTheDocument();
  expect(screen.getByText('Other schedule')).toBeInTheDocument();
});

it('retains a conflicted draft and requires a read before a new revision-bound request', async () => {
  const user = userEvent.setup();
  const changed = {
    ...original,
    name: 'Changed elsewhere',
    prompt: 'Review current logs',
    intervalSeconds: 120,
    revision: 5,
  };
  let conflicted = false;
  const listed = vi
    .fn<CoreClient['operations']['automation.list']>()
    .mockImplementation(async () => ({ items: [conflicted ? changed : original] }));
  const update = vi
    .fn<CoreClient['operations']['automation.update']>()
    .mockImplementation(async () => {
      conflicted = true;
      throw await coreFailure(409, 'automation_conflict', 'private conflict details');
    });
  fixture({ 'automation.list': listed, 'automation.update': update });
  await user.click(await screen.findByRole('button', { name: 'Edit Poll status' }));
  await user.clear(screen.getByLabelText('Edit name'));
  await user.type(screen.getByLabelText('Edit name'), 'Keep my draft');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByText(/The automation changed/)).toBeInTheDocument();
  expect(screen.getByLabelText('Edit name')).toHaveValue('Keep my draft');
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  expect(screen.queryByText('private conflict details')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
  await user.click(await screen.findByRole('button', { name: 'Keep my draft on newer version' }));
  expect(screen.getByLabelText('Edit name')).toHaveValue('Keep my draft');
  expect(screen.getByLabelText('Edit worker input')).toHaveValue(changed.prompt);
  expect(update).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        automationId: original.id,
        expectedRevision: 5,
        name: 'Keep my draft',
        prompt: changed.prompt,
        intervalSeconds: 120,
      }),
      { requestId: expect.any(String) }
    )
  );
});

it.each(['edit', 'resume'] as const)(
  'uses the displayed revision for %s after a newer definition is read',
  async (mode) => {
    const user = userEvent.setup();
    let listed = original;
    const update = vi
      .fn<CoreClient['operations']['automation.update']>()
      .mockRejectedValue(await coreFailure(409, 'automation_conflict', 'Changed definition'));
    fixture({
      'automation.list': vi
        .fn<CoreClient['operations']['automation.list']>()
        .mockImplementation(async () => ({ items: [listed] })),
      'automation.update': update,
    });
    await user.click(
      await screen.findByRole('button', {
        name: `${mode === 'edit' ? 'Edit' : 'Resume'} Poll status`,
      })
    );
    if (mode === 'edit') {
      await user.clear(screen.getByLabelText('Edit name'));
      await user.type(screen.getByLabelText('Edit name'), 'My existing draft');
    } else await user.type(screen.getByLabelText('Next nominal instant (UTC)'), resumeAt);
    listed = { ...original, revision: 2, intervalSeconds: 90 };
    if (mode === 'resume') {
      const { intervalSeconds: _, ...previous } = original;
      listed = {
        ...previous,
        revision: 2,
        monthlyUtc: { zone: 'UTC', dayOfMonth: 28, hour: 9, minute: 30, second: 0 },
      };
    }
    await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
    await screen.findByText(/revision 2/);
    expect(update).not.toHaveBeenCalled();
    if (mode === 'edit') {
      await user.click(
        await screen.findByRole('button', { name: 'Keep my draft on newer version' })
      );
      expect(update).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
    } else {
      const confirm = screen.getByRole('button', { name: 'Confirm resume' });
      expect(confirm).toBeDisabled();
      const instant = screen.getByLabelText('Next nominal instant (UTC)');
      await user.clear(instant);
      await user.type(instant, '2999-01-28T09:30:00.000Z');
      await user.click(confirm);
    }
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0]).toMatchObject({
      expectedRevision: 2,
      ...(mode === 'edit'
        ? { name: 'My existing draft', intervalSeconds: 90 }
        : { scheduledAt: '2999-01-28T09:30:00.000Z' }),
    });
    expect(await screen.findByText(/The automation changed/)).toBeInTheDocument();
    if (mode === 'edit')
      expect(screen.getByLabelText('Edit name')).toHaveValue('My existing draft');
  }
);

it('keeps known definitions readable while disabling changes during a disconnected state', async () => {
  connection.failed = true;
  fixture();
  expect(await screen.findByText('Poll status')).toBeInTheDocument();
  expect(screen.getByText(/Changes are disabled until the connection returns/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Resume Poll status' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Edit Poll status' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Delete Poll status' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Create paused automation' })).toBeDisabled();
});

it('removes previously readable rows when an explicit refetch is denied', async () => {
  const user = userEvent.setup();
  const listed = vi
    .fn<CoreClient['operations']['automation.list']>()
    .mockResolvedValueOnce({ items: [original] })
    .mockRejectedValue(
      new ApiCallError(403, 'private denial detail', { code: 'workspace_access_denied' })
    );
  fixture({ 'automation.list': listed });
  expect(await screen.findByText('Poll status')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
  expect(await screen.findByText('Access denied.')).toBeInTheDocument();
  expect(screen.queryByText('Poll status')).not.toBeInTheDocument();
  expect(screen.queryByText('No automations')).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'Create paused automation' })
  ).not.toBeInTheDocument();
});

it.each(['turn_missing', 'turn_contradictory'] as const)(
  'shows %s without a Turn link and cancels only the existing queued admission',
  async (publicationIssue) => {
    const user = userEvent.setup();
    let cancelled = false;
    let finish!: (value: { cancelled: boolean }) => void;
    const history = vi
      .fn<CoreClient['operations']['automation.history']>()
      .mockImplementation(async () => ({
        items: [
          {
            kind: 'occurrence',
            record: occurrenceRecord({
              publicationIssue,
              turnId: publicationIssue === 'turn_missing' ? null : 'turn1',
              schedulerStatus: cancelled ? 'cancelled' : 'queued',
            }),
          },
        ],
        nextBefore: null,
      }));
    const cancel = vi.fn<CoreClient['operations']['scheduler.cancel']>().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = (value) => {
            cancelled = true;
            resolve(value);
          };
        })
    );
    const { operations } = fixture({ 'automation.history': history, 'scheduler.cancel': cancel });
    await user.click(await screen.findByRole('button', { name: 'History Poll status' }));
    expect(
      await screen.findByText(/Inspection required \(recovery_required\)/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /View Turn/ })).not.toBeInTheDocument();
    await user.dblClick(screen.getByRole('button', { name: 'Cancel queued start' }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel.mock.calls[0]![0]).toEqual({ workspaceId: 'ws1', queueEntryId: 'queue1' });
    expect(screen.getByRole('button', { name: 'Cancelling queued start…' })).toBeDisabled();
    await act(async () => finish({ cancelled: true }));
    expect(await screen.findByText('Scheduler: cancelled')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel queued start' })).not.toBeInTheDocument();
    expect(operations['automation.create']).not.toHaveBeenCalled();
    expect(operations['automation.update']).not.toHaveBeenCalled();
    expect(history).toHaveBeenCalledTimes(2);
  }
);

it('keeps an unanswered cancellation of queued work until the person leaves it', async () => {
  const user = userEvent.setup();
  const cancel = vi
    .fn<CoreClient['operations']['scheduler.cancel']>()
    .mockRejectedValue(new TypeError('private cancellation detail'));
  const { operations } = fixture({
    'automation.history': vi
      .fn<CoreClient['operations']['automation.history']>()
      .mockResolvedValue({
        items: [
          {
            kind: 'occurrence',
            record: occurrenceRecord({ publicationIssue: 'turn_missing', turnId: null }),
          },
        ],
        nextBefore: null,
      }),
    'scheduler.cancel': cancel,
  });
  await user.click(await screen.findByRole('button', { name: 'History Poll status' }));
  await user.click(await screen.findByRole('button', { name: 'Cancel queued start' }));
  expect(await screen.findByText(unknownOutcome.scheduled)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Cancel queued start' })).toBeDisabled();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('private cancellation detail')).not.toBeInTheDocument();
  const history = vi.mocked(operations['automation.history']);
  const reads = history.mock.calls.length;
  await lookAgain(user);
  await screen.findByText('The scheduled work is queued now.');
  expect(history.mock.calls.length).toBeGreaterThan(reads);
  expect(cancel).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Cancel queued start' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
  await leaveChange(user);
  const next = screen.getByRole('button', { name: 'Cancel queued start' });
  expect(next).toBeEnabled();
  await user.click(next);
  await waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
});

it('creates only the admitted monthly UTC rule and rejects day 29 before submission', async () => {
  const user = userEvent.setup();
  const { operations } = fixture({}, []);
  await screen.findByText('No automations');
  await user.type(screen.getByLabelText('Name'), 'Monthly review');
  await user.type(screen.getByLabelText('Worker input'), 'Inspect monthly status');
  await user.click(screen.getByRole('button', { name: /Target Thread/ }));
  await user.click(screen.getByRole('option', { name: 'Target thread' }));
  await user.click(screen.getByRole('button', { name: /Cadence/ }));
  await user.click(screen.getByRole('option', { name: 'Monthly UTC' }));
  await user.clear(screen.getByLabelText('Day of month (UTC)'));
  await user.type(screen.getByLabelText('Day of month (UTC)'), '29');
  expect(screen.getByRole('button', { name: 'Create paused automation' })).toBeDisabled();
  expect(operations['automation.create']).not.toHaveBeenCalled();
  await user.clear(screen.getByLabelText('Day of month (UTC)'));
  await user.type(screen.getByLabelText('Day of month (UTC)'), '28');
  await user.clear(screen.getByLabelText('Time (UTC)'));
  await user.type(screen.getByLabelText('Time (UTC)'), '09:30:00');
  await user.click(screen.getByRole('button', { name: 'Create paused automation' }));
  await waitFor(() =>
    expect(operations['automation.create']).toHaveBeenCalledWith(
      {
        workspaceId: 'ws1',
        threadId: 'th1',
        name: 'Monthly review',
        prompt: 'Inspect monthly status',
        monthlyUtc: { zone: 'UTC', dayOfMonth: 28, hour: 9, minute: 30, second: 0 },
      },
      { requestId: expect.any(String) }
    )
  );
  expect(operations['automation.create']).toHaveBeenCalledTimes(1);
  expect(
    await screen.findByText('Monthly UTC · day 28 at 09:30:00 · revision 1')
  ).toBeInTheDocument();
  await waitFor(() =>
    expect(screen.getByRole('heading', { name: 'Monthly review' })).toHaveFocus()
  );
});

it('keeps monthly edit values and rejects a resume instant outside the recorded UTC rule', async () => {
  const user = userEvent.setup();
  const { intervalSeconds: _interval, ...base } = original;
  const monthly: AutomationRecord = {
    ...base,
    monthlyUtc: { zone: 'UTC', dayOfMonth: 28, hour: 9, minute: 30, second: 0 },
  };
  const { operations } = fixture({}, [monthly]);
  await user.click(await screen.findByRole('button', { name: 'Edit Poll status' }));
  expect(screen.getByLabelText('Edit day of month (UTC)')).toHaveValue('28');
  expect(screen.getByLabelText('Edit time (UTC)')).toHaveValue('09:30:00');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(operations['automation.update']).toHaveBeenCalledWith(
      {
        automationId: original.id,
        expectedRevision: 1,
        name: original.name,
        prompt: original.prompt,
        threadId: original.threadId,
        monthlyUtc: monthly.monthlyUtc,
        agentId: null,
        profileId: null,
        modelId: null,
      },
      { requestId: expect.any(String) }
    )
  );
  await user.click(screen.getByRole('button', { name: 'Close edit' }));
  await user.click(screen.getByRole('button', { name: 'Resume Poll status' }));
  const instant = screen.getByLabelText('Next nominal instant (UTC)');
  await user.type(instant, '2999-02-27T09:30:00.000Z');
  expect(screen.getByRole('button', { name: 'Confirm resume' })).toBeDisabled();
  await user.clear(instant);
  await user.type(instant, '2999-02-28T09:30:00.001Z');
  expect(screen.getByRole('button', { name: 'Confirm resume' })).toBeDisabled();
  await user.clear(instant);
  await user.type(instant, '2999-02-28T09:30:00.000Z');
  await user.click(screen.getByRole('button', { name: 'Confirm resume' }));
  await waitFor(() =>
    expect(operations['automation.update']).toHaveBeenLastCalledWith(
      {
        automationId: original.id,
        expectedRevision: 2,
        status: 'active',
        scheduledAt: '2999-02-28T09:30:00.000Z',
      },
      { requestId: expect.any(String) }
    )
  );
  const updates = vi.mocked(operations['automation.update']).mock.calls;
  expect(updates[1]![1]!.requestId).not.toBe(updates[0]![1]!.requestId);
});

it('shows runsForUserId beside responsibleUserId, warns before resume, and supports hidden-Thread schedules', async () => {
  const user = userEvent.setup();
  const activeWithStarter: AutomationFullRecord = {
    ...original,
    status: 'active',
    runsForUserId: 'user_admin',
    nextScheduledAt: resumeAt,
  };
  const hiddenSchedule: AutomationRecord = {
    id: 'auto_hidden',
    workspaceId: 'ws1',
    intervalSeconds: 120,
    responsibleUserId: 'user_author',
    runsForUserId: null,
    status: 'paused',
    revision: 3,
    nextScheduledAt: null,
    greatestAccountedScheduledAt: null,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    detailsHidden: true,
  };
  const { operations } = fixture({}, [
    activeWithStarter,
    hiddenSchedule,
    { ...original, id: 'auto_paused' },
  ]);
  expect(await screen.findByText(/Runs for: user_admin/)).toBeInTheDocument();
  expect(screen.getByText('Schedule auto_hidden')).toBeInTheDocument();
  expect(
    screen.getByText(/Schedule name, instruction, and Thread details are hidden/)
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Resume Schedule auto_hidden' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'History Schedule auto_hidden' })).toBeNull();

  await user.click(screen.getByRole('button', { name: 'Edit Schedule auto_hidden' }));
  const interval = screen.getByLabelText('Edit interval (seconds)');
  await user.clear(interval);
  await user.type(interval, '300');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(operations['automation.update']).toHaveBeenCalledWith(
      {
        automationId: 'auto_hidden',
        expectedRevision: 3,
        intervalSeconds: 300,
      },
      { requestId: expect.any(String) }
    )
  );

  await user.click(screen.getByRole('button', { name: 'Resume Poll status' }));
  expect(
    screen.getByText(/Starting this schedule makes you the person it runs for/)
  ).toBeInTheDocument();
});

it('withholds automation creation and schedule write actions on an archived Workspace while keeping history inspection available', async () => {
  const archivedList = vi.fn<CoreClient['operations']['workspace.list']>().mockResolvedValue({
    items: [
      {
        workspace: { ...workspace, status: 'archived' },
        isOwner: true,
        membershipStatus: 'active',
        accessCause: 'membership',
        membershipRevision: 1,
        ownerUserId: 'user_creator',
        registryRevision: 1,
      },
    ],
  });

  fixture({ 'workspace.list': archivedList }, []);
  expect(await screen.findByText('No automations')).toBeInTheDocument();
  expect(screen.getByText('This Workspace is archived, read only.')).toBeInTheDocument();
  expect(screen.queryByText(/Create a paused schedule/i)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Create paused automation' })).toBeNull();
  cleanup();

  fixture({ 'workspace.list': archivedList }, [
    original,
    { ...original, id: 'auto_two', status: 'active' },
  ]);
  expect(await screen.findAllByText('Inspect the build')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Create paused automation' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Pause Poll status/i })).toBeNull();
  expect(screen.queryByRole('button', { name: /Resume Poll status/i })).toBeNull();
  expect(screen.queryByRole('button', { name: /Edit Poll status/i })).toBeNull();
  expect(screen.queryByRole('button', { name: /Delete Poll status/i })).toBeNull();
  expect(screen.getByRole('button', { name: 'Refresh automations' })).toBeEnabled();
  expect(screen.getAllByRole('button', { name: 'History Poll status' }).length).toBeGreaterThan(0);
});

const automationForms: FormCheck[] = (['create', 'edit', 'resume'] as const).map((kind) => ({
  id: 'automation ' + kind,
  operation: kind === 'create' ? 'automation.create' : 'automation.update',
  compare: kind === 'edit',
  async open(user) {
    const create = kind === 'create',
      resume = kind === 'resume';
    let current = original;
    const write = vi.fn().mockResolvedValue({ ...original, revision: original.revision + 1 });
    const { mounted } = fixture({
      'automation.list': async () => ({ items: [current] }),
      [create ? 'automation.create' : 'automation.update']: write,
    });
    const action = async (name: string) => user.click(await screen.findByRole('button', { name }));
    const name = textField(user, create ? 'Name' : 'Edit name');
    const prompt = textField(user, create ? 'Worker input' : 'Edit worker input');
    const interval = textField(user, create ? 'Interval (seconds)' : 'Edit interval (seconds)');
    const instant = textField(user, 'Next nominal instant (UTC)');
    const reopen = async () => {
      await screen.findByText('Poll status');
      if (!create && !screen.queryByLabelText(resume ? 'Next nominal instant (UTC)' : 'Edit name'))
        await action(resume ? 'Resume Poll status' : 'Edit Poll status');
    };
    await reopen();
    return {
      visit: {
        mounted,
        reopen,
        fields: () =>
          resume ? [instant.field()] : [name.field(), prompt.field(), interval.field()],
      },
      calls: write.mock.calls,
      write,
      async fill(pass) {
        if (resume) return instant.fill(pass === 1 ? resumeAt : '2999-01-02T00:00:00.000Z');
        await name.fill(pass === 1 ? 'Watch changes' : 'Check releases');
        if (create) {
          await prompt.fill(pass === 1 ? 'Read updates' : 'Read releases');
          if (pass === 1) {
            await user.click(screen.getByRole('button', { name: /Target Thread/ }));
            await user.click(await screen.findByRole('option', { name: 'Target thread' }));
          }
        }
      },
      read() {
        const target = { automationId: original.id, expectedRevision: current.revision };
        if (resume) return { ...target, status: 'active', scheduledAt: instant.read() };
        expect(
          screen.getByRole('button', { name: create ? /Target Thread$/ : /Edit target Thread$/ })
        ).toHaveTextContent('Target thread');
        return {
          threadId: 'th1',
          name: name.read(),
          prompt: prompt.read(),
          intervalSeconds: Number(interval.read()),
          ...(create
            ? { workspaceId: 'ws1' }
            : { ...target, agentId: null, profileId: null, modelId: null }),
        };
      },
      press: () =>
        action(create ? 'Create paused automation' : resume ? 'Confirm resume' : 'Save changes'),
      newer: {
        async refresh() {
          current = { ...original, prompt: 'New instruction', revision: 7 };
          await action('Refresh automations');
        },
        check() {
          expect(prompt.read()).toBe('New instruction');
          expect(name.read()).toBe('Watch changes');
        },
      },
    };
  },
}));
checkForms(automationForms, { revisit: true });

it.each(['Pause', 'Delete'])(
  'reads the schedule after %s before offering it again',
  async (action) => {
    const user = userEvent.setup();
    const schedule = { ...original, status: 'active', nextScheduledAt: resumeAt };
    const peer = {
      ...schedule,
      id: 'auto_two',
      name: 'Other',
      actor: { ...schedule.actor, id: 'auto_two' },
    };
    const old = { items: [schedule, peer] };
    const list = vi.fn().mockResolvedValue(old);
    const answer = deferred<unknown>();
    const send = vi.fn().mockReturnValue(answer.promise);
    const { queryClient } = fixture({
      'automation.list': list,
      [action === 'Pause' ? 'automation.update' : 'automation.delete']: send,
    });
    const name = `${action} Poll status`;
    const control = await screen.findByRole('button', { name });
    await user.click(control);
    if (action === 'Delete')
      await user.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete automation' })
      );
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    if (action === 'Pause') {
      // A resume is already visible when the pause receipt arrives. Its older revision cannot replace this active row.
      list.mockResolvedValue({ items: [{ ...schedule, revision: 3 }, peer] });
      await act(() =>
        queryClient.refetchQueries({ queryKey: ['automations', workspace.id], exact: true })
      );
    }
    const before = list.mock.calls.length;
    const pending = deferred<never>();
    list.mockReturnValueOnce(pending.promise);
    await act(async () =>
      answer.resolve({
        ...original,
        revision: 2,
        status: action === 'Pause' ? 'paused' : 'deleted',
      })
    );
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    const held = () => {
      expect(screen.getByRole('button', { name })).toBeDisabled();
      expect(screen.getByRole('button', { name: `${action} Other` })).toBeEnabled();
      expect(send).toHaveBeenCalledTimes(1);
    };
    held();
    await act(async () => pending.reject(new TypeError('Read failed')));
    await screen.findByText(failedResultRead);
    held();
    const failed = list.mock.calls.length;
    await retryResultRead(user);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(failed));
    await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled());
    expect(send).toHaveBeenCalledTimes(1);
  }
);

it('asks again before deleting a schedule that changed during the question', async () => {
  const user = userEvent.setup();
  const list = vi.fn().mockResolvedValue({ items: [original] });
  const remove = vi.fn().mockResolvedValue({ ...original, status: 'deleted', revision: 3 });
  const { queryClient } = fixture({ 'automation.list': list, 'automation.delete': remove });
  const reread = () =>
    act(() => queryClient.refetchQueries({ queryKey: ['automations', workspace.id], exact: true }));
  const open = async () =>
    user.click(await screen.findByRole('button', { name: 'Delete Poll status' }));
  const dialog = () => within(screen.getByRole('dialog', { name: 'Delete automation' }));
  const confirm = () => dialog().getByRole('button', { name: 'Delete automation' });
  await open();
  expect(confirm()).toBeEnabled();
  await reread();
  expect(confirm()).toBeEnabled();
  list.mockResolvedValue({ items: [{ ...original, revision: 2, prompt: 'Check the deployment' }] });
  await reread();
  await dialog().findByText(/automation changed/i);
  expect(confirm()).toBeDisabled();
  expect(remove).not.toHaveBeenCalled();
  await user.click(dialog().getByRole('button', { name: 'Cancel' }));
  await open();
  await user.click(confirm());
  await waitFor(() =>
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      { automationId: original.id },
      { requestId: expect.any(String) }
    )
  );
});

it('can pause and delete a schedule independently while its edit has no answer', async () => {
  const user = userEvent.setup();
  const update = vi.fn().mockRejectedValue(new TypeError('Lost'));
  const remove = vi.fn().mockRejectedValue(new TypeError('Lost'));
  const list = vi.fn().mockResolvedValue({ items: [original] });
  fixture({ 'automation.list': list, 'automation.update': update, 'automation.delete': remove });
  await user.click(await screen.findByRole('button', { name: 'Edit Poll status' }));
  await user.type(screen.getByLabelText('Edit name'), ' today');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText(unknownOutcome.automationUpdated(original.id));
  list.mockResolvedValue({
    items: [{ ...original, revision: 2, status: 'active', nextScheduledAt: resumeAt }],
  });
  await lookAgain(user);
  await user.click(await screen.findByRole('button', { name: 'Pause Poll status' }));
  await screen.findByText(unknownOutcome.automationPaused(original.id));
  await user.click(screen.getByRole('button', { name: 'Delete Poll status' }));
  await user.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete automation' })
  );
  await screen.findByText(unknownOutcome.automationDeleted(original.id));
  expect(screen.getByText(unknownOutcome.automationUpdated(original.id))).toBeVisible();
  expect(screen.getByText(unknownOutcome.automationPaused(original.id))).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Save changes' })?.matches(':enabled') ?? false).toBe(
    false
  );
  expect(update.mock.calls.map(([input]) => input)).toEqual([
    expect.objectContaining({ name: 'Poll status today', automationId: original.id }),
    expect.objectContaining({ status: 'paused', automationId: original.id }),
  ]);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove.mock.calls[0]?.[0]).toEqual({ automationId: original.id });
});

it('keeps a notice for an unanswered pause after the schedule leaves the filtered list', async () => {
  const user = userEvent.setup();
  const update = vi.fn().mockRejectedValue(new TypeError('Lost'));
  const list = vi
    .fn()
    .mockResolvedValueOnce({
      items: [{ ...original, status: 'active', nextScheduledAt: resumeAt }],
    })
    .mockResolvedValue({ items: [] });
  fixture({ 'automation.list': list, 'automation.update': update });
  await user.click(await screen.findByRole('button', { name: 'Pause Poll status' }));
  await screen.findByText(unknownOutcome.automationPaused(original.id));
  await lookAgain(user);
  await screen.findByText('No automations');
  expect(screen.getByText(unknownOutcome.automationPaused(original.id))).toBeVisible();
  await leaveChange(user);
  expect(update).toHaveBeenCalledTimes(1);
});

it('keeps a written name when the next read hides the schedule details', async () => {
  const user = userEvent.setup();
  const { name, threadId, actor, prompt, ...rest } = original;
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [original] })
    .mockResolvedValue({ items: [{ ...rest, revision: 2, detailsHidden: true }] });
  const { operations } = fixture({ 'automation.list': list });
  await user.click(await screen.findByRole('button', { name: 'Edit Poll status' }));
  await user.type(screen.getByLabelText('Edit name'), ' today');
  await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
  await screen.findByText(`Schedule ${original.id}`);
  expect(screen.getByDisplayValue('Poll status today')).toBeVisible();
  expect(screen.getByText(/details are hidden/i)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  expect(operations['automation.update']).not.toHaveBeenCalled();
});

it('reads again without creating twice when the list fails after a confirmed creation', async () => {
  const user = userEvent.setup();
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [] })
    .mockRejectedValueOnce(new TypeError('Lost'))
    .mockResolvedValue({ items: [original] });
  const { operations } = fixture({
    'automation.list': list,
    'automation.create': vi.fn().mockResolvedValue(original),
  });
  await user.type(await screen.findByLabelText('Name'), original.name);
  await user.type(screen.getByLabelText('Worker input'), original.prompt);
  await user.click(screen.getByRole('button', { name: /Target Thread/ }));
  await user.click(screen.getByRole('option', { name: 'Target thread' }));
  await user.click(screen.getByRole('button', { name: 'Create paused automation' }));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole('button', { name: 'Refresh automations' }));
  await screen.findByText(original.name);
  expect(list).toHaveBeenCalledTimes(3);
  expect(operations['automation.create']).toHaveBeenCalledTimes(1);
});
