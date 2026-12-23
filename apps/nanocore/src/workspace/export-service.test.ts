import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { zstdDecompressSync } from 'node:zlib';
import { allocateEntityId, deriveEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { artifactStorageOperations } from '../artifact-storage-operations.js';
import {
  AGENT_RESOURCE_CATALOG_EXPORT_PATH,
  readPortableAgentResourceCatalog,
  skillPayloadExportPath,
  WORKSPACE_EXPORT_CATALOG_FEATURE,
} from '../catalog/catalog-portability.js';
import { createMcpConfig, importWorkspaceSkill } from '../catalog/resource-catalog.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createKnowledgeOperationImplementations } from '../knowledge/workspace-knowledge-service.js';
import { OperationError } from '../operation-error.js';
import { recordObservationContent, recordTurnObservation } from '../runtime/turn-observations.js';
import { createThread, createTurn, endTurn, recordTurn } from '../runtime/work-history-writes.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { CONTENT_BODY_LIMITS } from '../storage/content-body.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import * as fileWorkerClient from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { WORK_OBSERVATION_TRUNCATION_FEATURE } from '../storage/work-observation-collection.js';
import { WORKSPACE_EXPORT_MANIFEST_FILE } from '../storage/workspace-archive.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import { disposeCores, ok, startCore } from '../test-support/core-process.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openBeforeTheHost,
  seedWorkers,
  startTask,
} from '../test-support/outside-host.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { exportWorkspaceOffMain, streamWorkspaceExportArchiveOffMain } from './export-service.js';

