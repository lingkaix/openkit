import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  listedLocalWorkspaceId,
  type NanoCoreHarness,
  removeDataRoot,
  startNanoCoreHarness,
} from './_lib/harness.js';
import { postJson } from './_lib/http.js';

const rawUserInfo = 'user:pass';
const rawSecret = 'sk-FAKE_3e63';

let harness: NanoCoreHarness | null = null;

afterEach(async () => {
  const current = harness;
  harness = null;

  if (current) {
    await current.stop();
    await removeDataRoot(current.dataRoot);
  }
});

describe('nanocore e2e secret redaction', () => {
  it('keeps provider secrets out of diagnostics, workspace, and knowledge payloads', async () => {
    harness = await startNanoCoreHarness();
    const providerRoot = join(harness.dataRoot, 'config', 'providers');

    mkdirSync(providerRoot, { recursive: true });
    writeFileSync(
      join(providerRoot, 'secret-redaction.provider.jsonc'),
      JSON.stringify({
        id: 'provider_secret_e2e',
        displayName: 'Secret Provider',
        kind: 'local',
        baseUrl: `https://${rawUserInfo}@secret.example.com/v1`,
        models: ['model-secret'],
        extensions: { audit: { value: rawSecret } },
      })
    );

    await harness.stop();
    harness = await startNanoCoreHarness({ dataRoot: harness.dataRoot });
    const workspaceId = await listedLocalWorkspaceId(harness.baseUrl);

    const notebookResponse = await postJson(
      `${harness.baseUrl}/api/app/operations/knowledge.notebook.list`,
      { workspaceId }
    );
    expect(notebookResponse.status).toBe(200);
    const notebook = (await notebookResponse.json()) as { notebookRevision: string };

    const created = await postJson(
      `${harness.baseUrl}/api/app/operations/knowledge.notebook.create`,
      {
        workspaceId,
        baseRevision: notebook.notebookRevision,
        path: 'safe-knowledge.md',
        content: knowledgePage(
          'Safe knowledge',
          'No provider secrets should appear here.',
          workspaceId
        ),
        summary: 'Create safe page',
        requestId: randomUUID(),
      }
    );
    expect(created.status).toBe(200);

    const diagnostics = await postJson(
      `${harness.baseUrl}/api/app/operations/diagnostics.setup`,
      {}
    ).then(async (response) => {
      expect(response.status).toBe(200);
      return await response.json();
    });
    const workspaceResponse = await postJson(
      `${harness.baseUrl}/api/app/operations/workspace.dashboard`,
      { workspaceId }
    );
    expect(workspaceResponse.status).toBe(200);
    const workspace = await workspaceResponse.json();
    const knowledgeResponse = await postJson(
      `${harness.baseUrl}/api/app/operations/knowledge.notebook.list`,
      { workspaceId }
    );
    expect(knowledgeResponse.status).toBe(200);
    const knowledge = await knowledgeResponse.json();
    const payload = JSON.stringify({ diagnostics, knowledge, workspace });

    expect(payload).not.toContain(rawUserInfo);
    expect(payload).not.toContain(rawSecret);
  });
});

/** Writes one Knowledge page the way a person authors it for notebook.create. */
function knowledgePage(title: string, body: string, workspaceId: string): string {
  const authored = '2026-12-01T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    `generated: ${JSON.stringify({ by: 'human:e2e', at: authored })}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}
