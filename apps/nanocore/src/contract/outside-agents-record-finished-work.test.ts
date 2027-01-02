// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, watch } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  removeMember,
  SERVER_RUNTIME_KEY,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  closeAgents,
  connectAgent,
  type Issue,
  issueToken,
  type OutsideAgent,
} from '../test-support/outside-agent.js';
import { contentDigest, importFile } from '../test-support/workspace-content.js';

/** Most bytes of one message, and of one file inside a request. */
const MESSAGE_BYTES = 65_536;
const FILE_BYTES = 1_048_576;

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let core: Core;
let workspaceId: string;
/** Agents of two people who both write in the Workspace, and one that may only read. */
let writer: OutsideAgent;
let colleague: OutsideAgent;
let reader: OutsideAgent;

async function agentOf(at: Core, person: Person, scope: Issue = {}) {
  const { token } = await issueToken(at, team.administrator, person, {
    scope: 'workspace',
    workspaceIds: [workspaceId],
    ...scope,
  });
  return await connectAgent(at, token);
}

/** One operation of a person in OpenKit itself. */
const own = async (person: Person, operation: string, input: Issue) =>
  ok(await core.call(operation, { workspaceId, ...input }, person.session));

const openThread = async (name: string, visibility = 'workspace', person = team.owner) =>
  (await own(person, 'thread.create', { name, visibility })).id as string;

const append = (agent: OutsideAgent, threadId: string, text: string, requestId = randomUUID()) =>
  agent.call('thread.message-append', { workspaceId, threadId, text }, requestId);

const itemsOf = async (agent: OutsideAgent, threadId: string) =>
  (await agent.read('thread.items', { workspaceId, threadId })).answer.items;

/** A file as it travels inside a request. */
function inline(title: string, bytes: Uint8Array, changed: Issue = {}) {
  return {
    workspaceId,
    title,
    mediaType: 'application/octet-stream',
    byteLength: bytes.byteLength,
    contentDigest: contentDigest(bytes),
    contentBase64: Buffer.from(bytes).toString('base64'),
    ...changed,
  };
}

const deposit = (agent: OutsideAgent, file: Issue, requestId = randomUUID()) =>
  agent.call('artifact.import-inline', file, requestId);

const fileOf = (agent: OutsideAgent, artifactId: string, artifactVersion = 1) =>
  agent.read('artifact.file-read', { workspaceId, artifactId, artifactVersion });

/** The names of the files that the Workspace has. */
const titles = async () =>
  (await own(team.owner, 'artifact.list', {})).items.map(({ title }: { title: string }) => title);

beforeAll(async () => {
  team = await seedTeam();
  ({ workspaceId } = team);
  provider = await startModelProvider(() => ({ text: 'Nobody asked me.' }));
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  const setupCore = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setupCore, team.administrator.session, provider);
  await setupCore.stop();
  core = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
  writer = await agentOf(core, team.owner);
  colleague = await agentOf(core, team.member);
  reader = await agentOf(core, team.member, { scope: 'workspace-readonly' });
});

afterAll(async () => {
  await closeAgents();
  await disposeCores();
  await provider?.close();
});

