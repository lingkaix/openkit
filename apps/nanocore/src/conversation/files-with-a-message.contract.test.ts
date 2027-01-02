// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CONVERSATION_FILE_MEDIA_TYPE } from '@openkit/app-api-schemas';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE } from '@openkit/protocol/retained';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  snapshotDataRoot,
  startCore,
} from '../test-support/core-process.js';
import { damageTurnRecord } from '../test-support/damaged-turn-record.js';
import { dispatchFor, openGoal, patient } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  accepted,
  completeTurn,
  endOfTask,
  eventually,
  type OutsideHost,
  openBeforeTheHost,
  openWorkers,
  seedWorkers,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { contentDigest } from '../test-support/workspace-content.js';

/*
 * A person sends files with a message, as the Web app does: first the message as JSON, and then, when
 * Core asks for the bytes, the same message with the files behind it.
 */

const ASSISTANT = 'internal-role:assistant';
const NEW_TASK = 'new-task-worker';

let provider: ModelProvider;
let seed: WorkerSeed;
// A second private Thread for the same person would reopen the first. Only one Task case uses it.
let ordinary: Awaited<ReturnType<typeof openWorkers>>;

beforeAll(async () => {
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'I have read it.' });
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  ordinary = await openWorkers(seed);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

interface MessageFile {
  readonly name: string;
  readonly mediaType: string;
  readonly bytes: Buffer;
}
const textFile = (name: string, text: string): MessageFile => ({
  name,
  mediaType: 'text/plain',
  bytes: Buffer.from(text),
});
const inventory = (files: readonly MessageFile[]) =>
  files.map(({ name, mediaType, bytes }) => ({
    name,
    mediaType,
    sizeBytes: bytes.byteLength,
    contentDigest: contentDigest(bytes),
  }));

/** A person in one conversation. */
async function writer(core: Core, visibility: 'private' | 'workspace' = 'private') {
  const { workspaceId, owner } = seed.team;
  const call = (operation: string, input: object = {}, requestId?: string) =>
    core.call(operation, { workspaceId, ...input }, owner.session, requestId);
  const { id } = ok(await call('thread.create', { name: 'Talk', visibility }));
  return { threadId: id as string, ...inThread(core, id) };
}

