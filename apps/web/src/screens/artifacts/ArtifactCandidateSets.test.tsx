import type { OperationOutput } from '@openkit/app-api-schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sentChanges } from '../../app/sent-change';
import { checkForms, renderForm, textField } from '../../test/form-check';
import { lookAgain, repeatChange, unknownOutcome } from '../../test/sent-change';
import { ArtifactCandidateSets } from './ArtifactCandidateSets';
import { comparisonCreation } from './evaluation-data';

const { create, list, read, select, versionRead, threads, navigation } = vi.hoisted(() => ({
  create: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  select: vi.fn(),
  versionRead: vi.fn(),
  threads: vi.fn(),
  navigation: vi.fn(),
}));
const mockClient = vi.hoisted(() => vi.fn());
vi.mock('../../app/core-client', () => ({ useCoreClient: mockClient }));

const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const artifactId = 'ar_00000000-0000-7000-8000-000000000002';
const threadId = 'th_00000000-0000-7000-8000-000000000003';
const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000004' };
const recordedAt = '2026-10-17T01:00:00.000Z';
const first = { artifactId, artifactVersion: 1, contentDigest: `sha256:${'a'.repeat(64)}` };
const second = { artifactId, artifactVersion: 2, contentDigest: `sha256:${'b'.repeat(64)}` };
const set = {
  schemaVersion: 1,
  workspaceId,
  candidateSetId: 'comparison-request',
  createdBy: actor,
  createdAt: recordedAt,
  candidates: [first, second],
  judgements: [],
  extensions: {},
};

/** Exact retained responses deliberately differ despite sharing one Artifact identity. */
function version(candidate: typeof first) {
  return {
    artifact: {
      id: artifactId,
      workspaceId,
      version: candidate.artifactVersion,
      contentDigest: candidate.contentDigest,
      title: 'Report',
      summary: null,
      status: 'ready',
      content: {
        format: 'markdown',
        body: candidate.artifactVersion === 1 ? '# First exact original' : '# Newer head',
      },
    },
    version: {
      ...candidate,
      workspaceId,
      parentVersion: candidate.artifactVersion === 1 ? null : 1,
      actor,
      threadId,
      turnId: 'tu_00000000-0000-7000-8000-000000000005',
      recordedAt,
    },
  };
}
const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});
beforeEach(() => {
  vi.clearAllMocks();
  mockClient.mockReturnValue({
    operations: {
      'evaluation.candidate-set-create': create,
      'evaluation.candidate-set-list': list,
      'evaluation.candidate-set-read': read,
      'evaluation.candidate-set-select': select,
      'artifact.version-read': versionRead,
      'thread.list': threads,
      'conversation.navigation': navigation,
    },
    artifactFiles: {
      browserDownloadUrl: (input: { artifactVersion: number }) =>
        `/download/${input.artifactVersion}`,
    },
  });
  list.mockResolvedValue({ items: [] });
  create.mockImplementation((input) => {
    const result = { ...set, candidateSetId: input.requestId };
    list.mockResolvedValue({ items: [result] });
    read.mockResolvedValue(result);
    return Promise.resolve(result);
  });
  read.mockResolvedValue(set);
  versionRead.mockImplementation(({ artifactVersion }: { artifactVersion: number }) =>
    Promise.resolve(version(artifactVersion === 1 ? first : second))
  );
  threads.mockResolvedValue({
    items: [{ id: threadId, name: 'Continue report', status: 'active' }],
  });
  navigation.mockResolvedValue({
    items: [
      {
        thread: { id: threadId, owner: { kind: 'workspace', workspaceId } },
        activity: 'task',
      },
    ],
  });
  const judgements: OperationOutput<'evaluation.candidate-set-read'>['judgements'] = [];
  select.mockImplementation((input) => {
    judgements.push({
      schemaVersion: 1,
      workspaceId,
      requestId: input.requestId,
      kind: 'select',
      target: { kind: 'candidate-set', candidateSetId: input.candidateSetId },
      choice: input.choice,
      actor,
      recordedAt,
      note: input.note ?? null,
      extensions: {},
    });
    const result = { ...set, candidateSetId: input.candidateSetId, judgements: [...judgements] };
    list.mockResolvedValue({ items: [result] });
    read.mockResolvedValue(result);
    return Promise.resolve(result);
  });
});

/** Observes the existing navigation-state contract without submitting a Turn. */
function DraftHandoff() {
  const location = useLocation();
  return (
    <>
      <output aria-label="Draft handoff">{JSON.stringify(location.state)}</output>
      <output aria-label="Draft path">{location.pathname}</output>
    </>
  );
}