describe('a message about finished work', () => {
  it('is read by a colleague word for word, with its author, and nobody answers it', async () => {
    const threadId = await openThread('Release notes');
    const text = '  I wrote the notes.\r\n\n"Tested" on 界 🚢\u0000\t ';
    const { answer, refused } = await append(writer, threadId, text);
    expect(refused, JSON.stringify(answer)).toBe(false);
    expect(answer).toMatchObject({ threadId });

    const [item, ...others] = await itemsOf(colleague, threadId);
    expect(others).toEqual([]);
    expect(item).toMatchObject({
      id: answer.itemId,
      turnId: answer.turnId,
      type: 'user-message',
      status: 'completed',
      ingress: 'remote-mcp',
      actor: { kind: 'user', id: team.owner.userId },
      text,
    });
    const turnOf = async (turnId: string) =>
      (await colleague.use('turn_read', { workspaceId, threadId, turnId })).answer;
    expect(await turnOf(answer.turnId)).toMatchObject({
      status: 'completed',
      agentId: null,
      error: null,
      externallyInfluenced: true,
    });

    // The Thread takes the next message at once, also from another person.
    const next = (await append(colleague, threadId, 'I read them.')).answer;
    const read = await itemsOf(writer, threadId);
    expect(read.map(({ id }: { id: string }) => id).sort()).toEqual(
      [answer.itemId, next.itemId].sort()
    );
    expect(read.find(({ id }: { id: string }) => id === next.itemId).actor.id).toBe(
      team.member.userId
    );
    // What a person writes in OpenKit itself does not count as written from outside.
    const byHand = await own(team.member, 'thread.message-append', { threadId, text: 'So did I.' });
    expect(await turnOf(byHand.turnId)).toMatchObject({ externallyInfluenced: false });
    expect(provider.requests).toEqual([]);
  });

  it('has a limit in bytes, and a longer one is not shortened', async () => {
    const threadId = await openThread('Long notes');
    const longest = `${'🚢'.repeat(MESSAGE_BYTES / 4 - 1)}abcd`;
    const { answer, refused } = await append(writer, threadId, longest);
    expect(refused, JSON.stringify(answer).slice(0, 300)).toBe(false);
    const address = { workspaceId, threadId, turnId: answer.turnId, itemId: answer.itemId };
    const body = (await colleague.read('thread.item-body', address)).answer;
    expect(body.item.text === longest).toBe(true);
    for (const text of [`${longest}a`, ''])
      expect((await append(writer, threadId, text)).answer.code).toBe('invalid_request');
    expect(await itemsOf(writer, threadId)).toHaveLength(1);
  });

  it('is not taken while work runs, in an archived Thread, or in one that its person cannot see', async () => {
    const archived = await openThread('Old notes');
    await own(team.owner, 'thread.archive', { threadId: archived });
    const hidden = await openThread('Private notes', 'private', team.member);
    const missing = hidden.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
    const refusals: { code: string; message: string }[] = [];
    for (const threadId of [archived, hidden, missing])
      refusals.push((await append(writer, threadId, 'Lost words.')).answer);
    expect(refusals.map(({ code }) => code)).toEqual(['conflict', 'not_found', 'not_found']);
    expect(refusals[1]!.message).toBe(refusals[2]!.message);
    expect(await itemsOf(writer, archived)).toEqual([]);
    expect((await own(team.member, 'thread.items', { threadId: hidden })).items).toEqual([]);

    provider.answer = () => ({ text: 'Wait.', hold: true });
    const { goal } = await own(team.owner, 'goal.create', { intent: 'Load the ship.' });
    await expect.poll(() => provider.requests.length, { timeout: 20_000 }).toBe(1);
    const { answer } = await append(colleague, goal.threadId, 'Lost words.');
    expect(answer.code).toBe('thread_busy');
    expect(JSON.stringify(await itemsOf(writer, goal.threadId))).not.toContain('Lost words.');
  });
});

