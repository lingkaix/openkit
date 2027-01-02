import type { CoreClient } from '@openkit/core-client';
import { isCancelledError, onlineManager, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { advanceAccountGeneration } from '../screens/account/generation';
import { rangeCorrection } from '../screens/artifacts/judgement-data';
import { type GoalView, goalForms, goalKeys } from '../screens/goal/data';
import { materialKeys, materialSave } from '../screens/material/data';
import { pageHome, removePage, workspaceKeys } from '../screens/workspace/data';
import { deferred } from '../test/deferred';
import { boardDefaults, selectedCard } from '../test/goal-fixtures';
import { coreFailure } from '../test/operation-failure';
import { sentChanges } from './sent-change';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  advanceAccountGeneration();
  vi.useRealTimers();
});

const material = { workspaceId: 'ws', threadId: 'thread', materialId: 'notes' };
const goal = { workspaceId: 'ws', threadId: 'thread', goalId: 'goal' };
const card = { ...goal, cardId: 'map' };
const settings = (limit: number) => ({
  maxConcurrentTasks: limit,
  maxReturnsBeforeStop: 3,
  reviewCadenceSeconds: null,
  approvalPolicy: { boardChanges: 'structural-only' as const },
});

// Model Core's reply separately from the revision the page last displayed.
function goalAnswer(
  goalRevision: number,
  action: 'pause' | 'continue' | 'edit' | 'archive',
  value: string,
  previousLine = '',
  cardRevision = 1
): GoalView {
  const user = 'usr_00000000-0000-7000-8000-000000000001';
  const line = action === 'edit' ? value.trim() || null : null;
  const cardChanged = action === 'archive' || (action === 'edit' && (line ?? '') !== previousLine);
  return {
    goal: {
      ...goal,
      ...boardDefaults,
      responsibleUserId: user,
      responsibleActorContext: { kind: 'local', userId: user },
      intent: 'Publish a map',
      intentRevision: 0,
      intentHistory: [
        {
          revision: 0,
          intent: 'Publish a map',
          actorId: user,
          at,
          commandRequestId: '00000000-0000-7000-8000-000000000001',
          delegation: null,
        },
      ],
      disposition: null,
      changeRevision: goalRevision + 1,
      consideredRevision: goalRevision,
      createdAt: at,
      updatedAt: at,
      settings: settings(goalRevision === 1 ? 2 : 5),
      paused: action === 'pause' ? { reason: value, at, actorId: user } : null,
    },
    cards: [
      {
        ...selectedCard,
        goalId: goal.goalId,
        cardId: card.cardId,
        description: 'Map',
        boardOrder: 0,
        revision: cardChanged ? cardRevision + 1 : cardRevision,
        archived:
          action === 'archive' ? { reason: 'Archived from Goal board.', actorId: user, at } : null,
        line,
        createdAt: at,
        updatedAt: at,
      },
    ],
    tasks: [],
    requests: [],
    board: {
      cardStates: {
        map: { status: 'ready', blockedReasons: [], returnCount: 0, upstreamChanged: false },
      },
      issues: [],
    },
  };
}
// Observe the wire, including operations whose id travels separately from their input.
function browser() {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls: {
    operation: string;
    body: Record<string, unknown>;
    id: string;
    answer: ReturnType<typeof deferred<unknown>>;
  }[] = [];
  let arrival = deferred<void>();
  const receive =
    (operation: string) => (input: Record<string, unknown>, options?: { requestId: string }) => {
      const answer = deferred<unknown>();
      calls.push({
        operation,
        body: structuredClone(input),
        id: (input.requestId ?? options?.requestId) as string,
        answer,
      });
      arrival.resolve();
      return answer.promise;
    };
  const operations = Object.fromEntries(
    [
      'knowledge.notebook.delete',
      'material.revision-save',
      'material.range-correct',
      'goal.pause',
      'goal.settings.update',
      'goal.card.cancel',
      'goal.card.edit',
      'goal.cancel',
      'goal.change.propose',
    ].map((op) => [op, receive(op)])
  );
  operations['goal.read'] = async () => {
    throw new TypeError('No further response');
  };
  const changes = sentChanges({ operations } as unknown as CoreClient, cache);
  async function press(
    send: (() => Promise<unknown>) | undefined,
    operation: string,
    expected: object
  ) {
    expect(send).toBeDefined();
    arrival = deferred<void>();
    const count = calls.length;
    const done = send!();
    await Promise.race([arrival.promise, done]);
    expect(calls).toHaveLength(count + 1);
    const call = calls[count]!;
    expect(call.operation).toBe(operation);
    expect(call.body).toMatchObject(expected);
    expect(call.id).toEqual(expect.any(String));
    expect(calls.slice(0, count).map((c) => c.id)).not.toContain(call.id);
    return { ...call, done };
  }
  async function stalePress(send: (() => Promise<unknown>) | undefined) {
    expect(send).toBeDefined();
    arrival = deferred<void>();
    await Promise.race([send!(), arrival.promise]);
  }
  return { cache, changes, calls, press, stalePress };
}

function editor(
  visit: ReturnType<typeof browser>,
  revision: string | null,
  content: string,
  target = material
) {
  return visit.changes.forms.bind(
    materialSave,
    target,
    { revision, values: { content } },
    visit.cache
  );
}
function correction(visit: ReturnType<typeof browser>) {
  const target = { ...material, revisionId: 'r1', decision: 'apply' as const };
  return visit.changes.forms.bind(
    rangeCorrection,
    target,
    {
      revision: 'r1',
      values: {
        range: {
          materialId: 'notes',
          revisionId: 'r1',
          start: 0,
          end: 1,
          originalText: 'A',
          contentDigest: 'sha256:' + 'a'.repeat(64),
        },
        replacementText: 'B',
        note: '',
      },
    },
    visit.cache
  );
}
const saveB = { workspaceId: 'ws', materialId: 'notes', content: 'B', expectedRevisionId: 'r1' };
const savedB = { materialId: 'notes', revisionId: 'r2' };

const at = '2026-10-01T00:00:00.000Z';
function head(currentRevisionId: string) {
  return {
    material: {
      workspaceId: 'ws',
      materialId: 'notes',
      title: 'Notes',
      kind: 'markdown',
      currentRevisionId,
      sensitivity: 'internal',
      createdAt: at,
      updatedAt: at,
    },
  };
}
function revisionSummary(revisionId: string) {
  return {
    workspaceId: 'ws',
    materialId: 'notes',
    revisionId,
    parentRevisionId: revisionId === 'r1' ? null : 'r' + (Number(revisionId.slice(1)) - 1),
    mediaType: 'text/markdown',
    contentDigest: 'sha256:' + 'a'.repeat(64),
    authorId: 'usr_00000000-0000-7000-8000-000000000001',
    createdAt: at,
  };
}
type Visit = ReturnType<typeof browser>;

// One page read. A later automatic request has no reply until the test supplies one.
function fetchPage(visit: Visit, queryKey: readonly unknown[], answer: object) {
  let answered = false;
  const reply = visit.cache.fetchQuery({
    queryKey,
    queryFn: async () => {
      if (answered) throw new TypeError('No further response');
      answered = true;
      return answer;
    },
  });
  expect(answered, 'a new read started').toBe(true);
  return reply;
}
async function readHead(visit: Visit, revisionId: string, content?: string) {
  await fetchPage(visit, materialKeys.material('ws', 'notes'), head(revisionId));
  if (content !== undefined)
    await fetchPage(visit, materialKeys.revision('ws', 'notes', revisionId), {
      revision: { ...revisionSummary(revisionId), content, judgements: [] },
    });
}
function readBoard(visit: Visit, view: GoalView) {
  return fetchPage(visit, goalKeys.view('ws', 'thread'), structuredClone(view));
}
function delayedHead(visit: Visit, revision: string) {
  const gate = deferred<void>();
  let request: AbortSignal | undefined;
  const fetching = visit.cache
    .fetchQuery({
      queryKey: materialKeys.material('ws', 'notes'),
      queryFn: async ({ signal }) => {
        if (request) throw new TypeError('No further response');
        request = signal;
        await gate.promise;
        return head(revision);
      },
    })
    .catch((error) => {
      if (!isCancelledError(error)) throw error;
    });
  expect(request, 'a new detail read started').toBeDefined();
  return async () => {
    gate.resolve();
    await fetching;
    // Cancellation can resolve the promise with the data from a previous read.
    return !request!.aborted;
  };
}
function readAgain(visit: Visit, state: Parameters<typeof visit.changes.readAgain>[0]) {
  return visit.changes.readAgain(state);
}

