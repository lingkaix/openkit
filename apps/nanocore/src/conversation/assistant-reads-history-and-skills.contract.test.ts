// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { openOperator } from '../test-support/stored-credentials.js';

/*
 * The Assistant reads earlier messages and the Skills that its Workspace selected. Each case goes
 * through a conversation: a stand-in model calls the Tool, and the case reads what the Tool gave it.
 */

const SKILL = 'house-rules';
/** The root file of a Skill, with the metadata that the catalog requires. */
const skillFile = (id: string, body: string) =>
  `---\nname: ${id}\ndescription: How this house works.\n---\n${body}\n`;
const PINNED = skillFile(SKILL, 'Leave every room clean.');

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let pinned: string;

type Call = { readonly name: string; readonly arguments: object };
type Json = Record<string, unknown>;

/** Imports one version of a Skill, made of these files, and makes it the current one. */
async function importSkill(operator: Caller, id: string, files: Record<string, string | Buffer>) {
  const { workspaceId } = team;
  const { revision } = ok(await core.call('catalog.read', { workspaceId }, operator));
  const tree = Object.entries(files).map(([path, content]) => ({
    kind: 'file',
    path,
    contentBase64: Buffer.from(content).toString('base64'),
    executable: false,
  }));
  const input = { workspaceId, id, displayName: id, tree, expectedRevision: revision };
  return ok(await core.call('catalog.skill-import', input, operator)).version.digest as string;
}

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId } = team;
  const operator = await openOperator(core, team.administrator);
  pinned = await importSkill(operator, SKILL, {
    'SKILL.md': PINNED,
    'notes/style.md': `Short sentences.\n${'Write plainly. '.repeat(4000)}`,
    'logo.bin': Buffer.from([0, 1, 2, 3]),
    '.env': 'TOKEN=none',
  });
  const { revision } = ok(await core.call('catalog.read', { workspaceId }, operator));
  const pin = {
    workspaceId,
    skillId: SKILL,
    digest: pinned,
    expectedPinDigest: null,
    expectedRevision: revision,
  };
  ok(await core.call('catalog.skill-pin', pin, operator));
  // A later version is the current one, and the pin still chooses the first.
  await importSkill(operator, SKILL, { 'SKILL.md': skillFile(SKILL, 'No rules.') });
  await importSkill(operator, 'other-skill', { 'SKILL.md': skillFile('other-skill', 'Other.') });
  await core.stop();
  const path = join(team.dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.workspace.assistant = { resources: { skillIds: [SKILL, 'skill-that-is-gone'] } };
  await writeFile(path, JSON.stringify(config));
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** A private conversation of this person with the Assistant. */
async function conversation(person: Person) {
  const { workspaceId } = team;
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId, ...input }, person.session);
  const { id: threadId } = ok(await call('thread.create', { name: 'Talk', visibility: 'private' }));
  return {
    threadId,
    say: async (input: string) => {
      ok(
        await call('conversation.submit', { threadId, targetRef: 'internal-role:assistant', input })
      );
    },
    items: async (): Promise<Json[]> => ok(await call('thread.items', { threadId })).items,
  };
}

/**
 * Has the model make one call after the other, each chosen from the result of the call before, and
 * then answer. Returns the results that the model got.
 */
async function ask(
  person: Person,
  next: (results: readonly unknown[]) => Call | null
): Promise<unknown[]> {
  const results: unknown[] = [];
  provider.answer = (request: ModelRequest) => {
    const result = lastToolResult(request);
    if (result !== undefined) results.push(result);
    const call = next(results);
    return call ? { toolCalls: [call] } : { text: 'Done.' };
  };
  await (await conversation(person)).say('Look it up.');
  return results;
}

/** Has the model make these calls, one after the other. */
const calls =
  (name: string, ...inputs: readonly object[]) =>
  (results: readonly unknown[]) => {
    const input = inputs[results.length];
    return input ? { name, arguments: input } : null;
  };

