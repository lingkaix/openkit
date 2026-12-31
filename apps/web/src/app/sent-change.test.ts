import type { CoreClient } from '@openkit/core-client';
import { afterEach, expect, it, vi } from 'vitest';
import { advanceAccountGeneration } from '../screens/account/generation';
import { deferred } from '../test/deferred';
import { coreFailure } from '../test/operation-failure';
import { readSentChanges, sentChanges, threadActionKey } from './sent-change';

afterEach(() => {
  advanceAccountGeneration();
  vi.useRealTimers();
});

const archive = {
  operation: 'thread.archive',
  words: 'Archive',
  input: { workspaceId: 'work', threadId: 'thread' },
  key: 'draft',
  targets: ['thread'],
} as const;
function page(command = vi.fn().mockRejectedValue(new TypeError())) {
  const client = {
    operations: {
      'thread.archive': command,
      'task.steer': command,
      'thread.update': command,
      'thread.create': command,
      'conversation.submit': command,
      'composer.transcribe': command,
      'config.apply': command,
      'action.read': command,
      'vault.secret-create': command,
      'vault.server-mcp-secret-rotate': command,
      'provider-subscription.account-use-reset': command,
    },
  } as unknown as CoreClient;
  return { client, command, changes: sentChanges(client) };
}

it('reserves the draft and its target synchronously, leaving another draft and target free', async () => {
  const { changes, command } = page();
  const pressing = changes.send(archive);
  await changes.send(archive);
  await changes.send({ ...archive, key: 'another' });
  await changes.send({ ...archive, targets: ['elsewhere'] });
  expect(command).toHaveBeenCalledTimes(1);
  await changes.send({
    ...archive,
    key: 'another',
    targets: ['elsewhere'],
    input: { ...archive.input, threadId: 'elsewhere' },
  });
  await pressing;
  expect(command).toHaveBeenCalledTimes(2);
});

it('returns a draft when preparation runs out of time, without a late dispatch', async () => {
  vi.useFakeTimers();
  const { changes, command } = page();
  const preparation = deferred<void>();
  const pressing = changes.send({ ...archive, prepare: () => preparation.promise });
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await pressing)?.phase).toBe('refused');
  preparation.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(command).not.toHaveBeenCalled();
});

it('keeps an unanswered dispatch unknown after its deadline', async () => {
  vi.useFakeTimers();
  const { changes } = page(vi.fn(() => new Promise(() => {})));
  const pressing = changes.send(archive);
  await vi.advanceTimersByTimeAsync(60_000);
  expect((await pressing)?.phase).toBe('unknown');
});

it.each([
  [403, 'workspace_access_denied'],
  [409, 'revision_conflict'],
  [409, 'recovery_required'],
] as const)('keeps the original unanswered after %s %s on repeat', async (status, code) => {
  const { changes, command } = page();
  await changes.send(archive);
  command.mockRejectedValueOnce(await coreFailure(status, code, 'Unavailable.'));
  await changes.repeat('draft');
  expect(changes.get('draft')).toMatchObject({ phase: 'unknown', checkFailed: true });
  expect(command.mock.calls[1]).toEqual(command.mock.calls[0]);
});

const note = {
  key: 'draft',
  operation: 'task.steer',
  words: 'the Worker received your note',
  input: { ...archive.input, turnId: 'running', input: 'Review this' },
} as const;

it.each(['sending', 'unknown'] as const)(
  'keeps checking a note while delivery is %s',
  async (delivery) => {
    const { changes } = page();
    const first = await changes.send(note);
    const read = deferred<void>();
    const refresh = vi.fn(() => read.promise);
    const checking = changes.look('draft', refresh);
    changes.receipt('draft', first!.requestId, delivery, 'running');
    expect(changes.get('draft')?.phase).toBe('checking');
    void changes.look('draft', refresh);
    expect(refresh).toHaveBeenCalledOnce();
    read.reject(new TypeError());
    await checking;
    expect(changes.get('draft')).toMatchObject({ phase: 'unknown', checkFailed: true });
    const next = changes.look('draft', refresh);
    changes.receipt('draft', first!.requestId, 'accepted', 'running');
    await next;
    expect(changes.get('draft')?.phase).toBe('confirmed');
  }
);

