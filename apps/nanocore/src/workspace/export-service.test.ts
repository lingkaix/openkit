import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { zstdDecompressSync } from 'node:zlib';
import { allocateEntityId, deriveEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { artifactStorageOperations } from '../artifact-storage-operations.js';
import { WORKSPACE_EXPORT_CATALOG_FEATURE } from '../catalog/catalog-portability.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createKnowledgeOperationImplementations } from '../knowledge/workspace-knowledge-service.js';
import { OperationError } from '../operation-error.js';
import { createThread, createTurn, endTurn, recordTurn } from '../runtime/work-history-writes.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { CONTENT_BODY_LIMITS } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import * as fileWorkerClient from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { WORKSPACE_EXPORT_MANIFEST_FILE } from '../storage/workspace-archive.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { exportWorkspaceOffMain, streamWorkspaceExportArchiveOffMain } from './export-service.js';

function seedWorkspaceExportPrereqs(
  dataRoot: string,
  workspaceId: string,
  options: { readonly deploymentId?: string; readonly predecessorDeploymentId?: string } = {}
): string {
  const deploymentId = options.deploymentId ?? allocateEntityId('dep');
  mkdirSync(join(dataRoot, 'server'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'server', 'layout.json'),
    JSON.stringify({
      schemaVersion: 1,
      layoutVersion: 1,
      deploymentId,
      ...(options.predecessorDeploymentId
        ? { predecessorDeploymentId: options.predecessorDeploymentId }
        : {}),
    })
  );
  mkdirSync(join(dataRoot, 'workspaces', workspaceId, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
    `${JSON.stringify(writeRetainedV1({ workspace: { name: 'Export Test Workspace' } }), null, 2)}\n`
  );
  return deploymentId;
}

/** Parses POSIX USTAR + PAX tar bytes extracted from a `.tar.zst` archive into a file map. */
function parseTarArchive(zstdBytes: Uint8Array): Map<string, Buffer> {
  const tar = zstdDecompressSync(zstdBytes);
  const files = new Map<string, Buffer>();
  let offset = 0;
  let paxPath: string | undefined;
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeOctal = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeOctal || '0', 8);
    const typeFlag = header[156];
    const body = Buffer.from(tar.subarray(offset, offset + size));
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeFlag === 120) {
      const paxText = body.toString('utf8');
      const match = / path=([^\n]+)\n/.exec(paxText);
      if (match) paxPath = match[1];
      continue;
    }
    const name = paxPath ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    paxPath = undefined;
    if (typeFlag === 48 || typeFlag === 0) {
      files.set(name, body);
    }
  }
  return files;
}

function makeKnowledgeCtx(userId: string) {
  return {
    kind: 'public' as const,
    actorRef: { kind: 'user' as const, id: userId },
    caller: { kind: 'user' as const, userId, isDeploymentAdministrator: false },
    scope: { kind: 'workspace' as const },
  };
}

