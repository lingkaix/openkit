import type { CoreClient } from '@openkit/core-client';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { advanceAccountGeneration } from '../screens/account/generation';
import { deferred } from '../test/deferred';
import { coreFailure } from '../test/operation-failure';
import { defineForm, readProjection } from './change-form';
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
      creates: true,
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
      refresh: async () => {},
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
      refresh: (cache) => readProjection(cache, channels),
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

it('sends personal Vault replacement fields only in the live call', async () => {
  const rotate = vi.fn().mockRejectedValue(new TypeError());
  const client = { operations: { 'vault.user-secret-rotate': rotate } } as unknown as CoreClient;
  const changes = sentChanges(client);
  const fields = [{ id: 'document', type: 'file' as const, base64: 'dGVzdA==' }];
  const replacing = changes.send(
    {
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
  await changes.repeat('item');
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
  await changes.repeat('draft');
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
    { operation: 'config.apply', key: 'provider', words: 'saved', input: provider() },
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
  await changes.repeat('provider');
  expect(command).toHaveBeenCalledOnce();
  expect(JSON.stringify(changes.read())).not.toContain('first-input');
  await changes.repeat('provider', 'first-input');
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
  const { changes, command } = page(
    vi.fn().mockRejectedValueOnce(new TypeError()).mockRejectedValueOnce(conflict)
  );
  await createProvider(changes);
  await changes.repeat('provider', 'different-input');
  const open = { phase: 'unknown', code: 'idempotency_key_conflict', repeatable: false };
  expect(changes.get('provider')).toMatchObject(open);
  // Reading the present state does not tell which key the first request carried.
  await changes.look('provider', async () => undefined);
  expect(changes.get('provider')).toMatchObject(open);
  await changes.repeat('provider', 'first-input');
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
  await owner.repeat('sandbox');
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
    key: 'file',
    operation: 'artifact.import',
    words: 'imported',
    prepare,
  });
  expect(upload).toHaveBeenCalledOnce();
  expect(state?.phase).toBe('unknown');
  await owner.repeat('file');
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
    const { changes, command } = page();
    const key = 'configuration';
    const contentDigest = 'sha256:' + 'a'.repeat(64);
    const artifactId = 'ar_00000000-0000-7253-b8ba-33c62b659edd';
    await changes.send({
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
    await changes.look(key, () => changes.configurationReceipt(key, receipt));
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
  await changes.send({ key, operation, words: 'the credential was withdrawn', input });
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
  await changes.repeat(key);
  expect(command).toHaveBeenCalledTimes(2);
  expect(left).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ phase: 'confirmed' }),
    expect.objectContaining({ keptByTurns: { turns: [], hiddenCount: 0, complete: true } })
  );
  expect(JSON.stringify(changes.read())).not.toContain('keptByTurns');
});
