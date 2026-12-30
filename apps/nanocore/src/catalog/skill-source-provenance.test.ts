import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import {
  publishStoppedWorkspaceCatalog,
  readStoppedWorkspaceCatalog,
} from '../test-support/stopped-supply-catalog.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { importWorkspaceSkill } from './resource-catalog.js';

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

const readWorkspaceCatalog = readStoppedWorkspaceCatalog;

function importAndPublishSkill(
  input: Omit<Parameters<typeof importWorkspaceSkill>[0], 'baseCatalog'>
) {
  const baseCatalog = readWorkspaceCatalog(input.dataRoot, input.workspaceId);
  const imported = importWorkspaceSkill({ ...input, baseCatalog });
  const catalog = publishStoppedWorkspaceCatalog({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    userId: template.userId,
    document: imported.catalog,
  });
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
