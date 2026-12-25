// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SUPPRESSION_QUOTED_TEXT_NOTICE } from '../knowledge/notebook-suppressions.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';

/*
 * Forgetting a Memory page directly leaves no copy of that page in any Workspace store or export.
 * The first call discloses affected references and the quoted-text notice without changing the
 * notebook, and confirmation refuses whenever the page changed since it was shown.
 */

const MARKER = 'forget-copy-marker-1224';
const PAGE = 'lantern';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
let personalId: string;

const call = (operation: string, input: object, person: Person = team.owner, requestId?: string) =>
  core.call(operation, input as Readonly<Record<string, unknown>>, person.session, requestId);

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  const { items } = ok(await call('workspace.list', {}));
  personalId = items.find(
    ({ workspace }: { workspace: { kind: string } }) => workspace.kind === 'personal'
  ).workspace.id;
  ok(
    await call('memory.create', {
      baseRevision: null,
      pageId: PAGE,
      summary: 'Remember the lantern',
      content: page('Lantern', `The lantern is ${MARKER}.`, {
        kind: 'user',
        userId: team.owner.userId,
      }),
    })
  );
});

afterAll(disposeCores);

/** Files of one Workspace store, and of its export, that still hold these words. */
async function copiesOf(workspaceId: string, words: string): Promise<string[]> {
  const found: string[] = [];
  const root = join(core.dataRoot, 'workspaces', workspaceId);
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path, 'latin1')).includes(words)) found.push(path.slice(root.length + 1));
  }
  const { exportId } = ok(
    await core.call('workspace.export', { workspaceId }, team.administrator.session)
  );
  const reply = await core.send(
    `/api/app/workspaces/${workspaceId}/exports/${exportId}/archive`,
    { method: 'GET' },
    team.administrator.session
  );
  expect(reply.status).toBe(200);
  const archive = zstdDecompressSync(Buffer.from(await reply.arrayBuffer())).toString('latin1');
  if (archive.includes(words)) found.push(`export:${exportId}`);
  return found;
}

it('A-POL-59: direct forget preview and confirmation leave the page text out of the Workspace store and its export', async () => {
  const shown = ok(await call('memory.read', { pageId: PAGE }));
  expect(shown.page.content).toContain(MARKER);

  const { notebookRevision: baseRevision } = ok(await call('memory.list', {}));
  const preview = await call('memory.forget', { pageId: PAGE, baseRevision });
  expect(preview.status).toBe(409);
  expect(preview.body).toMatchObject({
    code: 'cascade_confirmation_required',
    details: {
      action: 'memory.forget',
      notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
      affected: { citingPageIds: [], overviewEntriesRemoved: 0, logEntriesRemoved: 0 },
    },
  });
  expect(JSON.stringify(preview.body)).not.toContain(MARKER);
  expect(ok(await call('memory.read', { pageId: PAGE })).page.content).toContain(MARKER);
  expect(await copiesOf(personalId, MARKER)).toEqual([]);

  const confirmationDigest = preview.body.details.confirmationDigest as string;
  const requestId = randomUUID();
  const forgotten = ok(
    await call(
      'memory.forget',
      { pageId: PAGE, baseRevision, confirmationDigest },
      team.owner,
      requestId
    )
  );
  expect(forgotten.receiptRef.operation).toBe('memory.forget');
  expect(await copiesOf(personalId, MARKER)).toEqual([]);
  expect(ok(await call('memory.read', { pageId: PAGE })).page).toBeNull();
});

it('A-POL-59: confirm refuses when the page is no longer the one that was shown', async () => {
  ok(
    await call('memory.create', {
      baseRevision: ok(await call('memory.list', {})).notebookRevision,
      pageId: 'compass',
      summary: 'Remember the compass',
      content: page('Compass', 'The compass points north.', {
        kind: 'user',
        userId: team.owner.userId,
      }),
    })
  );
  const { notebookRevision: baseRevision } = ok(await call('memory.list', {}));
  const preview = await call('memory.forget', { pageId: 'compass', baseRevision });
  expect(preview.status).toBe(409);
  expect(preview.body.code).toBe('cascade_confirmation_required');
  const confirmationDigest = preview.body.details.confirmationDigest as string;

  ok(
    await call('memory.update', {
      baseRevision,
      pageId: 'compass',
      summary: 'Change the compass',
      content: page('Compass', 'The compass points east.', {
        kind: 'user',
        userId: team.owner.userId,
      }),
    })
  );

  const refused = await call('memory.forget', {
    pageId: 'compass',
    baseRevision,
    confirmationDigest,
  });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'conflict' });
  expect(ok(await call('memory.read', { pageId: 'compass' })).page.content).toContain('east');
});

it('A-POL-59: a citing page added after the preview invalidates the confirmation digest', async () => {
  ok(
    await call('memory.create', {
      baseRevision: ok(await call('memory.list', {})).notebookRevision,
      pageId: 'beacon',
      summary: 'Remember the beacon',
      content: page('Beacon', 'The beacon is lit.', {
        kind: 'user',
        userId: team.owner.userId,
      }),
    })
  );
  const { notebookRevision: baseRevision } = ok(await call('memory.list', {}));
  const preview = await call('memory.forget', { pageId: 'beacon', baseRevision });
  expect(preview.status).toBe(409);
  const staleDigest = preview.body.details.confirmationDigest as string;

  ok(
    await call('memory.create', {
      baseRevision,
      pageId: 'harbour',
      summary: 'Link the beacon',
      content: page('Harbour', 'See [Beacon](beacon.md) for status.', {
        kind: 'user',
        userId: team.owner.userId,
      }),
    })
  );

  const refused = await call('memory.forget', {
    pageId: 'beacon',
    baseRevision,
    confirmationDigest: staleDigest,
  });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({
    code: 'cascade_confirmation_required',
    details: {
      action: 'memory.forget',
      affected: { citingPageIds: ['harbour'] },
      notice: SUPPRESSION_QUOTED_TEXT_NOTICE,
    },
  });
  expect(refused.body.details.confirmationDigest).not.toBe(staleDigest);
  expect(ok(await call('memory.read', { pageId: 'beacon' })).page.content).toContain('lit');
});