/** What a person does in a Thread that exists. */
function inThread(core: Core, threadId: string) {
  const { workspaceId, owner } = seed.team;
  const call = (operation: string, input: object = {}, requestId?: string) =>
    core.call(operation, { workspaceId, ...input }, owner.session, requestId);
  const message = (input: object, files: readonly MessageFile[]) => ({
    ...{ workspaceId, threadId, targetRef: ASSISTANT, input: '' },
    fileInputs: inventory(files),
    ...input,
  });
  /** The message alone. Core answers whether it needs the files. */
  const ask = (input: object, files: readonly MessageFile[], requestId: string = randomUUID()) =>
    core.call('conversation.submit', message(input, files), owner.session, requestId);
  const frame = (input: object, files: readonly MessageFile[], requestId: string) => {
    const metadata = Buffer.from(JSON.stringify({ ...message(input, files), requestId }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(metadata.byteLength);
    return Buffer.concat([length, metadata, ...files.map(({ bytes }) => bytes)]);
  };
  const post = (body: BodyInit, requestId: string) =>
    core.request(
      '/api/app/operations/conversation.submit',
      {
        headers: {
          'content-type': CONVERSATION_FILE_MEDIA_TYPE,
          'x-openkit-request-id': requestId,
        },
        body,
        ...{ duplex: 'half' },
      },
      owner.session
    );
  /** The message with its files. */
  const send = (input: object, files: readonly MessageFile[], requestId: string = randomUUID()) =>
    post(frame(input, files, requestId), requestId);
  const items = async (id = threadId) => ok(await call('thread.items', { threadId: id })).items;
  return { call, ask, frame, post, send, items };
}

/** Every file of the deployment that holds a text, by its path. A database holds messages, not files. */
async function filesWith(core: Core, text: string): Promise<string[]> {
  const found: string[] = [];
  for (const { path, bytes } of snapshotDataRoot(core).files) {
    if (/\.sqlite|\.db/.test(basename(path))) continue;
    if (bytes.includes(text)) found.push(path.slice(core.dataRoot.length + 1));
  }
  return found;
}

/** Where Core keeps a file of a message. An export and a backup have it at the same place. */
const placeOf = (dataRoot: string, threadId: string, turnId: string, ordinal: number) =>
  join(
    ...[dataRoot, 'workspaces', seed.team.workspaceId],
    ...['threads', threadId, 'turns', turnId, 'inputs', String(ordinal), 'payload']
  );
const putFile = async (path: string, bytes: string | Buffer) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
};

/** Calls one operation of an administrator. It waits while another copy holds the Workspace. */
async function administer(core: Core, operation: string, input: object = {}) {
  const { workspaceId, administrator } = seed.team;
  return eventually(operation, async () => {
    const reply = await core.call(operation, { workspaceId, ...input }, administrator.session);
    return ['workspace_frozen', 'capacity-exceeded'].includes(reply.body?.code) ? undefined : reply;
  });
}
const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
/** Asks for an export and a backup of the Workspace. */
const copies = (core: Core, backupId = newBackupId()) =>
  Promise.all([
    administer(core, 'workspace.export'),
    administer(core, 'workspace.backup-capture', { backupId, purpose: 'backup' }),
  ]);

/** What a reader has to know when a Turn names the files of another one. */
const GIVEN_FILES = 'openkit.turn-files.given.v1';

/** Where Core keeps the description of an export. */
const manifestOf = ({ dataRoot }: Core, exportId: string) =>
  join(
    ...[dataRoot, 'server', 'exports', 'workspaces', seed.team.workspaceId],
    ...[exportId, 'openkit-workspace-export.json']
  );

/** What an upload left that is not a file of a message. */
const unfinishedUploads = (core: Core) =>
  readdir(join(core.dataRoot, 'workspaces', '.staging')).catch(() => []);

/** The Worker that a message started, after its end, with the files of its context. */
async function workOf(
  core: Core,
  host: OutsideHost,
  body: { turn: { id: string }; receivingThreadId: string }
) {
  const { workspaceId, owner } = seed.team;
  const task = { workspaceId, threadId: body.receivingThreadId, turnId: body.turn.id };
  const end = await endOfTask(core, host, task, owner);
  expect(end).toMatchObject({ status: 'completed', error: null });
  const worker = host.turns.find(({ lineage }) => lineage.turnId === task.turnId) as WorkerTurn;
  const root = `context/${workerSessionInputPaths(String(worker.lineage.launchId)).contextRelativePath}/`;
  const read = (path: string) => worker.place.files.get(`${root}${path}`);
  const manifest = JSON.parse(String(read('package.json')));
  /** What the Worker reads first of each file, and the complete file beside it. */
  const sources = (manifest.sourceFiles ?? []).map(
    (source: { name: string; packagePath: string; originalDigest: string }) => ({
      name: source.name,
      beginning: String(read(source.packagePath)),
      original: read(`originals/${source.originalDigest.replace('sha256:', '')}`),
    })
  );
  return { end, worker, sources };
}

describe('the Assistant', () => {
  it('reads the files of a message, which Core takes only complete', async () => {
    const { core } = await openWorkers(seed);
    const { threadId, call, ask, send, items } = await writer(core);
    const files = [
      textFile('plan.md', 'The door gets the colour pelican.'),
      { name: 'door.png', mediaType: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]) },
    ];
    const requestId = randomUUID();
    const asked = provider.requests.length;
    expect(await ask({ input: 'Which colour?' }, files, requestId)).toMatchObject({
      status: 400,
      body: { code: 'file_input_bytes_required' },
    });
    expect(await items()).toEqual([]);
    expect(provider.requests).toHaveLength(asked);

    const reply = await send({ input: 'Which colour?' }, files, requestId);
    expect(reply).toMatchObject({
      status: 200,
      body: { outcome: 'answered', turn: { fileInputs: inventory(files) } },
    });
    expect(provider.requests).toHaveLength(asked + 1);
    const { raw } = provider.requests.at(-1)!;
    for (const shown of ['plan.md', 'colour pelican', 'door.png']) expect(raw).toContain(shown);
    const turnId = reply.body.turn.id;
    expect(ok(await call('turn.read', { threadId, turnId })).fileInputs).toEqual(inventory(files));
    expect(await unfinishedUploads(core)).toEqual([]);

    // A repeat needs no bytes, also when Core started again since then.
    const again = await ask({ input: 'Which colour?' }, files, requestId);
    expect(again).toMatchObject({ status: 200, body: { turn: { id: turnId } } });
    await core.kill();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    const later = inThread(next, threadId);
    expect((await later.ask({ input: 'Which colour?' }, files, requestId)).body.turn.id).toBe(
      turnId
    );
    expect((await later.send({ input: 'Which colour?' }, files, requestId)).body.turn.id).toBe(
      turnId
    );
    expect(provider.requests).toHaveLength(asked + 1);
    const other = [textFile('plan.md', 'The door gets the colour heron.'), files[1]!];
    for (const repeat of [later.ask, later.send])
      expect(await repeat({ input: 'Which colour?' }, other, requestId)).toMatchObject({
        status: 409,
        body: { code: 'idempotency_key_conflict' },
      });
  });

  it('takes files without words, and says what it did not read of them', async () => {
    const { core } = await openBeforeTheHost(seed);
    const { send } = await writer(core);
    const files = [
      textFile('long.txt', `First line curlew.\n${'word '.repeat(40_000)}last word gadwall`),
      ...Array.from({ length: 300 }, (_, n) => textFile(`note-${n}.txt`, 'x'.repeat(900))),
    ];
    const before = provider.requests.length;
    expect((await send({}, files)).status).toBe(200);
    const { raw } = provider.requests[before]!;
    expect(raw).toContain('First line curlew');
    expect(raw).not.toContain('gadwall');
    expect(raw).toContain(`of ${files[0]!.bytes.byteLength} bytes`);
    expect(raw).toContain('note-0.txt');
    expect(raw).not.toContain('x'.repeat(900));
    expect(raw).toContain('more files that are not shown');
  });
});