it.each(['material', 'list', 'thread'] as const)(
  'requires the Material detail after a save, including when a %s read arrives',
  async (source) => {
    const visit = browser();
    const read = (revisionId: string) => {
      const resource = head(revisionId).material;
      if (source === 'material') return readHead(visit, revisionId);
      if (source === 'list') return fetchPage(visit, materialKeys.list('ws'), [resource]);
      return fetchPage(visit, materialKeys.thread('ws', 'thread'), {
        material: {
          workspaceId: 'ws',
          threadId: 'thread',
          resource,
          currentRevision: revisionSummary(revisionId),
          inclusionState: 'included',
          latestQueuedRevisionId: null,
          lastWorkerSeenRevisionId: null,
          currentTurnRevisionId: null,
        },
      });
    };
    await read('r1');
    editor(visit, 'r1', 'A').edit({ content: 'B' });
    const first = await visit.press(editor(visit, 'r1', 'A').send, 'material.revision-save', saveB);
    await read('r2');
    expect(correction(visit).send).toBeUndefined();
    first.answer.resolve(savedB);
    await first.done;
    await vi.advanceTimersByTimeAsync(0);
    expect(correction(visit).send).toBeUndefined();
    await read('r2');
    if (source !== 'material') {
      expect(correction(visit).send).toBeUndefined();
      await readHead(visit, 'r2');
    }
    expect(correction(visit).send).toBeDefined();
    expect(visit.calls).toHaveLength(1);
  }
);
it('keeps a correction held when an old list still names an earlier revision', async () => {
  const visit = browser();
  await fetchPage(visit, materialKeys.list('ws'), [head('r1').material]);
  await readHead(visit, 'r2', 'B');
  const current = () => editor(visit, 'r2', 'B');
  current().edit({ content: 'C' });
  const save = await visit.press(current().send, 'material.revision-save', {
    ...saveB,
    expectedRevisionId: 'r2',
    content: 'C',
  });
  save.answer.resolve({ materialId: 'notes', revisionId: 'r3' });
  expect(await save.done).toMatchObject({ phase: 'confirmed' });
  expect(correction(visit).send).toBeUndefined();
  await fetchPage(visit, materialKeys.revision('ws', 'notes', 'r1'), {
    revision: { ...revisionSummary('r1'), content: 'A', judgements: [] },
  });
  expect(correction(visit).send).toBeUndefined();
  expect(current().phase).not.toBe('check');
  expect(current().send).toBeUndefined();
  await readHead(visit, 'r3', 'C');
  expect(correction(visit).send).toBeDefined();
  const fresh = editor(visit, 'r3', 'C');
  expect(fresh.values.content).toBe('C');
  expect(fresh.send).toBeDefined();
  expect(visit.calls).toHaveLength(1);
});

it('frees a correction at the new head and keeps the later text while the revision loads', async () => {
  const visit = browser();
  const current = () => editor(visit, 'r1', 'A');
  current().edit({ content: 'B' });
  const first = await visit.press(current().send, 'material.revision-save', saveB);
  current().edit({ content: 'C' });
  const finishOlder = delayedHead(visit, 'r1');
  first.answer.resolve(savedB);
  await first.done;
  await finishOlder();
  expect(correction(visit).send).toBeUndefined();
  await readHead(visit, 'r2');
  expect(correction(visit).send).toBeDefined();
  const waiting = visit.changes.forms.bind(materialSave, material, undefined, visit.cache);
  expect(waiting.values.content).toBe('C');
  expect(waiting.phase).not.toBe('check');
  expect(visit.calls).toHaveLength(1);
  await readHead(visit, 'r2', 'B');
  const fresh = editor(visit, 'r2', 'B');
  expect(fresh.values.content).toBe('C');
  expect(fresh.base?.revision).toBe('r2');
  expect(fresh.send).toBeDefined();
  expect(visit.calls).toHaveLength(1);
});
async function leaveAfterDeadline(visit: ReturnType<typeof browser>, done: Promise<unknown>) {
  await vi.advanceTimersByTimeAsync(30_000);
  await done;
  const state = editor(visit, 'r1', 'A').state;
  expect(state?.phase).toBe('unknown');
  expect(visit.changes.leave(state!)).toBe(true);
}

it.each(['no edit', 'edit before answer', 'edit after answer'])(
  'keeps a late save until its revision is read (typed after leaving: %s)',
  async (timing) => {
    const typed = timing !== 'no edit';
    const visit = browser();
    const current = () => editor(visit, 'r1', 'A');
    current().edit({ content: 'B' });
    const first = await visit.press(current().send, 'material.revision-save', saveB);
    await leaveAfterDeadline(visit, first.done);
    if (timing === 'edit before answer') current().edit({ content: 'C' });
    const finishOlder = delayedHead(visit, 'r1');
    first.answer.resolve(savedB);
    await vi.advanceTimersByTimeAsync(0);
    if (timing === 'edit after answer') current().edit({ content: 'C' });
    await finishOlder();
    const waiting = current();
    expect(waiting.values.content).toBe(typed ? 'C' : 'B');
    expect(waiting.send).toBeUndefined();
    expect(waiting.editable).toBe(true);
    expect(correction(visit).send).toBeUndefined();
    editor(visit, 'r2', 'B');
    expect(correction(visit).send).toBeUndefined();
    await readHead(visit, 'r2', 'B');
    expect(correction(visit).send).toBeDefined();
    const fresh = editor(visit, 'r2', 'B');
    expect(fresh.values.content).toBe(typed ? 'C' : 'B');
    expect(fresh.phase === 'check').toBe(typed);
    expect(!!fresh.send).toBe(!typed);
    expect(visit.calls).toHaveLength(1);
  }
);

it('keeps the editor held across a return and an old read after a correction', async () => {
  const visit = browser();
  const current = () => editor(visit, 'r1', 'A');
  const apply = correction(visit);
  const first = await visit.press(apply.send, 'material.range-correct', {
    decision: 'apply',
    replacementText: 'B',
    target: { originalText: 'A' },
  });
  expect(editor(visit, 'other', 'Other', { ...material, materialId: 'other' }).send).toBeDefined();
  const finishOlder = delayedHead(visit, 'r1');
  first.answer.resolve({
    judgement: {
      kind: 'correct',
      workspaceId: 'ws',
      requestId: first.id,
      note: null,
      target: first.body.target,
      choice: { outcome: 'apply', replacementText: 'B', resultingRevision: savedB },
    },
  });
  expect(await first.done).toMatchObject({ phase: 'confirmed' });
  await vi.advanceTimersByTimeAsync(0);
  expect(current().editable).toBe(false);
  expect(current().send).toBeUndefined();
  await finishOlder();
  expect(correction(visit).send).toBeUndefined();
  await readHead(visit, 'r2', 'B');
  expect(correction(visit).send).toBeDefined();
  const fresh = editor(visit, 'r2', 'B');
  expect(fresh.editable).toBe(true);
  expect(fresh.values.content).toBe('B');
  expect(visit.calls).toHaveLength(1);
});

