// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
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
 * Forgetting a Memory page leaves no copy of that page in the Workspace that asked.
 * The person still reads the exact page from their own notebook before they confirm.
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

it('A-POL-59: a forget request and its confirmation leave the page text out of the Workspace store and its export', async () => {
  const shown = ok(await call('memory.read', { pageId: PAGE }));
  expect(shown.page.content).toContain(MARKER);

  const { pages, notebookRevision } = ok(await call('memory.list', {}));
  const { digest } = pages.find(({ id }: { id: string }) => id === PAGE);
  const requestId = randomUUID();
  const asked = ok(
    await core.call(
      'memory.forget.prepare',
      { workspaceId: personalId, pageId: PAGE, notebookRevision, digest },
      team.owner.session,
      requestId
    )
  );
  expect(JSON.stringify(asked)).not.toContain(MARKER);
  expect(ok(await call('memory.read', { pageId: PAGE })).page.content).toContain(MARKER);

  expect(await copiesOf(personalId, MARKER)).toEqual([]);

  const { pendingRequestId, threadId, turnId } = asked;
  const waiting = ok(
    await core.call('thread.dashboard', { workspaceId: personalId, threadId }, team.owner.session)
  );
  const preview = waiting.pendingRequests.find(
    ({ requestId }: { requestId: string }) => requestId === pendingRequestId
  );
  expect(preview.canRespond).toBe(true);
  expect(preview.approvalEffect.status).toBe('available');
  expect(preview.approvalEffect.detail).toContain(MARKER);
  ok(
    await core.call(
      'approval.respond',
      {
        workspaceId: personalId,
        threadId,
        turnId,
        approvalRequestId: pendingRequestId,
        decision: 'granted',
      },
      team.owner.session
    )
  );
  ok(
    await core.call(
      'memory.forget',
      { workspaceId: personalId, threadId, pendingRequestId },
      team.owner.session,
      requestId
    )
  );

  expect(await copiesOf(personalId, MARKER)).toEqual([]);
  const finished = ok(
    await core.call('thread.dashboard', { workspaceId: personalId, threadId }, team.owner.session)
  );
  expect(JSON.stringify(finished)).not.toContain(MARKER);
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
  const { pages, notebookRevision } = ok(await call('memory.list', {}));
  const { digest } = pages.find(({ id }: { id: string }) => id === 'compass');
  const requestId = randomUUID();
  const asked = ok(
    await core.call(
      'memory.forget.prepare',
      { workspaceId: personalId, pageId: 'compass', notebookRevision, digest },
      team.owner.session,
      requestId
    )
  );
  ok(
    await call('memory.update', {
      baseRevision: notebookRevision,
      pageId: 'compass',
      summary: 'Change the compass',
      content: page('Compass', 'The compass points east.', {
        kind: 'user',
        userId: team.owner.userId,
      }),
    })
  );
  const { pendingRequestId, threadId, turnId } = asked;
  const grant = await core.call(
    'approval.respond',
    {
      workspaceId: personalId,
      threadId,
      turnId,
      approvalRequestId: pendingRequestId,
      decision: 'granted',
    },
    team.owner.session
  );
  expect(grant.status).toBe(409);
  expect(grant.body).toMatchObject({ code: 'approval_preview_unavailable' });
  const refused = await core.call(
    'memory.forget',
    { workspaceId: personalId, threadId, pendingRequestId },
    team.owner.session,
    requestId
  );
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'approval_required' });
  expect(ok(await call('memory.read', { pageId: 'compass' })).page.content).toContain('east');
});

it('A-POL-59: a page that changes after the grant is refused when the forget runs', async () => {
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
  const { pages, notebookRevision } = ok(await call('memory.list', {}));
  const { digest } = pages.find(({ id }: { id: string }) => id === 'beacon');
  const requestId = randomUUID();
  const asked = ok(
    await core.call(
      'memory.forget.prepare',
      { workspaceId: personalId, pageId: 'beacon', notebookRevision, digest },
      team.owner.session,
      requestId
    )
  );
  const { pendingRequestId, threadId, turnId } = asked;
  ok(
    await core.call(
      'approval.respond',
      {
        workspaceId: personalId,
        threadId,
        turnId,
        approvalRequestId: pendingRequestId,
        decision: 'granted',
      },
      team.owner.session
    )
  );
  ok(
    await call('memory.update', {
      baseRevision: ok(await call('memory.list', {})).notebookRevision,
      pageId: 'beacon',
      summary: 'Change the beacon',
      content: page('Beacon', 'The beacon is dark.', {
        kind: 'user',
        userId: team.owner.userId,
      }),
    })
  );
  const refused = await core.call(
    'memory.forget',
    { workspaceId: personalId, threadId, pendingRequestId },
    team.owner.session,
    requestId
  );
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'grant_conflict' });
  expect(ok(await call('memory.read', { pageId: 'beacon' })).page.content).toContain('dark');
});
