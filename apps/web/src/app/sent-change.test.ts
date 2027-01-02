import type { CoreClient } from '@openkit/core-client';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { advanceAccountGeneration } from '../screens/account/generation';
import { deferred } from '../test/deferred';
import { coreFailure } from '../test/operation-failure';
import { defineForm } from './change-form';
import { readSentChanges, sentChanges, threadActionKey } from './sent-change';

afterEach(() => {
  advanceAccountGeneration();
  vi.useRealTimers();
});

const archive = {
  result: ['threads', 'work'],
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
      'vault.secret-emergency-revoke': command,
      'vault.provider-api-key-set': command,
      'workspace.archive': command,
      'vault.secret-revoke': command,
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
      'administration.configuration-apply': command,
    },
  } as unknown as CoreClient;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { client, command, cache, changes: sentChanges(client, cache) };
}

function readAgain(changes: ReturnType<typeof sentChanges>, key: string) {
  return changes.readAgain(changes.get(key)!);
}

it.each(['leave', 'repeat', 'readAgain', 'open', 'dismiss'] as const)(
  'ignores %s from an earlier press or another visit',
  async (action) => {
    const here = page();
    const { changes, cache, command } = here;
    const foreign = page();
    const read = vi.fn(async () => []);
    const open = vi.fn().mockRejectedValue(new TypeError('Open failed'));
    const press = { ...archive, followUp: action === 'open' ? () => open : undefined };
    const offer = async (owner: ReturnType<typeof page>) => {
      if (action === 'open' || action === 'dismiss')
        owner.command.mockResolvedValueOnce({ id: 'thread' });
      return (await owner.changes.send(press))!;
    };
    const previous = (await changes.send(archive))!;
    expect(changes.leave(previous)).toBe(true);
    // The other visit goes through the same steps, so only the visit tells the two changes apart.
    foreign.changes.leave((await foreign.changes.send(archive))!);
    const another = await offer(foreign);
    const live = await offer(here);
    expect(live.id).not.toBe(previous.id);
    const count = command.mock.calls.length;
    const opened = open.mock.calls.length;
    await cache.fetchQuery({ queryKey: archive.result, queryFn: read });
    read.mockClear();
    if (action === 'open')
      await vi.waitFor(() => expect(changes.get(archive.key)?.opening).toBe('failed'));
    const current = changes.get(archive.key)!;
    expect(current.id).toBe(live.id);
    for (const stale of [previous, another]) {
      await changes[action](stale);
      expect(changes.get(archive.key)).toEqual(current);
      expect(command).toHaveBeenCalledTimes(count);
      expect(open).toHaveBeenCalledTimes(opened);
      expect(read).not.toHaveBeenCalled();
    }
  }
);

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
  await changes.repeat(changes.get('draft')!);
  expect(changes.get('draft')).toMatchObject({ phase: 'unknown', checkFailed: true });
  expect(command.mock.calls[1]).toEqual(command.mock.calls[0]);
});

it('counts a late refusal of the only send after its deadline', async () => {
  vi.useFakeTimers();
  const first = deferred<never>();
  const { changes, command } = page(vi.fn().mockReturnValue(first.promise));
  const press = changes.send(archive);
  await vi.advanceTimersByTimeAsync(30_001);
  const timedOut = await press;
  expect(timedOut?.phase).toBe('unknown');
  first.reject(await coreFailure(403, 'workspace_access_denied', 'Access denied.'));
  await vi.advanceTimersByTimeAsync(0);
  expect(changes.read()).toMatchObject([
    { requestId: timedOut!.requestId, phase: 'refused', reason: 'Access denied.' },
  ]);
  expect(command).toHaveBeenCalledOnce();
});

