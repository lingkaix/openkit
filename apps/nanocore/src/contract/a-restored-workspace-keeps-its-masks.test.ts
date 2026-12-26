// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openNotebook } from '../test-support/notebook.js';

/*
 * A backup is older than what an administrator decided after it. A restored Workspace shows no page that
 * was masked at the moment of the restore. (A-KNW-28)
 */

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
});
afterAll(disposeCores);

/** Calls one operation, and waits while a backup holds the Workspace. */
async function call(
  operation: string,
  input: object,
  { session }: Person,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, { ...input }, session, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** A Workspace, and the acts of the administrator on its notebook, which it does not have at first. */
async function openEmptyWorkspace(name: string) {
  const { administrator, owner } = team;
  const { id: workspaceId } = ok(await call('workspace.create', { name }, owner));
  const settled: Core = {
    ...core,
    call: (operation, input = {}, session = owner.session) =>
      call(operation, input, { ...owner, session }),
  };
  const notebook = openNotebook(() => settled, workspaceId, owner);
  let taken = 0;
  return {
    notebook,
    async write(pageId: string, body: string) {
      return await notebook.create(pageId, notebook.text(pageId, body));
    },
    /** Masks one page, and answers how the same request is sent again. */
    async mask(pageId: string) {
      const input = {
        ...{ workspaceId, pageId, baseRevision: await notebook.revision() },
        reason: 'It names a partner.',
      };
      const asked = await call('knowledge.notebook.mask', input, administrator);
      const confirmed = { ...input, confirmationDigest: asked.body.details.confirmationDigest };
      const requestId = randomUUID();
      const send = () => call('knowledge.notebook.mask', confirmed, administrator, requestId);
      const first = ok(await send());
      return async () => expect(ok(await send())).toEqual(first);
    },
    async unmask(pageId: string): Promise<string> {
      const input = { workspaceId, pageIds: [pageId] };
      return ok(await call('knowledge.notebook.unmask', input, administrator)).lifted[0]
        .lastRevision;
    },
    async masked(): Promise<readonly string[]> {
      const { masks } = ok(await call('knowledge.notebook.masks', { workspaceId }, administrator));
      return masks.map(({ pageId }: { pageId: string }) => pageId);
    },
    /** Takes a backup, and answers how the Workspace is replaced with it later. */
    async backup() {
      taken += 1;
      const suffix = `${workspaceId.slice(-11)}${taken}`;
      const backup = { workspaceId, backupId: `wsbak_01a29bf6-0000-7000-8000-${suffix}` };
      ok(await call('workspace.backup-capture', { ...backup, purpose: 'backup' }, administrator));
      return async () => {
        ok(await call('workspace.archive', { workspaceId }, owner));
        const input = { ...backup, acknowledgeLostSafety: true };
        const { disposition } = ok(await call('workspace.backup-restore', input, administrator));
        expect(disposition).toBe('restored');
      };
    },
  };
}

/** The same with one page. */
async function openWorkspace(name: string) {
  const workspace = await openEmptyWorkspace(name);
  ok(await workspace.write('ferry', 'The ferry is late.'));
  return workspace;
}

describe('a page that an administrator masked', () => {
  it('stays gone after the restore of a backup from before the mask', async () => {
    const { notebook, backup, mask, masked } = await openWorkspace('Older backup');
    ok(await notebook.create('dock', notebook.text('dock', 'The dock is new.')));
    const shown = await notebook.revision();
    const restore = await backup();
    await mask('ferry');
    await restore();

    expect(await masked()).toEqual(['ferry']);
    expect(await notebook.ids()).toEqual(['dock']);
    for (const operation of ['knowledge.notebook.history', 'knowledge.retrieval']) {
      const input = operation.endsWith('retrieval') ? { query: 'late' } : {};
      expect((await notebook.call(operation, input)).raw).not.toContain('The ferry');
    }
    const back = await notebook.restore('ferry', shown);
    expect(back.status, back.raw).toBeGreaterThanOrEqual(400);
  });

  it('stays gone after the restore of a backup in which the same mask was taken back', async () => {
    const { notebook, backup, mask, unmask, masked } = await openWorkspace('Lifted in the backup');
    await mask('ferry');
    const whileMasked = await backup();
    const lastRevision = await unmask('ferry');
    const afterwards = await backup();
    await whileMasked();
    expect(await masked()).toEqual(['ferry']);

    await afterwards();
    expect(await masked()).toEqual(['ferry']);
    const early = await notebook.restore('ferry', lastRevision);
    expect(early.status, early.raw).toBeGreaterThanOrEqual(400);

    // The administrator can still take it back, and then it is the page that it was.
    ok(await notebook.restore('ferry', await unmask('ferry')));
    expect((await notebook.list()).map(({ content }) => content)).toEqual([
      expect.stringContaining('The ferry is late.'),
    ]);
  });

  it('stays gone after the restore of a backup in which the Workspace had another notebook', async () => {
    const { notebook, backup, write, mask, unmask, masked } =
      await openEmptyWorkspace('Another notebook');
    const withoutNotebook = await backup();
    ok(await write('ferry', 'The ferry is late.'));
    ok(await write('dock', 'The dock is new.'));
    const withFirstNotebook = await backup();
    await withoutNotebook();
    ok(await write('ferry', 'The ferry is early.'));
    await mask('ferry');
    await withFirstNotebook();

    expect(await masked()).toEqual(['ferry']);
    expect(await notebook.ids()).toEqual(['dock']);

    // The mask belongs to the notebook that is there now: it is taken back and made as anywhere else.
    ok(await notebook.restore('ferry', await unmask('ferry')));
    expect((await notebook.list()).map(({ content }) => content)).toEqual([
      expect.stringContaining('The dock is new.'),
      expect.stringContaining('The ferry is late.'),
    ]);
    const repeat = await mask('ferry');
    await repeat();
    expect(await notebook.ids()).toEqual(['dock']);
  });

  it('stays gone after the restore of a backup from before the first notebook', async () => {
    const { notebook, backup, write, mask, unmask, masked } =
      await openEmptyWorkspace('No notebook yet');
    const withoutNotebook = await backup();
    ok(await write('ferry', 'The ferry is late.'));
    await mask('ferry');
    await withoutNotebook();

    expect(await masked()).toEqual(['ferry']);
    ok(await write('dock', 'The dock is new.'));
    expect(await masked()).toEqual(['ferry']);
    const again = await write('ferry', 'The ferry is late.');
    expect(again.status, again.raw).toBeGreaterThanOrEqual(400);
    expect(await notebook.ids()).toEqual(['dock']);

    // After the administrator took it back, the page is written and masked as any other.
    await unmask('ferry');
    ok(await write('ferry', 'The ferry is early.'));
    const repeat = await mask('ferry');
    await repeat();
    expect(await notebook.ids()).toEqual(['dock']);
  });
});