it('opens the confirmed result once on the current surface of its draft', async () => {
  const { changes } = page(
    vi.fn().mockResolvedValue({ receivingWorkspaceId: 'work', receivingThreadId: 'thread' })
  );
  const read = deferred<void>();
  const open = vi.fn(() => read.promise);
  const left = vi.fn();
  const current = vi.fn();
  const other = vi.fn();
  const close = changes.onResult('draft', 'conversation.submit', left);
  const sent = changes.send({
    key: 'draft',
    targets: ['thread'],
    operation: 'conversation.submit',
    words: 'your message arrived',
    input: {
      ...archive.input,
      targetRef: 'internal-role:assistant',
      input: 'Hello',
      artifactRefs: [],
    },
    followUp: () => open,
  });
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  close();
  changes.onResult('thread', 'conversation.submit', other);
  changes.onResult('draft', 'conversation.submit', current);
  read.resolve();
  await sent;
  await changes.open('draft');
  expect(open).toHaveBeenCalledOnce();
  expect(left).not.toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      key: 'draft',
      destination: { receivingWorkspaceId: 'work', receivingThreadId: 'thread' },
    })
  );
});

it('shares Thread status across archive and restore while leaving rename free', async () => {
  const { changes, command } = page();
  const key = (action: 'archive' | 'restore' | 'rename') =>
    threadActionKey(action, 'work', 'thread');
  const first = await changes.send({
    ...archive,
    key: key('archive'),
    targets: [],
    home: 'thread',
  });
  await changes.send({
    key: key('restore'),
    operation: 'thread.update',
    input: { ...archive.input, status: 'active' },
    words: 'the thread was restored',
  });
  await changes.send({
    key: key('rename'),
    operation: 'thread.update',
    input: { ...archive.input, name: 'Next' },
    words: 'the thread was renamed',
  });
  expect(command.mock.calls.map(([input]) => input.name)).toEqual([undefined, 'Next']);
  const hide = changes.represent(first!);
  expect(changes.unshown('thread')).toEqual([]);
  hide();
  expect(changes.unshown('thread').map((item) => item.operation)).toEqual(['thread.archive']);
  changes.leave(first!);
  expect(changes.unshown('thread')).toEqual([]);
  await changes.send({ ...archive, key: key('archive'), targets: [] });
  changes.leave(first!);
  expect(changes.get(key('archive'))?.phase).toBe('unknown');
  changes.leave(changes.get(key('archive'))!);
  command.mockRejectedValueOnce(await coreFailure(400, 'invalid_request', 'Invalid request.'));
  await changes.send({
    key: key('restore'),
    operation: 'thread.update',
    input: { ...archive.input, status: 'active' },
    words: 'the thread was restored',
    refusal: "Couldn't restore this thread.",
  });
  for (const action of ['archive', 'restore'] as const) {
    expect(changes.get(key(action))).toMatchObject({
      operation: 'thread.update',
      phase: 'refused',
      reason: "Couldn't restore this thread.",
    });
  }
  await changes.send({ ...archive, key: key('archive'), targets: [] });
  expect(changes.get(key('restore'))).toMatchObject({
    operation: 'thread.archive',
    phase: 'unknown',
  });
});

it('takes one matching receipt during a repeat and keeps it after a late failure', async () => {
  const late = deferred<never>();
  const { changes, command } = page();
  const confirmed = vi.fn();
  const first = await changes.send({ ...note, confirmed });
  command.mockReturnValueOnce(late.promise);
  const repeating = changes.repeat('draft');
  await changes.repeat('draft');
  changes.receipt('draft', 'other', 'accepted', 'running');
  changes.receipt('draft', first!.requestId, 'accepted', 'different');
  expect(confirmed).not.toHaveBeenCalled();
  changes.receipt('draft', first!.requestId, 'accepted', 'running');
  changes.receipt('draft', first!.requestId, 'accepted', 'running');
  late.reject(new TypeError());
  await repeating;
  expect(changes.get('draft')?.phase).toBe('confirmed');
  expect(command).toHaveBeenCalledTimes(2);
  expect(confirmed).toHaveBeenCalledTimes(1);
});

