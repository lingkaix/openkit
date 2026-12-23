// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CONVERSATION_FILE_MEDIA_TYPE } from '@openkit/app-api-schemas';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, copyRoot, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  eventually,
  type OutsideHost,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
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

beforeAll(async () => {
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'I have read it.' });
  seed = await seedWorkers(provider);
  const { dataRoot, administrator, workspaceId } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  const path = join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.workspace.defaultAgentId = WORKER_AGENT;
  await writeFile(path, JSON.stringify(config));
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
  for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || /\.sqlite|\.db/.test(entry.name)) continue;
    const bytes = await readFile(path).catch(() => null);
    if (bytes?.includes(text)) found.push(path.slice(core.dataRoot.length + 1));
  }
  return found;
}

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
    const { core } = await openWorkers(seed);
    const { send } = await writer(core);
    const files = [
      textFile('long.txt', `First line curlew.\n${'word '.repeat(40_000)}last word gadwall`),
      ...Array.from({ length: 300 }, (_, n) => textFile(`note-${n}.txt`, 'x'.repeat(900))),
    ];
    expect((await send({}, files)).status).toBe(200);
    const { raw } = provider.requests.at(-1)!;
    expect(raw).toContain('First line curlew');
    expect(raw).not.toContain('gadwall');
    expect(raw).toContain(`of ${files[0]!.bytes.byteLength} bytes`);
    expect(raw.length).toBeLessThan(200_000);
  });
});

describe('a Worker', () => {
  it('gets the files of a new Task, once the person confirmed that they leave the conversation', async () => {
    const { core, host } = await openWorkers(seed);
    const { ask, send, items } = await writer(core);
    const long = `The door is lapwing.\n${'line\n'.repeat(5000)}`;
    const files = [
      textFile('door notes.txt', long),
      { name: 'door.bin', mediaType: 'image/png', bytes: Buffer.from([0xff, 0xfe, 0, 1]) },
    ];
    const task = { targetRef: NEW_TASK };
    for (const repeat of [ask, send])
      expect(await repeat(task, files)).toMatchObject({
        status: 403,
        body: { code: 'file_handoff_confirmation_required' },
      });
    const confirmed = { ...task, fileHandoffConfirmed: true };
    const requestId = randomUUID();
    expect((await ask(confirmed, files, requestId)).body.code).toBe('file_input_bytes_required');
    expect(await items()).toEqual([]);
    expect(await filesWith(core, 'lapwing')).toEqual([]);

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
        beginning: expect.stringMatching(/^The door is lapwing\.\n/),
        original: files[0]!.bytes,
      },
      { name: 'door.bin', beginning: expect.any(String), original: files[1]!.bytes },
    ]);
    expect(sources[0].beginning.length).toBeLessThan(long.length);
    const { call } = inThread(core, reply.body.receivingThreadId);
    const threads = ok(await call('thread.list')).items;
    expect(
      threads.find(({ id }: { id: string }) => id === reply.body.receivingThreadId)
    ).toMatchObject({ name: 'door notes.txt', visibility: 'workspace' });
    expect((await ask(confirmed, files, requestId)).body.turn.id).toBe(reply.body.turn.id);
    expect(host.turns).toHaveLength(1);
  });

  it('gets the files of the next message in its Thread, and only these', async () => {
    const { core, host } = await openWorkers(seed);
    const { send } = await writer(core, 'workspace');
    const first = await send({ targetRef: NEW_TASK, input: 'Read it.' }, [
      textFile('a.txt', 'One'),
    ]);
    await workOf(core, host, first.body);
    const threadId = first.body.receivingThreadId;
    const here = inThread(core, threadId);
    const { targets } = ok(await here.call('conversation.targets', { threadId }));
    const { targetRef } = targets.find(({ kind }: { kind: string }) => kind === 'running-worker');
    const files = [textFile('b.txt', 'Two'), textFile('b.txt', 'Three'), textFile('c.txt', '')];
    const next = await here.send({ targetRef, input: 'And these.' }, files);
    expect(next).toMatchObject({ status: 202, body: { receivingThreadId: threadId } });
    const { sources } = await workOf(core, host, next.body);
    expect(sources).toEqual(
      files.map(({ name, bytes }) => ({ name, beginning: String(bytes), original: bytes }))
    );
  });

  it('gets every file, also more text than it can take at once', async () => {
    const { core, host } = await openWorkers(seed);
    const { send } = await writer(core, 'workspace');
    // The message leaves room for the beginnings of about fifty files.
    const input = `Read all. ${'word '.repeat(120_000)}`;
    const files = Array.from({ length: 80 }, (_, n) =>
      textFile(`page-${n}.txt`, `Page ${n}. ${'word '.repeat(500)}`)
    );
    const reply = await send({ targetRef: NEW_TASK, input }, files);
    const { sources } = await workOf(core, host, reply.body);
    expect(sources.map(({ original }: { original: Buffer }) => String(original)).sort()).toEqual(
      files.map(({ bytes }) => String(bytes)).sort()
    );
    const isShown = ({ beginning }: { beginning: string }) => beginning.startsWith('Page ');
    expect(sources.some(isShown)).toBe(true);
    expect(sources.every(isShown)).toBe(false);
  });
});