/** Runs real comparison query/mutation and router behavior around controlled public operations. */
function mount(candidates = [first, second]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  sentChanges(mockClient())
    .forms.bind(
      comparisonCreation,
      { workspaceId },
      { revision: null, values: { candidates: [] } },
      client
    )
    .edit({ candidates });
  const mounted = renderForm(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/artifacts']}>
        <Routes>
          <Route
            path="/artifacts"
            element={<ArtifactCandidateSets workspaceId={workspaceId} disabled={false} />}
          />
          <Route path="/w/:workspaceId/t/:threadId" element={<DraftHandoff />} />
          <Route path="/w/:workspaceId/t/:threadId" element={<DraftHandoff />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { client, mounted };
}

describe('exact Artifact candidate comparison', () => {
  it('keeps an unknown choice frozen through current refresh and retries its exact request', async () => {
    list.mockResolvedValue({ items: [set] });
    select.mockRejectedValue(new TypeError('private transport failure'));
    mount();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: `Open comparison ${set.candidateSetId}` })
    );
    await screen.findByText('# First exact original');
    await user.click(screen.getByRole('button', { name: /Candidate choice/ }));
    await user.click(await screen.findByRole('option', { name: /Report · version 1/ }));
    await user.type(screen.getByRole('textbox', { name: 'Choice note' }), 'Frozen choice.');
    await user.click(screen.getByRole('button', { name: 'Record choice' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.choice);
    const first = structuredClone(select.mock.calls[0]);
    const reads = list.mock.calls.length;
    await lookAgain(user);
    await screen.findByText('No choice is recorded.');
    expect(list.mock.calls.length).toBeGreaterThan(reads);
    expect(select).toHaveBeenCalledOnce();
    expect(screen.getByRole('textbox', { name: 'Choice note' })).toHaveValue('Frozen choice.');
    expect(screen.getByRole('button', { name: 'Record choice' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Edit refused request' })).not.toBeInTheDocument();
    await repeatChange(user);
    await waitFor(() => expect(select).toHaveBeenCalledTimes(2));
    expect(select.mock.calls[1]).toEqual(first);
    expect(screen.queryByText('private transport failure')).not.toBeInTheDocument();
  });

  it('withholds an over-1 MB candidate original and keeps its exact download action', async () => {
    const largeBody = 'x'.repeat(1_000_001);
    list.mockResolvedValue({ items: [set] });
    versionRead.mockImplementation(({ artifactVersion }: { artifactVersion: number }) => {
      const exact = version(artifactVersion === 1 ? first : second);
      if (artifactVersion === 1)
        exact.artifact.content = { format: 'markdown', body: largeBody } as never;
      return Promise.resolve(exact);
    });
    mount();
    await userEvent.click(
      await screen.findByRole('button', { name: `Open comparison ${set.candidateSetId}` })
    );
    await screen.findByRole('link', { name: 'Open output' });
    expect(screen.queryByText(largeBody)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open output' })).toHaveAttribute(
      'href',
      '/download/1'
    );
  });

  it('hides protected originals and choices when the current comparison read fails', async () => {
    list.mockResolvedValue({ items: [set] });
    const { client } = mount();
    await userEvent.click(
      await screen.findByRole('button', { name: `Open comparison ${set.candidateSetId}` })
    );
    expect(await screen.findByText('# First exact original')).toBeInTheDocument();
    read.mockRejectedValue(new Error('private membership failure'));
    await act(async () => {
      await client.invalidateQueries({
        queryKey: ['candidate-set', workspaceId, set.candidateSetId],
      });
    });
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't read that comparison.");
    expect(screen.queryByText('# First exact original')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download version 1' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Use selected in next Turn' })
    ).not.toBeInTheDocument();
    expect(screen.queryByText('private membership failure')).not.toBeInTheDocument();
  });

  it('hides an open cached comparison when the current successful list omits its membership', async () => {
    list.mockResolvedValue({ items: [set] });
    const { client } = mount();
    await userEvent.click(
      await screen.findByRole('button', { name: `Open comparison ${set.candidateSetId}` })
    );
    expect(await screen.findByText('# First exact original')).toBeVisible();
    list.mockResolvedValue({ items: [] });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['candidate-sets', workspaceId] });
    });
    expect(client.getQueryState(['candidate-set', workspaceId, set.candidateSetId])?.status).toBe(
      'success'
    );
    expect(client.getQueryData(['candidate-sets', workspaceId])).toEqual([]);
    await waitFor(() =>
      expect(screen.queryByText('# First exact original')).not.toBeInTheDocument()
    );
    expect(screen.queryByRole('link', { name: 'Download version 1' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record choice' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Use selected in next Turn' })
    ).not.toBeInTheDocument();
    expect(select).not.toHaveBeenCalled();
  });

  it('does not open a late create result after the user inspects another comparison', async () => {
    list.mockResolvedValue({ items: [set] });
    let settle!: (record: typeof set) => void;
    create.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        })
    );
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create comparison' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: `Open comparison ${set.candidateSetId}` }));
    await screen.findByText('# First exact original');
    const createdId = create.mock.calls[0][0].requestId;
    await act(async () => settle({ ...set, candidateSetId: createdId }));
    await waitFor(() =>
      expect(
        screen.queryByRole('list', { name: 'New comparison candidates' })
      ).not.toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: 'Create comparison' })).toBeDisabled();
    expect(read.mock.calls.some(([input]) => input.candidateSetId === createdId)).toBe(false);
    expect(screen.getByText('# First exact original')).toBeInTheDocument();
  });

  it('creates two versions of one Artifact, records an exact human choice, and hands the older version to the existing unsent draft', async () => {
    mount();
    const user = userEvent.setup();
    expect(create).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'Create comparison' }));
    expect(create.mock.calls[0][0]).toMatchObject({ workspaceId, candidates: [first, second] });
    expect(await screen.findByText('# First exact original')).toBeInTheDocument();
    expect(screen.getByText('# Newer head')).toBeInTheDocument();
    expect(select).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /Candidate choice/ }));
    await user.click(await screen.findByRole('option', { name: /Report · version 2/ }));
    await user.type(
      screen.getByRole('textbox', { name: 'Choice note' }),
      'Later edition considered.'
    );
    await user.click(screen.getByRole('button', { name: 'Record choice' }));
    expect(
      await screen.findByText('Later edition considered.', { selector: 'p' })
    ).toBeInTheDocument();
    await user.clear(screen.getByRole('textbox', { name: 'Choice note' }));
    await user.click(screen.getByRole('button', { name: /Candidate choice/ }));
    await user.click(await screen.findByRole('option', { name: /Report · version 1/ }));
    await user.type(
      screen.getByRole('textbox', { name: 'Choice note' }),
      'Keep the earlier result.'
    );
    await user.click(screen.getByRole('button', { name: 'Record choice' }));
    await waitFor(() => expect(select).toHaveBeenCalledTimes(2));
    expect(select.mock.calls[1][0]).toMatchObject({
      workspaceId,
      candidateSetId: create.mock.calls[0][0].requestId,
      choice: first,
      note: 'Keep the earlier result.',
    });
    expect(
      await screen.findByText('Keep the earlier result.', { selector: 'p' })
    ).toBeInTheDocument();
    expect(screen.getByText('Later edition considered.')).toBeInTheDocument();
    expect(screen.getAllByText(actor.id).length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: /Next conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Continue report' }));
    await user.click(screen.getByRole('button', { name: 'Use selected in next Turn' }));
    expect(JSON.parse(screen.getByLabelText('Draft handoff').textContent ?? '{}')).toEqual({
      candidateInput: { workspaceId, threadId, ...first },
    });
    expect(screen.getByLabelText('Draft path')).toHaveTextContent(
      `/w/${workspaceId}/t/${threadId}`
    );
    expect(versionRead).toHaveBeenCalledWith({ workspaceId, artifactId, artifactVersion: 1 });
  });

  it('opens an unknown classification in Chat and does not invent a Task', async () => {
    navigation.mockResolvedValue({
      items: [
        {
          thread: { id: threadId, owner: { kind: 'workspace', workspaceId } },
          activity: 'unknown',
        },
      ],
    });
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create comparison' }));
    await screen.findByText('# First exact original');
    await user.click(screen.getByRole('button', { name: /Candidate choice/ }));
    await user.click(await screen.findByRole('option', { name: /Report · version 1/ }));
    await user.click(screen.getByRole('button', { name: 'Record choice' }));
    await waitFor(() => expect(select).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: /Next conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Continue report' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Use selected in next Turn' })).toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: 'Use selected in next Turn' }));
    expect(screen.getByLabelText('Draft path')).toHaveTextContent(
      `/w/${workspaceId}/t/${threadId}`
    );
    expect(JSON.parse(screen.getByLabelText('Draft handoff').textContent ?? '{}')).toEqual({
      candidateInput: { workspaceId, threadId, ...first },
    });
  });

  it('does not navigate when the selected Thread is unclassified', async () => {
    navigation.mockResolvedValue({ items: [] });
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create comparison' }));
    await screen.findByText('# First exact original');
    await user.click(screen.getByRole('button', { name: /Candidate choice/ }));
    await user.click(await screen.findByRole('option', { name: /Report · version 1/ }));
    await user.click(screen.getByRole('button', { name: 'Record choice' }));
    await waitFor(() => expect(select).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: /Next conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Continue report' }));
    await waitFor(() => expect(navigation).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Use selected in next Turn' })).toBeDisabled();
    expect(screen.queryByLabelText('Draft handoff')).not.toBeInTheDocument();
  });

  it('does not navigate when the selected Thread belongs to another Workspace', async () => {
    navigation.mockResolvedValue({
      items: [
        {
          thread: {
            id: threadId,
            owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000099' },
          },
          activity: 'task',
        },
      ],
    });
    mount();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create comparison' }));
    await screen.findByText('# First exact original');
    await user.click(screen.getByRole('button', { name: /Candidate choice/ }));
    await user.click(await screen.findByRole('option', { name: /Report · version 1/ }));
    await user.click(screen.getByRole('button', { name: 'Record choice' }));
    await waitFor(() => expect(select).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: /Next conversation/ }));
    await user.click(await screen.findByRole('option', { name: 'Continue report' }));
    await waitFor(() => expect(navigation).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Use selected in next Turn' })).toBeDisabled();
    expect(screen.queryByLabelText('Draft handoff')).not.toBeInTheDocument();
  });
});