it('does not settle an unanswered correction with a refused exact repeat', async () => {
  const visit = browser();
  const form = correction(visit);
  const first = await visit.press(form.send, 'material.range-correct', { decision: 'apply' });
  first.answer.reject(new TypeError('No answer'));
  await first.done;
  expect(correction(visit).state?.phase).toBe('unknown');
  const repeating = visit.changes.repeat(correction(visit).state!);
  await vi.advanceTimersByTimeAsync(0);
  expect(visit.calls).toHaveLength(2);
  const second = visit.calls[1]!;
  expect(second.body).toEqual(first.body);
  expect(second.id).toBe(first.id);
  second.answer.reject(await coreFailure(403, 'forbidden', 'Access denied.'));
  await repeating;
  expect(correction(visit).state?.phase).toBe('unknown');
  expect(editor(visit, 'r1', 'A').editable).toBe(false);
});

function options(visit: ReturnType<typeof browser>, revision: number, limit: number) {
  const {
    cache,
    changes: { forms },
  } = visit;
  return forms.bind(
    goalForms.settings,
    goal,
    {
      revision,
      values: {
        maxConcurrent: String(limit),
        maxReturns: '3',
        reviewCadence: '',
        boardChangesMode: 'structural-only',
      },
    },
    cache
  );
}
function sibling(visit: ReturnType<typeof browser>) {
  const {
    cache,
    changes: { forms },
  } = visit;
  return forms.bind(
    goalForms.cancelCard,
    { ...card, cardId: 'second' },
    { revision: 1, values: { reason: '' } },
    cache
  );
}
function cancelGoal(visit: ReturnType<typeof browser>, revision: number) {
  return visit.changes.forms.bind(
    goalForms.cancelGoal,
    goal,
    { revision, values: { reason: '' } },
    visit.cache
  );
}
function board(visit: ReturnType<typeof browser>, revision: number, limit: number) {
  const forms = visit.changes.forms;
  const cache = visit.cache;
  return {
    pause: forms.bind(goalForms.pause, goal, { revision, values: { reason: '' } }, cache),
    resume: forms.bind(
      goalForms.continueCard,
      card,
      { revision, values: { settings: settings(limit) } },
      cache
    ),
    options: options(visit, revision, limit),
    other: sibling(visit),
  };
}

it.each([
  { limit: 2, draft: false },
  { limit: 5, draft: false },
  { limit: 5, draft: true },
])(
  'continues with the settings now shown (limit $limit, open settings edit $draft)',
  async ({ limit, draft }) => {
    const visit = browser();
    if (draft) board(visit, 1, 2).options.edit({ maxConcurrent: '3' });
    const first = await visit.press(board(visit, 1, 2).resume.send, 'goal.settings.update', {
      ...goal,
      expectedRevision: 1,
      continueCardId: 'map',
      settings: settings(2),
    });
    first.answer.reject(new TypeError('No answer'));
    await first.done;
    const held = board(visit, 2, limit);
    expect(held.resume.state?.phase).toBe('unknown');
    expect(held.options.send).toBeUndefined();
    expect(held.other.send).toBeDefined();
    expect(visit.changes.leave(held.resume.state!)).toBe(true);
    const fresh = board(visit, 2, limit);
    expect(fresh.resume.send).toBeDefined();
    await visit.press(fresh.resume.send, 'goal.settings.update', {
      ...goal,
      expectedRevision: 2,
      continueCardId: 'map',
      settings: settings(limit),
    });
    if (draft) expect(board(visit, 2, limit).options.values.maxConcurrent).toBe('3');
  }
);

it('sends a pause reason for the revision shown at the press without a choice', async () => {
  const visit = browser();
  board(visit, 1, 2).pause.edit({ reason: 'Rain' });
  const { pause } = board(visit, 2, 5);
  expect(pause.values.reason).toBe('Rain');
  expect(pause.send).toBeDefined();
  await visit.press(pause.send, 'goal.pause', { ...goal, expectedRevision: 2, reason: 'Rain' });
});

it('still asks after an empty edit beside the first saved revision', () => {
  const visit = browser();
  editor(visit, null, '').edit({ content: 'draft' });
  for (const content of ['', 'more']) {
    const current = editor(visit, 'r1', 'A');
    expect(current.phase).toBe('check');
    current.edit({ content });
    const edited = editor(visit, 'r1', 'A');
    expect(edited.phase).toBe('check');
    expect(edited.values.content).toBe(content);
    expect(edited.send).toBeUndefined();
  }
});

it('takes an edit from the earlier binding into the live draft', () => {
  const visit = browser();
  const first = editor(visit, 'r1', 'A');
  first.edit({ content: 'B' });
  first.edit({ content: 'C' });
  expect(editor(visit, 'r1', 'A').values.content).toBe('C');
});

it('keeps a second attempt held when the first one answers after Leave it', async () => {
  const visit = browser();
  const current = () => editor(visit, 'r1', 'A');
  current().edit({ content: 'B' });
  const first = await visit.press(current().send, 'material.revision-save', saveB);
  await leaveAfterDeadline(visit, first.done);
  current().edit({ content: 'C' });
  const second = await visit.press(current().send, 'material.revision-save', {
    ...saveB,
    content: 'C',
  });
  first.answer.resolve(savedB);
  await vi.advanceTimersByTimeAsync(0);
  const fresh = editor(visit, 'r2', 'B');
  expect(fresh.state).toMatchObject({ phase: 'sending', requestId: second.id });
  expect(fresh.values.content).toBe('C');
  expect(fresh.send).toBeUndefined();
  expect(visit.calls).toHaveLength(2);
});

function publishedRemoval(requestId: string) {
  return {
    outcome: 'published',
    ownerScope: { kind: 'workspace', workspaceId: 'ws' },
    baseRevision: 'r1',
    notebookRevision: 'r2',
    changedPageIds: ['notes/one'],
    receiptRef: {
      operation: 'knowledge.notebook.delete',
      requestId,
      ownerScope: { kind: 'workspace', workspaceId: 'ws' },
    },
  };
}

function notebookVisit() {
  const visit = browser();
  const key = workspaceKeys.knowledge('ws');
  let revision = 'r1';
  const reads: { atStart: string; reply: ReturnType<typeof deferred<void>> }[] = [];
  const queryFn = async () => {
    const atStart = revision;
    const reply = deferred<void>();
    reads.push({ atStart, reply });
    await reply.promise;
    return { notebookRevision: atStart };
  };
  function watch(empty = false) {
    const reader = new QueryObserver(visit.cache, {
      queryKey: key,
      queryFn,
      staleTime: Infinity,
      ...(empty ? {} : { initialData: { notebookRevision: revision } }),
    });
    const stop = reader.subscribe(() => {});
    return { reader, stop };
  }
  const form = (path = 'notes/one.md', base = 'r1') =>
    visit.changes.forms.bind(
      removePage,
      { workspaceId: 'ws', path, digest: 'first' },
      { revision: base, values: {} },
      visit.cache
    );
  async function remove(path = 'notes/one.md') {
    const base = revision;
    const write = await visit.press(form(path, base).send, 'knowledge.notebook.delete', {
      path,
      baseRevision: base,
      expectedContentDigest: 'first',
      confirmRemoval: true,
    });
    return async (next = 'r2') => {
      revision = next;
      write.answer.resolve({
        ...publishedRemoval(write.id),
        baseRevision: base,
        notebookRevision: next,
        changedPageIds: [path.slice(0, -3)],
      });
      await write.done;
      await vi.advanceTimersByTimeAsync(0);
    };
  }
  return {
    ...visit,
    key,
    watch,
    reads,
    form,
    remove,
    advanceHead: (value: string) => {
      revision = value;
    },
  };
}

