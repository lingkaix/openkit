// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { matchExcerpt } from '../search-text.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { importFile, page } from '../test-support/workspace-content.js';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(core, team.administrator.session, provider);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

type Found = { kind: string; id: string; title: string };
const search = async (query: string, person = team.owner): Promise<Found[]> =>
  ok(await core.call('app.search', { query }, person.session)).items;

it('finds the work that a person may read, and nothing of a private Thread of another', async () => {
  const { workspaceId, owner, member, outsider } = team;
  const call = async (operation: string, input: object) =>
    ok(await core.call(operation, { workspaceId, ...input }, owner.session, randomUUID()));
  const shared = await call('thread.create', { name: 'Lapwing survey', visibility: 'workspace' });
  const mine = await call('thread.create', { name: 'Mine' });
  // A long answer is kept in a file, not in its row.
  provider.answer = () => ({ text: `${'Reeds and water. '.repeat(3000)}A LAPWING nests here.` });
  const { turn } = await call('conversation.submit', {
    threadId: mine.id,
    targetRef: 'internal-role:assistant',
    input: 'Where is the lapwing?',
  });
  const file = { title: 'Lapwing notes', bytes: 'Seen at dawn.' };
  const { artifactId } = ok(await importFile(core, workspaceId, file, owner.session));

  const found = await search('lapwing');
  const ids = (items: Found[]) => items.map(({ kind, id }) => `${kind} ${id}`).sort();
  const [question, answer] = turn.items as { id: string }[];
  const visible = [`artifact ${artifactId}`, `thread ${shared.id}`];
  // The preview of the owner's own Thread is their question.
  const own = [`thread ${mine.id}`, `item ${question!.id}`, `item ${answer!.id}`];
  expect(ids(found)).toEqual([...visible, ...own].sort());
  const title = found.find(({ id }) => id === answer!.id)!.title;
  expect(title).toContain('A LAPWING nests here.');
  expect(title.length).toBeLessThan(250);

  expect(ids(await search('Lapwing', member))).toEqual(visible.sort());
  expect(await search('lapwing', outsider)).toEqual([]);
  expect(await search('   ')).toEqual([]);
  const { name } = await call('workspace.read', {});
  expect(ids(await search(name))).toContain(`workspace ${workspaceId}`);
});

