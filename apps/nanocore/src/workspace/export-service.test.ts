import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { zstdDecompressSync } from 'node:zlib';
import { parsePortableAgentResourceCatalog } from '@openkit/config-schema';
import { allocateEntityId, deriveEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { artifactStorageOperations } from '../artifact-storage-operations.js';
import {
  AGENT_RESOURCE_CATALOG_EXPORT_PATH,
  skillPayloadExportPath,
} from '../catalog/catalog-portability.js';
import { createMcpConfig, importWorkspaceSkill } from '../catalog/resource-catalog.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createKnowledgeOperationImplementations } from '../knowledge/workspace-knowledge-service.js';
import { recordObservationContent, recordTurnObservation } from '../runtime/turn-observations.js';
import { createThread, createTurn, endTurn, recordTurn } from '../runtime/work-history-writes.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { CONTENT_BODY_LIMITS } from '../storage/content-body.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { openCoreDb } from '../storage/db.js';
import * as fileWorkerClient from '../storage/file-worker-client.js';
import { ensureLayout, workspaceGenerationPath, workspaceLiveDir } from '../storage/fs-layout.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { WORK_OBSERVATION_TRUNCATION_FEATURE } from '../storage/work-observation-collection.js';
import { WORKSPACE_EXPORT_MANIFEST_FILE } from '../storage/workspace-archive.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import { disposeCores, ok, type startCore } from '../test-support/core-process.js';
import { startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openBeforeTheHost,
  seedWorkers,
  startTask,
} from '../test-support/outside-host.js';
import { createWorkspaceOffMain } from '../workspace-provisioning.js';
import {
  exportWorkspaceOffMain,
  settleInterruptedWorkspaceExports,
  streamWorkspaceExportArchiveOffMain,
} from './export-service.js';

const NOW = '2026-12-22T00:00:00.000Z';
const roots: string[] = [];
/** How many bytes of the disk Core leaves alone. All work on one disk shares it. */
let keptFree = 0n;

afterEach(async () => {
  keptFree = 0n;
  vi.restoreAllMocks();
  await fileWorkerClient.shutdownFileWorker();
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

/** A Workspace with its owner and two administrators of the deployment. */
async function openWorkspace() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-export-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot);
  const [ownerId, adminId, otherAdminId] = [
    allocateEntityId('usr'),
    allocateEntityId('usr'),
    allocateEntityId('usr'),
  ];
  const core = openCoreDb(dataRoot);
  try {
    applyScopedMigrations({ scope: 'core', sqlite: core.sqlite, dataRoot });
    const user = core.sqlite.prepare(
      `INSERT INTO users
         (id, display_name, email, email_verified, kind, status, created_at, updated_at)
       VALUES (?, 'Person', ?, 1, 'human', 'active', 1734825600000, 1734825600000)`
    );
    for (const id of [ownerId, adminId, otherAdminId]) user.run(id, `${id}@example.test`);
  } finally {
    core.sqlite.close();
  }
  const person = (userId: string, isDeploymentAdministrator: boolean) => ({
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator,
  });
  const owner = person(ownerId, false);
  const admin = person(adminId, true);
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller: owner,
    requestId: randomUUID(),
    name: 'Export Test Workspace',
  });
  const history = {
    dataRoot,
    owner: { kind: 'workspace' as const, workspaceId },
    caller: owner,
  };
  const exports = join(dataRoot, 'server', 'exports');
  const placeOf = (exportId: string) => join(exports, 'workspaces', workspaceId, exportId);
  const namesIn = async (path: string) => readdir(path).catch(() => [] as string[]);
  const download = (exportId: string, caller = admin, signal?: AbortSignal) =>
    streamWorkspaceExportArchiveOffMain({ dataRoot, workspaceId, exportId, caller, signal });
  return {
    dataRoot,
    workspaceId,
    /** Reads or changes rows of the Workspace. */
    inDatabase: <T>(work: (database: Database.Database) => T): T => {
      const place = workspaceLiveDir(dataRoot, workspaceId);
      const database = new Database(workspaceGenerationPath(place, workspaceId, 1));
      try {
        return work(database);
      } finally {
        database.close();
      }
    },
    /** Gives the deployment another identity. */
    become: (identity: { readonly predecessorDeploymentId?: string }) => {
      const path = join(dataRoot, 'server', 'layout.json');
      const { deploymentId, ...layout } = JSON.parse(readFileSync(path, 'utf8'));
      const next = { ...layout, deploymentId: allocateEntityId('dep'), ...identity };
      writeFileSync(path, JSON.stringify(next));
      return deploymentId as string;
    },
    owner,
    admin,
    otherAdmin: person(otherAdminId, true),
    history,
    asCore: { ...history, caller: CORE_CALLER },
    placeOf,
    /** Every export that has its place, and every one that does not. */
    placed: () => namesIn(join(exports, 'workspaces', workspaceId)),
    staged: () => namesIn(join(exports, '.staging', 'workspaces', workspaceId)),
    exportAs: (requestId = randomUUID(), caller = admin, recheck?: () => void) =>
      exportWorkspaceOffMain({
        dataRoot,
        fileAdmission: new FileStorageAdmission(dataRoot, () => keptFree),
        workspaceId,
        caller,
        requestId,
        recheck,
      }),
    download,
    /** Downloads an export and gives its files. */
    filesOf: async (exportId: string) => {
      const response = await download(exportId);
      expect(response.status).toBe(200);
      return parseTarArchive(new Uint8Array(await response.arrayBuffer()));
    },
    /** Starts one Turn in a new Thread. */
    async startTurn() {
      const threadId = allocateEntityId('th');
      const turnId = allocateEntityId('tu');
      await createThread(history, {
        id: threadId,
        owner: history.owner,
        name: 'Work to export',
        preview: 'Work to export',
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        createdAt: NOW,
        updatedAt: NOW,
      });
      await createTurn(history, {
        turn: {
          id: turnId,
          threadId,
          owner: history.owner,
          triggerActor: { kind: 'user', id: ownerId },
          error: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Start',
        start: true,
      });
      const message = {
        id: allocateEntityId('it'),
        turnId,
        threadId,
        owner: history.owner,
        type: 'assistant-message' as const,
        agentId: 'agent-pi',
        createdAt: NOW,
      };
      return { threadId, turnId, message };
    },
  };
}