it.each([
  ['original', 'saved', 'refused'],
  ['repeat', 'saved', 'refused'],
  ['original', 'refused', 'saved'],
  ['repeat', 'refused', 'saved'],
  ['original', 'refused', 'refused'],
  ['repeat', 'refused', 'refused'],
] as const)(
  'counts both replies when the %s answers first (original %s, repeat %s)',
  async (earlier, original, repeat) => {
    vi.useFakeTimers();
    const replies = { original: deferred<unknown>(), repeat: deferred<unknown>() };
    const { changes, command } = page(
      vi
        .fn()
        .mockReturnValueOnce(replies.original.promise)
        .mockReturnValueOnce(replies.repeat.promise)
    );
    const press = changes.send(archive);
    await vi.advanceTimersByTimeAsync(30_001);
    const timedOut = await press;
    expect(timedOut?.phase).toBe('unknown');
    const first = structuredClone(command.mock.calls[0]);
    expect(first).toEqual([{ ...archive.input, requestId: timedOut!.requestId }]);
    const again = changes.repeat(changes.get(archive.key)!);
    await vi.advanceTimersByTimeAsync(0);
    expect(command.mock.calls).toEqual([first, first]);
    const later = earlier === 'original' ? 'repeat' : 'original';
    const outcomes = { original, repeat };
    for (const which of [earlier, later] as const) {
      if (outcomes[which] === 'saved') replies[which].resolve({ id: archive.input.threadId });
      else
        replies[which].reject(await coreFailure(403, 'workspace_access_denied', 'Access denied.'));
      await vi.advanceTimersByTimeAsync(0);
      if (which === earlier && (earlier === 'repeat' || original === 'saved')) {
        expect(changes.get(archive.key)?.phase).toBe(
          outcomes[which] === 'saved' ? 'confirmed' : 'unknown'
        );
      }
    }
    await again;
    const phase = original === 'saved' || repeat === 'saved' ? 'confirmed' : 'refused';
    expect(changes.read()).toMatchObject([{ requestId: timedOut!.requestId, phase }]);
    expect(command.mock.calls).toEqual([first, first]);
  }
);

it.each([
  ['earlier', 'saved', 'refused'],
  ['newer', 'saved', 'refused'],
  ['earlier', 'refused', 'saved'],
  ['newer', 'refused', 'saved'],
] as const)(
  'keeps two presses separate when %s answers first after Leave (earlier %s, newer %s)',
  async (first, earlier, newer) => {
    vi.useFakeTimers();
    const replies = { earlier: deferred<unknown>(), newer: deferred<unknown>() };
    const { changes, command } = page(
      vi
        .fn()
        .mockReturnValueOnce(replies.earlier.promise)
        .mockReturnValueOnce(replies.newer.promise)
    );
    const press = () => changes.send({ ...archive, home: 'thread' });
    const before = press();
    await vi.advanceTimersByTimeAsync(30001);
    const hidden = await before;
    expect(hidden?.phase).toBe('unknown');
    expect(changes.leave(hidden!)).toBe(true);
    const after = press();
    await vi.advanceTimersByTimeAsync(0);
    const ids = command.mock.calls.map(([body]) => body.requestId);
    expect(ids).toEqual([hidden!.requestId, expect.any(String)]);
    expect(ids[1]).not.toBe(ids[0]);
    const results = { earlier, newer };
    let newerPhase = 'sending';
    for (const name of [first, first === 'earlier' ? 'newer' : 'earlier'] as const) {
      const saved = results[name] === 'saved';
      if (saved) replies[name].resolve({ id: archive.input.threadId });
      else
        replies[name].reject(await coreFailure(403, 'workspace_access_denied', 'Access denied.'));
      await vi.advanceTimersByTimeAsync(0);
      if (name === 'newer') newerPhase = saved ? 'confirmed' : 'refused';
      expect(changes.read().find((s) => s.requestId === ids[1])).toMatchObject({
        phase: newerPhase,
      });
      if (earlier === 'saved' && (name === 'earlier' || first === 'earlier')) {
        expect(changes.unshown('thread')).toContainEqual(
          expect.objectContaining({ requestId: ids[0], phase: 'confirmed' })
        );
      }
    }
    await after;
    expect(command).toHaveBeenCalledTimes(2);
  }
);

