import { constants, existsSync, mkdirSync, rmSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress } from 'node:zlib';
import { WorkspaceExportResponseSchema } from '@openkit/app-api-schemas';
import {
  WORKSPACE_EXPORT_FORMAT_VERSION,
  type WorkspaceExportManifest,
  WorkspaceExportManifestSchema,
} from '@openkit/config-schema';
import { allocateEntityId, compareCodeUnits, isEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  ensureCanonicalDirectory,
  STORAGE_LIMITS,
  syncCanonicalDirectory,
} from '@openkit/storage';
import { appInventoryOperations, kernelOperations } from '../generative-kernel/app-operations.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { decodeSourcePointer } from '../knowledge/source-pointers.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { listTurnObservations, type StoredTurnObservation } from '../runtime/turn-observations.js';
import { listThreads, listThreadTurns, workspaceHistory } from '../runtime/work-history.js';
import type { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { artifactFilePayloadPath } from '../storage/artifacts/file-records.js';
import {
  withCanonicalFileWriteAdmission,
  writeFileAtomic,
} from '../storage/canonical-write-capacity.js';
import {
  CONTENT_BODY_LIMITS,
  type ContentBody,
  type ContentOwner,
  contentMount,
} from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { readDataRootLayoutMarker, resolveDataRootPath } from '../storage/fs-layout.js';
import { readImmutableContentBytesAsync } from '../storage/immutable-content-read.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import {
  assertWorkspaceArchiveFilePath,
  WORKSPACE_EXPORT_ARCHIVE_MEDIA_TYPE,
  workspaceArchiveHeader,
} from '../storage/workspace-archive.js';
import { lightAppTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';

const WORKSPACE_EXPORT_MANIFEST_FILE = 'openkit-workspace-export.json';

function sha256Digest(bytes: Uint8Array | string): string {
  return `sha256:${sha256Hex(bytes)}`;
}

function serializeRecordJson(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function serializeRecordJsonl(rows: readonly unknown[]): string {
  if (rows.length === 0) return '';
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function safeSegment(segment: string, label: string): void {
  if (
    !segment ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment === '.' ||
    segment === '..'
  ) {
    throw new OperationError('invalid_request', `Invalid ${label}.`, 400);
  }
}

async function readRegularFileNoFollowAsync(
  fullPath: string,
  maxBytes: number,
  expectedDigest?: string
): Promise<Uint8Array> {
  const handle = await open(
    fullPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > maxBytes) {
      throw new OperationError(
        'workspace_export_unavailable',
        'Workspace export file is unavailable or exceeds bounds.',
        503
      );
    }
    const bytes = await handle.readFile();
    if (expectedDigest && sha256Digest(bytes) !== expectedDigest) {
      throw new OperationError(
        'workspace_export_unavailable',
        'Workspace export source file failed digest verification.',
        503
      );
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function hydrateObservationBodyAsync(
  dataRoot: string,
  owner: ContentOwner,
  body: ContentBody,
  signal?: AbortSignal
): Promise<string> {
  if ('representation' in body.reference) {
    return body.reference.body;
  }
  const bytes = await readImmutableContentBytesAsync(
    contentMount(dataRoot, owner),
    owner,
    body,
    CONTENT_BODY_LIMITS.fileBytes,
    signal
  );
  return Buffer.from(bytes).toString('utf8');
}

async function collectKnowledgeExportAsync(input: {
  readonly workspaceRoot: string;
  readonly workspaceId: string;
  readonly knowledgeHead: {
    readonly knowledgeBaseId: string;
    readonly record: Record<string, unknown>;
  } | null;
}) {
  const knowledgeFiles = new Map<string, Uint8Array>();
  const knowledgePageRecords: Array<Record<string, unknown>> = [];
  const knowledgeSourceRecords: Array<Record<string, unknown>> = [];
  let notebookRevision: string | undefined;
  if (!input.knowledgeHead) {
    return { knowledgeFiles, knowledgePageRecords, knowledgeSourceRecords, notebookRevision };
  }
  const headRecord = input.knowledgeHead.record;
  const commit =
    typeof headRecord.notebookCommit === 'string' ? headRecord.notebookCommit : undefined;
  const knowledgeRoot = join(input.workspaceRoot, 'knowledge');
  const repoPath = join(knowledgeRoot, 'notebook.git');
  if (!commit || !existsSync(repoPath)) {
    return { knowledgeFiles, knowledgePageRecords, knowledgeSourceRecords, notebookRevision };
  }
  notebookRevision = commit;
  const notebook = new KnowledgeNotebook({ repositoryPath: repoPath });
  const [rev, rawSources] = await Promise.all([
    notebook.readRevisionAsync(commit),
    notebook.readSourcePointersAsync(commit),
  ]);
  for (const pagePath of Object.keys(rev.files).sort(compareCodeUnits)) {
    const content = rev.files[pagePath]!;
    const bytes = Buffer.from(content, 'utf8');
    knowledgeFiles.set(posix.join('knowledge/pages', pagePath), bytes);
    knowledgePageRecords.push({
      path: pagePath,
      revision: commit,
      digest: sha256Digest(bytes),
      bytes: bytes.byteLength,
    });
  }
  const schemaPath = join(knowledgeRoot, 'schema', 'scope-schema.yaml');
  const scopeSchemaText = existsSync(schemaPath) ? await readFile(schemaPath, 'utf8') : undefined;
  for (const sourceId of Object.keys(rawSources).sort(compareCodeUnits)) {
    const pointerRaw = rawSources[sourceId]!;
    knowledgeFiles.set(
      posix.join('knowledge/sources', `${sourceId}.md`),
      Buffer.from(pointerRaw, 'utf8')
    );
    if (scopeSchemaText) {
      try {
        const pointer = decodeSourcePointer({
          ownerScope: { kind: 'workspace', workspaceId: input.workspaceId },
          knowledgeBaseId: input.knowledgeHead.knowledgeBaseId,
          scopeSchemaText,
          id: sourceId,
          content: pointerRaw,
        });
        knowledgeSourceRecords.push({
          ...pointer.source,
          locatorPath: pointer.fields.contentRef.locator.path,
        });
        const rawRoot = resolve(knowledgeRoot, 'raw');
        const rawPath = resolve(rawRoot, pointer.fields.contentRef.locator.path);
        const rel = relative(rawRoot, rawPath);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel) && existsSync(rawPath)) {
          const rawBytes = await readRegularFileNoFollowAsync(
            rawPath,
            STORAGE_LIMITS.contentBytes,
            pointer.source.contentDigest
          );
          knowledgeFiles.set(posix.join('knowledge/sources', sourceId, 'original'), rawBytes);
        }
      } catch {
        knowledgeSourceRecords.push({ id: sourceId, rawPointerExported: true });
      }
    }
  }
  return { knowledgeFiles, knowledgePageRecords, knowledgeSourceRecords, notebookRevision };
}

/**
 * Exports all durable content of one Workspace off the Main thread for a current deployment
 * administrator (`A-POL-25`, `A-STO-95`, `A-STO-92`, `A-FLT-57`).
 *
 * Uses only the unified storage worker, History off-Main readers, Artifact version heads,
 * Knowledge Notebook async Git reads, and Light App off-Main operations. Never reads or emits
 * stored Vault secret material.
 */
export async function exportWorkspaceOffMain(input: {
  readonly dataRoot: string;
  readonly fileAdmission: FileStorageAdmission;
  readonly workspaceId: string;
  readonly caller: StorageCaller;
  readonly exportId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}) {
  const { dataRoot, fileAdmission, workspaceId, caller, signal } = input;
  const exportId = input.exportId ?? allocateEntityId('wsexp');
  if (!isEntityId('wsexp', exportId)) {
    throw new OperationError('invalid_request', 'Invalid Workspace export identifier.', 400);
  }
  safeSegment(workspaceId, 'Workspace id');
  safeSegment(exportId, 'Export id');

  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  const client = getCoreStorageClient(dataRoot);

  // 1. Read consistent Workspace DB + Core registry + Artifact version heads off-Main (admin-only).
  const snapshot = await client.read(
    target,
    workspaceStorageOperations.ops.exportSnapshot,
    { caller, workspaceId, workspaceRoot },
    { signal }
  );

  // 2. Read ALL Threads (shared & private), Turns, Items, and new Turn Observations off-Main.
  const owner: ContentOwner = { kind: 'workspace', workspaceId };
  const historyScope = { ...workspaceHistory(dataRoot, workspaceId, CORE_CALLER), signal };
  const threads = (await listThreads(historyScope)).sort(
    (a, b) => compareCodeUnits(a.createdAt, b.createdAt) || compareCodeUnits(a.id, b.id)
  );
  const turns = [];
  const items = [];
  const observations: Array<Omit<StoredTurnObservation, 'body'> & { readonly bodyText?: string }> =
    [];
  for (const thread of threads) {
    const threadTurns = await listThreadTurns(historyScope, thread.id);
    for (const turn of threadTurns) {
      const { items: turnItems, ...turnMeta } = turn;
      turns.push(turnMeta);
      for (const item of turnItems) {
        items.push(item);
      }
      const turnObs = (await listTurnObservations(historyScope, turn.id)) ?? [];
      for (const obs of turnObs) {
        const { body, ...rest } = obs;
        if (body) {
          const bodyText = await hydrateObservationBodyAsync(dataRoot, owner, body, signal);
          observations.push({ ...rest, bodyText });
        } else {
          observations.push(rest);
        }
      }
    }
  }

  // 3. Read Knowledge Notebook pages & Sources asynchronously when a head exists.
  const { knowledgeFiles, knowledgePageRecords, knowledgeSourceRecords, notebookRevision } =
    await collectKnowledgeExportAsync({
      workspaceRoot,
      workspaceId,
      knowledgeHead: snapshot.knowledgeHead,
    });

  // 4. Read ALL Light Apps, schemas, snapshots, and records directly off-Main (no pre-open cache!).
  const lightAppMetadata: unknown[] = [];
  const lightAppRecords: unknown[] = [];
  const lightAppSnapshots: unknown[] = [];
  const allAppIds: string[] = [];
  for (let page = 1; ; page += 1) {
    const listed = await client.read(
      target,
      appInventoryOperations.ops.list,
      { caller: CORE_CALLER, input: { workspaceId, page, perPage: 100 } },
      { signal }
    );
    allAppIds.push(...listed.ids);
    if (allAppIds.length >= listed.totalItems || listed.ids.length === 0) break;
  }
  allAppIds.sort(compareCodeUnits);
  for (const appId of allAppIds) {
    const appTarget = lightAppTarget(dataRoot, target, appId);
    const app = await client.read(
      appTarget,
      kernelOperations.ops.get,
      { caller: CORE_CALLER, input: { workspaceId, appId } },
      { signal }
    );
    lightAppMetadata.push(app);
    const { snapshots } = await client.read(
      appTarget,
      kernelOperations.ops.snapshots,
      { caller: CORE_CALLER, input: { workspaceId, appId } },
      { signal }
    );
    for (const snap of snapshots) {
      lightAppSnapshots.push({ appId, ...snap });
    }
    if (app.schemaRevision === null || !app.schema) continue;
    const collections = [...app.schema.collections].sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const collection of collections) {
      for (let page = 1; ; page += 1) {
        const listedRecords = await client.read(
          appTarget,
          kernelOperations.ops.listRecords,
          {
            caller: CORE_CALLER,
            input: {
              workspaceId,
              appId,
              collection: collection.name,
              schemaRevision: app.schemaRevision,
              page,
              perPage: 100,
            },
          },
          { signal }
        );
        for (const item of listedRecords.items) {
          lightAppRecords.push({ appId, collection: collection.name, ...item });
        }
        if (listedRecords.items.length < 100 || page * 100 >= listedRecords.totalItems) break;
      }
    }
  }

  // 5. Collect file-backed Artifact payloads (verified against accepted digest).
  const artifactPayloads = new Map<string, Uint8Array>();
  for (const versionRecord of snapshot.artifactVersions) {
    const { artifact } = versionRecord;
    if (artifact.content.format === 'file') {
      const payloadPath = artifactFilePayloadPath(workspaceRoot, artifact.id, artifact.version);
      const bytes = await readRegularFileNoFollowAsync(
        payloadPath,
        STORAGE_LIMITS.contentBytes,
        artifact.contentDigest
      );
      artifactPayloads.set(
        posix.join('artifacts', artifact.id, 'versions', String(artifact.version), 'payload'),
        bytes
      );
    }
  }

  // 6. Collect authored Workspace configuration files (non-secret only).
  const configFiles = new Map<string, Uint8Array>();
  for (const name of ['workspace.jsonc', 'data-sources.jsonc', 'catalog.jsonc']) {
    const fullPath = join(workspaceRoot, 'config', name);
    if (existsSync(fullPath)) {
      const bytes = await readRegularFileNoFollowAsync(fullPath, STORAGE_LIMITS.contentBytes);
      configFiles.set(posix.join('config', name), bytes);
    }
  }

  // 7. Assemble complete deterministic file map (zero per-export timestamps or IDs in content files).
  const files = new Map<string, Uint8Array>();
  const addText = (relPath: string, text: string) => {
    if (text.length === 0) return;
    assertWorkspaceArchiveFilePath(relPath);
    files.set(relPath, Buffer.from(text, 'utf8'));
  };
  const addBytes = (relPath: string, bytes: Uint8Array) => {
    assertWorkspaceArchiveFilePath(relPath);
    files.set(relPath, bytes);
  };

  addText('records/workspace.json', serializeRecordJson(snapshot.workspace));
  addText('records/threads.jsonl', serializeRecordJsonl(threads));
  addText('records/turns.jsonl', serializeRecordJsonl(turns));
  addText('records/items.jsonl', serializeRecordJsonl(items));
  addText('records/turn-observations.jsonl', serializeRecordJsonl(observations));
  addText('records/artifact-versions.jsonl', serializeRecordJsonl(snapshot.artifactVersions));
  addText('records/knowledge-pages.jsonl', serializeRecordJsonl(knowledgePageRecords));
  addText('records/knowledge-sources.jsonl', serializeRecordJsonl(knowledgeSourceRecords));
  addText('records/knowledge-proposals.jsonl', serializeRecordJsonl(snapshot.knowledgeProposals));
  addText('records/light-apps.jsonl', serializeRecordJsonl(lightAppMetadata));
  addText('records/light-app-records.jsonl', serializeRecordJsonl(lightAppRecords));
  addText('records/light-app-snapshots.jsonl', serializeRecordJsonl(lightAppSnapshots));
  addText('records/vault-references.jsonl', serializeRecordJsonl(snapshot.vaultReferences));
  addText('records/vault-grants.jsonl', serializeRecordJsonl(snapshot.vaultGrants));

  for (const dump of snapshot.tables) {
    if (dump.rows.length > 0) {
      addText(`records/tables/${dump.table}.jsonl`, serializeRecordJsonl(dump.rows));
    }
  }
  for (const [relPath, bytes] of knowledgeFiles) addBytes(relPath, bytes);
  for (const [relPath, bytes] of artifactPayloads) addBytes(relPath, bytes);
  for (const [relPath, bytes] of configFiles) addBytes(relPath, bytes);

  // 8. Write all files atomically into `<dataRoot>/server/exports/workspaces/<wsId>/<exportId>/`.
  const exportsRoot = resolveDataRootPath(dataRoot, 'server', 'exports');
  const exportRoot = join(exportsRoot, 'workspaces', workspaceId, exportId);
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const createdAt = new Date().toISOString();

  const sortedPaths = [...files.keys()].sort(compareCodeUnits);
  const contentInventory = sortedPaths.map((relPath) => {
    const bytes = files.get(relPath)!;
    return {
      path: relPath,
      digest: sha256Digest(bytes),
      bytes: bytes.byteLength,
    };
  });
  const totalBytes = contentInventory.reduce((sum, entry) => sum + entry.bytes, 0);
  const manifest: WorkspaceExportManifest = WorkspaceExportManifestSchema.parse({
    schemaVersion: 1,
    recordType: 'workspace-export',
    id: exportId,
    ownerScope: 'workspace',
    lineage: { workspaceId },
    createdAt,
    updatedAt: createdAt,
    contentDigest: sha256Digest(JSON.stringify(contentInventory)),
    redactionLevel: 'metadata',
    sensitivity: 'internal',
    requiredFeatures: [],
    extensions: {},
    sourceDeploymentId: deploymentId,
    ...(notebookRevision ? { knowledgeNotebookRevision: notebookRevision } : {}),
    workspaceId,
    exportCreatedAt: createdAt,
    exportFormatVersion: WORKSPACE_EXPORT_FORMAT_VERSION,
    contentInventory,
  });

  withCanonicalFileWriteAdmission(fileAdmission, () => {
    ensureCanonicalDirectory(exportsRoot);
    ensureCanonicalDirectory(join(exportsRoot, 'workspaces'));
    ensureCanonicalDirectory(join(exportsRoot, 'workspaces', workspaceId));
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 });
    try {
      for (const relPath of sortedPaths) {
        const dest = join(exportRoot, ...relPath.split('/'));
        ensureCanonicalDirectory(dirname(dest));
        writeFileAtomic(dest, files.get(relPath)!);
      }
      writeFileAtomic(
        join(exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE),
        `${JSON.stringify(manifest, null, 2)}\n`
      );
      syncCanonicalDirectory(exportRoot);
    } catch (error) {
      rmSync(exportRoot, { recursive: true, force: true });
      throw error;
    }
  });

  return WorkspaceExportResponseSchema.parse({
    exportId,
    workspaceId,
    manifest,
    fileCount: contentInventory.length,
    totalBytes,
    checkedFiles: sortedPaths,
  });
}