describe('thread.history.read', () => {
  let earlier: Awaited<ReturnType<typeof conversation>>;
  let others: Awaited<ReturnType<typeof conversation>>;

  beforeAll(async () => {
    provider.answer = () => ({ text: 'Noted.' });
    earlier = await conversation(team.owner);
    await earlier.say('The first code word is blue door.');
    await earlier.say('The second code word is blue door again.');
    others = await conversation(team.member);
    await others.say('My own code word is blue door too.');
  });

  const texts = (result: unknown) =>
    ((result as { items: { text: string }[] }).items ?? []).map(({ text }) => text);

  it('finds earlier messages of the person, and none of a conversation that only another person sees', async () => {
    const [found] = await ask(team.owner, calls('thread_history_read', { query: 'blue door' }));
    expect(texts(found).sort()).toEqual([
      'The first code word is blue door.',
      'The second code word is blue door again.',
    ]);
    expect(found).toMatchObject({ next: null });
  });

  it('gives bounded pages, and the next page goes on where the first one ended', async () => {
    const results = await ask(team.owner, (before) => {
      if (before.length >= 3) return null;
      const cursor = (before.at(-1) as { next?: string } | undefined)?.next;
      if (before.length > 0 && !cursor) return null;
      return {
        name: 'thread_history_read',
        arguments: { query: 'blue door', limit: 1, ...(cursor ? { cursor } : {}) },
      };
    });
    const seen = results.flatMap(texts);
    expect(results[0]).toMatchObject({ items: [expect.anything()], next: expect.any(String) });
    expect(seen.sort()).toEqual([
      'The first code word is blue door.',
      'The second code word is blue door again.',
    ]);
  });

  it('reads the exact Items of a range in order, and no range of a conversation of another person', async () => {
    const mine = await earlier.items();
    const theirs = await others.items();
    // A person has one private conversation with the Assistant, so later cases add to it too.
    const rangeOf = (items: Json[], threadId: string, count: number) => ({
      threadId,
      firstItemId: items[0]?.id,
      lastItemId: items[count - 1]?.id,
    });
    const [read, refused] = await ask(
      team.owner,
      calls(
        'thread_history_read',
        { range: rangeOf(mine, earlier.threadId, 4) },
        { range: rangeOf(theirs, others.threadId, 2) }
      )
    );
    expect(texts(read)).toEqual([
      'The first code word is blue door.',
      'Noted.',
      'The second code word is blue door again.',
      'Noted.',
    ]);
    expect(read).toMatchObject({ next: null });
    expect(refused).toMatchObject({ code: 'history_unavailable' });
  });

  it('refuses a read that names neither words nor a range', async () => {
    const [refused] = await ask(team.owner, calls('thread_history_read', {}));
    expect(refused).toMatchObject({ code: 'invalid_tool_input' });
  });
});

describe('skill.read', () => {
  it('lists only the Skills that the Workspace selected for its Assistant', async () => {
    const [listed] = await ask(team.owner, calls('skill_read', {}));
    expect(listed).toMatchObject({ skills: [{ skillId: SKILL, name: SKILL, available: true }] });
    expect((listed as { skills: unknown[] }).skills).toHaveLength(1);
  });

  it('reads the pinned version, and only its safe relative text files', async () => {
    const results = await ask(
      team.owner,
      calls(
        'skill_read',
        { skillId: SKILL },
        { skillId: SKILL, path: 'SKILL.md' },
        { skillId: SKILL, path: 'logo.bin' },
        { skillId: SKILL, path: '.env' },
        { skillId: SKILL, path: '../SKILL.md' },
        { skillId: 'other-skill' }
      )
    );
    const [files, text, binary, hidden, outside, other] = results;
    expect(files).toMatchObject({ skillId: SKILL, digest: pinned });
    expect((files as { files: { path: string }[] }).files.map(({ path }) => path).sort()).toEqual([
      'SKILL.md',
      'logo.bin',
      'notes/style.md',
    ]);
    expect(text).toEqual({
      skillId: SKILL,
      digest: pinned,
      path: 'SKILL.md',
      text: PINNED,
      next: null,
    });
    expect(binary).toMatchObject({ code: 'skill_file_not_text' });
    expect(hidden).toMatchObject({ code: 'skill_file_unavailable' });
    expect(outside).toMatchObject({ code: 'skill_file_unavailable' });
    expect(other).toMatchObject({ code: 'skill_not_selected' });
  });

  it('reads a long file in bounded pages', async () => {
    const results = await ask(team.owner, (before) => {
      const cursor = (before.at(-1) as { next?: string | null } | undefined)?.next;
      if (before.length > 0 && !cursor) return null;
      return {
        name: 'skill_read',
        arguments: { skillId: SKILL, path: 'notes/style.md', ...(cursor ? { cursor } : {}) },
      };
    });
    expect(results.length).toBeGreaterThan(1);
    const text = results.map((result) => (result as { text: string }).text).join('');
    expect(text).toBe(`Short sentences.\n${'Write plainly. '.repeat(4000)}`);
  });
});