it.each([
  'first load',
  'background',
  'failed',
  'returned revision',
  'manual update',
  'callback',
] as const)('requires a new successful read after confirmed removal (%s)', async (read) => {
  const visit = notebookVisit();
  const { reader, stop } = visit.watch(read === 'first load');
  try {
    if (read === 'background') void reader.refetch();
    const earlier = visit.reads[0];
    const save = await visit.remove();
    expect(visit.reads).toHaveLength(read === 'background' || read === 'first load' ? 1 : 0);
    await save();
    if (earlier) {
      expect(earlier.atStart).toBe('r1');
      earlier.reply.resolve();
    }
    if (read === 'failed') visit.reads.at(-1)!.reply.reject(new TypeError('Read failed'));
    if (read === 'callback') {
      const finishRefresh = () =>
        visit.cache.fetchQuery({
          queryKey: workspaceKeys.knowledge('other'),
          queryFn: async () => ({ notebookRevision: 'r2' }),
        });
      await finishRefresh();
    }
    if (read === 'manual update') visit.cache.setQueryData(visit.key, { notebookRevision: 'r2' });
    await vi.advanceTimersByTimeAsync(0);
    if (read === 'failed') expect(reader.getCurrentResult().isError).toBe(true);
    const form = () => visit.form('notes/one.md', read === 'returned revision' ? 'r2' : 'r1');
    expect.soft(form().send).toBeUndefined();
    const pageRead = reader.refetch();
    await vi.advanceTimersByTimeAsync(0);
    expect(visit.reads.at(-1)!.atStart).toBe('r2');
    visit.reads.at(-1)!.reply.resolve();
    await pageRead;
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.getCurrentResult().data).toEqual({ notebookRevision: 'r2' });
    expect(form().send).toBeDefined();
    expect(visit.calls).toHaveLength(1);
  } finally {
    stop();
  }
});

it.each(['between answers', 'after both answers'])(
  'counts a shared notebook read that finishes %s only for the pages it covers',
  async (order) => {
    const visit = notebookVisit();
    const { stop } = visit.watch();
    try {
      editor(visit, 'r1', 'A').edit({ content: 'B' });
      const other = await visit.press(
        editor(visit, 'r1', 'A').send,
        'material.revision-save',
        saveB
      );
      other.answer.resolve(savedB);
      await other.done;
      await (await visit.remove())();
      const second = await visit.remove('notes/two.md');
      const check = (one: boolean, two: boolean) => {
        expect(Boolean(visit.form().send)).toBe(one);
        expect(Boolean(visit.form('notes/two.md', 'r2').send)).toBe(two);
        expect(correction(visit).send).toBeUndefined();
      };
      check(false, false);
      if (order === 'after both answers') await second('r3');
      expect(visit.reads[0]!.atStart).toBe('r2');
      visit.reads[0]!.reply.resolve();
      await vi.advanceTimersByTimeAsync(0);
      check(order === 'between answers', false);
      if (order === 'between answers') await second('r3');
      expect(visit.reads.at(-1)!.atStart).toBe('r3');
      visit.reads.at(-1)!.reply.resolve();
      await vi.advanceTimersByTimeAsync(0);
      check(true, true);
      expect(visit.calls).toHaveLength(3);
    } finally {
      stop();
    }
  }
);

it.each([
  ['older first', 'succeeds'],
  ['newer first', 'succeeds'],
  ['older first', 'fails'],
  ['newer first', 'fails'],
  ['cancelled', 'succeeds'],
  ['recreated', 'succeeds'],
] as const)('accepts only the latest notebook read (%s, latest %s)', async (order, result) => {
  const visit = notebookVisit();
  let { reader, stop } = visit.watch();
  try {
    await (await visit.remove())();
    const first = visit.reads[0]!;
    expect(first.atStart).toBe('r2');
    if (order === 'cancelled') await visit.cache.cancelQueries({ queryKey: visit.key });
    visit.advanceHead('r3');
    if (order === 'recreated') {
      stop();
      visit.cache.removeQueries({ queryKey: visit.key });
      ({ reader, stop } = visit.watch(true));
    } else void reader.refetch();
    await vi.advanceTimersByTimeAsync(0);
    const newer = visit.reads.at(-1)!;
    expect(newer.atStart).toBe('r3');
    const failure = new TypeError('Newer read failed');
    const late = async () => {
      first.reply.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.getCurrentResult().data?.notebookRevision).not.toBe('r2');
    };
    if (order === 'older first') {
      await late();
      expect(visit.form().send).toBeUndefined();
    }
    if (result === 'fails') newer.reply.reject(failure);
    else newer.reply.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (order !== 'older first') await late();
    if (result === 'fails') {
      expect(reader.getCurrentResult().error).toBe(failure);
      expect(visit.form().send).toBeUndefined();
    } else {
      expect(reader.getCurrentResult().data?.notebookRevision).toBe('r3');
      expect(visit.form().send).toBeDefined();
    }
    expect(visit.calls).toHaveLength(1);
  } finally {
    stop();
  }
});

it.each(['unanswered', 'paused offline'])(
  'bounds the saved result read when %s and ignores it after retry',
  async (mode) => {
    const visit = notebookVisit();
    const { reader, stop } = visit.watch();
    try {
      const save = await visit.remove();
      if (mode === 'paused offline') onlineManager.setOnline(false);
      await save();
      const expired = visit.reads[0];
      if (mode === 'unanswered') expect(expired?.atStart).toBe('r2');
      else expect(reader.getCurrentResult().fetchStatus).toBe('paused');
      await vi.advanceTimersByTimeAsync(30001);
      const state = visit.form().state!;
      expect(visit.form().send).toBeUndefined();
      expect(state).toMatchObject({ awaitingRead: true, checkFailed: true });
      visit.advanceHead('r3');
      onlineManager.setOnline(true);
      const again = readAgain(visit, state);
      await vi.advanceTimersByTimeAsync(0);
      expect(visit.reads.at(-1)!.atStart).toBe('r3');
      expired?.reply.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(visit.form().send).toBeUndefined();
      expect(reader.getCurrentResult().data?.notebookRevision).not.toBe('r2');
      visit.reads.at(-1)!.reply.resolve();
      await again;
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.getCurrentResult().data?.notebookRevision).toBe('r3');
      expect(visit.form().send).toBeDefined();
      expect(visit.calls).toHaveLength(1);
    } finally {
      onlineManager.setOnline(true);
      stop();
    }
  }
);

it('offers a read without sending again when the read after Save failed', async () => {
  const visit = browser();
  let failed = true;
  const queryFn = vi.fn(async () => {
    if (failed) throw new TypeError('Unable to read');
    return head('r2');
  });
  const reader = new QueryObserver(visit.cache, {
    queryKey: materialKeys.material('ws', 'notes'),
    queryFn,
    initialData: head('r1'),
    staleTime: Infinity,
  });
  const stop = reader.subscribe(() => {});
  try {
    editor(visit, 'r1', 'A').edit({ content: 'B' });
    const write = await visit.press(editor(visit, 'r1', 'A').send, 'material.revision-save', saveB);
    write.answer.resolve(savedB);
    await write.done;
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.getCurrentResult().isError).toBe(true);
    const held = editor(visit, 'r1', 'A');
    expect(held.values.content).toBe('B');
    expect(held.send).toBeUndefined();
    failed = false;
    await readAgain(visit, held.state!);
    expect(reader.getCurrentResult().data).toEqual(head('r2'));
    await readHead(visit, 'r2', 'B');
    expect(editor(visit, 'r2', 'B').send).toBeDefined();
    expect(visit.calls).toHaveLength(1);
  } finally {
    stop();
  }
});