describe('a Worker', () => {
  it.each(['private', 'workspace'] as const)(
    'gets the files of a new Task from a %s conversation, once the person confirmed that',
    async (visibility) => {
      const { core, host } = ordinary;
      const { ask, send, items } = await writer(core, visibility);
      const starts = host.turns.length;
      const marker = `lapwing-${visibility}`;
      const long = `The door is ${marker}.\n${'line\n'.repeat(5000)}`;
      const files = [
        textFile('door notes.txt', long),
        { name: 'door.bin', mediaType: 'image/png', bytes: Buffer.from([0xff, 0xfe, 0, 1]) },
      ];
      const task = { targetRef: NEW_TASK };
      const threads = ok(await inThread(core, '').call('thread.list')).items.length;
      for (const repeat of [ask, send])
        expect(await repeat(task, files)).toMatchObject({
          status: 403,
          body: { code: 'file_handoff_confirmation_required' },
        });
      expect(ok(await inThread(core, '').call('thread.list')).items).toHaveLength(threads);
      const confirmed = { ...task, fileHandoffConfirmed: true };
      const requestId = randomUUID();
      expect((await ask(confirmed, files, requestId)).body.code).toBe('file_input_bytes_required');
      expect(await items()).toEqual([]);
      expect(await filesWith(core, marker)).toEqual([]);
      const originals = files.map((file) => Buffer.from(file.bytes));

      const reply = await send(confirmed, files, requestId);
      expect(reply).toMatchObject({
        status: 202,
        body: { outcome: 'accepted', turn: { fileInputs: inventory(files) } },
      });
      const { worker, sources } = await workOf(core, host, reply.body);
      // Nobody wrote a word, so the Worker learns what it got.
      expect(worker.input).toContain('door notes.txt');
      expect(sources).toEqual([
        {
          name: 'door notes.txt',
          beginning: expect.stringContaining(`The door is ${marker}.\n`),
          original: originals[0],
        },
        { name: 'door.bin', beginning: expect.any(String), original: originals[1] },
      ]);
      expect(sources[0].beginning.length).toBeLessThan(long.length);
      const { call } = inThread(core, reply.body.receivingThreadId);
      expect(
        ok(await call('thread.list')).items.find(
          ({ id }: { id: string }) => id === reply.body.receivingThreadId
        )
      ).toMatchObject({ name: 'door notes.txt', visibility: 'workspace' });
      expect((await ask(confirmed, files, requestId)).body.turn.id).toBe(reply.body.turn.id);
      expect(host.turns.slice(starts).map((t) => t.lineage.turnId)).toEqual([reply.body.turn.id]);
    }
  );

  it('gets the files of the next message in its Thread, and only these', async () => {
    const { core, host } = ordinary;
    const { send } = await writer(core, 'workspace');
    const first = await send(
      { targetRef: NEW_TASK, input: 'Read it.', fileHandoffConfirmed: true },
      [textFile('a.txt', 'One')]
    );
    await workOf(core, host, first.body);
    const threadId = first.body.receivingThreadId;
    const here = inThread(core, threadId);
    const { targets } = ok(await here.call('conversation.targets', { threadId }));
    const { targetRef } = targets.find(({ kind }: { kind: string }) => kind === 'running-worker');
    const files = [textFile('b.txt', 'Two'), textFile('b.txt', 'Three'), textFile('c.txt', '')];
    const expected = files.map(({ name, bytes }) => ({
      name,
      beginning: String(bytes),
      original: Buffer.from(bytes),
    }));
    const next = await here.send({ targetRef, input: 'And these.' }, files);
    expect(next).toMatchObject({ status: 202, body: { receivingThreadId: threadId } });
    const { sources } = await workOf(core, host, next.body);
    expect(sources).toEqual(expected);
  });

  it('gets every file, also more text than it can take at once', async () => {
    const { core, host } = ordinary;
    const { send } = await writer(core, 'workspace');
    // The message leaves room for the beginnings of only two of the four files.
    const input = `Read all. ${'word '.repeat(140_400)}`;
    const files = Array.from({ length: 4 }, (_, n) =>
      textFile(`page-${n}.txt`, `Page ${n}. ${'word '.repeat(500)}`)
    );
    const originals = files.map(({ bytes }) => String(bytes)).sort();
    const reply = await send({ targetRef: NEW_TASK, input, fileHandoffConfirmed: true }, files);
    const { sources } = await workOf(core, host, reply.body);
    expect(sources.map(({ original }: { original: Buffer }) => String(original)).sort()).toEqual(
      originals
    );
    const isShown = ({ beginning }: { beginning: string }) => beginning.startsWith('Page ');
    expect(sources.some(isShown)).toBe(true);
    expect(sources.every(isShown)).toBe(false);
  });
});

describe('a transfer that is not complete and exact', () => {
  it('leaves no message, no Turn and no file', async () => {
    const { core } = await openBeforeTheHost(seed);
    const { threadId, call, frame, post, send, items } = await writer(core);
    const marker = `osprey-${threadId}`;
    const files = [textFile('one.txt', `First ${marker}`), textFile('two.txt', `Second ${marker}`)];
    const input = { input: 'Read them.' };
    const asked = provider.requests.length;
    const refused = async (body: (id: string) => BodyInit, answer: object) => {
      const requestId = randomUUID();
      expect(await post(body(requestId), requestId)).toMatchObject(answer);
    };
    const invalid = { status: 400, body: { code: 'invalid_request' } };
    await refused((id) => frame(input, files, id).subarray(0, -1), invalid);
    await refused((id) => Buffer.concat([frame(input, files, id), Buffer.from('x')]), invalid);
    await refused((id) => frame(input, [], id), invalid);
    await refused(() => Buffer.from([0, 0]), invalid);
    await refused(() => Buffer.from([0xff, 0xff, 0xff, 0xff, 0x7b]), invalid);
    await refused(() => frame(input, files, randomUUID()), {
      status: 403,
      body: { code: 'bound_input_conflict' },
    });
    await refused(
      (id) => {
        const body = frame(input, files, id);
        body[body.byteLength - 1]! ^= 1;
        return body;
      },
      { status: 400, body: { code: 'source_digest_mismatch' } }
    );

    // The connection of the person breaks in the second file.
    const requestId = randomUUID();
    const body = frame(input, files, requestId);
    let sent = false;
    const broken = new ReadableStream({
      async pull(controller) {
        if (!sent) controller.enqueue(body.subarray(0, -3));
        else {
          await eventually('the upload', async () => (await unfinishedUploads(core))[0]);
          controller.error(new Error('The connection broke.'));
        }
        sent = true;
      },
    });
    await expect(post(broken, requestId)).rejects.toThrow();
    await eventually(
      'the end of the upload',
      async () => (await unfinishedUploads(core)).length === 0 || undefined
    );

    expect(await items()).toEqual([]);
    expect(ok(await call('thread.timeline', { threadId })).runs).toEqual([]);
    expect(await filesWith(core, marker)).toEqual([]);
    expect(provider.requests).toHaveLength(asked);
    // The same request is still open: the person sends it again.
    expect((await send(input, files, requestId)).status).toBe(200);
  });

  it('leaves nothing after Core stopped in the middle of it', async () => {
    const { core } = await openWorkers(seed);
    const { threadId, frame, post } = await writer(core);
    const files = [textFile('one.txt', 'First osprey'), textFile('two.txt', 'Second osprey')];
    const requestId = randomUUID();
    const body = frame({ input: 'Read.' }, files, requestId);
    let sent = false;
    const waiting = new ReadableStream({
      pull(controller) {
        if (sent) return new Promise<void>(() => {});
        sent = true;
        controller.enqueue(body.subarray(0, -3));
      },
    });
    const lost = post(waiting, requestId).catch(() => null);
    await eventually('the first file', async () => (await filesWith(core, 'First osprey'))[0]);
    await core.kill();
    await lost;
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await unfinishedUploads(next)).toEqual([]);
    expect(await filesWith(next, 'osprey')).toEqual([]);
    expect(await inThread(next, threadId).items()).toEqual([]);
  });
});

