import type { CoreClient } from '@openkit/core-client';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { advanceAccountGeneration } from '../screens/account/generation';
import { deferred } from '../test/deferred';
import { coreFailure } from '../test/operation-failure';
import { sentChanges } from './sent-change';

afterEach(() => {
  advanceAccountGeneration();
  vi.useRealTimers();
});

it.each(['unchanged', 'edited', 'retyped', 'refused', 'pending'])(
  'handles a late import receipt after leaving the %s draft as a whole',
  async (version) => {
    vi.useFakeTimers();
    const answer = deferred<unknown>();
    const upload = vi.fn().mockReturnValueOnce(answer.promise);
    const changes = sentChanges({
      operations: {},
      artifactFiles: { import: upload },
    } as unknown as CoreClient);
    const cache = new QueryClient();
    const refresh = vi.fn(async () => {});
    const opened = vi.fn();
    const blank = { title: '', file: null as File | null };
    const definition = {
      id: 'test.import',
      creates: true,
      operation: 'artifact.import',
      words: 'the Artifact was imported',
      labels: { title: 'Title', file: 'File' },
      identity: (workspace: string) => [workspace],
      things: (workspace: string) => [['import', workspace]],
      input: (workspaceId: string, { title, file }: typeof blank) => ({
        workspaceId,
        title,
        mediaType: 'text/plain' as const,
        body: file!,
        byteLength: 3,
        contentDigest: 'a'.repeat(64),
      }),
      refresh,
    } as const;
    const file = new File(['abc'], 'test.txt');
    const form = () =>
      changes.forms.bind(definition, 'ws', { revision: null, values: blank }, cache);
    changes.onResult(form().key, 'artifact.import', opened);
    form().edit({ file, title: 'A' });
    const sending = form().send!();
    await vi.advanceTimersByTimeAsync(60_000);
    const state = await sending;
    expect(state?.phase).toBe('unknown');
    expect(changes.leave(state!)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    if (version === 'edited') form().edit({ title: 'B' });
    if (version === 'retyped') {
      form().discard();
      form().edit({ file, title: 'A' });
    }
    if (version === 'refused') {
      upload.mockRejectedValueOnce(await coreFailure(400, 'invalid_request', 'Invalid request.'));
      await form().send!();
      expect(form().state?.phase).toBe('refused');
    }
    if (version === 'pending') {
      upload.mockReturnValueOnce(new Promise(() => {}));
      void form().send!();
    }
    refresh.mockClear();
    answer.resolve({ artifactId: 'item', artifactVersion: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
    expect(form().values.file).toBe(version === 'unchanged' ? null : file);
    expect(form().values.title).toBe(
      version === 'unchanged' ? '' : version === 'edited' ? 'B' : 'A'
    );
    if (version === 'pending') expect(form().state?.phase).toBe('sending');
    if (version === 'refused') expect(form().state?.phase).toBe('refused');
  }
);

import { rangeCorrection } from '../screens/artifacts/judgement-data';
import { goalForms, settingsValues } from '../screens/goal/data';
import { materialKeys, materialSave } from '../screens/material/data';
import { defineForm, overlap, readProjection } from './change-form';

it('accepts a definition by default only when its refresh returns the read', () => {
  const define = defineForm<string, Record<string, never>, null>();
  const operation: 'channel.confirm' = 'channel.confirm';
  const fields = {
    id: 'confirm',
    operation,
    words: 'the channel was confirmed',
    labels: {},
    identity: (id: string) => [id],
    things: (id: string) => [[id]],
    input: (id: string) => ({ id }),
  };
  function read(cache: QueryClient) {
    return readProjection(cache, ['channels']);
  }
  async function startOnly(cache: QueryClient) {
    void readProjection(cache, ['channels']);
  }
  // @ts-expect-error A confirmation needs the result of the read.
  define({ ...fields, refresh: async () => {} });
  const missing = { refresh: startOnly };
  // @ts-expect-error Starting the read without returning it loses a failure.
  define({ ...fields, ...missing });
  const answerIsRead = (channel: { state: string }) => channel.state === 'open';
  // @ts-expect-error When the answer is incomplete, the form still needs a read.
  define({ ...fields, answerIsRead, refresh: async () => {} });

  define({ ...fields, refresh: read });
  define({ ...fields, creates: true, refresh: async () => {} });
  define({ ...fields, answerIsRead: true, refresh: async () => {} });
});

const card = { workspaceId: 'ws', threadId: 'thread', goalId: 'goal', cardId: 'first' };
const next = { ...card, cardId: 'other' };
const material = {
  workspaceId: 'ws',
  threadId: 'thread',
  materialId: 'm',
  revisionId: 'r',
  decision: 'apply' as const,
};
const settings = goalForms.settings.things(card);
const edit = goalForms.editCard.things(card);
const cancel = goalForms.cancelGoal.things(card);
const resumeCard = goalForms.continueCard.things(card);
const save = materialSave.things(material);

it.each([
  ['pause and settings', goalForms.pause.things(card), settings, true],
  ['resume and settings', goalForms.resume.things(card), settings, true],
  ['pause and card', goalForms.pause.things(card), edit, false],
  ['continue and settings', resumeCard, settings, true],
  ['continue and that card', resumeCard, edit, true],
  ['continue and another card', resumeCard, goalForms.editCard.things(next), false],
  ['cancel Goal and card', cancel, edit, true],
  ['cancel Goal and settings', goalForms.blockerGoal.things(card), settings, true],
  ['both Goal cancellations', cancel, goalForms.blockerGoal.things(card), true],
  [
    'both card cancellations',
    goalForms.cancelCard.things(card),
    goalForms.blockerCard.things(card),
    true,
  ],
  ['different cards', edit, goalForms.editCard.things(next), false],
  [
    'different Workspaces',
    edit,
    goalForms.editCard.things({ ...card, workspaceId: 'other' }),
    false,
  ],
  ['save and apply', save, rangeCorrection.things(material), true],
  ['save and reject', save, rangeCorrection.things({ ...material, decision: 'reject' }), true],
  [
    'different Materials',
    save,
    rangeCorrection.things({ ...material, materialId: 'second' }),
    false,
  ],
] as const)('checks both directions for %s', (_, left, right, expected) => {
  expect(overlap(left, right)).toBe(expected);
  expect(overlap(right, left)).toBe(expected);
});

it('keeps a form editable while its typed name is held by another change', async () => {
  const create = vi.fn().mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce({});
  const changes = sentChanges({
    operations: { 'provider-subscription.account-create': create },
  } as unknown as CoreClient);
  const cache = new QueryClient();
  const expectedReadSet = {
    expectedRevision: null,
    targetGeneration: `sha256:${'1'.repeat(64)}`,
    dependencies: [],
  };
  const definition = {
    id: 'test.create-slot',
    creates: true,
    operation: 'provider-subscription.account-create',
    words: 'the account slot was created',
    labels: { name: 'Account slot' },
    identity: (place: string) => [place],
    editableTarget: true,
    things: (_place: string, values: { name: string }) => [['slot', values.name]],
    input: (_place: string, values: { name: string }) => ({
      subscriptionProviderId: 'openai-codex' as const,
      accountSlotId: values.name,
      expectedReadSet,
    }),
    refresh: async () => {},
  } as const;
  const initial = { revision: null, values: { name: '' } };
  const form = (place: string) => changes.forms.bind(definition, place, initial, cache);
  form('first').edit({ name: 'a' });
  const held = await form('first').send!();
  expect(held?.phase).toBe('unknown');
  expect(form('first').editable).toBe(false);

  const fixed = {
    ...definition,
    id: 'test.fixed-slot',
    editableTarget: false,
    things: (name: string) => [['slot', name]],
  };
  const other = changes.forms.bind(fixed, 'a', { revision: null, values: { name: 'a' } }, cache);
  expect(other.by).toBe(held);
  expect(other.send).toBeUndefined();
  expect(other.editable).toBe(false);

  form('second').edit({ name: 'a' });
  const blocked = form('second');
  expect(blocked.by).toBe(held);
  expect(blocked.send).toBeUndefined();
  expect(blocked.editable).toBe(true);
  expect(blocked.locked).toBe(false);
  blocked.edit({ name: 'a-2' });
  const free = form('second');
  expect(free.by).toBeUndefined();
  expect(free.send).toBeDefined();
  await free.send!();
  expect(create.mock.calls.map(([input]) => input.accountSlotId)).toEqual(['a', 'a-2']);
});

it('keeps Continue separate from a settings edit and checks an earlier send at the press', async () => {
  const update = vi.fn().mockRejectedValue(new TypeError());
  const changes = sentChanges({
    operations: { 'goal.settings.update': update },
  } as unknown as CoreClient);
  const cache = new QueryClient();
  const values = {
    boardChangesMode: 'structural-only' as const,
    maxConcurrent: '2',
    maxReturns: '3',
    reviewCadence: '',
  };
  const form = () => changes.forms.bind(goalForms.settings, card, { revision: 4, values }, cache);
  form().edit({ maxConcurrent: '3' });
  const earlier = form().send!;
  const continued = changes.forms.bind(
    goalForms.continueCard,
    card,
    { revision: 4, values: { settings: settingsValues(values) } },
    cache
  );
  expect(continued.key).not.toBe(form().key);
  const held = await continued.send!();
  expect(held?.phase).toBe('unknown');
  expect(form().by).toBe(held);
  expect(form().send).toBeUndefined();
  expect(await earlier()).toBeUndefined();
  expect(update).toHaveBeenCalledOnce();
  expect(update.mock.calls[0][0]).toMatchObject({
    continueCardId: 'first',
    settings: { maxConcurrentTasks: 2 },
  });
  expect(
    changes.forms.bind(goalForms.cancelCard, next, { revision: 4, values: { reason: '' } }, cache)
      .send
  ).toBeDefined();
  changes.leave(held!);
  expect(form().values.maxConcurrent).toBe('3');
  expect(form().send).toBeDefined();
});

it.each(['refused', 'left'])(
  'preserves the text and base of a %s pause until the edited draft succeeds',
  async (outcome) => {
    const pause = vi
      .fn()
      .mockRejectedValueOnce(
        outcome === 'left'
          ? new TypeError()
          : await coreFailure(400, 'invalid_request', 'Invalid request.')
      )
      .mockResolvedValueOnce({});
    const changes = sentChanges({ operations: { 'goal.pause': pause } } as unknown as CoreClient);
    const cache = new QueryClient();
    const form = () =>
      changes.forms.bind(goalForms.pause, card, { revision: 4, values: { reason: '' } }, cache);
    form().edit({ reason: 'A' });
    const state = await form().send!();
    if (outcome === 'left') expect(changes.leave(state!)).toBe(true);
    else expect(state?.phase).toBe('refused');
    expect(form().values.reason).toBe('A');
    expect(form().base?.revision).toBe(4);
    form().edit({ reason: 'B' });
    expect((await form().send!())?.phase).toBe('confirmed');
    expect(form().values.reason).toBe('');
    expect(pause.mock.calls[1][0]).toMatchObject({ reason: 'B', expectedRevision: 4 });
    const ids = pause.mock.calls.map(([body, options]) => body.requestId ?? options.requestId);
    expect(ids).toEqual([expect.any(String), expect.any(String)]);
    expect(ids[1]).not.toEqual(ids[0]);
  }
);

it.each(['r2', 'r3'])(
  'requires a read before a first save and checks the draft against revision %s',
  async (head) => {
    const write = vi.fn().mockResolvedValue({ materialId: 'm', revisionId: 'r2' });
    const { forms } = sentChanges({
      operations: { 'material.revision-save': write },
    } as unknown as CoreClient);
    const cache = new QueryClient();
    const form = (revision: string | null | undefined, content = '') =>
      forms.bind(
        materialSave,
        material,
        revision === undefined ? undefined : { revision, values: { content } },
        cache
      );
    const readHead = (revision: string | null) => {
      const at = '2026-10-01T00:00:00.000Z';
      cache.setQueryData(materialKeys.material('ws', 'm'), {
        material: {
          workspaceId: 'ws',
          materialId: 'm',
          title: 'Notes',
          kind: 'markdown',
          currentRevisionId: revision,
          sensitivity: 'internal',
          createdAt: at,
          updatedAt: at,
        },
      });
    };
    const correction = () =>
      forms.bind(
        rangeCorrection,
        { ...material, revisionId: head },
        { revision: head, values: { range: null, note: '', replacementText: '' } },
        cache
      );
    expect(form(undefined).send).toBeUndefined();
    readHead(null);
    form(null).edit({ content: 'sent' });
    expect((await form(null).send!())?.phase).toBe('confirmed');
    expect(write.mock.calls[0][0].expectedRevisionId).toBeNull();
    expect(form(null).send).toBeUndefined();
    expect(form(null).values.content).toBe('sent');
    form(null).edit({ content: 'later' });
    expect(form(null).send).toBeUndefined();
    expect(correction().send).toBeUndefined();
    const content = head === 'r2' ? 'sent' : 'elsewhere';
    form(head, content);
    expect(correction().send).toBeUndefined();
    readHead(head);
    expect(correction().send).toBeDefined();
    cache.setQueryData(materialKeys.revision('ws', 'm', head), {
      revision: {
        workspaceId: 'ws',
        materialId: 'm',
        revisionId: head,
        parentRevisionId: head === 'r2' ? null : 'r2',
        mediaType: 'text/markdown',
        contentDigest: 'sha256:' + 'a'.repeat(64),
        authorId: 'usr_00000000-0000-7000-8000-000000000001',
        createdAt: '2026-10-01T00:00:00.000Z',
        content,
        judgements: [],
      },
    });
    if (head === 'r3') {
      const newer = form('r3', 'elsewhere');
      expect(newer.values.content).toBe('later');
      expect(newer.phase).toBe('check');
      expect(newer.send).toBeUndefined();
      return;
    }
    expect(form('r2', 'sent').values.content).toBe('later');
    expect(form('r2', 'sent').send).toBeDefined();
    expect(form('r2', 'sent').base?.revision).toBe('r2');
  }
);
