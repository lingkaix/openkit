// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { matchExcerpt } from './search-text.js';
import { arrangeConversationPolicy } from './test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from './test-support/core-process.js';
import {
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from './test-support/model-provider-stub.js';
import { importFile } from './test-support/workspace-content.js';

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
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

it('shortens a long text to the part around the match', () => {
  const text = `${'a'.repeat(900)} match ${'b'.repeat(900)}`;
  expect(matchExcerpt(text, 'match')).toMatch(/^…a+ match b+…$/);
  expect(matchExcerpt('short match', 'match')).toBe('short match');
});