describe('the Knowledge Manager', () => {
  // The first one has more text than a question has room for.
  const files = [
    textFile('one.txt', `Only heron knows. ${'x'.repeat(80_000)}`),
    textFile('two.txt', 'And bittern.'),
  ];
  const message = { targetRef: 'internal-role:knowledge-manager', input: 'Who knows?' };
  const RECOVERY = { status: 503, body: { code: 'recovery_required' } };

  /** A person asks with both files, and the Knowledge Manager answers in its own Thread. */
  async function answeredQuestion() {
    const { core } = await openWorkers(seed);
    const person = await writer(core);
    const requestId = randomUUID();
    const before = provider.answer;
    provider.answer = (request) => ({
      toolCalls: [
        lastToolResult(request) === undefined
          ? { name: 'knowledge_retrieval', arguments: { query: 'heron' } }
          : {
              name: 'knowledge_result',
              arguments: { answer: 'No page.', citationIds: [], uncertainty: 'All of it.' },
            },
      ],
    });
    try {
      const answered = ok(await person.send(message, files, requestId));
      expect(answered.outcome).toBe('answered');
      const [{ turnId }] = await person.items();
      return { core, person, requestId, answered, turnId: turnId as string };
    } finally {
      provider.answer = before;
    }
  }

  it('A-WRK-18: a Goal Worker receives the original message and exact files kept by the receiving Task', async () => {
    const replies: unknown[] = [];
    const before = provider.answer;
    onTestFinished(() => {
      provider.answer = before;
    });
    const goal = await openGoal(seed, provider, ({ record, results }) => {
      if (results.length) replies.push(results[0]);
      if (record.tasks.length || results.length) return { text: 'Checked the dispatch.' };
      return dispatchFor(record, 'Review the supplied notes.');
    });
    const core = goal.core();
    const person = await writer(core, 'workspace');
    const previous = goal.host.worker;
    const handoff = async () => {
      goal.host.worker = completeTurn;
      try {
        const reply = await person.send(
          { input: message.input, targetRef: NEW_TASK, fileHandoffConfirmed: true },
          files
        );
        expect(reply.status).toBe(202);
        expect(reply.body.receivingThreadId).not.toBe(person.threadId);
        await workOf(core, goal.host, reply.body);
        return reply.body;
      } finally {
        goal.host.worker = previous;
      }
    };
    const { receivingThreadId, turn } = await handoff();
    const original = (await person.items()).find(
      (item: { type: string }) => item.type === 'user-message'
    );
    expect(original).toMatchObject({ text: message.input });
    for (const [ordinal, file] of files.entries()) {
      const kept = await readFile(placeOf(core.dataRoot, receivingThreadId, turn.id, ordinal));
      expect(kept.equals(file.bytes)).toBe(true);
      await expect(
        readFile(placeOf(core.dataRoot, person.threadId, original.turnId, ordinal))
      ).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const pin = {
      kind: 'item',
      threadId: person.threadId,
      turnId: original.turnId,
      itemId: original.id,
      digest: `sha256:${sha256CanonicalJson(original)}`,
    };
    const selected = await goal.selectCard('Read the answer sources', { upstreamInputs: [pin] });
    expect(selected.cards[0].upstreamInputs).toEqual([pin]);
    await expect.poll(() => replies.length, patient).toBe(1);
    expect(replies[0]).not.toHaveProperty('code');
    const worker = await goal.worker();
    const root = `context/${workerSessionInputPaths(worker.lineage.launchId).contextRelativePath}/`;
    const supplied = (path: string) => worker.place.files.get(`${root}${path}`);
    expect(supplied(`sources/card-inputs/${original.id}.md`)?.toString('utf8')).toBe(message.input);
    const manifest = JSON.parse(supplied('package.json')!.toString('utf8'));
    for (const [ordinal, file] of files.entries()) {
      const digest = contentDigest(file.bytes);
      expect(manifest.sourceFiles).toContainEqual(
        expect.objectContaining({
          packagePath: `sources/card-input-files/${original.id}/${ordinal}.txt`,
          originalDigest: digest,
          mediaType: file.mediaType,
        })
      );
      expect(supplied(`originals/${digest.slice('sha256:'.length)}`)?.equals(file.bytes)).toBe(
        true
      );
    }
    accepted(await worker.finish());
  }, 180_000);

  it('A-POL-53: refuses private message pins at write and leaves no narrowed identities or file names in shared Goal history or inputAt revisions', async () => {
    const { core, person, turnId } = await answeredQuestion();
    const { workspaceId, owner, member } = seed.team;
    const { call } = person;
    const otherPrivate = await writer(core, 'private');
    ok(await otherPrivate.send({ input: message.input }, [files[1]!]));
    const [otherPrivateMsg] = await otherPrivate.items();
    const pin = async (threadId: string, id: string) => {
      const item = (await person.items(threadId)).find(
        (entry: { type: string; turnId: string }) =>
          entry.type === 'user-message' && entry.turnId === id
      );
      expect(item).toMatchObject({ text: message.input });
      return {
        kind: 'item',
        threadId,
        turnId: id,
        itemId: item.id,
        digest: `sha256:${sha256CanonicalJson(item)}`,
      };
    };
    const privatePins = [
      await pin(person.threadId, turnId),
      await pin(otherPrivate.threadId, otherPrivateMsg.turnId),
    ];
    const { goal } = ok(await call('goal.create', { intent: 'Check the bird index' }));
    const address = { threadId: goal.threadId, goalId: goal.goalId };

    // Private message pins are refused at write without mutating the board.
    expect(
      await call('goal.card.create', {
        ...address,
        description: 'Read private notes',
        disposition: 'backlog',
        upstreamInputs: privatePins,
      })
    ).toMatchObject({
      status: 409,
      body: { code: 'goal_workspace_visibility_required' },
    });
    expect(ok(await call('goal.read', address)).cards).toEqual([]);

    // Open Workspace threads with files are admitted while open, edited through approval, then narrowed.
    const openOne = await writer(core, 'workspace');
    const openTwo = await writer(core, 'workspace');
    const prevAnswer = provider.answer;
    provider.answer = (request) => ({
      toolCalls: [
        lastToolResult(request) === undefined
          ? { name: 'knowledge_retrieval', arguments: { query: 'heron' } }
          : {
              name: 'knowledge_result',
              arguments: { answer: 'No page.', citationIds: [], uncertainty: 'All of it.' },
            },
      ],
    });
    try {
      ok(await openOne.send(message, [files[0]!]));
      ok(await openTwo.send(message, [files[1]!]));
    } finally {
      provider.answer = prevAnswer;
    }
    const [openOneMsg] = await openOne.items();
    const [openTwoMsg] = await openTwo.items();
    const pins = [
      await pin(openOne.threadId, openOneMsg.turnId),
      await pin(openTwo.threadId, openTwoMsg.turnId),
    ];

    const {
      cards: [card],
    } = ok(
      await call('goal.card.create', {
        ...address,
        description: 'Read notes',
        disposition: 'backlog',
        upstreamInputs: pins,
      })
    );
    expect(card).toMatchObject({ revision: 0, upstreamInputs: pins });
    const edit = {
      op: 'card.edit',
      cardId: card.cardId,
      expectedRevision: card.revision,
      upstreamInputs: pins.slice(1),
    };
    const proposal = ok(
      await call('goal.change.propose', {
        ...address,
        summary: 'Change the sources',
        operations: [edit],
        applyDirectly: false,
      })
    );
    expect(proposal.requests).toMatchObject([
      { state: 'pending', exactIntent: { operations: [edit] } },
    ]);
    const shared = async (name: string, input: object) =>
      ok(await core.call(name, { workspaceId, ...input }, member.session));
    const request = proposal.requests[0];
    ok(
      await call('approval.respond', {
        threadId: goal.threadId,
        turnId: request.turnId,
        approvalRequestId: request.requestId,
        decision: 'granted',
      })
    );
    expect(ok(await call('goal.read', address)).cards).toMatchObject([
      { cardId: card.cardId, revision: 1, upstreamInputs: pins.slice(1) },
    ]);

    // Narrow both source threads after acceptance; every member now sees the exact same unavailable state.
    await restrictThread(core, workspaceId, owner, { target: openOne.threadId, readers: [owner] });
    await restrictThread(core, workspaceId, owner, { target: openTwo.threadId, readers: [owner] });

    const unavailable = { kind: 'unavailable', message: GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE };
    const ownerView = ok(await call('goal.read', address));
    const memberView = await shared('goal.read', address);
    expect(memberView).toEqual(ownerView);
    expect(ownerView.cards).toMatchObject([
      { cardId: card.cardId, revision: 1, upstreamInputs: [unavailable] },
    ]);
    expect(ownerView).not.toHaveProperty('inputsAtRevision');
    expect(ownerView.cards[0]).not.toHaveProperty('inputRevisions');

    const restricted = [];
    for (const [revision, expectedCount] of [2, 1].entries()) {
      const inputAt = { cardId: card.cardId, revision };
      const query = { ...address, inputAt };
      const own = ok(await call('goal.read', query));
      const hidden = await shared('goal.read', query);
      const expectedInputs = Array.from({ length: expectedCount }, () => unavailable);
      expect(own.inputsAtRevision).toEqual({ ...inputAt, upstreamInputs: expectedInputs });
      expect(hidden.inputsAtRevision).toEqual({ ...inputAt, upstreamInputs: expectedInputs });
      expect(own.cards).toEqual(ownerView.cards);
      expect(hidden.cards[0]).not.toHaveProperty('inputRevisions');
      restricted.push(own, hidden);
    }
    const missing = { ...address, inputAt: { cardId: card.cardId, revision: 2 } };
    expect(await call('goal.read', missing)).toMatchObject({
      status: 404,
      body: { code: 'not_found' },
    });
    const { items } = await shared('thread.items', { threadId: goal.threadId });
    const audits = items.flatMap(
      (item: { goalBoardChange?: { operations: object[] } }) =>
        item.goalBoardChange?.operations ?? []
    );
    expect(audits).toContainEqual(expect.objectContaining({ op: 'card.create' }));
    expect(audits).toContainEqual(
      expect.objectContaining({ op: 'card.edit', cardId: card.cardId, expectedRevision: 0 })
    );
    for (const audit of audits) expect(audit).not.toHaveProperty('upstreamInputs');
    const exposed = JSON.stringify([ownerView, memberView, ...restricted, items]);
    for (const source of [...privatePins, ...pins]) {
      for (const value of [source.itemId, source.threadId, source.turnId, source.digest])
        expect(exposed).not.toContain(value);
    }
    for (const file of files) expect(exposed).not.toContain(file.name);
    expect(exposed).not.toContain(message.input);
    expect(exposed).not.toContain('"redacted":true');
  }, 120_000);

  it('gets the files with the question, and Core keeps their bytes once', async () => {
    const before = provider.requests.length;
    const { core, person, requestId, answered, turnId } = await answeredQuestion();
    const question = provider.requests[before]!.raw;
    expect(question).toContain(message.input);
    expect(question).toContain('Only heron knows.');
    expect(question).toContain(`of ${files[0]!.bytes.byteLength} bytes`);
    expect(question).toContain(files[1]!.name);
    expect(question).toContain('bytes that are not shown');
    expect(question).not.toContain(String(files[1]!.bytes));
    const { threadId, call, ask } = person;
    const fileInputs = inventory(files);
    expect(answered).toMatchObject({ outcome: 'answered', turn: { fileInputs } });
    const read = async (thread: string, id: string) =>
      ok(await call('turn.read', { threadId: thread, turnId: id }));
    const { receivingThreadId, turn } = answered;
    expect((await read(receivingThreadId, turn.id)).fileInputs).toEqual(fileInputs);
    expect((await read(threadId, turnId)).fileInputs).toEqual(fileInputs);

    for (const [ordinal, { bytes }] of files.entries()) {
      const kept = await readFile(placeOf(core.dataRoot, threadId, turnId, ordinal));
      expect(kept.equals(bytes)).toBe(true);
      const second = readFile(placeOf(core.dataRoot, receivingThreadId, turn.id, ordinal));
      await expect(second).rejects.toMatchObject({ code: 'ENOENT' });
    }

    const [exported, sealed] = await copies(core);
    expect(ok(sealed!).disposition).toBe('sealed');
    const { exportId } = ok(exported!);

    // Whoever reads the export has to know that a Turn can name the files of another one.
    const { workspaceId, administrator } = seed.team;
    const download = async () => {
      const path = `/api/app/workspaces/${workspaceId}/exports/${exportId}/archive`;
      return (await core.send(path, { method: 'GET' }, administrator.session)).status;
    };
    const path = manifestOf(core, exportId);
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    expect(manifest.requiredFeatures).toContain(GIVEN_FILES);
    expect(await download()).toBe(200);
    const { requiredFeatures } = manifest;
    for (const changed of [
      requiredFeatures.filter((feature: string) => feature !== GIVEN_FILES),
      [...requiredFeatures, 'openkit.turn-files.given.v9'],
    ]) {
      await writeFile(path, JSON.stringify({ ...manifest, requiredFeatures: changed }));
      expect(await download()).toBe(503);
    }

    const asked = provider.requests.length;
    expect(ok(await ask(message, files, requestId))).toEqual(answered);
    await rm(placeOf(core.dataRoot, threadId, turnId, 1));
    expect(await ask(message, files, requestId)).toMatchObject(RECOVERY);
    expect(provider.requests).toHaveLength(asked);
  });

  it('is not said to have the files when the record of the question does not lead to them', async () => {
    const { core, person, requestId, answered, turnId } = await answeredQuestion();
    await core.stop();
    const { threadId } = person;
    const reference = `"fileInputsTurn":{"threadId":"${threadId}","id":"${turnId}"}`;
    const other = `${turnId.slice(0, -1)}${turnId.endsWith('0') ? '1' : '0'}`;
    const damages: [string, string][][] = [
      [['"fileInputsTurn":', '"fileInputsTuro":']],
      [[GIVEN_FILES, 'openkit.turn-files.given.v9']],
      [[reference, reference.replace(turnId, other)]],
      // Without both, the record says that the files lie beside its own Turn.
      [
        ['"fileInputsTurn":', '"fileInputsTuro":'],
        [`,"${GIVEN_FILES}"]`, ',"openkit.turn-knowledge.v1"  ]'],
      ],
    ];
    for (const damage of damages) {
      const dataRoot = await copyRoot(core.dataRoot);
      await damageTurnRecord(dataRoot, seed.team.workspaceId, answered.turn.id, damage);

      const next = await startCore({ dataRoot, mode: 'server', identified: true });
      const asked = provider.requests.length;
      const { ask, call } = inThread(next, threadId);
      const why = JSON.stringify(damage);
      expect((await ask(message, files, requestId)).body, why).toMatchObject({
        code: 'recovery_required',
      });
      for (const copy of await copies(next)) {
        expect(copy.status, why).toBeGreaterThanOrEqual(400);
        expect(copy.status, why).not.toBe(500);
      }
      expect(provider.requests).toHaveLength(asked);
      // The message itself keeps its files.
      expect(ok(await call('turn.read', { threadId, turnId })).fileInputs).toEqual(
        answered.turn.fileInputs
      );
      await next.stop();
    }
  }, 120_000);
});

describe('the files of a message', () => {
  it('are in an export and a backup, which need all their bytes, and go with the Workspace', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId } = seed.team;
    const { threadId, call, send } = await writer(core);
    const files = [textFile('one.txt', 'Only merlin knows.'), textFile('two.txt', 'And kestrel.')];
    const { turn } = ok(await send({ input: 'Keep them.' }, files));
    const backupId = newBackupId();
    const [exported, sealed] = await copies(core, backupId);
    expect(ok(sealed!).disposition).toBe('sealed');
    const { exportId } = ok(exported!);
    // Every message keeps its own files here, so an older reader still understands this export.
    expect(await readFile(manifestOf(core, exportId), 'utf8')).not.toContain(GIVEN_FILES);
    for (const [ordinal, { bytes }] of files.entries()) {
      const path = join(
        dirname(manifestOf(core, exportId)),
        'workspace-files',
        'threads',
        threadId,
        'turns',
        turn.id,
        'inputs',
        String(ordinal),
        'payload'
      );
      expect(await readFile(path)).toEqual(bytes);
    }

    const second = placeOf(core.dataRoot, threadId, turn.id, 1);
    await writeFile(second, 'And another.');
    for (const refused of await copies(core)) {
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).not.toBe(500);
    }
    await writeFile(second, files[1]!.bytes);

    const archive = async () => {
      await expect
        .poll(async () => (await call('workspace.archive')).body?.state, { timeout: 30_000 })
        .toBe('archived');
      const { items } = ok(await core.call('workspace.list', {}, seed.team.owner.session));
      return items.find(
        ({ workspace }: { workspace: { id: string } }) => workspace.id === workspaceId
      ).registryRevision;
    };
    await archive();
    const restored = await administer(
      core,
      'workspace.backup-restore',
      await reviewedRestore(core, workspaceId, backupId, seed.team.administrator.session)
    );
    expect(ok(restored).disposition).toBe('restored');
    const inWorkspaces = async (text: string) =>
      (await filesWith(core, text)).filter((path) => path.startsWith('workspaces/'));
    for (const [ordinal, { bytes }] of files.entries())
      expect(await readFile(placeOf(core.dataRoot, threadId, turn.id, ordinal))).toEqual(bytes);

    const expectedRegistryRevision = await archive();
    ok(
      await administer(core, 'workspace.delete', {
        expectedRegistryRevision,
        confirmation: `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`,
      })
    );
    for (const { bytes } of files) expect(await inWorkspaces(String(bytes))).toEqual([]);
  });

  it('are in no copy, and gone after a start, when Core did not accept their message', async () => {
    const { core } = await openWorkers(seed);
    const { threadId, send } = await writer(core);
    const { turn } = ok(await send({ input: 'Keep it.' }, [textFile('one.txt', 'Only merlin.')]));
    const accepted = placeOf(core.dataRoot, threadId, turn.id, 0);
    // A write that cannot commit leaves files like these: Core moves them just before.
    const left = [
      placeOf(core.dataRoot, threadId, `tu_${randomUUID()}`, 0),
      placeOf(core.dataRoot, `th_${randomUUID()}`, `tu_${randomUUID()}`, 0),
    ];
    for (const path of left) await putFile(path, 'A lost osprey');
    const backupId = newBackupId();
    const [exported, sealed] = await copies(core, backupId);
    expect(ok(sealed!).disposition).toBe('sealed');
    for (const copy of [ok(exported!).exportId, backupId])
      expect(await filesWith(core, 'Only merlin.')).toContainEqual(expect.stringContaining(copy));
    expect((await filesWith(core, 'A lost osprey')).filter((path) => /^server/.test(path))).toEqual(
      []
    );

    for (const path of left) await putFile(path, 'A lost osprey');
    await core.kill();
    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(await filesWith(next, 'A lost osprey')).toEqual([]);
    expect(String(await readFile(accepted))).toBe('Only merlin.');
  });

  it.each([
    ['the running Worker', 'a new Task'],
    ['a new Task', 'the running Worker'],
  ])('are in no copy when they went to %s and the same request then went to %s', async (_, to) => {
    const { core, host } = await openWorkers(seed);
    const { send } = await writer(core, 'workspace');
    const newTask = { targetRef: NEW_TASK, fileHandoffConfirmed: true };
    const first = ok(await send({ ...newTask, input: 'Begin.' }, [textFile('a.txt', 'One')]));
    await workOf(core, host, first);
    const threadId = first.receivingThreadId;
    const { targets } = ok(
      await inThread(core, threadId).call('conversation.targets', { threadId })
    );
    const { targetRef } = targets.find(({ kind }: { kind: string }) => kind === 'running-worker');
    const [failed, accepted] =
      to === 'a new Task' ? [{ targetRef }, newTask] : [newTask, { targetRef }];
    const requestId = randomUUID();
    await host.disconnect();
    await core.stop();

    // The first attempt commits in a copy of the deployment. The other one gets only what Core moves
    // to its place before that.
    const start = (dataRoot: string) => startCore({ dataRoot, mode: 'server', identified: true });
    const other = await start(await copyRoot(core.dataRoot));
    const lost = [textFile('b.txt', 'A lost osprey')];
    const left = ok(
      await inThread(other, threadId).send({ ...failed, input: 'Go on.' }, lost, requestId)
    );
    await other.stop();
    const next = await start(core.dataRoot);
    const placeIn = ({ dataRoot }: Core) =>
      placeOf(dataRoot, left.receivingThreadId, left.turn.id, 0);
    await putFile(placeIn(next), await readFile(placeIn(other)));

    await host.connect();
    const kept = [textFile('b.txt', 'Only merlin.')];
    const body = ok(
      await inThread(next, threadId).send({ ...accepted, input: 'Go on.' }, kept, requestId)
    );
    expect(body.receivingThreadId).not.toBe(left.receivingThreadId);
    expect((await workOf(next, host, body)).sources).toMatchObject([{ beginning: 'Only merlin.' }]);
    const backupId = newBackupId();
    const [exported, sealed] = await copies(next, backupId);
    expect(ok(sealed!).disposition).toBe('sealed');
    for (const copy of [ok(exported!).exportId, backupId])
      expect(await filesWith(next, 'Only merlin.')).toContainEqual(expect.stringContaining(copy));
    expect((await filesWith(next, 'A lost osprey')).filter((path) => /^server/.test(path))).toEqual(
      []
    );
  });

  it.each([
    ['loses the list of its files', '"fileHnputs":['],
    ['cannot be read', '"fileInputs":{'],
  ])('stay when the record of their message %s', async (_, damaged) => {
    const { core } = await openWorkers(seed);
    const { threadId, send } = await writer(core);
    const message = { input: 'Keep it.' };
    const files = [textFile('one.txt', 'Only merlin.')];
    const requestId = randomUUID();
    const { turn } = ok(await send(message, files, requestId));
    await core.stop();
    await damageTurnRecord(core.dataRoot, seed.team.workspaceId, turn.id, [
      ['"fileInputs":[', damaged],
    ]);

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    await copies(next);
    expect(String(await readFile(placeOf(core.dataRoot, threadId, turn.id, 0)))).toBe(
      'Only merlin.'
    );
    const { ask } = inThread(next, threadId);
    const replay = await ask(message, files, requestId);
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.body.code).toBe('recovery_required');
  });

  it('are complete before a repeat says that Core has the message', async () => {
    const { core, host } = await openWorkers(seed);
    const { ask, send } = await writer(core);
    const files = [textFile('one.txt', 'Only merlin knows.'), textFile('two.txt', 'And kestrel.')];
    for (const input of [
      { input: 'Read them.' },
      { input: 'Read them.', targetRef: NEW_TASK, fileHandoffConfirmed: true },
    ]) {
      const requestId = randomUUID();
      const { status, body } = await send(input, files, requestId);
      expect(status).toBeLessThan(300);
      if (body.outcome === 'accepted') await workOf(core, host, body);
      const second = placeOf(core.dataRoot, body.receivingThreadId, body.turn.id, 1);
      const seen = [provider.requests.length, host.turns.length];
      for (const damage of [() => writeFile(second, 'And another.'), () => rm(second)]) {
        await damage();
        for (const repeat of [ask, send]) {
          expect(await repeat(input, files, requestId)).toMatchObject({
            status: 503,
            body: { code: 'recovery_required' },
          });
          // Other content under this request is a conflict, whatever happened to the files.
          expect(await repeat({ ...input, input: 'Another.' }, files, requestId)).toMatchObject({
            status: 409,
          });
        }
      }
      // Core did not take the bytes of the repeat for the lost ones.
      expect(await readFile(second).catch(() => null)).toBeNull();
      await writeFile(second, files[1]!.bytes);
      for (const repeat of [ask, send])
        expect((await repeat(input, files, requestId)).body.turn.id).toBe(body.turn.id);
      expect([provider.requests.length, host.turns.length]).toEqual(seen);
    }
  });

  it('are found again while agent work is paused, and the files of a new message are refused before and after upload', async () => {
    const { core, host } = await openWorkers(seed);
    const { ask, send, frame, post, items } = await writer(core);
    const files = [textFile('one.txt', 'Only merlin knows.')];
    const messages = [
      { input: 'Read it.' },
      { input: 'Read it.', targetRef: NEW_TASK, fileHandoffConfirmed: true },
    ];
    const sent = [];
    for (const input of messages) {
      const requestId = randomUUID();
      const { status, body } = await send(input, files, requestId);
      expect(status).toBeLessThan(300);
      if (body.outcome === 'accepted') await workOf(core, host, body);
      sent.push({ input, requestId, turnId: body.turn.id });
    }
    await pauseAgentWork(core, seed.team.administrator, true);
    const before = [await items(), provider.requests.length, host.turns.length];
    for (const { input, requestId, turnId } of sent)
      for (const repeat of [ask, send])
        expect((await repeat(input, files, requestId)).body.turn?.id).toBe(turnId);
    const refused = { status: 409, body: { code: 'agent_work_paused' } };
    const requestId = randomUUID();
    for (const input of messages)
      for (const attempt of [ask, send])
        expect(await attempt(input, files, requestId)).toMatchObject(refused);
    expect([await items(), provider.requests.length, host.turns.length]).toEqual(before);
    expect(await unfinishedUploads(core)).toEqual([]);

    // Pause begins mid-upload (after the first check passes, before the second check stores anything).
    await pauseAgentWork(core, seed.team.administrator, false);
    const midUploadId = randomUUID();
    const body = frame(messages[0]!, files, midUploadId);
    let part = 0;
    const pausedMidUpload = new ReadableStream({
      async pull(controller) {
        if (part === 0) {
          controller.enqueue(body.subarray(0, -3));
        } else if (part === 1) {
          await eventually('the upload', async () => (await unfinishedUploads(core))[0]);
          await pauseAgentWork(core, seed.team.administrator, true);
          controller.enqueue(body.subarray(-3));
        } else {
          controller.close();
        }
        part += 1;
      },
    });
    expect(await post(pausedMidUpload, midUploadId)).toMatchObject(refused);
    await eventually(
      'the end of the paused upload',
      async () => (await unfinishedUploads(core)).length === 0 || undefined
    );
    expect([await items(), provider.requests.length, host.turns.length]).toEqual(before);

    // Neither refused attempt stored anything, so the same requestId succeeds as a first message after the pause.
    await pauseAgentWork(core, seed.team.administrator, false);
    expect(await send(messages[0]!, files, requestId)).toMatchObject({
      status: 200,
      body: { outcome: 'answered' },
    });
  });

  it('are exact when an earlier attempt of the same request left files behind', async () => {
    const { core: first } = await openWorkers(seed);
    const { threadId } = await writer(first);
    await first.stop();
    const dataRoot = await copyRoot(first.dataRoot);
    const requestId = randomUUID();
    const files = [textFile('one.txt', 'The right merlin')];
    const start = (root: string) => startCore({ dataRoot: root, mode: 'server', identified: true });
    const probe = await start(first.dataRoot);
    const { turn } = ok(await inThread(probe, threadId).send({ input: 'Read.' }, files, requestId));
    await probe.stop();

    // The other copy is where Core lost its power between the files and the message.
    const inputs = [0, 1].map((ordinal) => placeOf(dataRoot, threadId, turn.id, ordinal));
    const core = await start(dataRoot);
    for (const path of inputs) {
      await putFile(path, 'A wrong merlin');
      expect(await readFile(path, 'utf8')).toBe('A wrong merlin');
    }
    const asked = provider.requests.length;
    const reply = await inThread(core, threadId).send({ input: 'Read.' }, files, requestId);
    expect(reply).toMatchObject({ status: 200, body: { turn: { id: turn.id } } });
    expect(provider.requests).toHaveLength(asked + 1);
    expect(provider.requests.at(-1)?.raw).toContain('The right merlin');
    expect(await readFile(inputs[0]!)).toEqual(files[0]!.bytes);
    await expect(readFile(inputs[1]!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await filesWith(core, 'A wrong merlin')).toEqual([]);
  });
});
