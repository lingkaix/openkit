import { allocateEntityId, ListThreadsResponseSchema } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { THREAD_OPERATION_DEFINITIONS, WorkerEnvironmentStorageChoiceSchema } from './index.js';

const workspaceId = allocateEntityId('ws');
const threadId = allocateEntityId('th');
const itemId = allocateEntityId('it');

describe('thread operation schemas', () => {
  it('enforces safe integer cursor without leading zeros or trailing newlines on thread.items input', () => {
    const schema = THREAD_OPERATION_DEFINITIONS['thread.items'].inputSchema;

    expect(
      schema.parse({
        workspaceId,
        threadId,
        since: 0,
        limit: 25,
        cursor: '0',
      })
    ).toMatchObject({ cursor: '0', limit: 25, since: 0 });

    expect(
      schema.parse({
        workspaceId,
        threadId,
        cursor: String(Number.MAX_SAFE_INTEGER),
      }).cursor
    ).toBe('9007199254740991');

    for (const invalidCursor of ['01', '-1', '10\n', '10 ', '9007199254740992', 'abc', '']) {
      expect(schema.safeParse({ workspaceId, threadId, cursor: invalidCursor }).success).toBe(
        false
      );
    }

    for (const invalid of [
      { workspaceId, threadId, since: -1 },
      { workspaceId, threadId, limit: 0 },
      { workspaceId, threadId, limit: 1.5 },
      { workspaceId, threadId, extra: true },
    ]) {
      expect(schema.safeParse(invalid).success).toBe(false);
    }
  });

  it('caps thread.mark-read itemIds at 200 items and validates bounded acknowledgements', () => {
    const inputSchema = THREAD_OPERATION_DEFINITIONS['thread.mark-read'].inputSchema;
    const outputSchema = THREAD_OPERATION_DEFINITIONS['thread.mark-read'].outputSchema;

    expect(inputSchema.parse({ workspaceId, threadId })).toEqual({ workspaceId, threadId });
    expect(
      inputSchema.parse({
        workspaceId,
        threadId,
        itemIds: Array.from({ length: 200 }, () => itemId),
      }).itemIds
    ).toHaveLength(200);

    expect(
      inputSchema.safeParse({
        workspaceId,
        threadId,
        itemIds: Array.from({ length: 201 }, () => itemId),
      }).success
    ).toBe(false);

    const acknowledgement = { scope: 'window', acknowledgedItemIds: [itemId] };
    expect(outputSchema.parse(acknowledgement)).toEqual(acknowledgement);
    expect(outputSchema.parse({ scope: 'thread', acknowledgedCount: 10_000 })).toEqual({
      scope: 'thread',
      acknowledgedCount: 10_000,
    });
    for (const invalid of [
      { scope: 'window', acknowledgedItemIds: ['not-an-item-id'] },
      { scope: 'window', acknowledgedItemIds: Array(201).fill(itemId) },
      { scope: 'thread', acknowledgedCount: -1 },
      { scope: 'thread', acknowledgedCount: 1.5 },
      { readItemIds: [itemId], unreadItemIds: [] },
    ])
      expect(outputSchema.safeParse(invalid).success).toBe(false);
  });

  it('requires a nonempty bounded selector and returns only window state', () => {
    const { inputSchema, outputSchema } = THREAD_OPERATION_DEFINITIONS['thread.read-state'];
    expect(inputSchema.safeParse({ workspaceId, threadId }).success).toBe(false);
    expect(inputSchema.safeParse({ workspaceId, threadId, itemIds: [] }).success).toBe(false);
    expect(
      inputSchema.parse({ workspaceId, threadId, itemIds: Array(200).fill(itemId) }).itemIds
    ).toHaveLength(200);
    expect(
      inputSchema.safeParse({ workspaceId, threadId, itemIds: Array(201).fill(itemId) }).success
    ).toBe(false);
    expect(inputSchema.safeParse({ workspaceId, threadId, itemIds: [null] }).success).toBe(false);
    const window = { scope: 'window', readItemIds: [itemId], unreadItemIds: [] };
    expect(outputSchema.parse(window)).toEqual(window);
    expect(
      outputSchema.safeParse({ ...window, readItemIds: Array(201).fill(itemId) }).success
    ).toBe(false);
    expect(
      outputSchema.safeParse({
        scope: 'thread',
        readItemIds: [itemId],
        unreadItemIds: [],
      }).success
    ).toBe(false);
    expect(outputSchema.safeParse({ ...window, unreadItemIds: ['not-an-item-id'] }).success).toBe(
      false
    );
  });
});

