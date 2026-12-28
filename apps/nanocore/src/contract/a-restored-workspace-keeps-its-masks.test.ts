// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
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
 * A Workspace restore returns the captured Knowledge pages and masks together as one point in time.
 * Masks captured in the backup return active, while masks or unmasks made after the backup are
 * reverted to the capture point. (A-KNW-28)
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
        const input = await reviewedRestore(
          core,
          workspaceId,
          backup.backupId,
          administrator.session
        );
        const restored = ok(await call('workspace.backup-restore', input, administrator));
        expect(restored.disposition).toBe('restored');
        return restored;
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

describe('Knowledge masks across Workspace restore (A-KNW-28)', () => {
  it('returns captured masks and reverts masks made after the backup', async () => {
    const { notebook, backup, mask, masked } = await openWorkspace('Point in time');
    ok(await notebook.create('dock', notebook.text('dock', 'The dock is new.')));
    ok(await notebook.create('pier', notebook.text('pier', 'The pier is closed.')));
    const pierRev = await notebook.revision();
    await mask('pier');

    const restore = await backup();
    await mask('ferry');
    expect([...(await masked())].sort()).toEqual(['ferry', 'pier']);

    await restore();

    // Captured mask on pier remains active; post-backup mask on ferry is reverted to capture state.
    expect(await masked()).toEqual(['pier']);
    expect(await notebook.ids()).toEqual(['dock', 'ferry']);
    for (const operation of ['knowledge.notebook.history', 'knowledge.retrieval']) {
      const input = operation.endsWith('retrieval')
        ? { query: 'pier', sourceScope: 'workspace' }
        : {};
      const reply = await notebook.call(operation, input);
      ok(reply);
      expect(reply.raw).not.toContain('The pier is closed.');
    }
    const back = await notebook.restore('pier', pierRev);
    expect(back.status, back.raw).toBeGreaterThanOrEqual(400);
    expect(await notebook.ids()).toEqual(['dock', 'ferry']);
  });

  it('restores a page that was masked in the backup as masked even when unmasked later', async () => {
    const { notebook, backup, mask, unmask, masked } = await openWorkspace('Mask and unmask');
    await mask('ferry');
    const whileMasked = await backup();
    const lastRevision = await unmask('ferry');
    ok(await notebook.restore('ferry', lastRevision));
    const afterwards = await backup();

    // Restoring the earlier backup brings back the captured active mask.
    await whileMasked();
    expect(await masked()).toEqual(['ferry']);
    expect(await notebook.ids()).toEqual([]);

    // Restoring the later backup brings back the captured unmasked state.
    await afterwards();
    expect(await masked()).toEqual([]);
    expect((await notebook.list()).map(({ content }) => content)).toEqual([
      expect.stringContaining('The ferry is late.'),
    ]);
  });

  it('returns the captured notebook without a later notebook’s mask for the same page ID', async () => {
    const { notebook, backup, write, mask, masked, unmask } =
      await openEmptyWorkspace('Another notebook');
    const withoutNotebook = await backup();
    ok(await write('ferry', 'The ferry is late.'));
    ok(await write('dock', 'The dock is new.'));
    const first = ok(await notebook.call('knowledge.notebook.list')).knowledgeBaseId;
    expect(first).toEqual(expect.any(String));
    const withFirstNotebook = await backup();
    await withoutNotebook();
    ok(await write('ferry', 'The ferry is early.'));
    const second = ok(await notebook.call('knowledge.notebook.list')).knowledgeBaseId;
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    await mask('ferry');
    expect(await masked()).toEqual(['ferry']);

    await withFirstNotebook();
    expect(ok(await notebook.call('knowledge.notebook.list')).knowledgeBaseId).toBe(first);
    expect(await masked()).toEqual([]);
    expect((await notebook.list()).map(({ content }) => content)).toEqual([
      expect.stringContaining('The dock is new.'),
      expect.stringContaining('The ferry is late.'),
    ]);
    const repeat = await mask('ferry');
    await repeat();
    expect(await notebook.ids()).toEqual(['dock']);
    ok(await notebook.restore('ferry', await unmask('ferry')));
    expect((await notebook.list()).find(({ id }) => id === 'ferry')?.content).toContain(
      'The ferry is late.'
    );
  });

  it('restores a backup from before the first notebook without carrying later masks over', async () => {
    const { notebook, backup, write, mask, masked } =
      await openEmptyWorkspace('Pre-notebook capture');
    const withoutNotebook = await backup();
    ok(await write('ferry', 'The ferry is late.'));
    await mask('ferry');
    expect(await masked()).toEqual(['ferry']);

    const restored = await withoutNotebook();
    expect(restored.outcome.kind).toBe('completed');
    expect(restored.outcome.knowledgeSchemaChange).toMatchObject({
      status: 'changed',
      restoredSchemaVersion: null,
      restoredSchemaDigest: null,
      replacedSchemaVersion: 'openkit-scope-knowledge-schema-v2',
    });
    expect(await masked()).toEqual([]);
    ok(await write('ferry', 'The ferry is early.'));
    expect(await notebook.ids()).toEqual(['ferry']);
    const repeat = await mask('ferry');
    await repeat();
    expect(await notebook.ids()).toEqual([]);
  });
});