it.each([
  [
    'vault.secret-emergency-revoke',
    'recovery_required',
    { workspaceId: 'work', referenceId: 'credential' },
    'unknown',
  ],
  [
    'vault.provider-api-key-set',
    'provider_api_key_recovery_required',
    { providerId: 'provider_demo', expectedSecretRef: null },
    'unknown',
  ],
  ['workspace.archive', 'workspace_lifecycle_conflict', { workspaceId: 'work' }, 'unknown'],
  [
    'thread.update',
    'workspace_lifecycle_conflict',
    { ...archive.input, name: 'New name' },
    'refused',
  ],
] as const)('classifies %s with %s by operation', async (operation, code, input, phase) => {
  const { changes, command } = page(
    vi.fn().mockRejectedValue(await coreFailure(409, code, 'Operation conflict.'))
  );
  const result = await changes.send(
    { result: 'none', key: 'action', operation, input, words: 'the change was made' },
    operation === 'vault.provider-api-key-set' ? crypto.randomUUID() : undefined
  );
  expect(command).toHaveBeenCalledOnce();
  expect(result?.phase).toBe(phase);
});

const note = {
  result: ['thread', 'work', 'thread'],
  key: 'draft',
  operation: 'task.steer',
  words: 'the Worker received your note',
  input: { ...archive.input, turnId: 'running', input: 'Review this' },
} as const;

it.each(['sending', 'unknown'] as const)(
  'keeps checking a note while delivery is %s',
  async (delivery) => {
    const { changes, cache } = page();
    const first = await changes.send(note);
    const read = deferred<void>();
    const refresh = vi.fn().mockResolvedValue([]);
    await cache.fetchQuery({ queryKey: note.result, queryFn: refresh });
    refresh.mockClear().mockReturnValueOnce(read.promise);
    const checking = readAgain(changes, 'draft');
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    changes.receipt('draft', first!.requestId, delivery, 'running');
    expect(changes.get('draft')?.phase).toBe('checking');
    void readAgain(changes, 'draft');
    expect(refresh).toHaveBeenCalledOnce();
    read.reject(new TypeError());
    await checking;
    expect(changes.get('draft')).toMatchObject({ phase: 'unknown', checkFailed: true });
    const next = readAgain(changes, 'draft');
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
    result: 'none',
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
  await changes.open(changes.get('draft')!);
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
    result: 'none',
    key: key('restore'),
    operation: 'thread.update',
    input: { ...archive.input, status: 'active' },
    words: 'the thread was restored',
  });
  await changes.send({
    result: 'none',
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
    result: 'none',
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
  const repeating = changes.repeat(changes.get('draft')!);
  await changes.repeat(changes.get('draft')!);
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
  await changes.repeat(changes.get('draft')!);
  expect(changes.get('draft')).toMatchObject({ phase: 'confirmed', opening: 'failed' });
  await changes.open(changes.get('draft')!);
  expect(open).toHaveBeenCalledTimes(2);
  expect(command).toHaveBeenCalledTimes(1);
});