describe('a transfer that is not complete and exact', () => {
  it('leaves no message, no Turn and no file', async () => {
    const { core } = await openWorkers(seed);
    const { threadId, call, frame, post, send, items } = await writer(core);
    const files = [textFile('one.txt', 'First osprey'), textFile('two.txt', 'Second osprey')];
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
    expect(await filesWith(core, 'osprey')).toEqual([]);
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

describe('the files of a message', () => {
  it('are in an export and a backup, which need all their bytes, and go with the Workspace', async () => {
    const { core } = await openWorkers(seed);
    const { workspaceId, administrator } = seed.team;
    const { threadId, call, send } = await writer(core);
    const files = [textFile('one.txt', 'Only merlin knows.'), textFile('two.txt', 'And kestrel.')];
    const { turn } = ok(await send({ input: 'Keep them.' }, files));
    /** Calls one operation of an administrator. It waits while another copy holds the Workspace. */
    const administer = async (operation: string, input: object = {}) => {
      for (;;) {
        const all = { workspaceId, ...input };
        const reply = await core.call(operation, all, administrator.session);
        if (!['workspace_frozen', 'capacity-exceeded'].includes(reply.body?.code)) return reply;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const newBackupId = () => `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
    const copies = (backupId = newBackupId()) =>
      Promise.all([
        administer('workspace.export'),
        administer('workspace.backup-capture', { backupId, purpose: 'backup' }),
      ]);
    const backupId = newBackupId();
    const [exported, sealed] = await copies(backupId);
    expect(ok(sealed!).disposition).toBe('sealed');
    const { exportId } = ok(exported!);
    const stored = (ordinal: number) =>
      join(
        ...[core.dataRoot, 'workspaces', workspaceId],
        'threads',
        threadId,
        'turns',
        turn.id
      ).concat(`/inputs/${ordinal}/payload`);
    for (const { bytes } of files)
      expect(await filesWith(core, String(bytes))).toContainEqual(
        expect.stringMatching(new RegExp(`${exportId}.*/inputs/[01]/payload$`))
      );

    await writeFile(stored(1), 'And another.');
    for (const refused of await copies()) {
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).not.toBe(500);
    }
    await writeFile(stored(1), files[1]!.bytes);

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
    const restored = await administer('workspace.backup-restore', {
      backupId,
      acknowledgeLostSafety: true,
    });
    expect(ok(restored).disposition).toBe('restored');
    const inWorkspaces = async (text: string) =>
      (await filesWith(core, text)).filter((path) => path.startsWith('workspaces/'));
    for (const { bytes } of files) expect(await inWorkspaces(String(bytes))).not.toEqual([]);

    const expectedRegistryRevision = await archive();
    ok(
      await administer('workspace.delete', {
        expectedRegistryRevision,
        confirmation: `permanently-delete-workspace:${workspaceId}:${expectedRegistryRevision}`,
      })
    );
    for (const { bytes } of files) expect(await inWorkspaces(String(bytes))).toEqual([]);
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
    const { workspaceId } = seed.team;
    const inputs = join(
      ...[dataRoot, 'workspaces', workspaceId, 'threads', threadId, 'turns', turn.id, 'inputs']
    );
    for (const ordinal of ['0', '1']) {
      const path = join(inputs, ordinal, 'payload');
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'A wrong merlin');
    }
    const core = await start(dataRoot);
    const asked = provider.requests.length;
    const reply = await inThread(core, threadId).send({ input: 'Read.' }, files, requestId);
    expect(reply).toMatchObject({ status: 200, body: { turn: { id: turn.id } } });
    expect(provider.requests).toHaveLength(asked + 1);
    expect(provider.requests.at(-1)?.raw).toContain('The right merlin');
    expect(await readdir(inputs)).toEqual(['0']);
    expect(await filesWith(core, 'A wrong merlin')).toEqual([]);
  });
});