it.each(['nothing else sent', 'a second change under way'])(
  'offers the read of a late confirmed change after its form is gone (%s)',
  async (scenario) => {
    const visit = browser();
    const { changes, cache } = visit;
    const home = pageHome('ws');
    const target = { workspaceId: 'ws', path: 'notes/one.md', digest: 'first' };
    const remove = () => {
      const form = changes.forms.bind(removePage, target, { revision: 'r1', values: {} }, cache);
      return visit.press(form.send, 'knowledge.notebook.delete', {
        path: target.path,
        expectedContentDigest: 'first',
        confirmRemoval: true,
      });
    };
    const query = vi.fn().mockResolvedValue({ notebookRevision: 'r1' });
    const reader = new QueryObserver(cache, {
      queryKey: workspaceKeys.knowledge('ws'),
      queryFn: query,
      initialData: { notebookRevision: 'r1' },
      staleTime: Infinity,
    });
    const stop = reader.subscribe(() => {});
    try {
      const first = await remove();
      const byId = (id: string) => changes.read().find((state) => state.requestId === id);
      const atHome = () => changes.unshown(home).find((state) => state.requestId === first.id);
      await vi.advanceTimersByTimeAsync(30_000);
      await first.done;
      const unknown = byId(first.id);
      expect(unknown?.phase).toBe('unknown');
      expect(changes.leave(unknown!)).toBe(true);
      expect(byId(first.id)).toBeUndefined();
      const second = scenario === 'a second change under way' ? await remove() : undefined;
      query
        .mockRejectedValueOnce(new TypeError('Read failed'))
        .mockResolvedValue({ notebookRevision: 'r2' });
      first.answer.resolve(publishedRemoval(first.id));
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.getCurrentResult().isError).toBe(true);
      const confirmed = { phase: 'confirmed', requestId: first.id, awaitingRead: true };
      expect.soft(byId(first.id)).toMatchObject(confirmed);
      const notice = atHome();
      expect(notice).toMatchObject(confirmed);
      if (second) expect(byId(second.id)?.phase).toBe('sending');
      expect(notice?.checkFailed).toBe(true);
      const failed = query.mock.calls.length;
      await readAgain(visit, notice!);
      expect(query.mock.calls.length).toBeGreaterThan(failed);
      expect(reader.getCurrentResult().data).toEqual({ notebookRevision: 'r2' });
      const saved = { ...confirmed, awaitingRead: false, checkFailed: false };
      expect(byId(first.id)).toMatchObject(saved);
      expect(atHome()).toMatchObject(saved);
      if (second) expect(byId(second.id)?.phase).toBe('sending');
      else
        expect(
          changes.forms.bind(removePage, target, { revision: 'r2', values: {} }, cache).send
        ).toBeDefined();
      const reads = query.mock.calls.length;
      await readAgain(visit, atHome()!);
      expect(query).toHaveBeenCalledTimes(reads);
      changes.dismiss(atHome()!);
      expect(byId(first.id)).toBeUndefined();
      expect(atHome()).toBeUndefined();
      if (second) expect(byId(second.id)?.phase).toBe('sending');
      expect(visit.calls).toHaveLength(second ? 2 : 1);
    } finally {
      stop();
    }
  }
);

type Action =
  | 'type'
  | 'earlier edit'
  | 'old text'
  | 'reset'
  | 'press'
  | 'earlier press'
  | 'other press'
  | 'lost'
  | 'deadline'
  | 'late'
  | 'leave'
  | 'confirmed'
  | 'refused'
  | 'return'
  | 'read'
  | 'new head'
  | 'keep'
  | 'gone'
  | 'take';
type Subject = 'save' | 'pause' | 'continue' | 'card' | 'unchanged card';

// Merge two ordered sequences without changing the order within either one.
function* interleave<T>(left: T[], right: T[]): Generator<T[]> {
  if (!left.length || !right.length) {
    yield [...left, ...right];
    return;
  }
  for (const rest of interleave(left.slice(1), right)) yield [left[0]!, ...rest];
  for (const rest of interleave(left, right.slice(1))) yield [right[0]!, ...rest];
}

type Step = 'first' | 'second' | 'start' | 'finish';

// Both writes target r1. Only one can win. The two page reads are serial, but either
// answer may arrive at any cut, including between the start and end of a read.
async function twoSaves(
  order: Step[],
  winner: 'first' | 'second' | 'neither',
  late: boolean,
  refusal: Error
) {
  const visit = browser();
  const current = () => editor(visit, 'r1', 'A');
  current().edit({ content: 'B' });
  const first = await visit.press(current().send, 'material.revision-save', saveB);
  await leaveAfterDeadline(visit, first.done);
  current().edit({ content: 'C' });
  const second = await visit.press(current().send, 'material.revision-save', {
    ...saveB,
    content: 'C',
  });
  expect(correction(visit).send).toBeUndefined();
  if (late) {
    await vi.advanceTimersByTimeAsync(30_000);
    await second.done;
    expect(correction(visit).send).toBeUndefined();
    expect(visit.changes.leave(current().state!)).toBe(true);
    expect(correction(visit).send).toBeDefined();
  }
  let waiting = !late;
  let savedAt = -1;
  let readAt = -1;
  let started = -1;
  let finish!: () => Promise<void>;
  for (const [time, step] of order.entries()) {
    if (step === 'start') {
      started = time;
      // A different writer publishes r3 before the second read if a save succeeded.
      const revision = savedAt < 0 ? 'r1' : readAt < 0 ? 'r2' : 'r3';
      const complete = delayedHead(visit, revision);
      finish = async () => {
        if (await complete()) readAt = started;
      };
    } else if (step === 'finish') {
      await finish();
    } else {
      const call = step === 'first' ? first : second;
      if (step === 'second') waiting = false;
      if (step === winner) {
        savedAt = time;
        call.answer.resolve(savedB);
      } else call.answer.reject(refusal);
      await call.done;
    }
    await vi.advanceTimersByTimeAsync(0);
    const held = waiting || savedAt > readAt;
    expect(!!correction(visit).send, order.slice(0, time + 1).join(' → ')).toBe(!held);
  }
  expect(visit.calls).toHaveLength(2);
}

it.each(['first', 'second', 'neither'] as const)(
  'checks both answer orders across two reads, with and without leaving the second save (saved: %s)',
  async (winner) => {
    const refusal = await coreFailure(403, 'forbidden', 'Access denied.');
    const reads: Step[] = ['start', 'finish', 'start', 'finish'];
    const failures: string[] = [];
    for (const late of [false, true]) {
      for (const replies of [
        ['first', 'second'],
        ['second', 'first'],
      ] as const) {
        for (const order of interleave<Step>([...replies], reads)) {
          try {
            await twoSaves(order, winner, late, refusal);
          } catch (error) {
            failures.push((late ? 'leave → ' : '') + order.join(' → ') + ' — ' + String(error));
          } finally {
            advanceAccountGeneration();
          }
        }
      }
    }
    if (failures.length) throw new Error(failures.join('\n'));
  }
);

function orders(subject: Subject) {
  const unique = new Map<string, Action[]>();
  const start: Action[] = subject === 'continue' ? [] : ['type'];
  const programs: Action[][] = [
    [...start, 'press', 'refused'],
    [...start, 'press', 'confirmed', 'read'],
    [...start, 'press', 'lost', 'leave'],
    [...start, 'press', 'deadline', 'leave', 'late', 'read'],
    [...start, 'press', 'deadline', 'leave', ...start, 'press', 'late', 'read'],
  ];
  const interruptions: Action[][] = [
    ['return', 'read'],
    ['new head', 'keep'],
    ['new head', 'take'],
    ['other press', 'earlier press'],
    ...(subject === 'continue'
      ? []
      : ([
          ['type', 'earlier edit'],
          ['old text', 'reset'],
          ['type', 'earlier press'],
        ] as Action[][])),
  ];
  if (subject === 'card' || subject === 'unchanged card') interruptions.push(['type', 'return']);
  // Close the panel at every cut after the press, separately from the other interruptions.
  for (const program of programs) {
    for (let i = program.indexOf('press') + 1; i <= program.length; i++) {
      const order: Action[] = [...program.slice(0, i), 'gone', ...program.slice(i)];
      unique.set(order.join(' → '), order);
    }
  }
  for (const program of programs)
    for (const events of interruptions)
      for (const order of interleave(program, events)) {
        unique.set(order.join(' → '), order);
      }
  return unique;
}