it('retries only opening after confirmation', async () => {
  const { changes, command } = page(vi.fn().mockResolvedValue({ id: 'thread' }));
  const open = vi.fn().mockRejectedValueOnce(new TypeError()).mockResolvedValue(undefined);
  await changes.send({ ...archive, followUp: () => open });
  await changes.repeat('draft');
  expect(changes.get('draft')).toMatchObject({ phase: 'confirmed', opening: 'failed' });
  await changes.open('draft');
  expect(open).toHaveBeenCalledTimes(2);
  expect(command).toHaveBeenCalledTimes(1);
});

it('repeats creation under its own identity and submits one first message', async () => {
  const { changes, command } = page();
  command.mockRejectedValueOnce(new TypeError()).mockResolvedValue({ id: 'thread' });
  await changes.send({
    operation: 'thread.create',
    key: 'start',
    words: 'Start',
    input: { workspaceId: 'work', name: 'Task' },
    confirmed: (thread) => {
      void changes.send({
        key: 'start',
        words: 'Send',
        operation: 'conversation.submit',
        input: {
          workspaceId: 'work',
          threadId: thread.id,
          input: 'Hello',
          targetRef: 'target',
          artifactRefs: [],
        },
      });
    },
  });
  await changes.repeat('start');
  await changes.repeat('start');
  expect(command).toHaveBeenCalledTimes(3);
  expect(command.mock.calls[1]).toEqual(command.mock.calls[0]);
  expect(command.mock.calls[2]![0].requestId).not.toBe(command.mock.calls[0]![0].requestId);
});

it('starts a new request only after leaving the unanswered one', async () => {
  const { changes, command } = page();
  await changes.send(archive);
  changes.leave(changes.get('draft')!);
  await changes.send(archive);
  expect(command.mock.calls[0]![0].requestId).not.toBe(command.mock.calls[1]![0].requestId);
});

it('only reads for an operation without an exact repeat declaration', async () => {
  const { changes, command } = page();
  await changes.send({
    ...archive,
    operation: 'thread.update',
    input: { ...archive.input, name: 'Next' },
  });
  expect(changes.get('draft')?.repeatable).toBe(false);
  const refresh = vi.fn();
  await changes.look('draft', refresh);
  await changes.repeat('draft');
  expect(refresh).toHaveBeenCalledOnce();
  expect(command).toHaveBeenCalledOnce();
  expect(changes.get('draft')?.phase).toBe('unknown');
});

it('ends the visit before an earlier answer can open a page or release a new change', async () => {
  const late = deferred<object>();
  const { client, command, changes } = page(
    vi.fn().mockReturnValueOnce(late.promise).mockRejectedValue(new TypeError())
  );
  const confirmed = vi.fn();
  const pressing = changes.send({ ...archive, confirmed });
  advanceAccountGeneration();
  await sentChanges(client).send(archive);
  late.resolve({});
  await pressing;
  await changes.send(archive);
  expect(confirmed).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledTimes(2);
  expect(readSentChanges(client)).toMatchObject([{ phase: 'unknown' }]);
});

it('warns before leaving while sending, unanswered and checking', async () => {
  const { changes } = page();
  const warned = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const pressing = changes.send(archive);
  expect(warned()).toBe(true);
  await pressing;
  expect(warned()).toBe(true);
  const checking = changes.repeat('draft');
  expect(changes.get('draft')?.phase).toBe('checking');
  expect(warned()).toBe(true);
  await checking;
  changes.leave(changes.get('draft')!);
  expect(warned()).toBe(false);
});

it('retains neither private input nor its error while reporting the result', async () => {
  const value = 'private-recording';
  const { changes, client } = page(vi.fn().mockRejectedValue(new Error(value)));
  const pressing = changes.send({
    operation: 'composer.transcribe',
    key: 'mic',
    words: 'Transcribe',
    input: { workspaceId: 'work', audio: value, mimeType: 'audio/webm' },
  });
  expect(readSentChanges(client)).toMatchObject([{ phase: 'sending' }]);
  expect(JSON.stringify(readSentChanges(client))).not.toContain(value);
  const result = await pressing;
  expect(result?.phase).toBe('unknown');
  expect(JSON.stringify([result, readSentChanges(client)])).not.toContain(value);
});

