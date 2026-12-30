import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import {
  CatalogInputError,
  catalogDocumentPath,
  importWorkspacePlugin,
} from './resource-catalog.js';
import { readWorkspaceSkillContent } from './skill-inspection.js';
import {
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
} from './supply-catalog-sql.js';

const mutation = vi.hoisted(() => ({ path: null as string | null, replacement: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const result = actual.readFileSync(...args);
      if (String(args[0]) === mutation.path) {
        mutation.path = null;
        actual.writeFileSync(args[0], mutation.replacement);
      }
      return result;
    }) as typeof actual.readFileSync,
  };
});

let template: { dataRoot: string; workspaceId: string; userId: `usr_${string}` };

beforeAll(async () => {
  const created = await createLocalWorkspaceFixture();
  await shutdownCoreStorageClient(created.dataRoot);
  template = {
    dataRoot: created.dataRoot,
    workspaceId: created.workspaceId,
    userId: created.memberIds[0]! as `usr_${string}`,
  };
});

afterAll(() => {
  if (template) rmSync(template.dataRoot, { recursive: true, force: true });
});

function readWorkspaceCatalog(dataRoot: string, workspaceId: string): ResourceCatalogDocument {
  return withReadOnlyTxInWorker(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    (tx) => readSupplyCatalogDocumentInTx(tx, { kind: 'workspace', workspaceId })
  );
}

function publishWorkspaceCatalog(
  dataRoot: string,
  workspaceId: string,
  document: ResourceCatalogDocument
): ResourceCatalogDocument {
  const owner = { kind: 'workspace' as const, workspaceId };
  return withStagedDatabaseWrite(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    'workspace',
    (tx) => {
      const current = readSupplyCatalogHeadStateInTx(tx, owner);
      return publishSupplyCatalogDocumentInTx(tx, {
        owner,
        document,
        proposer: { kind: 'user', id: template.userId },
        reason: 'test plugin source snapshot publication',
        decisionId: `dec_${randomUUID()}`,
        auditEventId: `aud_${randomUUID()}`,
        publishedAt: '2026-10-16T00:00:00.000Z',
        expectedReadSet: {
          expectedRevision: current.revisionId,
          targetGeneration: 'gen-plugin-snapshot-test',
          dependencies: [],
        },
        resolvedDependencies: [],
        targetGeneration: 'gen-plugin-snapshot-test',
        requestKey: `req_${randomUUID()}`,
        inputHash: `sha256:${'0'.repeat(64)}`,
        retainedSkillDigests: document.skills.versions
          .filter((v) => v.contentState !== 'purged')
          .map((v) => ({ entryId: v.entryId, digest: v.digest })),
      }).catalog;
    }
  );
}

/** Real package bytes with a valid independently versioned Skill. */
function fixture(content: string) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-plugin-source-snapshot-'));
  cpSync(template.dataRoot, dataRoot, { recursive: true });
  const workspaceId = template.workspaceId;
  const treeRoot = join(dataRoot, 'source');
  const skillPath = join(treeRoot, 'skills', 'alpha', 'SKILL.md');
  mkdirSync(join(treeRoot, 'skills', 'alpha'), { recursive: true });
  writeFileSync(
    join(treeRoot, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'source-pack',
      version: '1',
    })
  );
  writeFileSync(skillPath, content);
  return {
    dataRoot,
    workspaceId,
    skillPath,
    treeRoot,
    input: {
      createdAt: '2026-10-16T00:00:00.000Z',
      dataRoot,
      expectedRevision: 0,
      install: true,
      producer: { id: template.userId, kind: 'user' as const },
      treeRoot,
      workspaceId,
    },
  };
}

describe('captured PluginVersion source', () => {
  it('uses captured package member bytes when the source changes immediately after collection', () => {
    const original =
      '---\nname: alpha\ndescription: Original captured instructions.\n---\n# Original';
    const changed = '---\nname: alpha\ndescription: Changed mutable source.\n---\n# Changed';
    const f = fixture(original);
    try {
      // The real filesystem read returns its captured bytes, then the source changes before parsing.
      mutation.path = f.skillPath;
      mutation.replacement = changed;
      const imported = importWorkspacePlugin({
        ...f.input,
        baseCatalog: readWorkspaceCatalog(f.dataRoot, f.workspaceId),
      });
      const published = publishWorkspaceCatalog(f.dataRoot, f.workspaceId, imported.catalog);
      expect(mutation.path).toBeNull();
      expect(readFileSync(f.skillPath, 'utf8')).toBe(changed);
      const version = published.skills.versions[0]!;
      expect(
        readWorkspaceSkillContent({
          catalog: published,
          dataRoot: f.dataRoot,
          workspaceId: f.workspaceId,
          entryId: version.entryId,
          digest: version.digest,
          path: 'SKILL.md',
        }).contentBase64
      ).toBe(Buffer.from(original).toString('base64'));
      expect(version.provenance.pluginVersionDigest).toBe(imported.version.digest);
      expect(imported.version.members[0]?.versionDigest).toBe(version.digest);
    } finally {
      mutation.path = null;
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });

  it('rejects malformed Skill members before publishing any canonical package bytes', () => {
    const f = fixture('# Missing required Skill metadata');
    try {
      expect(() =>
        importWorkspacePlugin({
          ...f.input,
          baseCatalog: readWorkspaceCatalog(f.dataRoot, f.workspaceId),
        })
      ).toThrow(CatalogInputError);
      expect(readWorkspaceCatalog(f.dataRoot, f.workspaceId).revision).toBe(0);
      expect(existsSync(catalogDocumentPath(f.dataRoot, f.workspaceId))).toBe(false);
      // An absent or empty snapshot directory contains no published package bytes.
      for (const kind of ['plugin-snapshots', 'skill-snapshots']) {
        const directory = join(f.dataRoot, 'workspaces', f.workspaceId, 'catalog', kind);
        expect(existsSync(directory) ? readdirSync(directory) : []).toEqual([]);
      }
    } finally {
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  });
});