// Contract Evolution: retained reservations do not change settled product output meaning.
it('keeps reserved segmentation outside the current product Thread projection', () => {
  const thread = {
    id: threadId,
    owner: { kind: 'workspace', workspaceId },
    name: 'History',
    preview: 'History',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: '2026-11-16T00:00:00.000Z',
    updatedAt: '2026-11-16T00:00:00.000Z',
  };
  const output = THREAD_OPERATION_DEFINITIONS['thread.create'].outputSchema;
  expect(output.parse(thread)).toEqual(thread);
  expect(
    output.parse({
      ...thread,
      segment: 0,
      segmentation: {
        maxObservationLines: 10_000,
        maxBytes: 100_000_000,
        boundaryDelayed: true,
      },
    })
  ).toEqual(thread);
  expect(output.safeParse({ ...thread, parentThreadId: threadId }).success).toBe(false);
  expect(output.safeParse({ ...thread, visibility: 'private' }).success).toBe(false);
});

it('strips retained segmentation from thread.list while preserving its cursor contract', () => {
  const thread = {
    id: threadId,
    owner: { kind: 'workspace', workspaceId },
    name: 'History',
    preview: 'History',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: '2026-11-16T00:00:00.000Z',
    updatedAt: '2026-11-16T00:00:00.000Z',
  };
  const retainedThread = {
    ...thread,
    segment: 1,
    segmentation: {
      maxObservationLines: 10_000,
      maxBytes: 100_000_000,
      boundaryDelayed: true,
    },
  };
  const output = THREAD_OPERATION_DEFINITIONS['thread.list'].outputSchema;
  for (const cursor of [{}, { nextCursor: null }, { nextCursor: 'next' }]) {
    const previous = { items: [thread], ...cursor };
    const retained = { items: [retainedThread], ...cursor };
    expect(ListThreadsResponseSchema.parse(retained)).toEqual(retained);
    expect(output.parse(retained)).toEqual(previous);
    expect(output.parse(previous)).toEqual(previous);
  }
  expect(output.safeParse({ items: [thread], nextCursor: '' }).success).toBe(false);
});

it('validates optional earlierDirectory on thread.read while keeping choices strict and compatible with WorkerEnvironmentStorageChoiceSchema', () => {
  const output = THREAD_OPERATION_DEFINITIONS['thread.read'].outputSchema;
  const thread = {
    id: threadId,
    owner: { kind: 'workspace', workspaceId },
    name: 'Restored work',
    preview: 'Restored work',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
  expect(output.parse(thread)).toEqual(thread);

  const available = {
    status: 'available' as const,
    choice: {
      kind: 'selected' as const,
      storageRef: allocateEntityId('wst'),
      expectedRevision: 3,
      purpose: 'work' as const,
      reuseWorkSlotRef: 'wsl_0123456789abcdef0123456789abcdef',
    },
  };
  expect(WorkerEnvironmentStorageChoiceSchema.parse(available.choice)).toEqual(available.choice);
  expect(output.parse({ ...thread, earlierDirectory: available })).toEqual({
    ...thread,
    earlierDirectory: available,
  });

  for (const reason of [
    'secret_unavailable',
    'git_after_backup',
    'other_user_work',
    'storage_unavailable',
  ] as const) {
    const unavailable = {
      status: 'unavailable' as const,
      reason,
      message: 'Start a new Task to work in a new directory.',
    };
    expect(output.parse({ ...thread, earlierDirectory: unavailable })).toEqual({
      ...thread,
      earlierDirectory: unavailable,
    });
  }

  for (const invalid of [
    { status: 'available', choice: { ...available.choice, purpose: 'independent-review' } },
    { status: 'available', choice: { ...available.choice, reuseWorkSlotRef: 'invalid' } },
    { status: 'available', choice: { ...available.choice, extra: true } },
    { status: 'unavailable', reason: 'unknown_reason', message: 'No.' },
    { status: 'unavailable', reason: 'other_user_work', message: '' },
    {
      status: 'unavailable',
      reason: 'other_user_work',
      message: 'No.',
      choice: available.choice,
    },
  ]) {
    expect(output.safeParse({ ...thread, earlierDirectory: invalid }).success).toBe(false);
  }
});
