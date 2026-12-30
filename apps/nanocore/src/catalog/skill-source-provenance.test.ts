import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResourceCatalogDocument } from '@openkit/config-schema';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { importWorkspaceSkill } from './resource-catalog.js';
import {
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
} from './supply-catalog-sql.js';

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

function importAndPublishSkill(
  input: Omit<Parameters<typeof importWorkspaceSkill>[0], 'baseCatalog'>
) {
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.workspaceId);
  const imported = importWorkspaceSkill({ ...input, baseCatalog });
  const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };
  const catalog = withStagedDatabaseWrite(
    workspaceGenerationPath(
      join(input.dataRoot, 'workspaces', input.workspaceId),
      input.workspaceId,
      1
    ),
    'workspace',
    (tx) => {
      const current = readSupplyCatalogHeadStateInTx(tx, owner);
      return publishSupplyCatalogDocumentInTx(tx, {
        owner,
        document: imported.catalog,
        proposer: { kind: 'user', id: template.userId },
        reason: 'test skill provenance publication',
        decisionId: `dec_${randomUUID()}`,
        auditEventId: `aud_${randomUUID()}`,
        publishedAt: '2026-10-16T00:00:00.000Z',
        expectedReadSet: {
          expectedRevision: current.revisionId,
          targetGeneration: 'gen-provenance-test',
          dependencies: [],
        },
        resolvedDependencies: [],
        targetGeneration: 'gen-provenance-test',
        requestKey: `req_${randomUUID()}`,
        inputHash: `sha256:${'0'.repeat(64)}`,
        retainedSkillDigests: imported.catalog.skills.versions
          .filter((v) => v.contentState !== 'purged')
          .map((v) => ({ entryId: v.entryId, digest: v.digest })),
      }).catalog;
    }
  );
  return { ...imported, catalog };
}

it('retains first source identity with exact bytes and does not invent Git lineage for uploads', () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-skill-provenance-'));
  cpSync(template.dataRoot, dataRoot, { recursive: true });
  try {
    const base = {
      dataRoot,
      workspaceId: template.workspaceId,
      id: 'ecosystem-example',
      displayName: 'Ecosystem Example',
      activate: false,
      producer: { kind: 'user' as const, id: template.userId },
      createdAt: '2026-10-16T00:00:00Z',
      tree: [
        {
          kind: 'file' as const,
          path: 'SKILL.md',
          contentBase64: Buffer.from(
            '---\nname: Example\ndescription: Retain supplied provenance.\n---\nOriginal bytes\n'
          ).toString('base64'),
        },
      ],
    };
    const source = {
      sourceLocator: 'https://github.com/example/skills.git',
      sourceCommit: 'a'.repeat(40),
      sourceSubpath: 'skills/example',
    };
    const first = importAndPublishSkill({ ...base, ...source, expectedRevision: 0 });
    expect(first.version.provenance).toMatchObject(source);
    const repeated = importAndPublishSkill({
      ...base,
      ...source,
      sourceCommit: 'b'.repeat(40),
      expectedRevision: 1,
    });
    expect(repeated.version.provenance).toEqual(first.version.provenance);
    const upload = importAndPublishSkill({
      ...base,
      id: 'uploaded-example',
      uploadedSourceId: 'request-upload-example',
      expectedRevision: 2,
    });
    expect(upload.version.provenance.sourceCommit).toBeNull();
    expect(upload.version.provenance.uploadedSourceId).toBe('request-upload-example');
    expect(readWorkspaceCatalog(dataRoot, base.workspaceId).skills.versions[0]?.provenance).toEqual(
      first.version.provenance
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