it('matches mixed-case separated words, quoted whole words, unclosed quotes, and refuses oversized queries', async () => {
  const { workspaceId, member } = team;
  const call = async (operation: string, input: object) =>
    ok(await core.call(operation, { workspaceId, ...input }, member.session, randomUUID()));
  const deployThread = await call('thread.create', {
    name: 'Deploy plan',
    visibility: 'private',
  });
  provider.answer = () => ({ text: 'Only shipping logs here, nothing pinned.' });
  const { turn: shippingTurn } = await call('conversation.submit', {
    threadId: deployThread.id,
    targetRef: 'internal-role:assistant',
    input: 'Check shipping progress.',
  });
  provider.answer = () => ({ text: 'Shipping and spinning checks passed; please pin this build.' });
  const { turn: deployTurn } = await call('conversation.submit', {
    threadId: deployThread.id,
    targetRef: 'internal-role:assistant',
    input: "Let's deploy PostgreSQL 17 on Friday with pg_dump backups.",
  });
  const [deployQuestion, deployAnswer] = deployTurn.items as { id: string }[];
  const [, shippingAnswer] = shippingTurn.items as { id: string }[];

  // Separated mixed-case words match messages and can span Thread name + preview.
  const separated = await search('PostgreSQL Friday', member);
  expect(separated.map(({ kind, id }) => `${kind} ${id}`)).toContain(`item ${deployQuestion!.id}`);
  const acrossFields = await search('plan PostgreSQL', member);
  expect(acrossFields.map(({ kind, id }) => `${kind} ${id}`)).toContain(
    `thread ${deployThread.id}`
  );
  // A quoted phrase never bridges Thread name + preview across the field boundary.
  expect((await search('"plan let\'s"', member)).map(({ id }) => id)).not.toContain(
    deployThread.id
  );

  // Quoted whole word matches "pin" without matching "shipping", "spinning", or "pinned".
  const quotedPin = await search('"pin"', member);
  expect(quotedPin.map(({ id }) => id)).toContain(deployAnswer!.id);
  expect(quotedPin.map(({ id }) => id)).not.toContain(shippingAnswer!.id);

  // Original query casing reaches the Unicode matcher (e.g. dotted capital İ in "İstanbul").
  const istanbulMsg = await call('thread.message-append', {
    threadId: deployThread.id,
    text: 'Schedule the İstanbul rollout for Tuesday.',
  });
  expect((await search('İstanbul', member)).map(({ id }) => id)).toContain(istanbulMsg.itemId);

  // Knowledge pages use the same shared matcher (mixed-case words, quoted whole words, Unicode).
  const nb = ok(await core.call('knowledge.notebook.list', { workspaceId }, team.owner.session));
  const pinPage = ok(
    await core.call(
      'knowledge.notebook.create',
      {
        workspaceId,
        baseRevision: nb.notebookRevision,
        path: 'release-pin.md',
        summary: 'Add release pin page',
        content: page(
          'Release Pin Guide',
          'Please pin this build before the İstanbul deployment on Friday.',
          { kind: 'workspace', workspaceId }
        ),
      },
      team.owner.session,
      randomUUID()
    )
  );
  ok(
    await core.call(
      'knowledge.notebook.create',
      {
        workspaceId,
        baseRevision: pinPage.notebookRevision,
        path: 'shipping-notes.md',
        summary: 'Add shipping notes page',
        content: page('Shipping Notes', 'Shipping and spinning steps; older builds stay pinned.', {
          kind: 'workspace',
          workspaceId,
        }),
      },
      team.owner.session,
      randomUUID()
    )
  );
  const quotedKnowledge = (await search('"pin"', member)).filter(
    ({ kind }) => kind === 'knowledge'
  );
  expect(quotedKnowledge.map(({ id }) => id)).toEqual(['release-pin']);
  expect(
    (await search('Guide Friday', member))
      .filter(({ kind }) => kind === 'knowledge')
      .map(({ id }) => id)
  ).toEqual(['release-pin']);
  expect(
    (await search('İstanbul', member))
      .filter(({ kind }) => kind === 'knowledge')
      .map(({ id }) => id)
  ).toEqual(['release-pin']);

  // Open quote behaves as plain words until closed; quote-only queries return empty.
  const openQuote = await search('"deploy postgre', member);
  expect(openQuote.map(({ id }) => id)).toContain(deployQuestion!.id);
  for (const blank of ['""', '"   "', '"', '"""']) {
    expect(await search(blank, member)).toEqual([]);
  }

  // Bounds (> 256 characters or > 32 terms) are refused explicitly rather than silently truncated.
  const tooLong = await core.call('app.search', { query: 'a'.repeat(257) }, member.session);
  expect(tooLong.status, tooLong.raw).toBe(400);
  expect(tooLong.body.code).toBe('invalid_request');
  const tooManyTerms = await core.call(
    'app.search',
    { query: Array.from({ length: 33 }, (_, i) => `t${i}`).join(' ') },
    member.session
  );
  expect(tooManyTerms.status, tooManyTerms.raw).toBe(400);
  expect(tooManyTerms.body.code).toBe('invalid_request');
});