const refusedWith = (status: number) => expect.objectContaining({ status });

describe('what an export of a Workspace holds', () => {
  it('holds every revision of an Item, the events of a Turn, and the history of a Light App', async () => {
    const { dataRoot, workspaceId, owner, asCore, exportAs, filesOf, startTurn } =
      await openWorkspace();
    const { turnId, message } = await startTurn();
    await recordTurn(asCore, turnId, {
      items: [{ ...message, status: 'in_progress', completedAt: null, text: 'first-draft' }],
    });
    await recordTurn(asCore, turnId, {
      items: [{ ...message, status: 'completed', completedAt: NOW, text: 'final-text' }],
    });
    await endTurn(asCore, turnId, { outcome: 'completed', completedAt: NOW });
    // Create a Light App and mutate a record so app-local audit_events carries both events.
    const kernelOps = createKernelOperations(dataRoot);
    const kernelCtx = {
      kind: 'public' as const,
      actor: { kind: 'local' as const, userId: owner.userId },
      actorRef: { kind: 'user' as const, id: owner.userId },
      caller: owner,
      scope: { kind: 'workspace' as const, workspaceId: workspaceId },
    };
    const createdApp = await kernelOps['kernel.apps.create'](
      {
        workspaceId: workspaceId,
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
        workspaceId: workspaceId,
        appId: createdApp.appId,
        collection: 'tasks',
        schemaRevision: createdApp.schemaRevision!,
        requestId: randomUUID(),
        data: { title: 'light-app-record-marker' },
      },
      kernelCtx as never
    );

    const exported = await exportAs();
    expect(exported.manifest.requiredFeatures).toContain('workspace.generative-kernel.v1');
    const files = await filesOf(exported.exportId);
    const textOf = (name: string) => files.get(`records/${name}.jsonl`)?.toString('utf8') ?? '';
    expect(textOf('item-revisions')).toContain('first-draft');
    expect(textOf('item-revisions')).toContain('final-text');
    expect(textOf('items')).toContain('final-text');
    expect(textOf('items')).not.toContain('first-draft');
    expect(textOf('turn-events')).toContain('turn-completed');
    expect(textOf('light-app-records')).toContain('light-app-record-marker');
    expect(textOf('light-app-audit-events')).toContain('kernel.apps.create');
    expect(textOf('light-app-audit-events')).toContain('kernel.records.create');
  });

  it('holds the catalog and the kept bytes of its Skills', async () => {
    const { dataRoot, workspaceId, owner, exportAs, filesOf } = await openWorkspace();
    const { catalog } = createMcpConfig({
      dataRoot,
      owner: { kind: 'workspace', workspaceId },
      displayName: 'Review Catalog MCP',
      id: 'review-catalog-mcp',
      createdAt: NOW,
      expectedRevision: 0,
      allowedTools: ['search'],
      declaration: { kind: 'http', endpoint: 'https://mcp.example.com/review' },
    });
    const skill = '---\nname: review-skill\ndescription: Kept bytes.\n---\n# Review\n';
    const { version } = importWorkspaceSkill({
      dataRoot,
      workspaceId,
      displayName: 'Review Skill',
      id: 'review-skill',
      createdAt: NOW,
      expectedRevision: catalog.revision,
      activate: false,
      producer: { kind: 'user', id: owner.userId },
      tree: [
        { kind: 'file', path: 'SKILL.md', contentBase64: Buffer.from(skill).toString('base64') },
      ],
    });

    const files = await filesOf((await exportAs()).exportId);
    const jsonOf = (path: string) => JSON.parse(files.get(path)!.toString('utf8'));
    const portable = parsePortableAgentResourceCatalog(jsonOf(AGENT_RESOURCE_CATALOG_EXPORT_PATH));
    expect(portable.mcp.entries.map(({ id }) => id)).toContain('review-catalog-mcp');
    expect(portable.skills.entries.map(({ id }) => id)).toContain('review-skill');
    expect(jsonOf(skillPayloadExportPath(version.entryId, version.digest)).tree).toMatchObject([
      { path: 'SKILL.md', contentBase64: Buffer.from(skill).toString('base64') },
    ]);
  });

  it('is refused while an original of Knowledge is changed or its notebook is missing', async () => {
    const { dataRoot, workspaceId, owner, exportAs, filesOf, placed, staged } =
      await openWorkspace();
    const knowledge = createKnowledgeOperationImplementations({ dataRoot });
    const { source } = await knowledge['knowledge.source.register'](
      {
        workspaceId,
        requestId: randomUUID(),
        kind: 'document',
        title: 'An original',
        content: 'The bytes of an original.',
      },
      {
        kind: 'public',
        actorRef: { kind: 'user', id: owner.userId },
        caller: owner,
        scope: { kind: 'workspace' },
      } as never
    );
    const whole = await exportAs();
    expect(whole.manifest.knowledgeNotebookRevision).toBeTruthy();
    const sources = (await filesOf(whole.exportId)).get('records/knowledge-sources.jsonl');
    expect(sources?.toString('utf8').trim().split('\n')).toEqual([
      expect.stringContaining(source.id),
    ]);

    const root = join(dataRoot, 'workspaces', workspaceId, 'knowledge');
    const originals = join(root, 'raw', 'sources', source.id);
    const original = join(originals, (await readdir(originals))[0]!);
    const bytes = readFileSync(original);
    writeFileSync(original, 'other bytes');
    await expect(exportAs()).rejects.toEqual(refusedWith(503));
    writeFileSync(original, bytes);
    rmSync(join(root, 'notebook.git'), { recursive: true });
    await expect(exportAs()).rejects.toEqual(refusedWith(503));
    expect(await placed()).toEqual([whole.exportId]);
    expect(await staged()).toEqual([]);
  });

  it('holds content that a Worker announced only after all of it was published', async () => {
    const { asCore, exportAs, filesOf, startTurn } = await openWorkspace();
    const { turnId } = await startTurn();
    const bytes = Buffer.from('What the Worker saw.');
    const parts = [bytes.subarray(0, 8), bytes.subarray(8)].map((part) => part.toString('base64'));
    const content = { bytes: bytes.length, sha256: `sha256:${sha256Hex(bytes)}`, chunkCount: 2 };
    const exportedRows = async () => {
      const files = await filesOf((await exportAs()).exportId);
      const text = files.get('records/turn-observations.jsonl')!.toString('utf8').trim();
      return text.split('\n').map((line) => JSON.parse(line));
    };
    const keepPart = (index: number) =>
      recordObservationContent(asCore, turnId, {
        observationId: 'log',
        index,
        byteOffset: index * 8,
        data: parts[index]!,
      });
    await recordTurnObservation(asCore, turnId, {
      id: 'log',
      type: 'runtime.observed',
      ts: NOW,
      obs: 'worker-shim',
      payload: { content },
    });
    await keepPart(0);
    const early = await exportedRows();
    expect(early.map(({ id }) => id)).toEqual(['log', 'log/content/0']);
    expect(JSON.stringify(early)).not.toContain(parts[0]);
    await keepPart(1);
    await endTurn(asCore, turnId, { outcome: 'completed', completedAt: NOW });
    expect(await exportedRows()).toMatchObject([
      { id: 'log', turnId },
      { id: 'log/content/0', turnId, bodyText: parts[0] },
      { id: 'log/content/1', turnId, bodyText: parts[1] },
      { id: 'log/content/end', turnId, type: 'capture.published' },
    ]);
  });

  it('needs room for all its records, and says so when there is none', async () => {
    const { asCore, exportAs, startTurn, placed, staged } = await openWorkspace();
    const { turnId, message } = await startTurn();
    const text = 'H'.repeat(3 * 1024 * 1024);
    await recordTurn(asCore, turnId, {
      items: [{ ...message, status: 'completed', completedAt: NOW, text }],
    });
    await endTurn(asCore, turnId, { outcome: 'completed', completedAt: NOW });
    // The text stands in the current Item and in its only revision.
    const { exportId, totalBytes } = await exportAs();
    expect(totalBytes).toBeGreaterThan(2 * text.length);

    keptFree = 2n ** 80n;
    await expect(exportAs()).rejects.toEqual(refusedWith(507));
    expect(await placed()).toEqual([exportId]);
    expect(await staged()).toEqual([]);
  });

  it('leaves the main thread to other work', async () => {
    const { asCore, exportAs, startTurn } = await openWorkspace();
    const { turnId, message } = await startTurn();
    const text = 'M'.repeat(3 * 1024 * 1024);
    await recordTurn(asCore, turnId, {
      items: [{ ...message, status: 'completed', completedAt: NOW, text }],
    });
    const delays: number[] = [];
    let isRunning = true;
    const others = (async () => {
      while (isRunning) {
        const from = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 2));
        delays.push(performance.now() - from - 2);
      }
    })();
    await exportAs();
    isRunning = false;
    await others;
    delays.sort((a, b) => a - b);
    expect(delays.length).toBeGreaterThan(20);
    expect(delays[Math.floor(delays.length * 0.99)]).toBeLessThanOrEqual(50);
  });
});

