// openkit-test-platform: posix
import { readFileSync } from 'node:fs';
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

function call(operation: string, input: object = {}, person: Person = owner) {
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
    const created = ok(
      await call('kernel.apps.create', {
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Lapwings',
        purpose: 'Count lapwings.',
        references: [reference, missing],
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
    ]);
    expect(JSON.stringify(app.meaning[1])).not.toContain(BODY);
    const records = ok(
      await call('kernel.records.list', {
        appId: created.appId,
        collection: 'birds',
        schemaRevision: app.schemaRevision,
      })
    );
    expect(records.items).toEqual([]);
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
