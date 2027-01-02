// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  type Reply,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

const KEPT = { id: 'kept', text: 'Memory wagtail' };
const FORGOTTEN = { id: 'forgotten', text: 'Memory dunnock' };
/** The reads that show a page of Memory while its person keeps it. */
const MEMORY_READS = ['memory.list', 'memory.read', 'memory.search', 'memory.notebook.history'];

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
/** The Memory of the owner while it still held both pages. */
let revision: string;

const call = async (operation: string, input: object, { session }: Person = team.owner) =>
  ok(await core.call(operation, input as Readonly<Record<string, unknown>>, session));

const personalWorkspace = async (person: Person): Promise<string> => {
  const { items } = await call('workspace.list', {}, person);
  const isPersonal = ({ workspace }: { workspace: { kind: string } }) =>
    workspace.kind === 'personal';
  return items.find(isPersonal).workspace.id;
};

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  // A person searches Memory from their own private Thread.
  for (const person of [team.owner, team.member, team.outsider]) {
    const workspaceId = await personalWorkspace(person);
    await call('thread.create', { workspaceId, name: 'Private Thread' }, person);
  }
  const scope = { kind: 'user', userId: team.owner.userId } as const;
  let baseRevision: string | null = null;
  for (const { id: pageId, text } of [KEPT, FORGOTTEN]) {
    const content = page(text, `${text} text`, scope);
    const input = { baseRevision, pageId, summary: `Remember ${text}`, content };
    ({ notebookRevision: baseRevision } = await call('memory.create', input));
  }
  revision = baseRevision!;
});

afterAll(disposeCores);

/** Every public read that can show Memory, as one person sees it. */
async function readMemory(person: Person): Promise<Map<string, Reply>> {
  const workspaceId = await personalWorkspace(person);
  const reads = {
    'memory.list': {},
    'memory.read': { pageId: 'forgotten' },
    'memory.search': { workspaceId, query: 'Memory' },
    'memory.notebook.history': {},
    'app.search': { query: 'Memory' },
  };
  const replies = new Map<string, Reply>();
  for (const [operation, input] of Object.entries(reads))
    replies.set(operation, await core.call(operation, input, person.session));
  return replies;
}

/** The reads that show the text of a page or name it as a result or path. */
const shown = (replies: ReadonlyMap<string, Reply>, { id, text }: typeof KEPT): string[] =>
  [...replies]
    .filter(
      ([, { raw }]) =>
        raw.includes(text) ||
        raw.includes(`"objectId":"${id}"`) ||
        raw.includes(`"id":"${id}"`) ||
        raw.includes(`"${id}.md"`)
    )
    .map(([operation]) => operation);

const historyChangedPaths = (replies: ReadonlyMap<string, Reply>): string[] =>
  (
    replies.get('memory.notebook.history')!.body.revisions as Array<{
      availability: string;
      changedPaths?: string[];
    }>
  )
    .filter((entry) => entry.availability === 'available')
    .flatMap((entry) => entry.changedPaths ?? []);

describe('the Memory of one person', () => {
  it('is shown to that person, and to nobody else', async () => {
    // A-POL-28, A-POL-55
    const ownerSeen = await readMemory(team.owner);
    expect(shown(ownerSeen, FORGOTTEN)).toEqual(expect.arrayContaining(MEMORY_READS));
    expect(historyChangedPaths(ownerSeen)).toEqual(
      expect.arrayContaining(['kept.md', 'forgotten.md'])
    );
    for (const person of [team.member, team.outsider]) {
      const seen = await readMemory(person);
      for (const page of [KEPT, FORGOTTEN]) expect(shown(seen, page)).toEqual([]);
      expect(seen.get('memory.search')!.status).toBe(200);
    }
  });

  it('is gone from every read after that person confirmed that it is forgotten, also after a crash', async () => {
    // A-POL-59, A-STO-98, A-STO-99
    const { notebookRevision: baseRevision } = await call('memory.list', {});
    const preview = await core.call(
      'memory.forget',
      { pageId: 'forgotten', baseRevision },
      team.owner.session
    );
    expect(preview.status).toBe(409);
    expect(preview.body.code).toBe('cascade_confirmation_required');
    const beforeForget = await readMemory(team.owner);
    expect(shown(beforeForget, FORGOTTEN)).toEqual(expect.arrayContaining(MEMORY_READS));
    expect(historyChangedPaths(beforeForget)).toContain('forgotten.md');
    const confirmationDigest = preview.body.details.confirmationDigest as string;
    ok(
      await core.call(
        'memory.forget',
        { pageId: 'forgotten', baseRevision, confirmationDigest },
        team.owner.session,
        randomUUID()
      )
    );

    for (const crash of [false, true]) {
      if (crash) {
        await core.kill();
        core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      }
      const seen = await readMemory(team.owner);
      expect(shown(seen, FORGOTTEN)).toEqual([]);
      expect(historyChangedPaths(seen)).not.toContain('forgotten.md');
      expect(
        (
          seen.get('memory.notebook.history')!.body.revisions as Array<{
            availability: string;
          }>
        ).some((entry) => entry.availability === 'unavailable')
      ).toBe(true);
      expect(shown(seen, KEPT)).toEqual(expect.arrayContaining(['memory.list', 'memory.search']));
      // An earlier revision does not bring it back.
      const { notebookRevision: baseRevision } = await call('memory.list', {});
      await core.call(
        'memory.notebook.restore',
        {
          baseRevision,
          fromRevision: revision,
          pageIds: ['forgotten'],
          summary: `Bring it back ${randomUUID()}`,
        },
        team.owner.session
      );
      const afterRestoreAttempt = await readMemory(team.owner);
      expect(shown(afterRestoreAttempt, FORGOTTEN)).toEqual([]);
      expect(historyChangedPaths(afterRestoreAttempt)).not.toContain('forgotten.md');
    }
  });
});