describe('a file of finished work', () => {
  it.each([
    ['text', Buffer.from('Notes\r\n界 🚢\n')],
    ['bytes', Buffer.from([0, 255, 254, 10, 13, 0, 128])],
    ['nothing', Buffer.alloc(0)],
    ['as much as fits', Buffer.alloc(FILE_BYTES, 0xfb)],
  ])('with %s is read by a colleague byte for byte, with its author', async (name, bytes) => {
    const title = `File with ${name}`;
    const { answer, refused } = await deposit(writer, inline(title, bytes));
    expect(refused, JSON.stringify(answer).slice(0, 300)).toBe(false);
    const read = (await fileOf(colleague, answer.artifactId)).answer;
    expect(Buffer.from(read.contentBase64, 'base64').equals(bytes)).toBe(true);
    expect(read).toMatchObject({
      mediaType: 'application/octet-stream',
      byteLength: bytes.byteLength,
      version: {
        artifactVersion: 1,
        title,
        contentDigest: contentDigest(bytes),
        actor: { kind: 'user', id: team.owner.userId },
      },
    });
  });

  it('is taken only as it is described', async () => {
    const before = await titles();
    const bytes = Buffer.from('Notes!');
    const [text, over] = [bytes.toString('base64'), Buffer.alloc(FILE_BYTES + 1)];
    for (const [title, code, file] of [
      ['too large', 'invalid_request', inline('', over)],
      ['other length', 'invalid_request', inline('', bytes, { byteLength: 5 })],
      [
        'other bytes',
        'source_digest_mismatch',
        inline('', bytes, { contentDigest: contentDigest('x') }),
      ],
      ['line break', 'invalid_request', inline('', bytes, { contentBase64: `${text}\n` })],
      ['no padding', 'invalid_request', inline('', Buffer.from('N'), { contentBase64: 'Tg' })],
      ['loose bits', 'invalid_request', inline('', Buffer.from('N'), { contentBase64: 'Th==' })],
      [
        'web letters',
        'invalid_request',
        inline('', Buffer.from([251, 255, 190]), { contentBase64: '-_--' }),
      ],
    ] as const) {
      const { answer, refused } = await deposit(writer, { ...file, title });
      expect([title, refused, answer.code]).toEqual([title, true, code]);
    }
    expect(await titles()).toEqual(before);
  });

  it('stays the version that the reader names, and a large one is not cut', async () => {
    const threadId = await openThread('Drafts');
    const { artifactId } = (await deposit(writer, inline('Draft', Buffer.from('First')))).answer;
    await own(team.member, 'artifact.version-commit', {
      threadId,
      artifactId,
      expectedArtifactVersion: 1,
      title: 'Draft',
      summary: null,
      content: { format: 'text', body: 'Second' },
    });
    const read = async (artifactVersion: number) => {
      const { answer } = await fileOf(colleague, artifactId, artifactVersion);
      return [answer.version?.actor.id, answer.contentBase64];
    };
    expect(await read(1)).toEqual([team.owner.userId, btoa('First')]);
    expect(await read(2)).toEqual([team.member.userId, btoa('Second')]);
    expect((await fileOf(colleague, artifactId, 3)).answer.code).toBe('not_found');

    const large = { title: 'Large', bytes: 'x'.repeat(FILE_BYTES + 1) };
    const stored = ok(await importFile(core, workspaceId, large, team.owner.session));
    const { answer, refused } = await fileOf(colleague, stored.artifactId);
    expect([refused, answer.code]).toEqual([true, 'file_too_large']);
  });

  it('is there for a colleague only when it is whole', async () => {
    const bytes = Buffer.alloc(FILE_BYTES, 0xfb);
    let hasArrived = false;
    const crates = [1, 2, 3, 4].map((index) => deposit(writer, inline(`Crate ${index}`, bytes)));
    const sent = Promise.all(crates).finally(() => {
      hasArrived = true;
    });
    const seen = new Set<string>();
    for (let isLast = false; !isLast; ) {
      isLast = hasArrived;
      const { items } = (await colleague.read('artifact.list', { workspaceId })).answer;
      for (const { id, title } of items) {
        if (seen.has(id) || !title.startsWith('Crate')) continue;
        const { contentBase64 } = (await fileOf(colleague, id)).answer;
        expect(contentBase64 === bytes.toString('base64')).toBe(true);
        seen.add(id);
      }
    }
    for (const { refused, texts } of await sent) expect(refused, texts[0]).toBe(false);
    expect(seen.size).toBe(crates.length);
  });

  it('is not taken when the server has no space for it, and nothing of it stays', async () => {
    const dataRoot = await copyRoot(team.dataRoot);
    const full = await startCore({ dataRoot, mode: 'server' });
    const current = await readStandingConfig(full, team.administrator.session, SERVER_RUNTIME_KEY);
    await applyStandingConfig(
      full,
      team.administrator.session,
      SERVER_RUNTIME_KEY,
      {
        ...current.document,
        server: { ...(current.document?.server ?? {}), fileReserveBytes: Number.MAX_SAFE_INTEGER },
      },
      current,
      'Set fileReserveBytes to maximum safe integer for no-space test.'
    );
    const agent = await agentOf(full, team.owner);
    const { answer } = await deposit(agent, inline('No space', Buffer.from('Notes')));
    expect(answer.code).toBe('storage_capacity_unavailable');
    expect((await agent.read('artifact.list', { workspaceId })).answer.items).toEqual([]);
    const stagingDir = join(dataRoot, 'workspaces', '.staging');
    expect(existsSync(stagingDir) ? readdirSync(stagingDir) : []).toEqual([]);
    const artifactsDir = join(dataRoot, 'workspaces', workspaceId, 'artifacts');
    expect(existsSync(artifactsDir) ? readdirSync(artifactsDir) : []).toEqual([]);
    await full.stop();
  });
});