describe('the record of an export', () => {
  it('counts the export once as storage use of the person who asked', async () => {
    const { inDatabase, admin, exportAs } = await openWorkspace();
    const requestId = randomUUID();
    const exported = await exportAs(requestId);
    expect(await exportAs(requestId)).toEqual(exported);
    const [calls, uses] = inDatabase((database) => [
      database.prepare('SELECT call_id, operation, status FROM capability_calls').all(),
      database
        .prepare(
          `SELECT capability_call_id, unit, quantity, responsible_user_id
           FROM usage_records ORDER BY unit`
        )
        .all(),
    ]);
    const callId = deriveEntityId('cap', ['storage_export', exported.exportId]);
    expect(calls).toEqual([
      { call_id: callId, operation: 'workspace.export.write', status: 'succeeded' },
    ]);
    expect(uses).toEqual(
      [
        { unit: 'bytes', quantity: exported.totalBytes },
        { unit: 'files', quantity: exported.fileCount },
      ].map((use) => ({ capability_call_id: callId, responsible_user_id: admin.userId, ...use }))
    );
  });

  it('gives the same export under the same request, also after its receipt has ended', async () => {
    const { inDatabase, exportAs, placed } = await openWorkspace();
    const requestId = randomUUID();
    const exported = await exportAs(requestId);
    const receipts = "idempotency_requests WHERE command_name = 'workspace.export'";
    const days = inDatabase((database) =>
      database
        .prepare(`SELECT julianday(expires_at) - julianday(created_at) FROM ${receipts}`)
        .pluck()
        .all()
    ) as number[];
    expect(days.map(Math.round)).toEqual([7]);
    for (const end of [
      `UPDATE idempotency_requests
       SET created_at = '2020-01-01T00:00:00.000Z', expires_at = '2020-01-08T00:00:00.000Z'
       WHERE command_name = 'workspace.export'`,
      `DELETE FROM ${receipts}`,
    ]) {
      expect(inDatabase((database) => database.prepare(end).run().changes)).toBe(1);
      expect(await exportAs(requestId)).toEqual(exported);
    }
    expect(await placed()).toEqual([exported.exportId]);
  });

  it('decides about a finished export when Core does not learn whether it was written', async () => {
    const { dataRoot, exportAs, placed, staged } = await openWorkspace();
    const client = getCoreStorageClient(dataRoot);
    const write = client.write.bind(client);
    const unknown = new ControlStoreWorkerError('worker-exited', 'unknown', 'No answer.');
    const isExport = (operation: unknown) =>
      operation === workspaceStorageOperations.ops.exportRecordAccounting;
    const lose = (isWritten: boolean) =>
      vi.spyOn(client, 'write').mockImplementation(async (...args) => {
        const answer = isExport(args[1]) && !isWritten ? undefined : await write(...args);
        if (isExport(args[1])) throw unknown;
        return answer as never;
      });

    // It was written: the same request finds this export and builds no second one.
    const requestId = randomUUID();
    lose(true);
    await expect(exportAs(requestId)).rejects.toBe(unknown);
    vi.restoreAllMocks();
    const [exportId] = await staged();
    expect(await placed()).toEqual([]);
    expect((await exportAs(requestId)).exportId).toBe(exportId);
    expect(await placed()).toEqual([exportId]);
    expect(await staged()).toEqual([]);

    // It was written, and Core starts again before anybody asks.
    lose(true);
    await expect(exportAs()).rejects.toBe(unknown);
    vi.restoreAllMocks();
    const [second] = await staged();
    await settleInterruptedWorkspaceExports(dataRoot);
    expect((await placed()).sort()).toEqual([exportId, second].sort());
    expect(await staged()).toEqual([]);

    // It was not written: nobody was told about this export, so it goes, and the request starts anew.
    const again = randomUUID();
    lose(false);
    await expect(exportAs(again)).rejects.toBe(unknown);
    vi.restoreAllMocks();
    const [lost] = await staged();
    const third = await exportAs(again);
    expect(third.exportId).not.toBe(lost);
    expect((await placed()).sort()).toEqual([exportId, second, third.exportId].sort());
    expect(await staged()).toEqual([]);
  });

  it('is not written for a person who lost the right while Core built the export', async () => {
    const { admin, exportAs, placed, staged } = await openWorkspace();
    const lostTheRight = new Error('The person is no administrator any more.');
    await expect(
      exportAs(randomUUID(), admin, () => {
        throw lostTheRight;
      })
    ).rejects.toBe(lostTheRight);
    expect(await placed()).toEqual([]);
    expect(await staged()).toEqual([]);
  });

  it('gives the export only to the person who made it, in this deployment or its successor', async () => {
    const { inDatabase, become, owner, otherAdmin, exportAs, download, filesOf } =
      await openWorkspace();
    const requestId = randomUUID();
    const { exportId } = await exportAs(requestId);
    for (const caller of [owner, otherAdmin])
      await expect(download(exportId, caller)).rejects.toEqual(refusedWith(403));
    await expect(exportAs(requestId, owner)).rejects.toEqual(refusedWith(403));

    const deploymentId = become({});
    await expect(download(exportId)).rejects.toEqual(refusedWith(403));
    become({ predecessorDeploymentId: deploymentId });
    await filesOf(exportId);

    inDatabase((database) => database.exec('DELETE FROM usage_records'));
    await expect(download(exportId)).rejects.toEqual(refusedWith(403));
  });
});