describe('workspace export-service (off-Main)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await fileWorkerClient.shutdownFileWorker();
    for (const fixture of fixtures) {
      fixture.workspace.close();
      fixture.core.close();
    }
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  it('A1/A4: runs export publication and verification on the file worker within Main-loop latency budget, emits verified portable format, and refuses non-administrators', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId);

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

    await expect(
      exportWorkspaceOffMain({
        dataRoot: fixture.dataRoot,
        fileAdmission,
        workspaceId: fixture.workspaceId,
        caller: ownerCaller,
      })
    ).rejects.toThrow(OperationError);

    const publishSpy = vi.spyOn(fileWorkerClient, 'fileWorkerPublishWorkspaceExport');
    const verifySpy = vi.spyOn(fileWorkerClient, 'fileWorkerVerifyWorkspaceExport');

    // Measure Main-loop delay while running a populated export concurrently with unrelated ticks.
    const delays: number[] = [];
    let running = true;
    const ticker = (async () => {
      while (running) {
        const expected = performance.now() + 2;
        await new Promise((resolve) => setTimeout(resolve, 2));
        delays.push(Math.max(0, performance.now() - expected));
      }
    })();

    const first = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission,
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    running = false;
    await ticker;

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(first.fileCount).toBeGreaterThan(0);
    expect(first.checkedFiles).toContain('workspace-files/config/workspace.jsonc');
    expect(first.checkedFiles).toContain('records/workspace-record.json');
    expect(first.checkedFiles).toContain('records/agent-resource-catalog.json');
    expect(first.checkedFiles).toContain('records/recurring-schedules.jsonl');
    expect(first.checkedFiles).toContain('records/recurring-occurrences.jsonl');
    expect(first.checkedFiles).toContain('records/recurring-expired-ranges.jsonl');
    expect(first.checkedFiles).not.toContain('records/workspace.json');
    expect(first.checkedFiles).not.toContain('records/knowledge-proposals.jsonl');
    expect(first.manifest.requiredFeatures).toContain(WORKSPACE_EXPORT_CATALOG_FEATURE);
    expect(first.manifest.requiredFeatures).toContain('workspace.recurring-triggers.v1');
    expect(first.manifest.requiredFeatures).toContain('openkit.thread-entry.v1');

    const sortedDelays = [...delays].sort((a, b) => a - b);
    if (sortedDelays.length >= 5) {
      const p99 = sortedDelays[Math.floor(sortedDelays.length * 0.99)] ?? 0;
      const p999 = sortedDelays[Math.floor(sortedDelays.length * 0.999)] ?? 0;
      expect(p99).toBeLessThanOrEqual(20);
      expect(p999).toBeLessThanOrEqual(50);
    }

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

    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: first.exportId,
        caller: ownerCaller,
      })
    ).rejects.toThrow(OperationError);

    const response = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: first.exportId,
      caller: adminCaller,
    });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    const archiveBytes = new Uint8Array(await response.arrayBuffer());
    const extracted = parseTarArchive(archiveBytes);
    expect(extracted.has(WORKSPACE_EXPORT_MANIFEST_FILE)).toBe(true);
    expect(extracted.has('workspace-files/config/workspace.jsonc')).toBe(true);
    expect(extracted.has('records/workspace.json')).toBe(false);
  });

  it('A2: exports earlier superseded Item revisions, Turn events, and Light App app-local audit evidence with workspace.generative-kernel.v1 declared', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId);

    const ownerCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: false,
    };
    const adminCaller = { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true };
    const scope = {
      dataRoot: fixture.dataRoot,
      owner: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
      caller: ownerCaller,
    };
    const now = '2026-12-22T01:00:00.000Z';
    const threadId = allocateEntityId('th');
    await createThread(scope, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Revised history thread',
      preview: 'Revised history thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });

    const turnId = allocateEntityId('tu');
    await createTurn(scope, {
      turn: {
        id: turnId,
        threadId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        triggerActor: { kind: 'user', id: ownerId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Initial user prompt',
      start: true,
    });

    const itemId = allocateEntityId('it');
    const coreScope = { ...scope, caller: CORE_CALLER };
    const baseItem = {
      id: itemId,
      turnId,
      threadId,
      owner: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
      type: 'assistant-message' as const,
      agentId: 'agent-pi',
      status: 'in_progress' as const,
      createdAt: now,
      completedAt: null,
      text: 'item-revision-1-draft-marker',
    };
    await recordTurn(coreScope, turnId, { items: [baseItem] });
    await recordTurn(coreScope, turnId, {
      items: [
        {
          ...baseItem,
          status: 'completed',
          completedAt: '2026-12-22T01:00:05.000Z',
          text: 'item-revision-2-final-marker',
        },
      ],
    });
    await endTurn(coreScope, turnId, {
      outcome: 'completed',
      completedAt: '2026-12-22T01:00:06.000Z',
    });

    // Create a Light App and mutate a record so app-local audit_events carries both events.
    const kernelOps = createKernelOperations(fixture.dataRoot);
    const kernelCtx = {
      kind: 'public' as const,
      actor: { kind: 'local' as const, userId: ownerId },
      actorRef: { kind: 'user' as const, id: ownerId },
      caller: ownerCaller,
      scope: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
    };
    const createdApp = await kernelOps['kernel.apps.create'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Tracker App',
        purpose: 'Track tasks for export verification.',
        references: [],
        collections: [
          {
            name: 'tasks',
            type: 'base',
            description: 'Task rows.',
            fields: [{ name: 'title', type: 'text', required: true, description: 'Task title.' }],
            indexes: [],
          },
        ],
      },
      kernelCtx as never
    );
    await kernelOps['kernel.records.create'](
      {
        workspaceId: fixture.workspaceId,
        appId: createdApp.appId,
        collection: 'tasks',
        schemaRevision: createdApp.schemaRevision!,
        requestId: randomUUID(),
        data: { title: 'light-app-record-marker' },
      },
      kernelCtx as never
    );

    const exported = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    expect(exported.manifest.requiredFeatures).toContain('workspace.generative-kernel.v1');

    const response = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: exported.exportId,
      caller: adminCaller,
    });
    expect(response.status).toBe(200);
    const extracted = parseTarArchive(new Uint8Array(await response.arrayBuffer()));

    const itemRevisionsText = extracted.get('records/item-revisions.jsonl')?.toString('utf8') ?? '';
    expect(itemRevisionsText).toContain('item-revision-1-draft-marker');
    expect(itemRevisionsText).toContain('item-revision-2-final-marker');

    const currentItemsText = extracted.get('records/items.jsonl')?.toString('utf8') ?? '';
    expect(currentItemsText).toContain('item-revision-2-final-marker');

    const turnEventsText = extracted.get('records/turn-events.jsonl')?.toString('utf8') ?? '';
    expect(turnEventsText).toContain(turnId);
    expect(turnEventsText).toContain('turn-completed');

    const lightAppRecordsText =
      extracted.get('records/light-app-records.jsonl')?.toString('utf8') ?? '';
    expect(lightAppRecordsText).toContain('light-app-record-marker');

    const lightAppAuditText =
      extracted.get('records/light-app-audit-events.jsonl')?.toString('utf8') ?? '';
    expect(lightAppAuditText).toContain('kernel.apps.create');
    expect(lightAppAuditText).toContain('kernel.records.create');
  });

  it('A3: records exact storage_export call and usage once, allows creator and predecessor deployment download, and refuses other admins, foreign deployments, or missing proof', async () => {
    const ownerId = allocateEntityId('usr');
    const admin1Id = allocateEntityId('usr');
    const admin2Id = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, admin1Id, admin2Id]);
    fixtures.push(fixture);
    const deploymentId = seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId);

    const admin1Caller = {
      kind: 'user' as const,
      userId: admin1Id,
      isDeploymentAdministrator: true,
    };
    const admin2Caller = {
      kind: 'user' as const,
      userId: admin2Id,
      isDeploymentAdministrator: true,
    };

    const exported = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: admin1Caller,
    });

    const callId = deriveEntityId('cap', ['storage_export', exported.exportId]);
    const callRows = fixture.workspace
      .prepare('SELECT * FROM capability_calls WHERE call_id = ?')
      .all(callId) as Array<Record<string, unknown>>;
    expect(callRows).toHaveLength(1);
    expect(callRows[0]).toMatchObject({
      call_id: callId,
      workspace_id: fixture.workspaceId,
      family: 'storage',
      operation: 'workspace.export.write',
      capability_id: 'storage.workspace_export',
      status: 'succeeded',
      provider_ref: 'nanocore-storage',
    });

    const usageRows = fixture.workspace
      .prepare('SELECT * FROM usage_records WHERE capability_call_id = ? ORDER BY unit')
      .all(callId) as Array<Record<string, unknown>>;
    expect(usageRows).toHaveLength(2);
    expect(usageRows.map((row) => [row.unit, row.quantity, row.responsible_user_id])).toEqual([
      ['bytes', exported.totalBytes, admin1Id],
      ['files', exported.fileCount, admin1Id],
    ]);

    // Replay of exportRecordAccounting with identical quantities creates zero duplicate rows.
    const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'write',
    });
    const replay = await getCoreStorageClient(fixture.dataRoot).write(
      target,
      workspaceStorageOperations.ops.exportRecordAccounting,
      {
        caller: admin1Caller,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
        fileCount: exported.fileCount,
        totalBytes: exported.totalBytes,
      }
    );
    expect(replay.value.recorded).toBe(false);
    expect(
      fixture.workspace
        .prepare('SELECT COUNT(*) AS count FROM usage_records WHERE capability_call_id = ?')
        .get(callId)
    ).toEqual({ count: 2 });

    // Creator downloads cleanly.
    const creatorRes = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: exported.exportId,
      caller: admin1Caller,
    });
    expect(creatorRes.status).toBe(200);
    await creatorRes.arrayBuffer();

    // Another deployment administrator is refused (403).
    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
        caller: admin2Caller,
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof OperationError && error.status === 403
    );

    // Foreign deployment (neither current nor predecessor) is refused (403); predecessor succeeds.
    const nextDeploymentId = allocateEntityId('dep');
    seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId, {
      deploymentId: nextDeploymentId,
    });
    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
        caller: admin1Caller,
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof OperationError && error.status === 403
    );

    seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId, {
      deploymentId: nextDeploymentId,
      predecessorDeploymentId: deploymentId,
    });
    const predRes = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: exported.exportId,
      caller: admin1Caller,
    });
    expect(predRes.status).toBe(200);
    await predRes.arrayBuffer();

    // Removing the creator accounting proof causes creator download to fail closed (403).
    fixture.workspace.prepare('DELETE FROM usage_records WHERE capability_call_id = ?').run(callId);
    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
        caller: admin1Caller,
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof OperationError && error.status === 403
    );
  });

  it('A4: refuses download when manifest inventory is truncated (with original or recomputed contentDigest) or a file is tampered', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId);

    const adminCaller = { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true };
    const exported = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });

    const exportDir = join(
      fixture.dataRoot,
      'server',
      'exports',
      'workspaces',
      fixture.workspaceId,
      exported.exportId
    );
    const manifestPath = join(exportDir, WORKSPACE_EXPORT_MANIFEST_FILE);
    const originalManifestText = readFileSync(manifestPath, 'utf8');
    const parsedManifest = JSON.parse(originalManifestText) as {
      contentDigest: string;
      contentInventory: Array<{ path: string; digest: string; bytes: number }>;
    };

    // Case 1 (exact reviewer probe): remove one inventory entry while keeping original contentDigest.
    const truncated = {
      ...parsedManifest,
      contentInventory: parsedManifest.contentInventory.filter(
        (entry) => entry.path !== 'records/workspace-record.json'
      ),
    };
    writeFileSync(manifestPath, `${JSON.stringify(truncated, null, 2)}\n`);
    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
        caller: adminCaller,
      })
    ).rejects.toThrow(OperationError);

    // Case 2: recompute contentDigest for truncated inventory while undeclared file remains on disk.
    const truncatedWithNewDigest = {
      ...truncated,
      contentDigest: `sha256:${sha256Hex(JSON.stringify(truncated.contentInventory))}`,
    };
    writeFileSync(manifestPath, `${JSON.stringify(truncatedWithNewDigest, null, 2)}\n`);
    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
        caller: adminCaller,
      })
    ).rejects.toThrow(OperationError);

    // Case 3: restore manifest, then tamper with an exported file's bytes -> fails closed.
    writeFileSync(manifestPath, originalManifestText);
    const recordPath = join(exportDir, 'records', 'workspace-record.json');
    writeFileSync(recordPath, `${readFileSync(recordPath, 'utf8')} `);
    await expect(
      streamWorkspaceExportArchiveOffMain({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
        caller: adminCaller,
      })
    ).rejects.toThrow(OperationError);
  });

  it('A5: refuses export when a recorded Knowledge Notebook repository is missing or a Source raw original fails verification', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId);

    const adminCaller = { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true };
    const knowledgeOps = createKnowledgeOperationImplementations({ dataRoot: fixture.dataRoot });
    const source = await knowledgeOps['knowledge.source.register'](
      {
        workspaceId: fixture.workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'Strict export source',
        content: 'Verified raw bytes for export.',
      },
      makeKnowledgeCtx(ownerId) as never
    );
    const fileAdmission = new FileStorageAdmission(fixture.dataRoot, () => 0n);

    // Intact Knowledge Notebook + Source exports cleanly with exactly one Source row.
    const okExport = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission,
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    expect(okExport.manifest.knowledgeNotebookRevision).toBeTruthy();
    const okArchive = parseTarArchive(
      new Uint8Array(
        await (
          await streamWorkspaceExportArchiveOffMain({
            dataRoot: fixture.dataRoot,
            workspaceId: fixture.workspaceId,
            exportId: okExport.exportId,
            caller: adminCaller,
          })
        ).arrayBuffer()
      )
    );
    const sourceLines = (okArchive.get('records/knowledge-sources.jsonl')?.toString('utf8') ?? '')
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(sourceLines).toHaveLength(1);
    expect(sourceLines[0]).toContain(source.source.id);

    // Corrupting the raw original on disk MUST fail closed (never swallow or double-push).
    const rawSourcesDir = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'knowledge',
      'raw',
      'sources',
      source.source.id
    );
    const [rawFileName] = await readdir(rawSourcesDir);
    const rawFilePath = join(rawSourcesDir, rawFileName!);
    const originalRawBytes = readFileSync(rawFilePath);
    writeFileSync(rawFilePath, Buffer.from('corrupted-bytes-mismatching-digest'));
    await expect(
      exportWorkspaceOffMain({
        dataRoot: fixture.dataRoot,
        fileAdmission,
        workspaceId: fixture.workspaceId,
        caller: adminCaller,
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof OperationError && error.status === 503
    );

    // Restore raw original, then delete notebook.git -> MUST fail closed (never empty export).
    writeFileSync(rawFilePath, originalRawBytes);
    rmSync(join(fixture.dataRoot, 'workspaces', fixture.workspaceId, 'knowledge', 'notebook.git'), {
      recursive: true,
      force: true,
    });
    await expect(
      exportWorkspaceOffMain({
        dataRoot: fixture.dataRoot,
        fileAdmission,
        workspaceId: fixture.workspaceId,
        caller: adminCaller,
      })
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof OperationError && error.status === 503
    );
  });

  it('B1: streams a multi-file export larger than CONTENT_BODY_LIMITS.fileBytes incrementally and handles mid-stream cancellation cleanly', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture.dataRoot, fixture.workspaceId);

    const adminCaller = { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true };
    const wsTarget = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'write',
    });
    const wsRoot = join(fixture.dataRoot, 'workspaces', fixture.workspaceId);
    const stageDir = join(fixture.dataRoot, 'workspaces', '.staging');
    mkdirSync(stageDir, { recursive: true });

    // 3 files x 12 MiB = 36 MiB total > CONTENT_BODY_LIMITS.fileBytes (32 MiB).
    const fileSize = 12 * 1024 * 1024;
    const expectedDigests: Array<{ readonly path: string; readonly digest: string }> = [];
    for (let index = 0; index < 3; index += 1) {
      const payload = Buffer.alloc(fileSize, 0x41 + index);
      const digest = `sha256:${sha256Hex(payload)}`;
      const stagePath = join(stageDir, `large-${index}.bin`);
      writeFileSync(stagePath, payload);
      const imported = await getCoreStorageClient(fixture.dataRoot).write(
        wsTarget,
        artifactStorageOperations.ops.import,
        {
          workspaceId: fixture.workspaceId,
          workspaceRoot: wsRoot,
          caller: adminCaller,
          actor: { kind: 'user', id: adminId },
          requestId: randomUUID(),
          title: `Large payload ${index}`,
          mediaType: 'application/octet-stream',
          byteLength: fileSize,
          contentDigest: digest,
          payloadPath: stagePath,
        }
      );
      expectedDigests.push({
        path: `artifacts/${imported.value.artifactId}/versions/1/payload`,
        digest,
      });
    }

    const exported = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    expect(exported.totalBytes).toBeGreaterThan(CONTENT_BODY_LIMITS.fileBytes);

    // 1. Mid-stream cancellation closes cleanly after reading the first chunk.
    const cancelController = new AbortController();
    const cancelledRes = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: exported.exportId,
      caller: adminCaller,
      signal: cancelController.signal,
    });
    expect(cancelledRes.status).toBe(200);
    const reader = cancelledRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    cancelController.abort();
    await reader.cancel();

    // 2. Full incremental stream completes and decompresses all 3 x 12 MiB payloads intact.
    const fullRes = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: exported.exportId,
      caller: adminCaller,
    });
    expect(fullRes.status).toBe(200);
    const extracted = parseTarArchive(new Uint8Array(await fullRes.arrayBuffer()));
    for (const expected of expectedDigests) {
      const bytes = extracted.get(expected.path);
      expect(bytes).toBeDefined();
      expect(bytes!.byteLength).toBe(fileSize);
      expect(`sha256:${sha256Hex(bytes!)}`).toBe(expected.digest);
    }
  }, 60_000);
});