describe('finished work that Core dies on', () => {
  it('is there whole or not at all, and once after the agent sends it again', async () => {
    let at = await startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
    const { token } = await issueToken(at, team.administrator, team.owner, {
      scope: 'workspace',
      workspaceIds: [workspaceId],
    });
    const bytes = Buffer.alloc(FILE_BYTES, 0xfb);
    let agent = await connectAgent(at, token);
    const thread = { workspaceId, name: 'Log', visibility: 'workspace' };
    const threadId = ok(await at.call('thread.create', thread, team.owner.session)).id;
    const stagingDir = join(at.dataRoot, 'workspaces', '.staging');
    let interruptedInFlight = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      mkdirSync(stagingDir, { recursive: true });
      const [title, fileId, messageId] = [`Log ${attempt}`, randomUUID(), randomUUID()];
      const send = () => [
        deposit(agent, inline(title, bytes), fileId),
        append(agent, threadId, title, messageId),
      ];
      let stagingObserved!: () => void;
      const staged = new Promise<void>((resolve) => {
        stagingObserved = resolve;
      });
      const watcher = watch(stagingDir, (_event, filename) => {
        if (typeof filename === 'string' && filename.length > 0) stagingObserved();
      });
      const cut = Promise.allSettled(send());
      try {
        // Wait for the upload staging directory to appear rather than sleeping for a fixed clock delay.
        await Promise.race([staged, cut]);
      } finally {
        watcher.close();
      }
      await at.kill();
      const [depositOutcome] = await cut;
      if (depositOutcome?.status === 'rejected') interruptedInFlight = true;
      at = await startCore({ dataRoot: at.dataRoot, mode: 'server' });
      agent = await connectAgent(at, token);

      const files = async () =>
        (await agent.read('artifact.list', { workspaceId })).answer.items.filter(
          (item: { title: string }) => item.title === title
        );
      const messages = async () =>
        (await itemsOf(agent, threadId)).filter(({ text }: { text: string }) => text === title);
      const isWhole = async ({ id }: { id: string }) => {
        const { contentBase64 } = (await fileOf(agent, id)).answer;
        expect(contentBase64 === bytes.toString('base64')).toBe(true);
      };
      const found = await files();
      expect(found.length).toBeLessThanOrEqual(1);
      await Promise.all(found.map(isWhole));
      expect((await messages()).length).toBeLessThanOrEqual(1);

      for (const { refused, texts } of await Promise.all(send()))
        expect(refused, texts[0]).toBe(false);
      const [file, ...others] = await files();
      expect(others).toEqual([]);
      await isWhole(file);
      expect(await messages()).toHaveLength(1);
      if (interruptedInFlight) break;
    }
    expect(interruptedInFlight).toBe(true);
    await at.stop();
  });
});

describe('who records finished work', () => {
  it('is a person who may write, for as long as that person may', async () => {
    const threadId = await openThread('Watch');
    const file = inline('Not mine', Buffer.from('Notes'));
    const before = await titles();
    for (const attempt of [append(reader, threadId, 'Lost words.'), deposit(reader, file)])
      expect((await attempt).refused).toBe(true);

    const leaving = await agentOf(core, team.member);
    expect((await append(leaving, threadId, 'On watch.')).refused).toBe(false);
    await removeMember(core, workspaceId, team.owner, team.member);
    for (const attempt of [append(leaving, threadId, 'Lost words.'), deposit(leaving, file)])
      expect((await attempt).refused).toBe(true);
    const items = await itemsOf(writer, threadId);
    expect(items.map(({ text }: { text: string }) => text)).toEqual(['On watch.']);
    expect(await titles()).toEqual(before);
  });
});