// The server and the person supply these facts. Never use a binding to predict
// the next value. An action unavailable to the person has no effect.
async function play(subject: Subject, order: Action[], refusal: Error) {
  const visit = browser();
  const text = subject === 'save';
  let latestBoard: GoalView | undefined;
  const reason = subject === 'pause';
  const editingCard = subject === 'card' || subject === 'unchanged card';
  const valueForm = text || editingCard;
  let gone = false;
  let shown = 1;
  let goalRevision = 1;
  function serverAnswer(content: string) {
    if (subject === 'save') {
      const revision = shown + 1;
      return { revision, reply: { ...savedB, revisionId: 'r' + revision } };
    }
    const reply = goalAnswer(
      goalRevision,
      editingCard ? 'edit' : subject,
      content,
      saved,
      editingCard ? shown : 1
    );
    latestBoard = reply;
    goalRevision = reply.goal!.changeRevision;
    return { revision: editingCard ? reply.cards[0]!.revision : reply.goal!.changeRevision, reply };
  }
  let saved = editingCard ? '' : 'A';
  let typed: string | undefined;
  let started = 1;
  let pending: Awaited<ReturnType<typeof visit.press>> | undefined;
  let outcome: 'sending' | 'lost' | 'confirmed' | undefined;
  let sent = '';
  let changesAtPress = 0;
  let changesToDraft = 0;
  let afterLeaving = false;
  let delayed: { write: NonNullable<typeof pending>; content: string; edits: number } | undefined;
  let receipt: { content: string; revision: number; edits: number; late: boolean } | undefined;
  let edits = 0;
  let writes = 0;
  const bind = () => {
    if (text) return editor(visit, 'r' + shown, saved);
    if (editingCard) return cardPage(visit, shown, saved).edit;
    const forms = board(visit, shown, shown === 1 ? 2 : 5);
    return reason ? forms.pause : forms.resume;
  };
  const peer = () => {
    const revision = shown;
    if (text) return correction(visit);
    if (editingCard)
      return gone ? cancelGoal(visit, goalRevision) : cardPage(visit, revision, saved).cancel;
    return options(visit, revision, revision === 1 ? 2 : 5);
  };
  const remote = () =>
    text ? editor(visit, 'other', 'Z', { ...material, materialId: 'other' }) : sibling(visit);
  const currentRead = async () => {
    if (text) await readHead(visit, 'r' + shown, saved);
    else if (latestBoard) await readBoard(visit, latestBoard);
  };
  const before = bind();
  const beforePeer = peer();
  const choice = () => valueForm && typed !== undefined && started !== shown && !outcome;
  const editable = () => !outcome || (text && outcome !== 'lost');
  for (const action of order) {
    if (action === 'gone') gone = true;
    const form = gone ? before : bind();
    let newHead = false;
    switch (action) {
      case 'type':
      case 'earlier edit':
      case 'old text': {
        if (gone) break;
        const value =
          action === 'old text'
            ? valueForm
              ? saved
              : ''
            : subject === 'unchanged card' && !writes
              ? ' '
              : 'Draft ' + ++edits;
        const writer = action === 'earlier edit' ? before : form;
        if (text) writer.edit({ content: value });
        else if (editingCard) writer.edit({ line: value });
        else writer.edit({ reason: value });
        if (editable()) {
          if (valueForm && value === saved && !outcome && !choice()) {
            typed = undefined;
            afterLeaving = false;
            break;
          }
          if (typed === undefined) started = shown;
          typed = value;
          changesToDraft++;
          if ((delayed && !outcome) || receipt?.late) afterLeaving = true;
        }
        break;
      }
      case 'reset':
        if (!outcome) {
          form.discard();
          afterLeaving = false;
          typed = undefined;
          changesToDraft++;
        }
        break;
      case 'press': {
        if (gone || choice() || (subject !== 'continue' && (!typed || (text && typed === saved))))
          break;
        sent = typed ?? '';
        changesAtPress = changesToDraft;
        const expected = text
          ? { ...saveB, expectedRevisionId: 'r' + shown, content: sent }
          : editingCard
            ? { ...card, line: sent.trim() || null, expectedRevision: shown }
            : {
                ...goal,
                expectedRevision: shown,
                ...(reason
                  ? { reason: sent }
                  : { continueCardId: 'map', settings: settings(shown === 1 ? 2 : 5) }),
              };
        pending = await visit.press(
          form.send,
          text
            ? 'material.revision-save'
            : editingCard
              ? 'goal.card.edit'
              : reason
                ? 'goal.pause'
                : 'goal.settings.update',
          expected
        );
        writes++;
        outcome = 'sending';
        break;
      }
      case 'earlier press':
        if (outcome || typed !== undefined) await visit.stalePress(before.send);
        break;
      case 'other press':
        if (outcome) await visit.stalePress(beforePeer.send);
        break;
      case 'deadline':
        if (pending) {
          await vi.advanceTimersByTimeAsync(30_000);
          await pending.done;
          delayed = { write: pending, content: sent, edits: changesAtPress };
          pending = undefined;
          outcome = 'lost';
        }
        break;
      case 'late':
        if (delayed) {
          const { write, content, edits } = delayed;
          const { reply, revision } = serverAnswer(content);
          write.answer.resolve(structuredClone(reply));
          await vi.advanceTimersByTimeAsync(0);
          receipt = { content, revision, edits, late: true };
          delayed = undefined;
          if (reason && edits === changesToDraft && !pending) typed = undefined;
          if (!pending) {
            outcome = 'confirmed';
          }
        }
        break;
      case 'lost':
      case 'refused':
      case 'confirmed': {
        if (!pending) break;
        if (action === 'confirmed') {
          const { reply, revision } = serverAnswer(sent);
          receipt = { content: sent, revision, edits: changesAtPress, late: false };
          pending.answer.resolve(structuredClone(reply));
          if (reason) typed = undefined;
        } else pending.answer.reject(action === 'lost' ? new TypeError('No reply') : refusal);
        await pending.done;
        await vi.advanceTimersByTimeAsync(0);
        outcome = action === 'refused' ? undefined : action;
        pending = undefined;

        break;
      }
      case 'leave':
        if (outcome === 'lost') {
          expect(visit.changes.leave((gone ? peer().by : form.state)!)).toBe(true);
          outcome = undefined;
        }
        break;
      case 'read':
        if (receipt) {
          shown = receipt.revision;
          saved = editingCard ? receipt.content.trim() : receipt.content;
          if (!pending) {
            if (changesToDraft === receipt.edits) typed = undefined;
            if (!receipt.late || !afterLeaving) started = shown;
            outcome = undefined;
          }
          receipt = undefined;
        }
        break;
      case 'new head':
        // A different server edit cannot share the just accepted revision.
        if (!delayed && (!outcome || outcome === 'lost')) {
          newHead = true;
          shown++;
          if (!text) {
            latestBoard = goalAnswer(
              goalRevision,
              editingCard ? 'edit' : 'continue',
              'Other',
              saved,
              shown - 1
            );
            goalRevision++;
          }
          saved = 'Other';
        }
        break;
      case 'take':
      case 'keep':
        if (choice()) {
          if (action === 'take') {
            form.discard();
            typed = undefined;
          } else form.continueFromCurrent();
          started = shown;
        }
        break;
      case 'return':
        // The other page belongs to the same visit. Drop this render's binding.
        expect(remote().editable).toBe(true);
        break;
    }

    if (action === 'read' || newHead) await currentRead();
    expect(visit.calls).toHaveLength(writes);
    expect(remote().send).toBeDefined();
    if (gone) {
      const remaining = peer();
      const held = outcome !== undefined;
      expect(!!remaining.send, 'remaining form can send').toBe(!held);
      expect(remaining.editable).toBe(!held);
      if (pending && receipt?.late) {
        const first = visit.calls[0]!.id;
        expect(visit.changes.read()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ requestId: first, phase: 'confirmed', awaitingRead: true }),
            expect.objectContaining({ requestId: pending.id, phase: 'sending' }),
          ])
        );
        expect([first, pending.id]).toContain(remaining.by?.requestId);
      } else if (outcome === 'sending' || outcome === 'lost') {
        expect(remaining.by?.requestId).toBe(visit.calls.at(-1)!.id);
      }
      continue;
    }
    const current = bind();
    expect(current.editable).toBe(editable());
    if (editingCard) {
      expect(current.values).toMatchObject({ line: typed ?? saved });
      expect(current.phase === 'check').toBe(choice());
      expect(!!peer().send).toBe(!outcome);
    }
    if (text) expect(current.values).toEqual({ content: typed ?? saved });
    if (reason) expect(current.values).toEqual({ reason: typed ?? '' });
    if (outcome) {
      expect(current.send).toBeUndefined();
      expect(peer().send, 'a second form can send during ' + outcome).toBeUndefined();
      expect(peer().editable).toBe(false);
      if (outcome === 'confirmed') expect(current.state?.awaitingRead).toBe(true);
      else expect(current.state?.phase).toBe(outcome === 'lost' ? 'unknown' : 'sending');
    } else {
      expect(current.phase === 'check').toBe(choice());
      expect(!!current.send).toBe(!choice());
      if (editingCard && !choice()) expect(current.base?.revision).toBe(shown);
      if (text && !choice()) expect(current.base?.revision).toBe('r' + shown);
    }
  }
  if (gone && pending && writes === 2) {
    expect(visit.changes.read()).toContainEqual(
      expect.objectContaining({
        requestId: visit.calls[0]!.id,
        phase: 'confirmed',
        awaitingRead: false,
      })
    );
    expect(peer().by?.requestId).toBe(pending.id);
    pending.answer.reject(refusal);
    await pending.done;
    await vi.advanceTimersByTimeAsync(0);
    await currentRead();
    expect(peer().send).toBeDefined();
    expect(visit.calls).toHaveLength(2);
  }
}