async function openComparison(user: ReturnType<typeof userEvent.setup>, id: string) {
  await user.click(await screen.findByRole('button', { name: `Open comparison ${id}` }));
  await screen.findByText('# First exact original');
}
async function chooseReport(
  user: ReturnType<typeof userEvent.setup>,
  version: 1 | 2,
  note: string
) {
  await user.click(screen.getByRole('button', { name: /Candidate choice/ }));
  await user.click(
    await screen.findByRole('option', { name: new RegExp(`Report · version ${version}`) })
  );
  await user.type(screen.getByLabelText('Choice note'), note);
}
it('keeps the choice of each comparison apart while one has no answer', async () => {
  const user = userEvent.setup();
  const other = { ...set, candidateSetId: 'another-comparison' };
  list.mockResolvedValue({ items: [set, other] });
  read.mockImplementation(async ({ candidateSetId }) =>
    candidateSetId === set.candidateSetId ? set : other
  );
  select.mockRejectedValue(new TypeError('Lost reply'));
  mount();
  await openComparison(user, set.candidateSetId);
  await chooseReport(user, 1, 'The first draft.');
  await user.click(screen.getByRole('button', { name: 'Record choice' }));
  await screen.findByText(unknownOutcome.choice);
  const original = structuredClone(select.mock.calls[0]);
  expect(original[0]).toMatchObject({
    candidateSetId: set.candidateSetId,
    note: 'The first draft.',
    choice: first,
    requestId: expect.any(String),
  });
  await openComparison(user, other.candidateSetId);
  await chooseReport(user, 2, 'Another note.');
  await openComparison(user, set.candidateSetId);
  expect(await screen.findByText(unknownOutcome.choice)).toBeVisible();
  const picker = screen.getByRole('button', { name: /Candidate choice/ });
  expect(picker).toHaveTextContent('Report · version 1');
  expect(picker).toBeDisabled();
  expect(screen.getByLabelText('Choice note')).toHaveValue('The first draft.');
  expect(screen.getByLabelText('Choice note')).toBeDisabled();
  expect(select).toHaveBeenCalledOnce();
  await repeatChange(user);
  await waitFor(() => expect(select.mock.calls).toEqual([original, original]));
  await openComparison(user, other.candidateSetId);
  expect(screen.getByLabelText('Choice note')).toHaveValue('Another note.');
  expect(screen.getByRole('button', { name: /Candidate choice/ })).toHaveTextContent(
    'Report · version 2'
  );
  await user.click(screen.getByRole('button', { name: 'Record choice' }));
  await waitFor(() => expect(select).toHaveBeenCalledTimes(3));
  expect(select.mock.calls[2]![0]).toMatchObject({
    candidateSetId: other.candidateSetId,
    note: 'Another note.',
    choice: second,
  });
});

