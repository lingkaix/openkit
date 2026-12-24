// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Reply,
  runningCore,
  seedTeam,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

afterEach(stopCaseCores);

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

function call(operation: string, input: Readonly<Record<string, unknown>> = {}): Promise<Reply> {
  const { workspaceId, owner } = team;
  return core.call(`knowledge.notebook.${operation}`, { workspaceId, ...input }, owner.session);
}

function content(title: string, text: string): string {
  return page(title, text, { kind: 'workspace', workspaceId: team.workspaceId });
}

function create(baseRevision: string, id: string): Promise<Reply> {
  return call('create', {
    baseRevision,
    path: `${id}.md`,
    summary: `Add ${id}`,
    content: content(`Page ${id}`, `Text ${id}`),
  });
}

/** The current revision and all page facts that a reader of the notebook sees. */
async function notebook() {
  return ok(await call('list'));
}

const ids = ({ pages }: { pages: readonly { readonly id: string }[] }) =>
  pages.map(({ id }) => id).sort();

describe('an edit of the Knowledge notebook', () => {
  it('is applied once and refused once when two edits start from the same revision', async () => {
    // A-FLT-58: a losing edit changes nothing.
    const before = await notebook();
    const replies = await Promise.all(
      ['first', 'second'].map((id) => create(before.notebookRevision, id))
    );
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = replies[0]!.status === 200 ? 'first' : 'second';
    expect(ids(await notebook())).toEqual([...ids(before), winner].sort());
  });

  it('is refused without effect when it starts from an older revision, also after a crash', async () => {
    // A-FLT-58
    ok(await create((await notebook()).notebookRevision, 'kept'));
    const older = (await notebook()).notebookRevision;
    ok(await create(older, 'newer'));
    const current = await notebook();
    const kept = current.pages.find(({ id }: { id: string }) => id === 'kept');
    for (const restarted of [false, true]) {
      if (restarted) {
        await core.kill();
        core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      }
      const edits: readonly [string, Promise<Reply>][] = [
        ['create', create(older, 'late')],
        [
          'update',
          call('update', {
            baseRevision: older,
            changes: [{ path: 'kept.md', content: content('Page kept', 'Overwritten') }],
            summary: 'Overwrite',
          }),
        ],
        [
          'delete',
          call('delete', {
            baseRevision: older,
            path: 'kept.md',
            expectedContentDigest: kept.contentDigest,
            confirmRemoval: true,
            summary: 'Remove',
          }),
        ],
      ];
      for (const [name, edit] of edits) {
        const reply = await edit;
        expect(reply.status, `${name}: ${reply.raw}`).toBe(409);
      }
      expect(await notebook()).toEqual(current);
    }
    ok(await create(current.notebookRevision, 'next'));
  });
});