it.each(
  (['save', 'pause', 'continue', 'card', 'unchanged card'] as const).map((subject) => {
    const paths = orders(subject);
    return { subject, paths, count: paths.size };
  })
)(
  'checks $count complete interleavings of $subject',
  async ({ subject, paths }) => {
    const refusal = await coreFailure(403, 'forbidden', 'Access denied.');
    const failures = new Map<string, string>();
    for (const [path, order] of paths) {
      try {
        await play(subject, order, refusal);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!failures.has(detail)) failures.set(detail, path);
      } finally {
        advanceAccountGeneration();
      }
    }
    if (failures.size)
      throw new Error(
        Array.from(failures, ([error, path]) => subject + ' → ' + path + ' — ' + error).join('\n')
      );
  },
  20_000
);

it.each([false, true])(
  'releases a late save when a newer revision of another person was read before the answer (edited: %s)',
  async (edited) => {
    const visit = browser();
    await readHead(visit, 'r1', 'A');
    const original = () => editor(visit, 'r1', 'A');
    original().edit({ content: 'B' });
    const first = await visit.press(original().send, 'material.revision-save', saveB);
    await leaveAfterDeadline(visit, first.done);
    if (edited) original().edit({ content: 'C' });
    await readHead(visit, 'r3', 'Other');
    const current = () => editor(visit, 'r3', 'Other');
    expect(current().phase).toBe('check');
    expect(current().send).toBeUndefined();
    first.answer.resolve(savedB);
    await vi.advanceTimersByTimeAsync(0);
    expect(correction(visit).send).toBeUndefined();
    await readHead(visit, 'r3', 'Other');
    expect(correction(visit).send).toBeDefined();
    const fresh = current();
    expect(fresh.editable).toBe(true);
    expect(fresh.values.content).toBe(edited ? 'C' : 'Other');
    if (edited) {
      expect(fresh.phase).toBe('check');
      expect(fresh.send).toBeUndefined();
    } else {
      expect(fresh.base?.revision).toBe('r3');
      expect(fresh.send).toBeDefined();
    }
    expect(visit.calls).toHaveLength(1);
  }
);

function cardPage(
  visit: ReturnType<typeof browser>,
  revision: number,
  line: string,
  target = card
) {
  const values = {
    line,
    description: 'Map',
    boardOrder: '0',
    labelsText: '',
    disposition: 'selected' as const,
    dispositionReason: '',
  };
  const { forms } = visit.changes;
  return {
    edit: forms.bind(goalForms.editCard, target, { revision, values }, visit.cache),
    cancel: forms.bind(
      goalForms.cancelCard,
      target,
      { revision, values: { reason: '' } },
      visit.cache
    ),
  };
}

const laterCard = {
  line: 'Routes',
  description: 'Rivers',
  boardOrder: '4',
  labelsText: 'paper, print',
  disposition: 'parked' as const,
  dispositionReason: 'Waiting for data',
};
function laterEdit(visit: ReturnType<typeof browser>) {
  return visit.changes.forms.bind(
    goalForms.editCard,
    card,
    { revision: 2, values: laterCard },
    visit.cache
  );
}
async function sendLaterEdit(visit: ReturnType<typeof browser>, description: string) {
  const ready = laterEdit(visit);
  expect(ready.values).toEqual({ ...laterCard, description });
  expect(ready.differs).toBe(false);
  const expected = {
    ...card,
    expectedRevision: 2,
    description,
    line: 'Routes',
    boardOrder: 4,
    labels: ['paper', 'print'],
    disposition: 'parked',
    dispositionReason: 'Waiting for data',
  };
  const sent = await visit.press(ready.send, 'goal.card.edit', expected);
  expect(sent.body).toEqual({ ...expected, requestId: sent.id });
}

it.each(
  (['403', 'revision conflict', 'lost answer'] as const).flatMap((outcome) =>
    (['untouched', 'description only', 'line reset'] as const).map((edits) => ({ outcome, edits }))
  )
)('keeps only written fields after a card save ($outcome, $edits)', async ({ outcome, edits }) => {
  const visit = browser();
  const original = () => cardPage(visit, 1, 'Maps').edit;
  const written = edits !== 'untouched';
  if (written) original().edit({ description: 'Contours' });
  if (edits === 'line reset') {
    original().edit({ line: 'Trails' });
    original().edit({ line: 'Maps' });
  }
  const description = written ? 'Contours' : 'Map';
  const sent = {
    line: 'Maps',
    description,
    boardOrder: '0',
    labelsText: '',
    disposition: 'selected',
    dispositionReason: '',
  };
  const first = await visit.press(original().send, 'goal.card.edit', {
    ...card,
    expectedRevision: 1,
    line: 'Maps',
    description,
    boardOrder: 0,
    labels: [],
    disposition: 'selected',
    dispositionReason: null,
  });
  expect(laterEdit(visit).values).toEqual(sent);
  if (outcome === 'lost answer') {
    first.answer.reject(new TypeError('No answer'));
    await first.done;
    const held = laterEdit(visit);
    expect(held.values).toEqual(sent);
    expect(held.send).toBeUndefined();
    expect(visit.changes.leave(held.state!)).toBe(true);
  } else {
    first.answer.reject(
      outcome === '403'
        ? await coreFailure(403, 'forbidden', 'Access denied.')
        : await coreFailure(409, 'revision_conflict', 'The card changed.')
    );
    await first.done;
  }
  const shown = laterEdit(visit);
  const nextDescription = written ? 'Contours' : 'Rivers';
  expect(shown.values).toEqual({ ...laterCard, description: nextDescription });
  expect(shown.differs).toBe(written);
  if (written) {
    expect(shown.send).toBeUndefined();
    shown.continueFromCurrent();
  }
  expect(visit.calls).toHaveLength(1);
  await sendLaterEdit(visit, nextDescription);
  expect(visit.calls).toHaveLength(2);
});

it('takes the newer card without a choice after the last edit was typed back', async () => {
  const visit = browser();
  const original = () => cardPage(visit, 1, 'Maps').edit;
  original().edit({ description: 'Contours' });
  original().edit({ description: 'Map' });
  await sendLaterEdit(visit, 'Rivers');
});