it('repeats creation under its own identity and submits one first message', async () => {
  const { changes, command } = page();
  command.mockRejectedValueOnce(new TypeError()).mockResolvedValue({ id: 'thread' });
  await changes.send({
    result: 'none',
    operation: 'thread.create',
    key: 'start',
    words: 'Start',
    input: { workspaceId: 'work', name: 'Task' },
    confirmed: (thread) => {
      void changes.send({
        result: 'none',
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
  await changes.repeat(changes.get('start')!);
  await changes.repeat(changes.get('start')!);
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
  const { changes, command, cache } = page();
  await changes.send({
    ...archive,
    operation: 'thread.update',
    input: { ...archive.input, name: 'Next' },
  });
  expect(changes.get('draft')?.repeatable).toBe(false);
  const refresh = vi.fn(async () => []);
  await cache.fetchQuery({ queryKey: archive.result, queryFn: refresh });
  refresh.mockClear();
  await readAgain(changes, 'draft');
  await changes.repeat(changes.get('draft')!);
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
  const checking = changes.repeat(changes.get('draft')!);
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
    result: 'none',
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
    {
      result: ['provider', 'local'],
      key: 'editor',
      targets: ['provider'],
      operation: 'config.apply',
      words: 'Save',
      prepare,
    },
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
  changes.dismiss(changes.get('editor')!);
  expect(changes.commitCount('provider')).toBe(1);
  expect(JSON.stringify(saved)).not.toContain(secret);
});

it('keeps the redeem identity when the server returns an unknown outcome', async () => {
  const { changes, command } = page(vi.fn().mockResolvedValue({ outcome: 'unknown' }));
  const result = await changes.send({
    result: 'none',
    key: 'quota',
    operation: 'provider-subscription.account-use-reset',
    words: 'Use reset',
    input: { subscriptionProviderId: 'openai-codex', accountSlotId: 'slot' },
  });
  expect(result?.phase).toBe('unknown');
  expect(command.mock.calls[0]![0].redeemRequestId).toBe(result?.requestId);
  command.mockResolvedValueOnce({ outcome: 'reset' });
  await changes.repeat(changes.get('quota')!);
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
  await changes.repeat(changes.get('draft')!);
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

function observeDisclosure(changes: ReturnType<typeof sentChanges>, value: string) {
  let disclosed = false;
  const stop = changes.subscribe(() => {
    if (JSON.stringify(changes.read()).includes(value)) disclosed = true;
  });
  return (...visible: unknown[]) => {
    stop();
    expect(disclosed).toBe(false);
    expect(JSON.stringify(visible).includes(value)).toBe(false);
  };
}

it.each(['open', 'closed', 'closed and refused', 'late after leaving'])(
  'gives a one-time answer only to the open place that asked for it (%s)',
  async (place) => {
    vi.useFakeTimers();
    const answer = deferred<unknown>();
    const create = vi.fn().mockReturnValue(answer.promise);
    const client = { operations: { 'token.create': create } } as unknown as CoreClient;
    const changes = sentChanges(client);
    const cache = new QueryClient();
    const definition = defineForm<string, { expiresAt: string }, null>()({
      id: 'issue',
      operation: 'token.create',
      result: ['tokens'],
      words: 'the token was created',
      labels: { expiresAt: 'Expires' },
      identity: (workspace) => [workspace],
      things: (workspace) => [[workspace]],
      input: (workspace, values) => ({
        scope: 'workspace-readonly',
        workspaceIds: [workspace],
        forMcpClient: false,
        expiresAt: values.expiresAt,
      }),
    });
    const expiresAt = '2099-01-01T00:00:00.000Z';
    const form = () =>
      changes.forms.bind(definition, 'work', { revision: null, values: { expiresAt } }, cache);
    const issued = crypto.randomUUID();
    const check = observeDisclosure(changes, issued);
    const controller = new AbortController();
    const confirmed = vi.fn();
    const refused = vi.fn();
    const sending = form().send!(undefined, { signal: controller.signal, confirmed, refused });
    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledOnce();
    const active = form();
    expect(active.state?.phase).toBe('sending');
    if (place === 'closed' || place === 'closed and refused') controller.abort();
    if (place === 'late after leaving') {
      await vi.advanceTimersByTimeAsync(30_000);
      const lost = await sending;
      expect(lost?.phase).toBe('unknown');
      expect(changes.leave(lost!)).toBe(true);
    }
    if (place === 'closed and refused') {
      answer.reject(await coreFailure(403, 'forbidden', 'Access denied.'));
    } else {
      answer.resolve({
        token: issued,
        record: {
          tokenId: 'selected',
          scope: 'workspace-readonly',
          workspaceIds: ['work'],
          status: 'active',
          ownerUserId: 'owner',
          issuedAt: '2026-10-01T00:00:00.000Z',
          expiresAt,
          lastUsedAt: null,
          rotatedGraceExpiresAt: null,
        },
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    const result = await sending;
    const settled = form();
    if (place !== 'late after leaving') {
      const expected = place === 'closed and refused' ? 'refused' : 'confirmed';
      expect(result?.phase).toBe(expected);
      expect(settled.state?.phase).toBe(expected);
    }
    if (place === 'open') {
      expect(confirmed).toHaveBeenCalledOnce();
      expect(confirmed.mock.calls[0]![0].token === issued).toBe(true);
      expect(confirmed.mock.calls[0]![1]).toBe(active.state?.requestId);
    } else expect(confirmed).not.toHaveBeenCalled();
    expect(refused).not.toHaveBeenCalled();
    check(active.values, settled.values, result, readSentChanges(client));
  }
);

it.each(['confirmed', 'refused', 'lost'])(
  'sends a typed channel code only in the live call (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    const answer = deferred<unknown>();
    const confirm = vi.fn().mockReturnValue(answer.promise);
    const client = { operations: { 'channel.confirm': confirm } } as unknown as CoreClient;
    const changes = sentChanges(client);
    const cache = new QueryClient();
    const channels = ['channels'];
    await cache.fetchQuery({ queryKey: channels, queryFn: async () => [{ id: 'channel' }] });
    const definition = defineForm<string, Record<string, never>, null>()({
      id: 'confirm',
      operation: 'channel.confirm',
      words: 'the channel was confirmed',
      labels: {},
      identity: (id) => [id],
      things: (id) => [[id]],
      input: (id) => ({ id }),
      result: channels,
    });
    const form = () =>
      changes.forms.bind(definition, 'channel', { revision: null, values: {} }, cache);
    const code = crypto.randomUUID();
    const check = observeDisclosure(changes, code);
    const sending = form().send!(code);
    await vi.advanceTimersByTimeAsync(0);
    expect(confirm).toHaveBeenCalledOnce();
    const [input, options] = confirm.mock.calls[0]!;
    expect(input.id).toBe('channel');
    expect(input.answer === code).toBe(true);
    const active = form();
    expect(active.state?.phase).toBe('sending');
    expect(options.requestId).toBe(active.state?.requestId);
    if (outcome === 'lost') answer.reject(new TypeError(code));
    else if (outcome === 'refused')
      answer.reject(
        await coreFailure(
          400,
          'invalid_request',
          'This confirmation is not right, or its time is over.'
        )
      );
    else
      answer.resolve({
        id: 'channel',
        connection: 'connection',
        inside: { kind: 'inbox', workspaces: null },
        outside: { place: 'room', sender: 'person' },
        state: 'open',
        since: '2026-10-01T00:00:00.000Z',
        expiresAt: null,
        problem: null,
      });
    const result = await sending;
    const settled = form();
    expect(result?.phase).toBe(outcome === 'lost' ? 'unknown' : outcome);
    expect(settled.state?.phase).toBe(result?.phase);
    check(active.values, settled.values, result, settled.state?.reason, readSentChanges(client));
  }
);

it('sends Vault material only in the live call for Workspace and server changes', async () => {
  const { changes, command } = page();
  const value = 'private-input';
  const create = { workspaceId: 'work', secretKind: 'example' };
  const rotate = { referenceId: 'reference', expectedVersion: 1 };
  const first = changes.send(
    {
      result: 'none',
      key: 'create',
      operation: 'vault.secret-create',
      words: 'saved',
      input: create,
    },
    value
  );
  const second = changes.send(
    {
      result: 'none',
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
  await changes.repeat(changes.get('create')!);
  await changes.repeat(changes.get('rotate')!);
  expect(command).toHaveBeenCalledTimes(2);
});

it('sends personal Vault replacement fields only in the live call', async () => {
  const rotate = vi.fn().mockRejectedValue(new TypeError());
  const client = { operations: { 'vault.user-secret-rotate': rotate } } as unknown as CoreClient;
  const changes = sentChanges(client);
  const fields = [{ id: 'document', type: 'file' as const, base64: 'dGVzdA==' }];
  const replacing = changes.send(
    {
      result: 'none',
      key: 'item',
      words: 'replaced',
      operation: 'vault.user-secret-rotate',
      input: { referenceId: 'item' },
    },
    fields
  );
  expect(JSON.stringify(changes.read())).not.toContain('dGVzdA==');
  const state = await replacing;
  expect(rotate.mock.calls[0]?.[0]).toMatchObject({
    referenceId: 'item',
    fields: [{ id: 'document', type: 'file', base64: 'dGVzdA==' }],
  });
  expect(JSON.stringify(changes.read())).not.toContain('dGVzdA==');
  expect(state?.phase).toBe('unknown');
  await changes.repeat(changes.get('item')!);
  expect(rotate).toHaveBeenCalledOnce();
});

it('reports a refusal to the live caller only when that first change was refused', async () => {
  const error = await coreFailure(409, 'revision_conflict', 'Private conflict detail');
  const refused = vi.fn();
  const { changes, command } = page();
  await changes.send({
    ...archive,
    refused,
    prepare: async () => {
      throw error;
    },
  });
  expect(command).not.toHaveBeenCalled();
  command
    .mockRejectedValueOnce(error)
    .mockRejectedValueOnce(new TypeError())
    .mockRejectedValueOnce(error);
  await changes.send({ ...archive, refused });
  expect(refused.mock.calls).toEqual([[error], [error]]);
  await changes.send({ ...archive, refused });
  await changes.repeat(changes.get('draft')!);
  expect(refused).toHaveBeenCalledTimes(2);
  expect(changes.get('draft')?.phase).toBe('unknown');
  expect(JSON.stringify(changes.read())).not.toContain('Private conflict detail');
});

/** A provider creation whose answer was lost. Every call gives an input of its own. */
const provider = () => ({
  key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'local' } as const,
  text: '{}',
  remove: false,
  reason: 'Add provider',
  expectedReadSet: { expectedRevision: null, targetGeneration: 'base', dependencies: [] },
});
const createProvider = (changes: ReturnType<typeof page>['changes']) =>
  changes.send(
    {
      result: ['provider', 'local'],
      operation: 'config.apply',
      key: 'provider',
      words: 'saved',
      input: provider(),
    },
    'first-input'
  );

it('repeats a provider creation only with a newly supplied key and the original reviewed change', async () => {
  const { changes, command } = page(
    vi
      .fn()
      .mockRejectedValueOnce(new TypeError())
      .mockResolvedValueOnce({ key: provider().key, revisionId: 'revision' })
  );
  const saved = await createProvider(changes);
  expect(saved).toMatchObject({ phase: 'unknown', requiresKey: true, repeatable: true });
  await changes.repeat(changes.get('provider')!);
  expect(command).toHaveBeenCalledOnce();
  expect(JSON.stringify(changes.read())).not.toContain('first-input');
  await changes.repeat(changes.get('provider')!, 'first-input');
  const sent = {
    ...provider(),
    requestId: saved?.requestId,
    initialProviderApiKey: 'first-input',
  };
  expect(command.mock.calls).toEqual([[sent], [sent]]);
  expect(changes.get('provider')?.phase).toBe('confirmed');
  expect(changes.commitCount('provider')).toBe(1);
});

it('takes no further key for a provider creation after the server said that the key is another one', async () => {
  const conflict = await coreFailure(409, 'idempotency_key_conflict', 'Different input');
  const { changes, command, cache } = page(
    vi.fn().mockRejectedValueOnce(new TypeError()).mockRejectedValueOnce(conflict)
  );
  await createProvider(changes);
  await changes.repeat(changes.get('provider')!, 'different-input');
  const open = { phase: 'unknown', code: 'idempotency_key_conflict', repeatable: false };
  expect(changes.get('provider')).toMatchObject(open);
  // Reading the present state does not tell which key the first request carried.
  const read = vi.fn(async () => ({ configured: true }));
  await cache.fetchQuery({ queryKey: ['provider', 'local'], queryFn: read });
  read.mockClear();
  await readAgain(changes, 'provider');
  expect(read).toHaveBeenCalledOnce();
  expect(changes.get('provider')).toMatchObject(open);
  await changes.repeat(changes.get('provider')!, 'first-input');
  expect(command.mock.calls.map(([input]) => input.initialProviderApiKey)).toEqual([
    'first-input',
    'different-input',
  ]);
  expect(changes.get('provider')).toMatchObject(open);
  expect(JSON.stringify(changes.read())).not.toMatch(/first-input|different-input/);
});

it('keeps a Sandbox deletion with an unknown result open without repeating it', async () => {
  const storageRef = 'wst_00000000-0000-7000-8000-000000000001';
  const purge = vi.fn(async ({ requestId }) => ({
    environment: null,
    storageRef,
    requestId,
    outcome: 'unknown',
  }));
  const owner = sentChanges({
    operations: { 'worker-environment.purge': purge },
  } as unknown as CoreClient);
  const state = await owner.send({
    result: 'none',
    operation: 'worker-environment.purge',
    key: 'sandbox',
    words: 'deleted',
    input: {
      workspaceId: 'work',
      storageRef,
      expectedRevision: 1,
      confirmation: `purge-worker-environment:${storageRef}:1`,
    },
  });
  expect(state).toMatchObject({ phase: 'unknown', repeatable: false });
  await owner.repeat(owner.get('sandbox')!);
  expect(purge).toHaveBeenCalledOnce();
});
it('uses one prepared file and request for an explicitly repeated Artifact import', async () => {
  const upload = vi
    .fn()
    .mockRejectedValueOnce(new TypeError())
    .mockResolvedValue({ artifactId: 'item', artifactVersion: 1 });
  const owner = sentChanges({
    operations: {},
    artifactFiles: { import: upload },
  } as unknown as CoreClient);
  const file = new File(['doc'], 'file.txt');
  const prepare = vi.fn(async () => ({
    workspaceId: 'ws',
    title: 'file',
    mediaType: 'text/plain' as const,
    body: file,
    contentDigest: 'a'.repeat(64),
    byteLength: 3,
  }));
  const state = await owner.send({
    result: 'none',
    key: 'file',
    operation: 'artifact.import',
    words: 'imported',
    prepare,
  });
  expect(upload).toHaveBeenCalledOnce();
  expect(state?.phase).toBe('unknown');
  await owner.repeat(owner.get('file')!);
  expect(prepare).toHaveBeenCalledOnce();
  expect(upload).toHaveBeenCalledTimes(2);
  for (const [metadata, body] of upload.mock.calls) {
    expect(metadata).toEqual({
      workspaceId: 'ws',
      title: 'file',
      mediaType: 'text/plain',
      contentDigest: 'a'.repeat(64),
      byteLength: 3,
      requestId: state?.requestId,
    });
    expect(body).toBe(file);
  }
  expect(owner.get('file')?.phase).toBe('confirmed');
});

it.each([true, false])(
  'uses only the exact configuration candidate receipt after a lost answer (persisted %s)',
  async (persisted) => {
    const { changes, command, cache } = page();
    const key = 'configuration';
    const contentDigest = 'sha256:' + 'a'.repeat(64);
    const artifactId = 'ar_00000000-0000-7253-b8ba-33c62b659edd';
    await changes.send({
      result: ['configuration'],
      key,
      operation: 'administration.configuration-apply',
      words: 'the configuration was applied',
      fixedId: async () => 'reviewed',
      input: {
        candidate: { artifactId, artifactVersion: 1, contentDigest },
        confirmation: { action: 'administration.configuration.apply', contentDigest },
      },
    });
    expect(changes.get(key)?.phase).toBe('unknown');
    const receipt = {
      candidate: { artifactId, artifactVersion: 1, contentDigest },
      persisted,
      revision: persisted ? 'revision' : null,
      reload: persisted ? 'applied' : 'not-attempted',
      restartRequired: false,
    } as const;
    changes.configurationReceipt(key, {
      ...receipt,
      candidate: { ...receipt.candidate, contentDigest: 'sha256:' + 'b'.repeat(64) },
    });
    expect(changes.get(key)?.phase).toBe('unknown');
    const status = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockImplementation(async () => {
        changes.configurationReceipt(key, receipt);
        return receipt;
      });
    await cache.fetchQuery({ queryKey: ['configuration'], queryFn: status });
    await readAgain(changes, key);
    expect(changes.get(key)?.phase).toBe(persisted ? 'confirmed' : 'refused');
    expect(command).toHaveBeenCalledOnce();
  }
);

it('gives withdrawal details only to the current view when the same request returns', async () => {
  const { changes, command } = page();
  const operation = 'vault.secret-revoke';
  const key = 'withdraw';
  const input = {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    referenceId: 'vault_00000000-0000-7665-b682-3d8ade3ac72a',
  };
  const left = vi.fn();
  const close = changes.onResult(key, operation, left);
  await changes.send({
    result: 'none',
    key,
    operation,
    words: 'the credential was withdrawn',
    input,
  });
  close();
  const current = vi.fn();
  changes.onResult(key, operation, current);
  command.mockResolvedValueOnce({
    referenceId: input.referenceId,
    secretKind: 'github-token',
    currentVersion: 1,
    status: 'revoked',
    storedValueErased: true,
    providerRevocationUrl: null,
    keptByTurns: { turns: [], hiddenCount: 0, complete: true },
  });
  await changes.repeat(changes.get(key)!);
  expect(command).toHaveBeenCalledTimes(2);
  expect(left).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ phase: 'confirmed' }),
    expect.objectContaining({ keptByTurns: { turns: [], hiddenCount: 0, complete: true } })
  );
  expect(JSON.stringify(changes.read())).not.toContain('keptByTurns');
});
