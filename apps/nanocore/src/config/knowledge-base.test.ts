import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type KnowledgeOwnerScope, RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { creationManagedKnowledgeMount, readDefaultKnowledgeBaseId } from './knowledge-base.js';
import { createRuntimeConfigManager } from './runtime-config.js';
import { RuntimeConfigFileService } from './runtime-config-files.js';

const userId = 'usr_0190f4c8-0000-7000-8000-000000000001';
const workspaceId = 'ws_0190f4c8-0000-7000-8000-000000000002';
const retainedId = 'kb_0190f4c8-0000-7000-8000-000000000010';
const roots: string[] = [];

function temporaryDataRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'openkit-default-kb-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('retained default Knowledge Base identity', () => {
  it.each([
    {
      path: `users/${userId}/config/user.jsonc`,
      id: `users/${userId}/user.jsonc`,
      kind: 'user',
      unassigned: '{"schemaVersion":1}',
      retained: JSON.stringify(
        {
          schemaVersion: RETAINED_FORMAT_VERSION,
          defaultKnowledgeBaseId: retainedId,
          knowledgeMounts: [creationManagedKnowledgeMount(retainedId)],
        },
        null,
        2
      ),
    },
    {
      path: `workspaces/${workspaceId}/config/workspace.jsonc`,
      id: `workspaces/${workspaceId}/workspace.jsonc`,
      kind: 'workspace',
      unassigned: '{"schemaVersion":1,"workspace":{"name":"Research"}}',
      retained: JSON.stringify(
        {
          schemaVersion: RETAINED_FORMAT_VERSION,
          workspace: {
            name: 'Research',
            defaultKnowledgeBaseId: retainedId,
            knowledgeMounts: [creationManagedKnowledgeMount(retainedId)],
          },
        },
        null,
        2
      ),
    },
    {
      path: 'config/server.jsonc',
      id: 'server.jsonc',
      kind: 'server',
      unassigned: '{"schemaVersion":1}',
      retained: JSON.stringify(
        {
          schemaVersion: RETAINED_FORMAT_VERSION,
          defaultKnowledgeBaseId: retainedId,
          knowledgeMounts: [creationManagedKnowledgeMount(retainedId)],
        },
        null,
        2
      ),
    },
  ] as const)(
    'refuses removal or replacement of the $kind binding through ordinary configuration editing',
    async ({ path, id, kind, unassigned, retained }) => {
      const dataRoot = temporaryDataRoot();
      const target = join(dataRoot, path);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, retained);
      const manager = createRuntimeConfigManager({ dataRoot });
      const service = new RuntimeConfigFileService({
        dataRoot,
        workspaceIds: [workspaceId],
        userId,
        runtimeConfigManager: manager,
        readRuntimeConfigStatus: () => manager.status(),
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      });
      const expectedRevision = service.readFile(id).file.revision;
      const replacement = retained.replaceAll(
        retainedId,
        'kb_0190f4c8-0000-7000-8000-0000000000ff'
      );
      for (const draft of [replacement, unassigned]) {
        await expect(
          service.updateFile({ id, kind, content: draft, expectedRevision })
        ).rejects.toThrow(
          'Default Knowledge Base identity is assigned at creation and cannot be edited.'
        );
        expect(readFileSync(target, 'utf8')).toBe(retained);
      }
      expect(
        (await service.updateFile({ id, kind, content: retained, expectedRevision })).file.exists
      ).toBe(true);
    }
  );

  it('does not create configuration or allocate on lookup', () => {
    const dataRoot = temporaryDataRoot();
    expect(() => readDefaultKnowledgeBaseId({ dataRoot, scope: { kind: 'server' } })).toThrow(
      'recovery required'
    );
    expect(existsSync(join(dataRoot, 'config'))).toBe(false);
  });

  it.each([
    'kb_0190f4c8-0000-5000-8000-000000000001',
    'ws_0190f4c8-0000-7000-8000-000000000001',
    'malformed',
  ])(
    'refuses invalid retained identity %s without rewriting its owner',
    (defaultKnowledgeBaseId) => {
      const dataRoot = temporaryDataRoot();
      mkdirSync(join(dataRoot, 'config'), { recursive: true });
      const target = join(dataRoot, 'config', 'server.jsonc');
      const source = JSON.stringify({
        schemaVersion: RETAINED_FORMAT_VERSION,
        defaultKnowledgeBaseId,
      });
      writeFileSync(target, source);
      const input = { dataRoot, scope: { kind: 'server' } as KnowledgeOwnerScope };
      expect(() => readDefaultKnowledgeBaseId(input)).toThrow('recovery required');
      expect(readFileSync(target, 'utf8')).toBe(source);
    }
  );
});