/**
 * Verifies one server-managed Workspace export tree and streams it as a `.tar.zst` archive.
 */
export async function streamWorkspaceExportArchiveOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly exportId: string;
  readonly caller: StorageCaller;
}): Promise<Response> {
  const { dataRoot, workspaceId, exportId, caller } = input;
  if (caller.kind !== 'core' && !caller.isDeploymentAdministrator) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  safeSegment(workspaceId, 'Workspace id');
  safeSegment(exportId, 'Export id');
  if (!isEntityId('wsexp', exportId)) {
    throw new OperationError('invalid_request', 'Invalid Workspace export identifier.', 400);
  }
  const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  if (
    reg.kind !== 'registry' ||
    !reg.record ||
    (reg.record.lifecycleState !== 'active' && reg.record.lifecycleState !== 'archived')
  ) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  const exportsRoot = resolveDataRootPath(dataRoot, 'server', 'exports');
  const exportRoot = join(exportsRoot, 'workspaces', workspaceId, exportId);
  if (!existsSync(join(exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE))) {
    throw new OperationError('not_found', 'Workspace export not found.', 404);
  }
  assertCanonicalDirectory(exportRoot);

  const manifestBytes = await readRegularFileNoFollowAsync(
    join(exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE),
    STORAGE_LIMITS.contentBytes
  );
  const manifest = WorkspaceExportManifestSchema.parse(
    JSON.parse(Buffer.from(manifestBytes).toString('utf8'))
  );
  if (manifest.workspaceId !== workspaceId || manifest.id !== exportId) {
    throw new OperationError('conflict', 'Workspace export manifest identity mismatch.', 409);
  }

  const members: Array<{ readonly path: string; readonly bytes: Uint8Array }> = [
    { path: WORKSPACE_EXPORT_MANIFEST_FILE, bytes: manifestBytes },
  ];
  for (const entry of manifest.contentInventory) {
    assertWorkspaceArchiveFilePath(entry.path);
    const fullPath = join(exportRoot, ...entry.path.split('/'));
    const bytes = await readRegularFileNoFollowAsync(
      fullPath,
      STORAGE_LIMITS.contentBytes,
      entry.digest
    );
    if (bytes.byteLength !== entry.bytes) {
      throw new OperationError(
        'workspace_export_archive_failed',
        'Workspace export file size mismatch.',
        409
      );
    }
    members.push({ path: entry.path, bytes });
  }

  async function* archiveChunks() {
    const emittedDirs = new Set<string>();
    for (const member of members) {
      const parts = member.path.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        const dir = `${parts.slice(0, i).join('/')}/`;
        if (!emittedDirs.has(dir)) {
          emittedDirs.add(dir);
          yield workspaceArchiveHeader(dir, 'directory', 0);
        }
      }
      yield workspaceArchiveHeader(member.path, 'file', member.bytes.byteLength);
      yield Buffer.from(member.bytes);
      const pad = (512 - (member.bytes.byteLength % 512)) % 512;
      if (pad > 0) yield Buffer.alloc(pad);
    }
    yield Buffer.alloc(1024);
  }

  const archive = Readable.from(archiveChunks(), { objectMode: false, highWaterMark: 65_536 });
  const compressed = createZstdCompress();
  void pipeline(archive, compressed).catch(() => undefined);
  return new Response(Readable.toWeb(compressed) as ReadableStream, {
    headers: {
      'content-disposition': `attachment; filename="${workspaceId}-${exportId}.openkit-workspace.tar.zst"`,
      'content-type': WORKSPACE_EXPORT_ARCHIVE_MEDIA_TYPE,
    },
  });
}