it.each(['choice', 'creation'])(
  'holds only the comparison or the choice that has no answer (%s)',
  async (held) => {
    const user = userEvent.setup();
    list.mockResolvedValue({ items: [set] });
    create.mockRejectedValueOnce(new TypeError('Lost reply'));
    select.mockRejectedValueOnce(new TypeError('Lost reply'));
    mount();
    await openComparison(user, set.candidateSetId);
    await chooseReport(user, 1, 'Best fit.');
    const record = screen.getByRole('button', { name: 'Record choice' });
    const compare = screen.getByRole('button', { name: 'Create comparison' });
    const selecting = held === 'choice';
    await user.click(selecting ? record : compare);
    await screen.findByText(
      selecting ? unknownOutcome.choice : "We don't know if the candidate set was created."
    );
    expect(selecting ? record : compare).toBeDisabled();
    expect(selecting ? compare : record).toBeEnabled();
    await user.click(selecting ? compare : record);
    await waitFor(() => expect(select).toHaveBeenCalledOnce());
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(select.mock.calls[0]![0]).toMatchObject({
      candidateSetId: set.candidateSetId,
      choice: first,
      note: 'Best fit.',
    });
    expect(create.mock.calls[0]![0]).toMatchObject({ workspaceId, candidates: [first, second] });
  }
);