it('reserves every reviewed target through preparation and publishes only the committed revision', async () => {
  const key = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'local',
  } as const;
  const secret = 'private-input';
  const command = vi.fn().mockResolvedValue({ key, revisionId: 'revision' });
  const { changes } = page(command);
  const ready = deferred<void>();
  const prepare = vi.fn(async (requestId: string) => {
    await ready.promise;
    return {
      requestId,
      key,
      text: '{}',
      remove: false,
      reason: 'Edit provider',
      expectedReadSet: { expectedRevision: null, targetGeneration: 'base', dependencies: [] },
    };
  });
  const press = changes.send(
    { key: 'editor', targets: ['provider'], operation: 'config.apply', words: 'Save', prepare },
    secret
  );
  await changes.send({ ...archive, key: 'provider' });
  expect(command).not.toHaveBeenCalled();
  expect(JSON.stringify(changes.read())).not.toContain(secret);
  ready.resolve();
  const saved = await press;
  expect(command).toHaveBeenCalledWith(
    expect.objectContaining({
      initialProviderApiKey: secret,
      requestId: prepare.mock.calls[0]![0],
      expectedReadSet: { expectedRevision: null, targetGeneration: 'base', dependencies: [] },
    })
  );
  expect(saved).toMatchObject({ phase: 'confirmed', revisions: [{ key, revisionId: 'revision' }] });
  changes.dismiss('editor');
  expect(changes.commitCount('provider')).toBe(1);
  expect(JSON.stringify(saved)).not.toContain(secret);
});

it('keeps the redeem identity when the server returns an unknown outcome', async () => {
  const { changes, command } = page(vi.fn().mockResolvedValue({ outcome: 'unknown' }));
  const result = await changes.send({
    key: 'quota',
    operation: 'provider-subscription.account-use-reset',
    words: 'Use reset',
    input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'slot' },
  });
  expect(result?.phase).toBe('unknown');
  expect(command.mock.calls[0]![0].redeemRequestId).toBe(result?.requestId);
  command.mockResolvedValueOnce({ outcome: 'reset' });
  await changes.repeat('quota');
  expect(command.mock.calls[1]).toEqual(command.mock.calls[0]);
  expect(changes.get('quota')?.phase).toBe('confirmed');
});

it('keeps confirmation when the subsequent opening reaches its own deadline', async () => {
  vi.useFakeTimers();
  const { changes, command } = page(vi.fn().mockResolvedValue({ id: 'thread' }));
  const press = changes.send({ ...archive, followUp: () => () => new Promise<void>(() => {}) });
  await vi.advanceTimersByTimeAsync(60_000);
  await press;
  expect(changes.get('draft')).toMatchObject({ phase: 'confirmed', opening: 'failed' });
  await changes.repeat('draft');
  expect(command).toHaveBeenCalledOnce();
});

it('shows the Usage identity before a read-only Action runs without reserving a change', async () => {
  const start = vi.fn();
  const { changes, command } = page(vi.fn().mockResolvedValue({ result: true }));
  const input = {
    workspaceId: 'work',
    key: { origin: 'app' as const, appId: 'reports', actionId: 'fetch' },
    version: 'a'.repeat(64),
    bindingRevision: 1,
    arguments: {},
  };
  await changes.readAction(input, start);
  expect(start).toHaveBeenCalledBefore(command);
  expect(start).toHaveBeenCalledWith(expect.any(String));
  expect(command).toHaveBeenCalledWith({ ...input, requestId: start.mock.calls[0]![0] });
  expect(changes.read()).toEqual([]);
});

it('sends Vault material only in the live call for Workspace and server changes', async () => {
  const { changes, command } = page();
  const value = 'private-input';
  const create = { workspaceId: 'work', secretKind: 'example' };
  const rotate = { referenceId: 'reference', expectedVersion: 1 };
  const first = changes.send(
    { key: 'create', operation: 'vault.secret-create', words: 'saved', input: create },
    value
  );
  const second = changes.send(
    {
      key: 'rotate',
      operation: 'vault.server-mcp-secret-rotate',
      words: 'replaced',
      input: rotate,
    },
    value
  );
  expect(JSON.stringify(changes.read())).not.toContain(value);
  const [created, rotated] = await Promise.all([first, second]);
  expect(command.mock.calls).toEqual([
    [{ ...create, material: value }, { requestId: created?.requestId }],
    [{ ...rotate, material: value, requestId: rotated?.requestId }],
  ]);
  expect(JSON.stringify(changes.read())).not.toContain(value);
  await changes.repeat('create');
  await changes.repeat('rotate');
  expect(command).toHaveBeenCalledTimes(2);
});