function seedWorkspaceExportPrereqs(
  fixture: StorageFixture,
  options: { readonly deploymentId?: string; readonly predecessorDeploymentId?: string } = {}
): string {
  const { dataRoot, workspaceId } = fixture;
  const nowMs = Date.parse('2026-12-22T00:00:00.000Z');
  for (const userId of fixture.memberIds) {
    fixture.core
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, email, email_verified, created_at, updated_at, kind, status)
         VALUES (?, ?, ?, 1, ?, ?, 'human', 'active')`
      )
      .run(userId, `User ${userId}`, `${userId}@example.test`, nowMs, nowMs);
  }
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
    seedWorkspaceExportPrereqs(fixture);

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
    seedWorkspaceExportPrereqs(fixture);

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
    const deploymentId = seedWorkspaceExportPrereqs(fixture);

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

    const exportRequestId = randomUUID();
    const exported = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: admin1Caller,
      requestId: exportRequestId,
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

    // Replay of exportRecordAccounting with the same requestId returns the original exportId and creates zero duplicate rows.
    const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'write',
    });
    const replay = await getCoreStorageClient(fixture.dataRoot).write(
      target,
      workspaceStorageOperations.ops.exportRecordAccounting,
      {
        caller: admin1Caller,
        workspaceId: fixture.workspaceId,
        exportId: allocateEntityId('wsexp'),
        requestId: exportRequestId,
        fileCount: exported.fileCount,
        totalBytes: exported.totalBytes,
      }
    );
    expect(replay.replayed).toBe(true);
    expect(replay.value.exportId).toBe(exported.exportId);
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
    seedWorkspaceExportPrereqs(fixture, {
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

    seedWorkspaceExportPrereqs(fixture, {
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
    seedWorkspaceExportPrereqs(fixture);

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
    seedWorkspaceExportPrereqs(fixture);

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
    seedWorkspaceExportPrereqs(fixture);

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

  it('round2-A1: exports a populated catalog/catalog.json MCP entry and retained Skill payloads without config/catalog.jsonc', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture);

    const now = '2026-12-22T02:00:00.000Z';
    const mcpCreated = createMcpConfig({
      dataRoot: fixture.dataRoot,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      displayName: 'Review Catalog MCP',
      id: 'review-catalog-mcp',
      createdAt: now,
      expectedRevision: 0,
      allowedTools: ['search'],
      declaration: {
        kind: 'http',
        endpoint: 'https://mcp.example.com/review',
      },
    });
    const skillBody =
      '---\nname: review-catalog-skill\ndescription: Retained export payload check.\n---\n# Review Skill\nBody marker alpha.\n';
    const skillImported = importWorkspaceSkill({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      displayName: 'Review Catalog Skill',
      id: 'review-catalog-skill',
      createdAt: now,
      expectedRevision: mcpCreated.catalog.revision,
      activate: false,
      producer: { kind: 'user', id: ownerId },
      tree: [
        {
          kind: 'file',
          path: 'SKILL.md',
          contentBase64: Buffer.from(skillBody, 'utf8').toString('base64'),
        },
      ],
    });

    const adminCaller = { kind: 'user' as const, userId: adminId, isDeploymentAdministrator: true };
    const exported = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    const response = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: exported.exportId,
      caller: adminCaller,
    });
    expect(response.status).toBe(200);
    const extracted = parseTarArchive(new Uint8Array(await response.arrayBuffer()));

    const catalogText = extracted.get(AGENT_RESOURCE_CATALOG_EXPORT_PATH)?.toString('utf8');
    expect(catalogText).toBeDefined();
    const portable = readPortableAgentResourceCatalog(catalogText!);
    expect(portable.mcp.entries.map((entry) => entry.id)).toContain('review-catalog-mcp');
    expect(portable.skills.entries.map((entry) => entry.id)).toContain('review-catalog-skill');

    const skillPayloadRel = skillPayloadExportPath(
      skillImported.version.entryId,
      skillImported.version.digest
    );
    const payloadText = extracted.get(skillPayloadRel)?.toString('utf8');
    expect(payloadText).toBeDefined();
    const parsedPayload = JSON.parse(payloadText!) as {
      readonly tree: ReadonlyArray<{
        readonly path: string;
        readonly contentBase64?: string;
      }>;
    };
    const skillFile = parsedPayload.tree.find((entry) => entry.path === 'SKILL.md');
    expect(skillFile?.contentBase64).toBeDefined();
    expect(Buffer.from(skillFile!.contentBase64!, 'base64').toString('utf8')).toContain(
      'Body marker alpha.'
    );
  });

  it('round2-A2: funds non-Artifact history over 4 MiB on the destination filesystem, removes orphans on proved failure, and preserves uncertain accounting', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture);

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
    const now = '2026-12-22T03:00:00.000Z';
    const threadId = allocateEntityId('th');
    await createThread(scope, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Large history thread',
      preview: 'Large history thread',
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
      preview: 'Large reply prompt',
      start: true,
    });
    const largeText = `${'H'.repeat(3 * 1024 * 1024)}-large-history-tail`;
    const coreScope = { ...scope, caller: CORE_CALLER };
    await recordTurn(coreScope, turnId, {
      items: [
        {
          id: allocateEntityId('it'),
          turnId,
          threadId,
          owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
          type: 'assistant-message',
          agentId: 'agent-pi',
          status: 'completed',
          createdAt: now,
          completedAt: now,
          text: largeText,
        },
      ],
    });
    await endTurn(coreScope, turnId, { outcome: 'completed', completedAt: now });

    // 1. Over 6 MiB across items.jsonl + item-revisions.jsonl (zero Artifacts) succeeds cleanly with 0 reserve.
    const fileAdmission = new FileStorageAdmission(fixture.dataRoot, () => 0n);
    const largeExport = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission,
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    expect(largeExport.totalBytes).toBeGreaterThan(6 * 1024 * 1024);
    const largeRes = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: largeExport.exportId,
      caller: adminCaller,
    });
    expect(largeRes.status).toBe(200);
    const extracted = parseTarArchive(new Uint8Array(await largeRes.arrayBuffer()));
    expect(extracted.get('records/items.jsonl')?.toString('utf8')).toContain('large-history-tail');

    const workspaceExportsDir = join(
      fixture.dataRoot,
      'server',
      'exports',
      'workspaces',
      fixture.workspaceId
    );

    // 2. Proved failure after publication (before/during accounting) cleans up its own export directory.
    const failedExportId = allocateEntityId('wsexp');
    const storageClient = getCoreStorageClient(fixture.dataRoot);
    const provedFailSpy = vi
      .spyOn(storageClient, 'write')
      .mockRejectedValueOnce(new Error('proved pre-commit accounting failure'));
    await expect(
      exportWorkspaceOffMain({
        dataRoot: fixture.dataRoot,
        fileAdmission,
        workspaceId: fixture.workspaceId,
        caller: adminCaller,
        exportId: failedExportId,
      })
    ).rejects.toThrow('proved pre-commit accounting failure');
    provedFailSpy.mockRestore();
    expect(await readdir(workspaceExportsDir)).not.toContain(failedExportId);

    // 3. Uncertain accounting outcome (commit='unknown') preserves the published directory for inspection.
    const unknownExportId = allocateEntityId('wsexp');
    const unknownSpy = vi
      .spyOn(storageClient, 'write')
      .mockRejectedValueOnce(
        new ControlStoreWorkerError('worker-exited', 'unknown', 'Worker exited before reply.')
      );
    await expect(
      exportWorkspaceOffMain({
        dataRoot: fixture.dataRoot,
        fileAdmission,
        workspaceId: fixture.workspaceId,
        caller: adminCaller,
        exportId: unknownExportId,
      })
    ).rejects.toThrow(ControlStoreWorkerError);
    unknownSpy.mockRestore();
    expect(await readdir(workspaceExportsDir)).toContain(unknownExportId);
  });

  it('round2-B1: emits canonical openkit.work-observations.truncation.v1 for truncated observations and rejects stripped manifests', async () => {
    const ownerId = allocateEntityId('usr');
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, adminId]);
    fixtures.push(fixture);
    seedWorkspaceExportPrereqs(fixture);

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
    const now = '2026-12-22T04:00:00.000Z';
    const threadId = allocateEntityId('th');
    await createThread(scope, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
      name: 'Truncated obs thread',
      preview: 'Truncated obs thread',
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
      preview: 'Truncated obs turn',
      start: true,
    });
    const observation = {
      id: 'too-large',
      type: 'runtime.observed',
      ts: now,
      obs: 'worker-shim' as const,
      payload: { text: 'x'.repeat(70_000) },
    };
    const core = { ...scope, caller: CORE_CALLER };
    const bytes = Buffer.from('What the Worker saw.');
    const sha256 = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const content = { bytes: bytes.byteLength, sha256, chunkCount: 2 };
    const parts = [bytes.subarray(0, 8), bytes.subarray(8)];
    const data = parts.map((part) => part.toString('base64'));
    const keepPart = (index: number) =>
      recordObservationContent(core, turnId, {
        observationId: 'log',
        index,
        byteOffset: index * 8,
        data: data[index]!,
      });
    await recordTurnObservation(core, turnId, { ...observation, id: 'log', payload: { content } });
    await keepPart(0);
    // Content that is not complete yet is in no copy: nobody can take it back from there.
    const live = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    const partial = readFileSync(
      join(
        fixture.dataRoot,
        'server/exports/workspaces',
        fixture.workspaceId,
        live.exportId,
        'records/turn-observations.jsonl'
      ),
      'utf8'
    );
    expect(partial).toContain('log/content/0');
    expect(partial).not.toContain('bodyText');
    await keepPart(1);
    expect(await recordTurnObservation(core, turnId, observation)).toBe('full');
    await endTurn({ ...scope, caller: CORE_CALLER }, turnId, {
      outcome: 'completed',
      completedAt: now,
    });

    const exported = await exportWorkspaceOffMain({
      dataRoot: fixture.dataRoot,
      fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      workspaceId: fixture.workspaceId,
      caller: adminCaller,
    });
    expect(exported.manifest.requiredFeatures).toContain('openkit.work-observations.v1');
    expect(exported.manifest.requiredFeatures).toContain(WORK_OBSERVATION_TRUNCATION_FEATURE);
    const turnsPath = join(
      fixture.dataRoot,
      'server',
      'exports',
      'workspaces',
      fixture.workspaceId,
      exported.exportId,
      'records',
      'turns.jsonl'
    );
    const [header] = readFileSync(turnsPath, 'utf8').trim().split('\n');
    expect(JSON.parse(header!)).toMatchObject({
      id: turnId,
      observationTruncation: {
        reason: 'metadata-bytes',
        omittedCount: 1,
        firstOmittedSequence: 2,
        lastOmittedSequence: 2,
        tail: 'unknown',
      },
      requiredFeatures: ['openkit.work-observations.v1', WORK_OBSERVATION_TRUNCATION_FEATURE],
    });
    const rows = readFileSync(join(turnsPath, '..', 'turn-observations.jsonl'), 'utf8');
    expect(
      rows
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
    ).toMatchObject([
      { id: 'log' },
      { id: 'log/content/0', bodyText: data[0] },
      { id: 'log/content/1', bodyText: data[1] },
      { id: 'log/content/end', type: 'capture.published' },
    ]);
    // Which observation it was stays private.
    expect(header).not.toContain('too-large');

    const okRes = await streamWorkspaceExportArchiveOffMain({
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      exportId: exported.exportId,
      caller: adminCaller,
    });
    expect(okRes.status).toBe(200);
    await okRes.arrayBuffer();

    // The manifest, the header of the Turn and the last observation of an earlier release must agree.
    const exportDir = join(turnsPath, '..', '..');
    const observationsPath = join(exportDir, 'records', 'turn-observations.jsonl');
    const manifestPath = join(exportDir, WORKSPACE_EXPORT_MANIFEST_FILE);
    const original = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      requiredFeatures: string[];
      contentInventory: Array<{ path: string; digest: string; bytes: number }>;
    };
    const turn = JSON.parse(header!);
    const { observationTruncation: summary, ...silent } = turn;
    const reap = (truncation?: object) => [
      { id: 'reap', type: 'turn.reap', turnId, payload: { truncation } },
    ];
    /** Verifies an export that is complete and unchanged for its own digests, but says this. */
    const verify = (turns: object[], observations: object[], isDeclared = true) => {
      const contentInventory = original.contentInventory.map((entry) => {
        const lines =
          entry.path === 'records/turns.jsonl'
            ? turns
            : entry.path === 'records/turn-observations.jsonl'
              ? observations
              : null;
        if (!lines) return entry;
        const text = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
        writeFileSync(lines === turns ? turnsPath : observationsPath, text);
        return { ...entry, bytes: Buffer.byteLength(text), digest: `sha256:${sha256Hex(text)}` };
      });
      const manifest = {
        ...original,
        contentInventory,
        contentDigest: `sha256:${sha256Hex(JSON.stringify(contentInventory))}`,
        requiredFeatures: original.requiredFeatures.filter(
          (feature) => isDeclared || feature !== WORK_OBSERVATION_TRUNCATION_FEATURE
        ),
      };
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      return fileWorkerClient.fileWorkerVerifyWorkspaceExport({
        dataRoot: fixture.dataRoot,
        workspaceId: fixture.workspaceId,
        exportId: exported.exportId,
      });
    };
    for (const observations of [[], reap(summary)])
      expect((await verify([turn], observations)).manifest.requiredFeatures).toContain(
        WORK_OBSERVATION_TRUNCATION_FEATURE
      );
    const plain = { ...silent, requiredFeatures: ['openkit.work-observations.v1'] };
    for (const contradiction of [
      () => verify([turn], [], false),
      () => verify([silent], []),
      () => verify([plain], []),
      () => verify([{ ...plain, observationTruncation: summary }], []),
      () => verify([turn], reap()),
      () => verify([turn], reap({ ...summary, reason: 'row-count' })),
      () => verify([plain], reap(summary)),
    ])
      await expect(contradiction()).rejects.toThrow(
        /disagree about openkit|contradicts itself about its omitted/
      );
  });

  it('round2-A3 & A4: exports verified Worker package evidence without local bindings, fails closed on missing snapshot, and replays public x-openkit-request-id across restart with one handle and accounting pair', async () => {
    const provider = await startModelProvider();
    let core: Awaited<ReturnType<typeof startCore>> | undefined;
    try {
      const seed = await seedWorkers(provider);
      const { workspaceId, administrator, owner } = seed.team;
      const opened = await openBeforeTheHost(seed);
      core = opened.core;
      const host = opened.host;
      seed.needHost();
      await host.connect();
      host.worker = async (turn) => {
        await turn.start();
        turn.say('Worker package evidence turn.');
        accepted(await turn.finish());
      };
      await endOfTask(core, host, await startTask(core, workspaceId, owner), owner);

      // Read the exact retained AEP snapshot from the public environment.snapshot-list owner.
      const listed = ok(
        await core.call('environment.snapshot-list', { workspaceId }, owner.session)
      ) as {
        readonly items: ReadonlyArray<{
          readonly snapshotId: string;
          readonly launchId: string;
          readonly contentDigest: string;
        }>;
      };
      expect(listed.items).toHaveLength(1);
      const retainedPkg = listed.items[0]!;

      // A4: Repeat public workspace.export with the same x-openkit-request-id (before and after restart).
      const reqId = randomUUID();
      const first = ok(
        await core.call('workspace.export', { workspaceId }, administrator.session, reqId)
      ) as { readonly exportId: string; readonly fileCount: number; readonly totalBytes: number };
      const immediateReplay = ok(
        await core.call('workspace.export', { workspaceId }, administrator.session, reqId)
      ) as { readonly exportId: string; readonly fileCount: number; readonly totalBytes: number };
      expect(immediateReplay.exportId).toBe(first.exportId);
      expect(immediateReplay.fileCount).toBe(first.fileCount);
      expect(immediateReplay.totalBytes).toBe(first.totalBytes);

      // Simulate lost reply across a hard crash/restart.
      await host.disconnect();
      await core.kill();
      core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
      const restartReplay = ok(
        await core.call('workspace.export', { workspaceId }, administrator.session, reqId)
      ) as { readonly exportId: string; readonly fileCount: number; readonly totalBytes: number };
      expect(restartReplay.exportId).toBe(first.exportId);
      expect(restartReplay.fileCount).toBe(first.fileCount);
      expect(restartReplay.totalBytes).toBe(first.totalBytes);

      // Non-administrator repeating the same requestId is refused.
      expect(
        (await core.call('workspace.export', { workspaceId }, owner.session, reqId)).status
      ).toBe(403);

      // Only one export directory exists on disk.
      const workspaceExportsDir = join(
        core.dataRoot,
        'server',
        'exports',
        'workspaces',
        workspaceId
      );
      expect(await readdir(workspaceExportsDir)).toEqual([first.exportId]);

      // A3: Download archive and verify exact retained AEP snapshot + digest and zero local bindings.
      const download = await core.send(
        `/api/app/workspaces/${workspaceId}/exports/${first.exportId}/archive`,
        { method: 'GET' },
        administrator.session
      );
      expect(download.status).toBe(200);
      const extracted = parseTarArchive(new Uint8Array(await download.arrayBuffer()));
      const aepText = extracted
        .get('records/agent-environment-package-snapshots.jsonl')
        ?.toString('utf8');
      expect(aepText).toBeDefined();
      const aepRows = aepText!
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(aepRows).toHaveLength(1);
      expect(aepRows[0]).toMatchObject({
        snapshotId: retainedPkg.snapshotId,
        launchId: retainedPkg.launchId,
        contentDigest: retainedPkg.contentDigest,
        workspaceId,
      });
      expect(extracted.has('records/tables/worker_backend_sessions.jsonl')).toBe(false);
      expect(extracted.has('records/tables/control_executions.jsonl')).toBe(false);
      expect(extracted.has('records/tables/control_execution_steps.jsonl')).toBe(false);
      expect(aepText).not.toContain('sandboxBindingRef');
      expect(aepText).not.toContain('stagingDirectoryRef');

      // A4: Tampering with the exported tree causes a replay of reqId to fail closed (503).
      const exportedRecordPath = join(
        workspaceExportsDir,
        first.exportId,
        'records',
        'workspace-record.json'
      );
      writeFileSync(exportedRecordPath, `${readFileSync(exportedRecordPath, 'utf8')} `);
      expect(
        (await core.call('workspace.export', { workspaceId }, administrator.session, reqId)).status
      ).toBe(503);

      // A3: Removing the Workspace's retained AEP snapshot makes a fresh export fail closed (503).
      const snapshotPath = join(
        core.dataRoot,
        'workspaces',
        workspaceId,
        'runtime',
        'launches',
        retainedPkg.launchId,
        'aep-snapshots',
        `${retainedPkg.snapshotId}.json`
      );
      rmSync(snapshotPath, { force: true });
      expect(
        (await core.call('workspace.export', { workspaceId }, administrator.session)).status
      ).toBe(503);

      // Verify exactly one capability_calls + two usage_records exist for the original export.
      const coreDataRoot = core.dataRoot;
      await core.stop();
      core = undefined;
      const wsTarget = await workspaceTarget(coreDataRoot, workspaceId, { access: 'read' });
      const client = getCoreStorageClient(coreDataRoot);
      const accountingProof = await client.read(
        wsTarget,
        workspaceStorageOperations.ops.exportVerifyCreator,
        {
          caller: {
            kind: 'user',
            userId: administrator.userId,
            isDeploymentAdministrator: true,
          },
          workspaceId,
          exportId: first.exportId,
          fileCount: first.fileCount,
          totalBytes: first.totalBytes,
        }
      );
      expect(accountingProof.authorized).toBe(true);
      const postRestartSnapshot = await client.read(
        wsTarget,
        workspaceStorageOperations.ops.exportSnapshot,
        {
          caller: {
            kind: 'user',
            userId: administrator.userId,
            isDeploymentAdministrator: true,
          },
          workspaceId,
          workspaceRoot: join(coreDataRoot, 'workspaces', workspaceId),
        }
      );
      const exportCalls =
        postRestartSnapshot.tables
          .find((dump) => dump.table === 'capability_calls')
          ?.rows.filter((row) => row.operation === 'workspace.export.write') ?? [];
      const exportUsages =
        postRestartSnapshot.tables
          .find((dump) => dump.table === 'usage_records')
          ?.rows.filter((row) => row.source === 'workspace-export-inventory') ?? [];
      expect(exportCalls).toHaveLength(1);
      expect(exportUsages).toHaveLength(2);
      await shutdownCoreStorageClient(coreDataRoot);
    } finally {
      await disposeCores();
      await provider.close();
    }
  }, 180_000);
});
