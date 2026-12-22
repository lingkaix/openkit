import { mkdirSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationError } from '../operation-error.js';
import { createThread } from '../runtime/work-history-writes.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { exportWorkspaceOffMain, streamWorkspaceExportArchiveOffMain } from './export-service.js';

describe('workspace export-service (off-Main)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  it('refuses non-administrators, exports deterministic content for administrators, and streams verified tar.zst', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    mkdirSync(join(fixture.dataRoot, 'server'), { recursive: true });
    writeFileSync(
      join(fixture.dataRoot, 'server', 'layout.json'),
      JSON.stringify({
        schemaVersion: 1,
        layoutVersion: 1,
        deploymentId: allocateEntityId('dep'),
      })
    );

    const fileAdmission = new FileStorageAdmission(fixture.dataRoot, () => 0n);
    const now = '2026-12-22T00:00:00.000Z';
    await createThread(
      {
        dataRoot: fixture.dataRoot,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        caller: { kind: 'user', userId: ownerId, isDeploymentAdministrator: false },
      },
      {
        id: allocateEntityId('th'),
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        name: 'Private thread curlew',
        preview: 'Private thread curlew',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'private',
        privateOwnerUserId: ownerId,
        createdAt: now,
        updatedAt: now,
      }
    );

    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
    };
    const adminCaller = { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true };

    // Owner without admin credential is refused.
    await expect(
      exportWorkspaceOffMain({
        dataRoot: fixture.dataRoot,
        fileAdmission,
        workspaceId: fixture.workspaceId,
        caller: ownerCaller,
      })
    ).rejects.toThrow(OperationError);

    // Administrator export succeeds and contains the private Thread deterministically.
    const first = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission,
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    expect(first.fileCount).toBeGreaterThan(0);

    const readExportLines = async (exportId: string) => {
      const exportDir = join(
        fixture.dataRoot,
        'server',
        'exports',
        'workspaces',
        fixture.workspaceId,
        exportId
      );
      const entries = await readdir(exportDir, { recursive: true, withFileTypes: true });
      const lines = new Set<string>();
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const text = await readFile(join(entry.parentPath, entry.name), 'utf8');
        if (!text.includes(exportId)) {
          for (const line of text.split('\n')) lines.add(line);
        }
      }
      return lines;
    };

    const firstLines = await readExportLines(first.exportId);
    expect([...firstLines].join('\n')).toContain('Private thread curlew');

    const second = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission,
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    const secondLines = await readExportLines(second.exportId);
    expect([...firstLines].filter((line) => !secondLines.has(line))).toEqual([]);

    // Non-administrator archive download is refused.
    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: first.exportId,
        caller: ownerCaller,
      })
    ).rejects.toThrow(OperationError);

    // Administrator archive stream verifies every file and emits compressed bytes.
    const response = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: first.exportId,
      caller: adminCaller,
    });
    expect(response.status).toBe(200);
    const archiveBytes = new Uint8Array(await response.arrayBuffer());
    expect(archiveBytes.byteLength).toBeGreaterThan(0);
  });
});