/** Changes files of an export, and describes them again as the export would. */
function rewriteExport(
  root: string,
  change: {
    readonly texts?: Readonly<Record<string, string>>;
    readonly paths?: Readonly<Record<string, string>>;
    readonly features?: (features: readonly string[]) => readonly string[];
  }
): void {
  const path = join(root, WORKSPACE_EXPORT_MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
    readonly requiredFeatures: readonly string[];
    readonly contentInventory: { path: string; digest: string; bytes: number }[];
  };
  const contentInventory = manifest.contentInventory
    .map((entry) => {
      const text = change.texts?.[entry.path];
      if (text !== undefined) writeFileSync(join(root, entry.path), text);
      const moved = change.paths?.[entry.path];
      if (moved) {
        mkdirSync(dirname(join(root, moved)), { recursive: true });
        renameSync(join(root, entry.path), join(root, moved));
      }
      return {
        path: moved ?? entry.path,
        ...(text === undefined
          ? { digest: entry.digest, bytes: entry.bytes }
          : { digest: `sha256:${sha256Hex(text)}`, bytes: Buffer.byteLength(text) }),
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  writeFileSync(
    path,
    `${JSON.stringify({
      ...manifest,
      requiredFeatures: change.features?.(manifest.requiredFeatures) ?? manifest.requiredFeatures,
      contentInventory,
      contentDigest: `sha256:${sha256Hex(JSON.stringify(contentInventory))}`,
    })}\n`
  );
}

describe('the download of an export', () => {
  it('is refused when a file was changed, or is not described any more', async () => {
    const { exportAs, download, placeOf } = await openWorkspace();
    const { exportId } = await exportAs();
    const root = placeOf(exportId);
    const manifestPath = join(root, WORKSPACE_EXPORT_MANIFEST_FILE);
    const manifestText = readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestText) as {
      readonly contentInventory: readonly { readonly path: string }[];
    };
    const contentInventory = manifest.contentInventory.filter(
      ({ path }) => path !== 'records/workspace-record.json'
    );
    const contentDigest = `sha256:${sha256Hex(JSON.stringify(contentInventory))}`;
    for (const changed of [
      { ...manifest, contentInventory },
      { ...manifest, contentInventory, contentDigest },
    ]) {
      writeFileSync(manifestPath, `${JSON.stringify(changed, null, 2)}\n`);
      await expect(download(exportId)).rejects.toEqual(refusedWith(503));
    }
    writeFileSync(manifestPath, manifestText);
    const record = join(root, 'records', 'workspace-record.json');
    writeFileSync(record, `${readFileSync(record, 'utf8')} `);
    await expect(download(exportId)).rejects.toEqual(refusedWith(503));
    rmSync(root, { recursive: true });
    await expect(download(exportId)).rejects.toEqual(refusedWith(503));
  });

  it('gives an export that is larger than one file may be, and ends when the person leaves', async () => {
    const { dataRoot, workspaceId, admin, exportAs, download, filesOf } = await openWorkspace();
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const stage = join(dataRoot, 'workspaces', '.staging');
    mkdirSync(stage, { recursive: true });
    const size = 12 * 1024 * 1024;
    const expected = new Map<string, string>();
    for (const index of [0, 1, 2]) {
      const payload = Buffer.alloc(size, 0x41 + index);
      const contentDigest = `sha256:${sha256Hex(payload)}`;
      const payloadPath = join(stage, `large-${index}.bin`);
      writeFileSync(payloadPath, payload);
      const { value } = await getCoreStorageClient(dataRoot).write(
        target,
        artifactStorageOperations.ops.import,
        {
          workspaceId,
          workspaceRoot: join(dataRoot, 'workspaces', workspaceId),
          caller: admin,
          actor: { kind: 'user', id: admin.userId },
          requestId: randomUUID(),
          title: `Large payload ${index}`,
          mediaType: 'application/octet-stream',
          byteLength: size,
          contentDigest,
          payloadPath,
        }
      );
      expected.set(`artifacts/${value.artifactId}/versions/1/payload`, contentDigest);
    }
    const { exportId, totalBytes } = await exportAs();
    expect(totalBytes).toBeGreaterThan(CONTENT_BODY_LIMITS.fileBytes);

    const leaving = new AbortController();
    const reader = (await download(exportId, admin, leaving.signal)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    leaving.abort();
    await reader.cancel();

    const files = await filesOf(exportId);
    for (const [path, digest] of expected)
      expect(`sha256:${sha256Hex(files.get(path)!)}`).toBe(digest);
  }, 60_000);

  it('is possible for an export that keeps observations as 0.2.0-rc.4 did', async () => {
    const { asCore, exportAs, filesOf, startTurn, placeOf } = await openWorkspace();
    const { threadId, turnId } = await startTurn();
    const observation = {
      id: 'seen',
      type: 'runtime.observed',
      ts: NOW,
      obs: 'worker-shim' as const,
      payload: { text: 'kept' },
    };
    await recordTurnObservation(asCore, turnId, observation);
    await endTurn(asCore, turnId, { outcome: 'completed', completedAt: NOW });
    const { exportId } = await exportAs();
    const earlier = `workspace-files/threads/${threadId}/turns/${turnId}/observations.jsonl`;
    rewriteExport(placeOf(exportId), { paths: { 'records/turn-observations.jsonl': earlier } });
    expect((await filesOf(exportId)).get(earlier)?.toString('utf8')).toContain('"kept"');
  });
});

describe('an export with a Turn that had no room for an observation', () => {
  /** Exports a Turn that kept some observations and had no room for the next one. */
  async function exportFullTurn(kept: number) {
    const workspace = await openWorkspace();
    const { asCore, exportAs, startTurn, placeOf, dataRoot, workspaceId } = workspace;
    const { threadId, turnId } = await startTurn();
    const observation = (id: string, text: string) => ({
      id,
      type: 'runtime.observed',
      ts: NOW,
      obs: 'worker-shim' as const,
      payload: { text },
    });
    for (let index = 0; index < kept; index += 1)
      expect(await recordTurnObservation(asCore, turnId, observation(`o${index}`, 'x'))).toBe(
        'open'
      );
    const tooLarge = observation('too-large', 'x'.repeat(70_000));
    expect(await recordTurnObservation(asCore, turnId, tooLarge)).toBe('full');
    await endTurn(asCore, turnId, { outcome: 'completed', completedAt: NOW });
    const exported = await exportAs();
    const { exportId } = exported;
    const root = placeOf(exportId);
    const linesOf = (name: string) =>
      readFileSync(join(root, 'records', name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const text = (lines: readonly object[]) =>
      lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    const turnsPath = 'records/turns.jsonl';
    const observationsPath = 'records/turn-observations.jsonl';
    return {
      exported,
      threadId,
      turnId,
      turn: linesOf('turns.jsonl')[0],
      rows: linesOf('turn-observations.jsonl'),
      /** Opens the export after it says this instead. Its own digests are right. */
      open: async (turn: object, rows: readonly object[], isDeclared = true) => {
        rewriteExport(root, {
          texts: { [turnsPath]: text([turn]), [observationsPath]: text(rows) },
          features: (features) => [
            ...features.filter((feature) => feature !== WORK_OBSERVATION_TRUNCATION_FEATURE),
            ...(isDeclared ? [WORK_OBSERVATION_TRUNCATION_FEATURE] : []),
          ],
        });
        return fileWorkerClient.fileWorkerOpenWorkspaceExport({ dataRoot, workspaceId, exportId });
      },
    };
  }
  const CONTRADICTION = /disagree about openkit|contradicts itself about its omitted/;

  it('says how many observations it lacks, and not which', async () => {
    const { exported, turn, rows } = await exportFullTurn(1);
    expect(exported.manifest.requiredFeatures).toContain(WORK_OBSERVATION_TRUNCATION_FEATURE);
    expect(turn).toMatchObject({
      observationTruncation: {
        reason: 'metadata-bytes',
        omittedCount: 1,
        firstOmittedSequence: 2,
        lastOmittedSequence: 2,
        tail: 'unknown',
      },
      requiredFeatures: ['openkit.work-observations.v1', WORK_OBSERVATION_TRUNCATION_FEATURE],
    });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(turn)).not.toContain('too-large');
  });

  it('is refused when the number of its observations is not the number that it says', async () => {
    const { open, turn, rows } = await exportFullTurn(2);
    const [row] = rows;
    const added = (type: string) => ({ ...row, id: `${type}-1`, type });
    await open(turn, rows);
    // Core added these about an observation, so they have no number.
    await open(turn, [...rows, added('capture.published')]);
    await expect(open(turn, [])).rejects.toThrow(CONTRADICTION);
    await expect(open(turn, [row])).rejects.toThrow(CONTRADICTION);
    await expect(open(turn, [row, added('capture.published')])).rejects.toThrow(CONTRADICTION);
    await expect(open(turn, [...rows, { ...row, id: 'o3' }, { ...row, id: 'o4' }])).rejects.toThrow(
      CONTRADICTION
    );
  });

  it('is read with the rows that 0.2.0-rc.4 added, which have no number either', async () => {
    const { open, turn, turnId, rows } = await exportFullTurn(1);
    const { observationTruncation: summary } = turn;
    const [row] = rows;
    const gap = { ...row, id: 'model-1:publication', parent: 'model-1', type: 'model.capture-gap' };
    const reap = (truncation?: object) => ({
      ...row,
      id: 'reap',
      type: 'turn.reap',
      turnId,
      payload: { truncation },
    });
    await open(turn, [row, gap, { ...row, id: 'p', type: 'content.published' }, reap(summary)]);
    // A Turn from before the limit kept what its summary omits.
    await open(turn, [row, { ...row, id: 'o2' }, reap(summary)]);
    for (const other of [undefined, { ...summary, reason: 'row-count' }])
      await expect(open(turn, [row, reap(other)])).rejects.toThrow(CONTRADICTION);
  });

  it('is refused when the export and the Turn do not both say it', async () => {
    const { open, turn } = await exportFullTurn(0);
    const { observationTruncation, ...silent } = turn;
    const plain = { ...silent, requiredFeatures: ['openkit.work-observations.v1'] };
    await open(turn, []);
    await expect(open(turn, [], false)).rejects.toThrow(CONTRADICTION);
    for (const other of [silent, plain, { ...plain, observationTruncation }])
      await expect(open(other, [])).rejects.toThrow(CONTRADICTION);
  });
});

describe('an export after a Worker worked', () => {
  it('holds the package of the Worker without its local bindings, and is refused without it', async () => {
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

      const { exportId } = ok(
        await core.call('workspace.export', { workspaceId }, administrator.session)
      ) as { readonly exportId: string };

      const download = await core.send(
        `/api/app/workspaces/${workspaceId}/exports/${exportId}/archive`,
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
    } finally {
      await disposeCores();
      await provider.close();
    }
  }, 180_000);
});