it('keeps the original description when it was typed back during a conflict', async () => {
  const visit = browser();
  cardPage(visit, 1, 'Maps').edit.edit({ description: 'Contours' });
  const newer = () => laterEdit(visit);
  expect(newer().differs).toBe(true);
  newer().edit({ description: 'Map' });
  const edited = newer();
  expect(edited.values.description).toBe('Map');
  expect(edited.differs).toBe(true);
  expect(edited.send).toBeUndefined();
  edited.continueFromCurrent();
  await sendLaterEdit(visit, 'Map');
});

it.each(
  (['edit', 'archive'] as const).flatMap((action) =>
    [true, false].map((late) => ({ action, late }))
  )
)(
  'frees the Goal when a saved card leaves the page ($action, late: $late)',
  async ({ action, late }) => {
    const visit = browser();
    const editing = action === 'edit';
    if (editing) cardPage(visit, 1, '').edit.edit({ line: 'Maps' });
    const form = editing
      ? cardPage(visit, 1, '').edit
      : visit.changes.forms.bind(goalForms.archive, card, { revision: 1, values: {} }, visit.cache);
    const first = await visit.press(
      form.send,
      editing ? 'goal.card.edit' : 'goal.change.propose',
      editing
        ? { ...card, line: 'Maps', expectedRevision: 1 }
        : {
            ...goal,
            applyDirectly: true,
            operations: [{ op: 'card.archive', cardId: 'map', expectedRevision: 1 }],
          }
    );
    if (late) {
      await vi.advanceTimersByTimeAsync(30_000);
      await first.done;
      const remaining = cancelGoal(visit, 1);
      expect(remaining.by?.requestId).toBe(first.id);
      expect(visit.changes.leave(remaining.by!)).toBe(true);
    }
    const answer = goalAnswer(1, action, 'Maps');
    const revision = answer.goal!.changeRevision;
    first.answer.resolve(answer);
    await first.done;
    await vi.advanceTimersByTimeAsync(0);
    const cancel = () => cancelGoal(visit, revision);
    expect(cancel().send).toBeUndefined();
    await readBoard(visit, answer);
    expect(cancel().send).toBeDefined();
    cancel().edit({ reason: 'Finished' });
    await visit.press(cancel().send, 'goal.cancel', {
      ...goal,
      reason: 'Finished',
      expectedRevision: revision,
    });
    expect(visit.calls).toHaveLength(2);
  }
);

it.each([false, true])(
  'keeps the choice on another card when a saved card disappears (late: %s)',
  async (late) => {
    const visit = browser();
    const other = { ...card, cardId: 'second' };
    const choice = () => cardPage(visit, 2, 'Other', other).edit;
    cardPage(visit, 1, '', other).edit.edit({ line: 'Mine' });
    function checkDraft() {
      const form = choice();
      expect(form.phase).toBe('check');
      expect(form.base?.revision).toBe(1);
      expect(form.values.line).toBe('Mine');
      expect(form.send).toBeUndefined();
    }
    checkDraft();
    cardPage(visit, 1, '').edit.edit({ line: 'Maps' });
    const first = await visit.press(cardPage(visit, 1, '').edit.send, 'goal.card.edit', {
      ...card,
      line: 'Maps',
      expectedRevision: 1,
    });
    if (late) {
      await vi.advanceTimersByTimeAsync(30_000);
      await first.done;
      expect(visit.changes.leave(cancelGoal(visit, 2).by!)).toBe(true);
    }
    const answer = goalAnswer(2, 'edit', 'Maps');
    answer.cards = [
      answer.cards[0]!,
      { ...answer.cards[0]!, cardId: 'second', revision: 2, line: 'Other', boardOrder: 1 },
    ];
    answer.board!.cardStates.second = { ...answer.board!.cardStates.map! };
    first.answer.resolve(answer);
    await first.done;
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelGoal(visit, 3).send).toBeUndefined();
    await readBoard(visit, answer);
    expect(cancelGoal(visit, 3).send).toBeDefined();
    checkDraft();
    expect(visit.calls).toHaveLength(1);
  }
);

it.each(['answer', 'read'])('does not send from an older view after a newer %s', async (source) => {
  const visit = browser();
  const page = (revision: number) => ({
    ...cardPage(visit, revision, revision === 1 ? '' : 'Maps'),
    pause: visit.changes.forms.bind(
      goalForms.pause,
      goal,
      { revision, values: { reason: '' } },
      visit.cache
    ),
  });
  const older = page(1);
  if (source === 'answer') {
    older.edit.edit({ line: 'Maps' });
    const first = await visit.press(page(1).edit.send, 'goal.card.edit', {
      ...card,
      line: 'Maps',
      expectedRevision: 1,
    });
    first.answer.resolve(goalAnswer(1, 'edit', 'Maps'));
    await first.done;
    await vi.advanceTimersByTimeAsync(0);
    const waiting = page(1);
    for (const form of [waiting.edit, waiting.cancel]) {
      expect(form.base?.revision).toBe(1);
      expect(form.send).toBeUndefined();
      expect(form.editable).toBe(false);
    }
    expect(waiting.edit.base?.values.line).toBe('');
  }
  await readBoard(visit, goalAnswer(1, 'edit', 'Maps'));
  const fresh = page(2);
  if (source === 'read') {
    for (const form of Object.values(older)) await visit.stalePress(form.send);
    expect(visit.calls).toHaveLength(0);
  }
  for (const form of Object.values(fresh)) {
    expect(form.send).toBeDefined();
    expect(form.base?.revision).toBe(2);
  }
  expect(fresh.edit.values.line).toBe('Maps');
  expect(fresh.cancel.values.reason).toBe('');
  expect(fresh.pause.values.reason).toBe('');
  expect(visit.calls).toHaveLength(source === 'answer' ? 1 : 0);
});

async function keepParkReason(outcome: 'revision_conflict' | 'lost', select = false) {
  const visit = browser();
  const read = (revision: 1 | 2) =>
    visit.changes.forms.bind(
      goalForms.editCard,
      card,
      {
        revision,
        values: {
          ...laterCard,
          line: revision === 1 ? 'Maps' : 'Routes',
          disposition: revision === 1 ? 'parked' : 'selected',
          dispositionReason: revision === 1 ? 'Waiting for data' : '',
        },
      },
      visit.cache
    );
  const reason = 'Waiting for survey';
  read(1).edit({ dispositionReason: reason });
  const common = { ...card, description: 'Rivers', boardOrder: 4, labels: ['paper', 'print'] };
  const first = await visit.press(read(1).send, 'goal.card.edit', {
    ...common,
    expectedRevision: 1,
    line: 'Maps',
    disposition: 'parked',
    dispositionReason: reason,
  });
  read(2);
  first.answer.reject(
    outcome === 'lost'
      ? new TypeError('No answer')
      : await coreFailure(409, 'revision_conflict', 'The card changed.')
  );
  await first.done;
  if (outcome === 'lost') expect(visit.changes.leave(read(2).state!)).toBe(true);
  const choice = read(2);
  expect(choice.differs).toBe(true);
  expect(choice.send).toBeUndefined();
  expect.soft(choice.values).toEqual({ ...laterCard, dispositionReason: reason });
  choice.continueFromCurrent();
  if (select) read(2).edit({ disposition: 'selected' });
  const ready = read(2);
  const expected = {
    ...common,
    expectedRevision: 2,
    line: 'Routes',
    disposition: select ? 'selected' : 'parked',
    dispositionReason: select ? null : reason,
  };
  const next = await visit.press(ready.send, 'goal.card.edit', expected);
  expect(next.body).toEqual({ ...expected, requestId: next.id });
  expect(next.id).not.toBe(first.id);
  expect(visit.calls).toHaveLength(2);
}

it.each(['revision_conflict', 'lost'] as const)(
  'keeps a written Park reason together with Parked when the newer card is selected (%s)',
  async (outcome) => {
    await keepParkReason(outcome);
  }
);

it('drops the Park reason only when Selected was chosen', async () => {
  await keepParkReason('lost', true);
});