checkForms(
  [
    {
      id: 'Comparison',
      operation: 'evaluation.candidate-set-create',
      async open(user) {
        const third = { ...second, artifactVersion: 3, contentDigest: 'sha256:' + 'c'.repeat(64) };
        const { mounted } = mount([first, second, third]);
        const candidates = () => screen.getByRole('list', { name: 'New comparison candidates' });
        return {
          visit: {
            mounted,
            fields: () => [screen.getByRole('button', { name: 'Remove version 1' })],
          },
          calls: create.mock.calls,
          reject: (e) => create.mockRejectedValueOnce(e),
          async after(lost) {
            if (!lost) {
              await user.click(await screen.findByRole('button', { name: 'Refresh comparisons' }));
              await user.click(await screen.findByRole('button', { name: 'Edit refused request' }));
            }
          },
          async fill(pass) {
            if (pass === 2)
              await user.click(screen.getByRole('button', { name: 'Remove version 1' }));
            expect(candidates().querySelectorAll('li')).toHaveLength(pass === 1 ? 3 : 2);
          },
          read: () => ({
            workspaceId,
            candidates: [first, second, third].filter((c) =>
              candidates().textContent?.includes('version ' + c.artifactVersion)
            ),
          }),
          async press() {
            const button = screen.getByRole('button', { name: 'Create comparison' });
            await waitFor(() => expect(button).toBeEnabled());
            await user.click(button);
          },
        };
      },
    },
    {
      id: 'Choice',
      operation: 'evaluation.candidate-set-select',
      oneField: true,
      async open(user, oneField) {
        list.mockResolvedValue({ items: [set] });
        const { mounted } = mount();
        await user.click(
          await screen.findByRole('button', { name: 'Open comparison ' + set.candidateSetId })
        );
        await screen.findByText('# First exact original');
        const picker = () => screen.getByRole('button', { name: /Candidate choice/ });
        const note = textField(user, 'Choice note');
        return {
          visit: {
            mounted,
            fields: () => [picker(), note.field()],
            async reopen() {
              if (!screen.queryByLabelText('Choice note'))
                await user.click(
                  await screen.findByRole('button', {
                    name: 'Open comparison ' + set.candidateSetId,
                  })
                );
            },
          },
          calls: select.mock.calls,
          reject: (e) => select.mockRejectedValueOnce(e),
          async after(lost) {
            if (!lost) {
              await user.click(await screen.findByRole('button', { name: 'Refresh comparisons' }));
              await user.click(await screen.findByRole('button', { name: 'Edit refused request' }));
            }
          },
          async fill(pass) {
            if (!oneField || pass === 1) {
              await user.click(picker());
              await user.click(
                await screen.findByRole('option', { name: new RegExp('Report · version ' + pass) })
              );
            }
            expect(picker()).toHaveTextContent('version ' + (oneField ? 1 : pass));
            await note.fill(pass === 1 ? 'First choice' : 'Second choice');
          },
          read: () => ({
            workspaceId,
            candidateSetId: set.candidateSetId,
            choice: picker().textContent?.includes('version 1') ? first : second,
            note: note.read(),
          }),
          press: () => user.click(screen.getByRole('button', { name: 'Record choice' })),
        };
      },
    },
  ],
  { revisit: true }
);
