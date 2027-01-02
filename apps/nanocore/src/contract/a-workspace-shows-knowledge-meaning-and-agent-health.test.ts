// openkit-test-platform: posix
import { readFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { formatReferenceUri } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { openNotebook } from '../test-support/notebook.js';
import { page } from '../test-support/workspace-content.js';

const BODY = 'The lapwing count is four.';
const WRONG = `sha256:${'ab'.repeat(32)}`;

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let owner: Person;

beforeAll(async () => {
  team = await seedTeam();
  owner = team.owner;
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

function call(
  operation: string,
  input: Readonly<Record<string, unknown>> = {},
  person: Person = owner
) {
  const body = operation === 'workspace.list' ? input : { workspaceId: team.workspaceId, ...input };
  return core.call(operation, body, person.session);
}

describe('a Workspace shows its Knowledge, the meaning of a Light App, and Agent health', () => {
  it('counts the Knowledge pages the caller can list', async () => {
    // The count is the notebook pages knowledge.notebook.list already returns. A missing notebook is 0.
    const { workspaceId } = team;
    const listed = ok(await call('knowledge.notebook.list'));
    const content = page('Lapwing', BODY, { kind: 'workspace', workspaceId });
    ok(
      await call('knowledge.notebook.create', {
        baseRevision: listed.notebookRevision,
        path: 'lapwing.md',
        summary: 'Record the lapwing',
        content,
      })
    );
    const pages = ok(await call('knowledge.notebook.list')).pages.length;
    expect(pages).toBeGreaterThan(0);
    const read = ok(await call('workspace.read'));
    const listedWorkspaces = ok(await call('workspace.list'));
    const dashboard = ok(await call('workspace.dashboard'));
    const fromList = listedWorkspaces.items.find(
      (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
    );
    expect(read.counts.knowledgeEntryCount).toBe(pages);
    expect(fromList.workspace.counts.knowledgeEntryCount).toBe(pages);
    expect(dashboard.counts.knowledgeEntryCount).toBe(pages);
    expect(dashboard.workspace.counts.knowledgeEntryCount).toBe(pages);
    const requestId = crypto.randomUUID();
    const updated = ok(
      await core.call(
        'workspace.update',
        { workspaceId, name: 'Lapwing workspace', requestId },
        owner.session,
        requestId
      )
    );
    expect(updated.counts.knowledgeEntryCount).toBe(pages);

    // Restrict a second page's origin thread to owner so member lists one fewer page than owner.
    const notebook = openNotebook(() => core, workspaceId, owner);
    const restrictedThreadId = await notebook.thread('workspace');
    const source = await notebook.source(restrictedThreadId);
    ok(
      await notebook.create(
        'owner-only-count',
        notebook.text('owner-only-count', 'Counted only when origin is readable.', [source])
      )
    );
    await restrictThread(core, workspaceId, owner, {
      target: restrictedThreadId,
      readers: [owner],
    });
    const ownerPages = ok(await call('knowledge.notebook.list', {}, owner)).pages.length;
    const memberPages = ok(await call('knowledge.notebook.list', {}, team.member)).pages.length;
    expect(ownerPages).toBe(pages + 1);
    expect(memberPages).toBe(pages);
    expect(ok(await call('workspace.read', {}, owner)).counts.knowledgeEntryCount).toBe(ownerPages);
    expect(ok(await call('workspace.read', {}, team.member)).counts.knowledgeEntryCount).toBe(
      memberPages
    );
    expect(
      ok(await call('workspace.list', {}, team.member)).items.find(
        (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
      ).workspace.counts.knowledgeEntryCount
    ).toBe(memberPages);
    expect(ok(await call('workspace.dashboard', {}, team.member)).counts.knowledgeEntryCount).toBe(
      memberPages
    );
  });

  it('keeps a Workspace usable when its notebook cannot be read', async () => {
    // A damaged notebook is unknown. The Workspace stays listed and open, and Knowledge alone asks for recovery.
    const { workspaceId } = team;
    const listed = ok(await call('knowledge.notebook.list'));
    ok(
      await call('knowledge.notebook.create', {
        baseRevision: listed.notebookRevision,
        path: 'unread.md',
        summary: 'Record a page before the notebook is damaged',
        content: page('Unread', BODY, { kind: 'workspace', workspaceId }),
      })
    );
    const pages = ok(await call('knowledge.notebook.list')).pages.length;
    expect(pages).toBeGreaterThan(0);
    const warm = ok(await call('workspace.list')).items.find(
      (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
    );
    expect(warm.workspace.counts.knowledgeEntryCount).toBe(pages);
    const thread = ok(await call('thread.create', { name: 'Still open', visibility: 'workspace' }));
    const objects = join(
      team.dataRoot,
      'workspaces',
      workspaceId,
      'knowledge',
      'notebook.git',
      'objects'
    );
    await rename(objects, `${objects}.aside`);
    try {
      const fromList = ok(await call('workspace.list')).items.find(
        (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
      );
      expect(fromList.workspace.counts.knowledgeEntryCount).toBeNull();
      const read = ok(await call('workspace.read'));
      expect(read.counts.knowledgeEntryCount).toBeNull();
      const dashboard = ok(await call('workspace.dashboard'));
      expect(dashboard.counts.knowledgeEntryCount).toBeNull();
      expect(dashboard.workspace.counts.knowledgeEntryCount).toBeNull();
      expect(ok(await call('thread.read', { threadId: thread.id })).id).toBe(thread.id);
      expect(await call('knowledge.notebook.list')).toMatchObject({
        status: 503,
        body: { code: 'recovery_required' },
      });
      const requestId = crypto.randomUUID();
      const updated = ok(
        await core.call(
          'workspace.update',
          { workspaceId, name: 'Notebook unread', requestId },
          owner.session,
          requestId
        )
      );
      expect(updated.name).toBe('Notebook unread');
      expect(updated.counts.knowledgeEntryCount).toBeNull();
    } finally {
      await rename(`${objects}.aside`, objects);
    }
    const restored = ok(await call('workspace.read'));
    expect(restored.name).toBe('Notebook unread');
    expect(restored.counts.knowledgeEntryCount).toBe(pages);
    const fromList = ok(await call('workspace.list')).items.find(
      (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
    );
    expect(fromList.workspace.counts.knowledgeEntryCount).toBe(pages);
  });

  it('shows the pinned meaning text of a Light App and leaves a missing pin unavailable', async () => {
    // A-GEN-4: the exact Knowledge reference is readable text, and a missing pin stays explicit.
    const { workspaceId } = team;
    const listed = ok(await call('knowledge.notebook.list'));
    const content = page('Meaning', BODY, { kind: 'workspace', workspaceId });
    ok(
      await call('knowledge.notebook.create', {
        baseRevision: listed.notebookRevision,
        path: 'meaning.md',
        summary: 'Record the meaning',
        content,
      })
    );
    const notebook = ok(await call('knowledge.notebook.list'));
    const lapwing = notebook.pages.find((item: { id: string }) => item.id === 'meaning');
    const reference = formatReferenceUri(
      {
        scopeId: `page/workspace/${workspaceId}/${notebook.knowledgeBaseId}`,
        objectId: lapwing.id,
      },
      lapwing.contentDigest
    );
    const missing = formatReferenceUri(
      {
        scopeId: `page/workspace/${workspaceId}/${notebook.knowledgeBaseId}`,
        objectId: 'missing',
      },
      WRONG
    );
    const staleDigest = formatReferenceUri(
      {
        scopeId: `page/workspace/${workspaceId}/${notebook.knowledgeBaseId}`,
        objectId: lapwing.id,
      },
      WRONG
    );
    const created = ok(
      await call('kernel.apps.create', {
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Lapwings',
        purpose: 'Count lapwings.',
        references: [reference, missing, staleDigest],
        collections: [
          {
            name: 'birds',
            type: 'base',
            description: 'Birds.',
            fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
            indexes: [],
          },
        ],
      })
    );
    const app = ok(await call('kernel.apps.get', { appId: created.appId }));
    expect(app.meaning).toEqual([
      { reference, status: 'available', content: expect.stringContaining(BODY) },
      { reference: missing, status: 'unavailable' },
      { reference: staleDigest, status: 'unavailable' },
    ]);
    expect(JSON.stringify(app.meaning[1])).not.toContain(BODY);
    expect(JSON.stringify(app.meaning[2])).not.toContain(BODY);
    const records = ok(
      await call('kernel.records.list', {
        appId: created.appId,
        collection: 'birds',
        schemaRevision: app.schemaRevision,
      })
    );
    expect(records.items).toEqual([]);
  });

  it('leaves a pinned page unavailable when its origin is closed to this reader', async () => {
    // The owner still reads the pin. A member who may not read the origin does not.
    const { workspaceId } = team;
    const notebook = openNotebook(() => core, workspaceId, owner);
    const threadId = await notebook.thread('workspace');
    const source = await notebook.source(threadId);
    const body = 'This pin cites a conversation that was later closed.';
    ok(await notebook.create('closed-pin', notebook.text('closed-pin', body, [source])));
    const listed = ok(await call('knowledge.notebook.list'));
    const pinned = listed.pages.find((item: { id: string }) => item.id === 'closed-pin');
    const reference = formatReferenceUri(
      {
        scopeId: `page/workspace/${workspaceId}/${listed.knowledgeBaseId}`,
        objectId: pinned.id,
      },
      pinned.contentDigest
    );
    const created = ok(
      await call('kernel.apps.create', {
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Closed pin',
        purpose: 'Show a pin only to a reader of its origin.',
        references: [reference],
        collections: [
          {
            name: 'notes',
            type: 'base',
            description: 'Notes.',
            fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
            indexes: [],
          },
        ],
      })
    );
    expect(ok(await call('kernel.apps.get', { appId: created.appId })).meaning).toEqual([
      { reference, status: 'available', content: expect.stringContaining(body) },
    ]);
    await restrictThread(core, workspaceId, owner, { target: threadId, readers: [owner] });
    const hidden = ok(await call('kernel.apps.get', { appId: created.appId }, team.member));
    expect(hidden.meaning).toEqual([{ reference, status: 'unavailable' }]);
    expect(JSON.stringify(hidden.meaning)).not.toContain(body);
    expect(ok(await call('kernel.apps.get', { appId: created.appId })).meaning).toEqual([
      { reference, status: 'available', content: expect.stringContaining(body) },
    ]);
  });

  it('includes Agent health on the Workspace dashboard', async () => {
    // Absent authored readiness stays unknown. The dashboard shows that same catalog snapshot.
    const health = ok(await call('agent.health-refresh'));
    const dashboard = ok(await call('workspace.dashboard'));
    expect(health.items.length).toBeGreaterThan(0);
    expect(dashboard.agentHealth).toEqual(health.items);
  });

  it('does not name a diagnostics route the running Core does not serve', async () => {
    const route = await core.send(
      '/api/diagnostics',
      { method: 'GET' },
      team.administrator.session
    );
    expect(route.status).not.toBe(200);
    expect(ok(await core.call('diagnostics.app', {}, team.administrator.session)).service).toBe(
      'nanocore'
    );
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    const moduleReadme = readFileSync(new URL('../diagnostics/README.md', import.meta.url), 'utf8');
    expect(readme).not.toContain('GET /api/diagnostics');
    expect(moduleReadme).not.toContain('GET /api/diagnostics');
  });
});