it('returns newest hits first across messages, Threads, and Artifacts, marks truncated only over 50 readable hits, and finds messages beyond 8 file-backed pages', async () => {
  const { workspaceId, owner, member } = team;
  const call = async (operation: string, input: object, person = owner) =>
    ok(await core.call(operation, { workspaceId, ...input }, person.session, randomUUID()));

  const before = ok(await core.call('app.search', { query: 'lapwing' }, owner.session));
  expect(before.truncated).toBeUndefined();

  // Seed an older match, 136 spilled-to-file (~65.5 KiB each, ~8.9 MiB) non-matching messages,
  // and a newest match: app.search scans off-Main without the old 8-page cutoff and finds both.
  const archive = await call('thread.create', { name: 'Archive', visibility: 'workspace' });
  const olderMatch = await call('thread.message-append', {
    threadId: archive.id,
    text: 'Lantern lighthouse older entry before bulk archive.',
  });
  const padding = 'Archive padding without target words. '.repeat(1_720);
  for (let i = 0; i < 136; i += 1) {
    await call('thread.message-append', {
      threadId: archive.id,
      text: `Bulk ${i}: ${padding}`,
    });
  }
  const newestMatch = await call('thread.message-append', {
    threadId: archive.id,
    text: 'Lantern lighthouse newest entry after bulk archive.',
  });

  const acrossBulk = ok(
    await core.call('app.search', { query: 'Lantern lighthouse' }, owner.session)
  );
  const acrossBulkIds = acrossBulk.items
    .filter(({ kind }: { kind: string }) => kind === 'item')
    .map(({ id }: { id: string }) => id);
  expect(acrossBulkIds).toEqual([newestMatch.itemId, olderMatch.itemId]);
  expect(acrossBulk.truncated).toBeUndefined();

  // 50 matching messages return all 50 newest-first without truncation; the 51st triggers truncated
  // and drops the oldest match. Private unreadable matches of another user never trigger truncated.
  const capThread = await call('thread.create', { name: 'Cap log', visibility: 'workspace' });
  const capIds: string[] = [];
  for (let i = 1; i <= 50; i += 1) {
    const appended = await call('thread.message-append', {
      threadId: capThread.id,
      text: `KestrelCapMsg marker number ${i}.`,
    });
    capIds.push(appended.itemId);
  }
  const exact50 = ok(await core.call('app.search', { query: 'KestrelCapMsg' }, owner.session));
  const exact50Items = exact50.items.filter(({ kind }: { kind: string }) => kind === 'item');
  expect(exact50Items.map(({ id }: { id: string }) => id)).toEqual([...capIds].reverse());
  expect(exact50.truncated).toBeUndefined();

  const hiddenPrivate = await call(
    'thread.create',
    { name: 'Hidden private cap', visibility: 'private' },
    member
  );
  for (let i = 1; i <= 10; i += 1) {
    await call(
      'thread.message-append',
      { threadId: hiddenPrivate.id, text: `KestrelCapMsg private secret ${i}.` },
      member
    );
  }
  const stillExact50ForOwner = ok(
    await core.call('app.search', { query: 'KestrelCapMsg' }, owner.session)
  );
  expect(
    stillExact50ForOwner.items.filter(({ kind }: { kind: string }) => kind === 'item')
  ).toHaveLength(50);
  expect(stillExact50ForOwner.truncated).toBeUndefined();

  const newest51 = await call('thread.message-append', {
    threadId: capThread.id,
    text: 'KestrelCapMsg marker number 51.',
  });
  const over50 = ok(await core.call('app.search', { query: 'KestrelCapMsg' }, owner.session));
  const over50ItemIds = over50.items
    .filter(({ kind }: { kind: string }) => kind === 'item')
    .map(({ id }: { id: string }) => id);
  expect(over50ItemIds).toHaveLength(50);
  expect(over50ItemIds[0]).toBe(newest51.itemId);
  expect(over50ItemIds).not.toContain(capIds[0]);
  expect(over50.truncated).toBe(true);

  // 51 matching Threads return the 50 newest and truncated: true.
  const threadIds: string[] = [];
  for (let i = 1; i <= 51; i += 1) {
    const created = await call('thread.create', {
      name: `OspreyThreadCap ${i}`,
      visibility: 'workspace',
    });
    threadIds.push(created.id);
  }
  const threadOver50 = ok(
    await core.call('app.search', { query: 'OspreyThreadCap' }, owner.session)
  );
  const foundThreadIds = threadOver50.items
    .filter(({ kind }: { kind: string }) => kind === 'thread')
    .map(({ id }: { id: string }) => id);
  expect(foundThreadIds).toHaveLength(50);
  expect(foundThreadIds[0]).toBe(threadIds.at(-1));
  expect(foundThreadIds).not.toContain(threadIds[0]);
  expect(threadOver50.truncated).toBe(true);

  // 51 matching Artifacts return the 50 newest and truncated: true.
  const artifactIds: string[] = [];
  for (let i = 1; i <= 51; i += 1) {
    const imported = ok(
      await importFile(
        core,
        workspaceId,
        { title: `CurlewArtifactCap ${i}`, bytes: `Body ${i}` },
        owner.session
      )
    );
    artifactIds.push(imported.artifactId);
  }
  const artifactOver50 = ok(
    await core.call('app.search', { query: 'CurlewArtifactCap' }, owner.session)
  );
  const foundArtifactIds = artifactOver50.items
    .filter(({ kind }: { kind: string }) => kind === 'artifact')
    .map(({ id }: { id: string }) => id);
  expect(foundArtifactIds).toHaveLength(50);
  expect(foundArtifactIds[0]).toBe(artifactIds.at(-1));
  expect(foundArtifactIds).not.toContain(artifactIds[0]);
  expect(artifactOver50.truncated).toBe(true);
});

it('shortens a long text to the part around the match', () => {
  const text = `${'a'.repeat(900)} match ${'b'.repeat(900)}`;
  expect(matchExcerpt(text, 'match')).toMatch(/^…a+ match b+…$/);
  expect(matchExcerpt('short match', 'match')).toBe('short match');
});
