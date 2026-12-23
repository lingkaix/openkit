import { execFile } from 'node:child_process';
import { createHash, type Hash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { parentPort } from 'node:worker_threads';
import {
  type AgentEnvironmentPackage,
  parseWorkspaceDataSourceCatalog,
  parseWorkspaceExportManifest,
  type RequiredFeatureId,
  RetainedAgentEnvironmentPackageSchema,
  redactAgentEnvironmentPackageSnapshot,
  UserConfigSchema,
  WORKSPACE_EXPORT_FORMAT_VERSION,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceConfigSchema,
  type WorkspaceExportManifest,
  WorkspaceExportManifestSchema,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  KnowledgeBaseIdSchema,
  readRetainedV1,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  createPrivateMetadataDirectory,
  ensureCanonicalDirectory,
  makePrivateTreeDirectory,
  measureCanonicalFile,
  measureDerivedTreeBytes,
  readCanonicalTextFile,
  removeKnowledgePackageFilesSync,
  removePrivateTree,
  STORAGE_LIMITS,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
  verifyPrivateFileCopy,
  writeCanonicalFileAtomic,
  writePrivateMetadataText,
  writePrivateTreeFile,
} from '@openkit/storage';
import { applyEdits, modify } from 'jsonc-parser';
import {
  AGENT_RESOURCE_CATALOG_EXPORT_PATH,
  projectWorkspaceCatalogExport,
  readPortableAgentResourceCatalog,
  skillPayloadExportPath,
  WORKSPACE_EXPORT_CATALOG_FEATURE,
} from '../catalog/catalog-portability.js';
import { parseLoadedResourceCatalogText } from '../catalog/resource-catalog.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { creationManagedKnowledgeMount, readKnowledgeMounts } from '../config/knowledge-base.js';
import {
  deleteConfigFileSync,
  listConfigFilesSync,
  readConfigFileSync,
  readConfigTreeSync,
  saveConfigFileSync,
} from '../config/runtime-config-file-ops.js';
import { decodeControlKnowledgeHead } from '../knowledge/knowledge-records.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { parseOkfDocument, parseScopeKnowledgeSchema } from '../knowledge/okf.js';
import { decodeSourcePointer } from '../knowledge/source-pointers.js';
import { observeGatewaySupplyInWorker } from '../llm/gateway-supply-worker-ops.js';
import {
  findAgentEnvironmentPackageSnapshotInWorker,
  listExportableAgentEnvironmentPackageSnapshotsInWorker,
  readAgentEnvironmentPackageSnapshotByIdInWorker,
  recordAgentEnvironmentPackageSnapshotInWorker,
  serializeAepSnapshotRecord,
} from '../runtime/aep-snapshot-worker-ops.js';
import { decodeEventBody, decodeItemBody } from '../runtime/history-records.js';
import type {
  WorkspaceExportSnapshotOutput,
  WorkspaceExportWorkerAdmission,
} from '../storage-operations/workspace.js';
import {
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
} from './agent-environment-snapshot-errors.js';
import { artifactFilePayloadPath } from './artifacts/file-records.js';
import { CONTENT_BODY_LIMITS, type ContentOwner, contentMount } from './content-body.js';
import { WorkerTaskError } from './file-worker-error.js';
import type {
  FileWorkerBackupDownloadChunkResult,
  FileWorkerBackupDownloadPlan,
  FileWorkerInstallPackageFilesResult,
  FileWorkerKnowledgeSearchMatch,
  FileWorkerReply,
  FileWorkerRequest,
  FileWorkerSyncWorkspaceConfigNameResult,
  FileWorkerWorkspaceExportEstimateResult,
  FileWorkerWorkspaceExportPublishResult,
  FileWorkerWorkspaceExportVerifyResult,
  RawWorkspaceConfigFiles,
  WorkspaceExportLightAppSnapshot,
} from './file-worker-protocol.js';
import { readDataRootLayoutMarker, resolveDataRootPath, workspaceLiveDir } from './fs-layout.js';
import { readImmutableContentBytes } from './immutable-content-read.js';
import {
  isKnowledgePackagePath,
  type KnowledgePackageFile,
  verifyKnowledgePackageFormat,
  writeKnowledgePackageFormat,
} from './knowledge-package/format.js';
import {
  RECURRING_PORTABLE_FEATURE,
  RECURRING_PORTABLE_PATHS,
} from './recurring-portable-history.js';
import { THREAD_REQUIRED_FEATURES } from './retained-work-events-v1.js';
import { atomicWrite, listRegularExportFilesSync, syncInstalledFile } from './stored-trees.js';
import {
  ObservationTruncationSchema,
  WORK_OBSERVATION_TRUNCATION_FEATURE,
} from './work-observation-collection.js';
import {
  assertWorkspaceArchiveFilePath,
  SUPPORTED_WORKSPACE_EXPORT_FEATURES,
  UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS,
  WORKSPACE_EXPORT_MANIFEST_FILE,
} from './workspace-archive.js';
import {
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
} from './workspace-backup-bundle.js';
import {
  captureWorkspaceBackupAsync,
  estimateWorkspaceBackupSync,
  verifyWorkspaceBackup,
} from './workspace-backup-files.js';
import { findWorkspaceDamage, keepWorkspaceAsFound } from './workspace-damage.js';
import {
  removeDeletedWorkspace,
  removeUnusedDeletionCopies,
  sealWorkspaceDeletionClosure,
} from './workspace-deletion-files.js';
import {
  inspectAndReverseWorkspaceRestoreSync,
  listWorkspaceRestoreSlotsSync,
  retireWorkspaceRestoreSlotSync,
  stageWorkspaceRestoreTreeAsync,
  swapWorkspaceRestoreRootsSync,
  verifyPlacedWorkspaceRestore,
} from './workspace-restore-files.js';

const WORKER_STORAGE_ERRNO_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EDQUOT',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'EPERM',
  'EROFS',
]);

function isWorkerLocalStorageFailure(error: unknown): boolean {
  if (error instanceof AggregateError) return true;
  if (!error || typeof error !== 'object') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && WORKER_STORAGE_ERRNO_CODES.has(code);
}

/**
 * Copies, verifies, and durably syncs Knowledge package raw originals plus their full newly
 * created ancestor directory chain and existing parent directory before SQLite publication.
 */
export function installPackageFilesSync(
  request: {
    readonly workspaceRoot: string;
    readonly files: readonly {
      readonly relativePath: string;
      readonly sourcePath: string;
      readonly expectedByteLength: number;
      readonly expectedDigest: string;
    }[];
  },
  ops?: {
    readonly syncFile?: (filePath: string) => void;
    readonly syncDirectory?: (dirPath: string) => void;
  }
): FileWorkerInstallPackageFilesResult {
  const syncFile = ops?.syncFile ?? syncInstalledFile;
  const syncDirectory =
    ops?.syncDirectory ?? ((dirPath: string) => syncCanonicalDirectory(dirPath));
  const copied: string[] = [];
  const createdDirectories = new Set<string>();
  const dirsToSync = new Set<string>();
  let totalBytesWritten = 0;
  const rootResolved = resolve(request.workspaceRoot);
  try {
    for (const item of request.files) {
      const target = resolve(rootResolved, item.relativePath);
      const rel = relative(rootResolved, target);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        return {
          ok: false,
          copied,
          createdDirectories: [...createdDirectories],
          totalBytesWritten,
          code: 'invalid_request',
          message: 'Package file target escapes Workspace root.',
        };
      }
      let parent = dirname(target);
      while (!existsSync(parent)) {
        createdDirectories.add(parent);
        parent = dirname(parent);
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(item.sourcePath, target, constants.COPYFILE_EXCL);
      copied.push(target);
      const measured = measureCanonicalFile(target);
      totalBytesWritten += measured.byteLength;
      if (
        measured.byteLength !== item.expectedByteLength ||
        measured.contentDigest !== item.expectedDigest
      ) {
        return {
          ok: false,
          copied,
          createdDirectories: [...createdDirectories],
          totalBytesWritten,
          code: 'invalid_request',
          message: 'Installed Knowledge package original failed integrity check.',
        };
      }
      syncFile(target);
      dirsToSync.add(dirname(target));
    }
    for (const dir of createdDirectories) {
      dirsToSync.add(dir);
      dirsToSync.add(dirname(dir));
    }
    const orderedDirs = [...dirsToSync].sort(
      (a, b) => b.length - a.length || compareCodeUnits(a, b)
    );
    for (const dir of orderedDirs) {
      syncDirectory(dir);
    }
    return {
      ok: true,
      copied,
      createdDirectories: [...createdDirectories],
      totalBytesWritten,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      copied,
      createdDirectories: [...createdDirectories],
      totalBytesWritten,
      code: 'io_error',
      message: error instanceof Error ? error.message : 'Package original install failed.',
    };
  }
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

function sha256TextDigest(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

/**
 * Verifies one published Workspace export tree on disk (manifest schema, supported features,
 * inventory digest, banned/required paths, exact file bijection, and streaming file digests).
 */
export function verifyWorkspaceExportTreeSync(input: {
  readonly exportRoot: string;
  readonly expectedWorkspaceId?: string | undefined;
  readonly expectedExportId?: string | undefined;
}): {
  readonly manifest: WorkspaceExportManifest;
  readonly manifestByteLength: number;
  readonly manifestDigest: string;
  readonly totalBytes: number;
  readonly checkedFiles: readonly string[];
} {
  const rootStat = lstatSync(input.exportRoot, { throwIfNoEntry: false });
  if (!rootStat) {
    throw new WorkerTaskError('not_found', 'Workspace export not found.');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new WorkerTaskError('recovery_required', 'Workspace export root must be a directory.');
  }
  assertCanonicalDirectory(input.exportRoot);
  const manifestPath = join(input.exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE);
  if (!lstatSync(manifestPath, { throwIfNoEntry: false })) {
    throw new WorkerTaskError('not_found', 'Workspace export manifest not found.');
  }
  const manifestMeasured = measureCanonicalFile(manifestPath);
  const manifestText = readCanonicalTextFile(manifestPath);
  let originalManifest: unknown;
  try {
    originalManifest = JSON.parse(manifestText);
  } catch {
    throw new WorkerTaskError('recovery_required', 'Workspace export manifest is not valid JSON.');
  }
  let manifest: WorkspaceExportManifest;
  try {
    manifest = parseWorkspaceExportManifest(originalManifest, {
      supportedFeatures: [...SUPPORTED_WORKSPACE_EXPORT_FEATURES],
    });
  } catch (error) {
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : 'Workspace export manifest is invalid.'
    );
  }
  if (
    (input.expectedWorkspaceId !== undefined &&
      manifest.workspaceId !== input.expectedWorkspaceId) ||
    (input.expectedExportId !== undefined && manifest.id !== input.expectedExportId)
  ) {
    throw new WorkerTaskError('recovery_required', 'Workspace export manifest identity mismatch.');
  }
  const rawInventory = (originalManifest as { contentInventory?: unknown }).contentInventory;
  if (manifest.contentDigest !== sha256TextDigest(JSON.stringify(rawInventory))) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace export manifest content digest does not match its inventory.'
    );
  }
  const inventoryPaths = new Set(manifest.contentInventory.map((entry) => entry.path));
  for (const unsupportedPath of UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS) {
    if (inventoryPaths.has(unsupportedPath)) {
      throw new WorkerTaskError(
        'recovery_required',
        `Unsupported Workspace export record path: ${unsupportedPath}`
      );
    }
  }
  if (
    manifest.contentInventory.some(
      (entry) =>
        entry.path.startsWith('catalog/plugin-snapshots/') ||
        entry.path.startsWith('catalog/mcp-data/')
    )
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace export must not include plugin roots or MCP package data.'
    );
  }
  if (
    manifest.requiredFeatures.includes(WORKSPACE_EXPORT_CATALOG_FEATURE) &&
    !inventoryPaths.has(AGENT_RESOURCE_CATALOG_EXPORT_PATH)
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace export is missing records/agent-resource-catalog.json.'
    );
  }
  const hasRecurringFeature = manifest.requiredFeatures.includes(RECURRING_PORTABLE_FEATURE);
  for (const recurringPath of Object.values(RECURRING_PORTABLE_PATHS)) {
    if (inventoryPaths.has(recurringPath) !== hasRecurringFeature) {
      throw new WorkerTaskError(
        'recovery_required',
        'Recurring portable files require their feature and all three families.'
      );
    }
  }
  const hasLightAppFiles =
    inventoryPaths.has('records/light-apps.jsonl') ||
    inventoryPaths.has('records/light-app-records.jsonl') ||
    inventoryPaths.has('records/light-app-snapshots.jsonl') ||
    inventoryPaths.has('records/light-app-audit-events.jsonl');
  if (hasLightAppFiles && !manifest.requiredFeatures.includes('workspace.generative-kernel.v1')) {
    throw new WorkerTaskError(
      'recovery_required',
      'Light App export requires workspace.generative-kernel.v1 feature declaration.'
    );
  }
  if (
    inventoryPaths.has('records/turn-observations.jsonl') &&
    !manifest.requiredFeatures.includes('openkit.work-observations.v1')
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Work observations require openkit.work-observations.v1 feature declaration.'
    );
  }
  const hasTruncationFeature = manifest.requiredFeatures.includes(
    WORK_OBSERVATION_TRUNCATION_FEATURE
  );
  if (
    hasTruncationFeature &&
    (!manifest.requiredFeatures.includes('openkit.work-observations.v1') ||
      !inventoryPaths.has('records/turn-observations.jsonl'))
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Observation truncation feature requires work observations declaration and file.'
    );
  }
  if (!inventoryPaths.has('workspace-files/config/workspace.jsonc')) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace export is missing workspace-files/config/workspace.jsonc.'
    );
  }

  const actualFiles = listRegularExportFilesSync(input.exportRoot).filter(
    (relPath) => relPath !== WORKSPACE_EXPORT_MANIFEST_FILE
  );
  const actualSet = new Set(actualFiles);
  for (const entry of manifest.contentInventory) {
    assertWorkspaceArchiveFilePath(entry.path);
  }
  for (const relPath of actualFiles) {
    assertWorkspaceArchiveFilePath(relPath);
    if (!inventoryPaths.has(relPath)) {
      throw new WorkerTaskError(
        'recovery_required',
        `Workspace export contains an undeclared file: ${relPath}`
      );
    }
  }
  let totalBytes = 0;
  for (const entry of manifest.contentInventory) {
    if (!actualSet.has(entry.path)) {
      throw new WorkerTaskError(
        'recovery_required',
        `Workspace export is missing inventoried file: ${entry.path}`
      );
    }
    const measured = measureCanonicalFile(join(input.exportRoot, ...entry.path.split('/')));
    if (measured.byteLength !== entry.bytes || measured.contentDigest !== entry.digest) {
      throw new WorkerTaskError(
        'recovery_required',
        `Workspace export file integrity mismatch: ${entry.path}`
      );
    }
    totalBytes += measured.byteLength;
  }

  // Validate required Workspace config, catalog payloads, system record, truncation & AEP shapes.
  const configText = readCanonicalTextFile(
    join(input.exportRoot, 'workspace-files', 'config', 'workspace.jsonc')
  );
  const parsedConfig = parseJsoncObject(configText, 'workspace-files/config/workspace.jsonc');
  const validatedConfig = readRetainedV1(parsedConfig, (record) =>
    WorkspaceConfigSchema.parse(record)
  );
  if (validatedConfig.workspace.name.trim().length === 0) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace export config must contain a non-empty workspace name.'
    );
  }
  if (inventoryPaths.has(AGENT_RESOURCE_CATALOG_EXPORT_PATH)) {
    const portableCatalog = readPortableAgentResourceCatalog(
      readCanonicalTextFile(
        join(input.exportRoot, ...AGENT_RESOURCE_CATALOG_EXPORT_PATH.split('/'))
      )
    );
    for (const version of portableCatalog.skills.versions) {
      if (version.contentState !== 'retained') continue;
      const expectedPayload = skillPayloadExportPath(version.entryId, version.digest);
      if (!inventoryPaths.has(expectedPayload)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace export is missing retained Skill payload: ${expectedPayload}`
        );
      }
    }
  }
  if (inventoryPaths.has('records/workspace-record.json')) {
    const wsRecord = JSON.parse(
      readCanonicalTextFile(join(input.exportRoot, 'records', 'workspace-record.json'))
    ) as Record<string, unknown>;
    if (
      !wsRecord ||
      typeof wsRecord !== 'object' ||
      Array.isArray(wsRecord) ||
      'name' in wsRecord ||
      'defaultAgentId' in wsRecord ||
      'defaults' in wsRecord
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        'Workspace export system record must not contain moved config fields.'
      );
    }
  }
  if (hasTruncationFeature !== exportsTruncatedObservations(input.exportRoot, inventoryPaths)) {
    throw new WorkerTaskError(
      'recovery_required',
      'The export and its Turns disagree about openkit.work-observations.truncation.v1.'
    );
  }
  verifyExportedWorkerPackagesSync({
    exportRoot: input.exportRoot,
    workspaceId: manifest.workspaceId,
    inventoryPaths,
  });

  return {
    manifest,
    manifestByteLength: manifestMeasured.byteLength,
    manifestDigest: manifestMeasured.contentDigest,
    totalBytes,
    checkedFiles: actualFiles,
  };
}

/** Whether a Turn of an export says that its record of observations is incomplete. Checks each Turn. */
function exportsTruncatedObservations(
  exportRoot: string,
  inventoryPaths: ReadonlySet<string>
): boolean {
  const linesOf = (path: string) =>
    inventoryPaths.has(path)
      ? readCanonicalTextFile(join(exportRoot, ...path.split('/')))
          .split('\n')
          .filter((line) => line.trim())
      : [];
  const refuse = () => {
    throw new WorkerTaskError(
      'recovery_required',
      'A Turn contradicts itself about its omitted observations.'
    );
  };
  const summaries = new Map<unknown, unknown>();
  for (const line of linesOf('records/turns.jsonl')) {
    const { id, observationTruncation, requiredFeatures } = JSON.parse(line) as {
      readonly id?: unknown;
      readonly observationTruncation?: unknown;
      readonly requiredFeatures?: unknown;
    };
    const summary = ObservationTruncationSchema.optional().safeParse(observationTruncation);
    const isDeclared =
      Array.isArray(requiredFeatures) &&
      requiredFeatures.includes(WORK_OBSERVATION_TRUNCATION_FEATURE);
    if (!summary.success || isDeclared !== (summary.data !== undefined)) refuse();
    if (summary.data) summaries.set(id, summary.data);
  }
  // Until 0.2.0-rc.4, the last observation of a Turn repeated the summary.
  for (const line of linesOf('records/turn-observations.jsonl')) {
    const { type, turnId, payload } = JSON.parse(line) as {
      readonly type?: unknown;
      readonly turnId?: unknown;
      readonly payload?: { readonly truncation?: unknown };
    };
    if (type === 'turn.reap' && !isDeepStrictEqual(payload?.truncation, summaries.get(turnId)))
      refuse();
  }
  return summaries.size > 0;
}

function verifyExportedWorkerPackagesSync(input: {
  readonly exportRoot: string;
  readonly workspaceId: string;
  readonly inventoryPaths: ReadonlySet<string>;
}): void {
  const { exportRoot, workspaceId, inventoryPaths } = input;
  const threadIds = new Set<string>();
  if (inventoryPaths.has('records/threads.jsonl')) {
    const text = readCanonicalTextFile(join(exportRoot, 'records', 'threads.jsonl'));
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as { readonly id?: unknown };
      if (typeof parsed.id === 'string' && parsed.id.length > 0) threadIds.add(parsed.id);
    }
  }
  const turnToThread = new Map<string, string>();
  if (inventoryPaths.has('records/turns.jsonl')) {
    const text = readCanonicalTextFile(join(exportRoot, 'records', 'turns.jsonl'));
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as {
        readonly id?: unknown;
        readonly threadId?: unknown;
      };
      if (
        typeof parsed.id === 'string' &&
        parsed.id.length > 0 &&
        typeof parsed.threadId === 'string' &&
        parsed.threadId.length > 0
      ) {
        turnToThread.set(parsed.id, parsed.threadId);
      }
    }
  }
  const snapshotIds = new Set<string>();
  if (inventoryPaths.has('records/agent-environment-package-snapshots.jsonl')) {
    const text = readCanonicalTextFile(
      join(exportRoot, 'records', 'agent-environment-package-snapshots.jsonl')
    );
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as Record<string, unknown>;
      const rawSnapshot = record.snapshot as Record<string, unknown> | undefined;
      if (
        !rawSnapshot ||
        typeof rawSnapshot !== 'object' ||
        Array.isArray(rawSnapshot) ||
        typeof record.snapshotId !== 'string' ||
        typeof record.workspaceId !== 'string' ||
        typeof record.turnId !== 'string' ||
        typeof record.threadId !== 'string' ||
        typeof record.launchId !== 'string' ||
        typeof record.agentId !== 'string' ||
        typeof record.packageId !== 'string' ||
        typeof record.runtimeKind !== 'string' ||
        typeof record.backendKind !== 'string' ||
        typeof record.contentDigest !== 'string'
      ) {
        throw new WorkerTaskError(
          'recovery_required',
          'Exported Agent Environment Package snapshot record is malformed.'
        );
      }
      if (record.contentDigest !== sha256Hex(JSON.stringify(rawSnapshot))) {
        throw new WorkerTaskError(
          'recovery_required',
          `Exported Agent Environment Package snapshot digest mismatch: ${record.snapshotId}`
        );
      }
      const parsedSnapshot = RetainedAgentEnvironmentPackageSchema.parse(rawSnapshot);
      if (
        !isDeepStrictEqual(
          rawSnapshot,
          redactAgentEnvironmentPackageSnapshot(rawSnapshot as AgentEnvironmentPackage)
        )
      ) {
        throw new WorkerTaskError(
          'recovery_required',
          `Exported Agent Environment Package snapshot is not redacted: ${record.snapshotId}`
        );
      }
      if (
        record.workspaceId !== workspaceId ||
        record.snapshotId !== parsedSnapshot.snapshotId ||
        record.workspaceId !== parsedSnapshot.scope.workspaceId ||
        record.turnId !== parsedSnapshot.scope.turnId ||
        record.threadId !== parsedSnapshot.scope.threadId ||
        record.launchId !== parsedSnapshot.scope.launchId ||
        record.agentId !== parsedSnapshot.agent.agentId ||
        record.packageId !== parsedSnapshot.packageId ||
        record.runtimeKind !== parsedSnapshot.agent.runtimeKind ||
        record.backendKind !== parsedSnapshot.backend.preferred ||
        !threadIds.has(record.threadId) ||
        turnToThread.get(record.turnId) !== record.threadId
      ) {
        throw new WorkerTaskError(
          'recovery_required',
          `Exported Agent Environment Package snapshot lineage mismatch: ${record.snapshotId}`
        );
      }
      if (snapshotIds.has(record.snapshotId)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Duplicate exported Agent Environment Package snapshot: ${record.snapshotId}`
        );
      }
      snapshotIds.add(record.snapshotId);
    }
  }
}

interface PlannedWorkspaceExportStreamCopy {
  readonly sourcePath: string;
  readonly destRel: string;
  readonly expectedByteLength: number;
  readonly expectedDigest: string;
}

interface PlannedWorkspaceExport {
  readonly textFiles: readonly { readonly relPath: string; readonly bytes: Buffer }[];
  readonly streamedCopies: readonly PlannedWorkspaceExportStreamCopy[];
  readonly knowledgeNotebookRevision?: string | undefined;
  readonly hasPolicyMediation: boolean;
  readonly hasLightApps: boolean;
  readonly hasGenerativePresentations: boolean;
  readonly hasObservations: boolean;
  readonly hasObservationTruncation: boolean;
  readonly totalContentBytes: number;
  readonly manifestEstimateBytes: number;
  readonly maxFileBytes: number;
}

async function planWorkspaceKnowledgeExportAsync(input: {
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  readonly knowledgeHead: WorkspaceExportSnapshotOutput['knowledgeHead'];
  readonly mounts: readonly {
    readonly name: string;
    readonly backend: string;
    readonly root: string;
    readonly default: boolean;
    readonly knowledgeBaseId: string;
  }[];
  readonly addText: (relPath: string, text: string) => void;
  readonly addJsonl: (relPath: string, rows: readonly unknown[], allowEmpty?: boolean) => void;
  readonly addCopy: (copy: PlannedWorkspaceExportStreamCopy) => void;
}): Promise<string | undefined> {
  const { workspaceId, workspaceRoot, knowledgeHead, mounts, addText, addJsonl, addCopy } = input;
  const knowledgeRoot = join(workspaceRoot, 'knowledge');
  const repoPath = join(knowledgeRoot, 'notebook.git');
  if (knowledgeHead === null) {
    if (lstatSync(repoPath, { throwIfNoEntry: false })) {
      throw new WorkerTaskError(
        'recovery_required',
        'Orphaned Knowledge Notebook repository exists without a recorded head.'
      );
    }
    return undefined;
  }
  const head = decodeControlKnowledgeHead(knowledgeHead.record);
  if (head.workspaceId !== workspaceId || head.knowledgeBaseId !== knowledgeHead.knowledgeBaseId) {
    throw new WorkerTaskError('recovery_required', 'Knowledge Notebook head identity mismatch.');
  }
  const repoStat = lstatSync(repoPath, { throwIfNoEntry: false });
  if (!repoStat || !repoStat.isDirectory() || repoStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Recorded Knowledge Notebook repository is missing.'
    );
  }
  const contentRoot = resolve(join(knowledgeRoot, 'content'));
  const schemaFilePath = resolve(contentRoot, head.schemaContent.reference.locator.path);
  const schemaRel = relative(contentRoot, schemaFilePath);
  if (!schemaRel || schemaRel.startsWith('..') || isAbsolute(schemaRel)) {
    throw new WorkerTaskError('recovery_required', 'Knowledge schema path escapes content root.');
  }
  const schemaMeasured = measureCanonicalFile(schemaFilePath);
  if (
    schemaMeasured.byteLength !== head.schemaContent.byteLength ||
    schemaMeasured.contentDigest !== head.schemaContent.reference.contentDigest
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Knowledge schema content failed integrity check.'
    );
  }
  const scopeSchemaText = readCanonicalTextFile(schemaFilePath);
  if (!parseScopeKnowledgeSchema(scopeSchemaText).ok) {
    throw new WorkerTaskError('recovery_required', 'Knowledge scope schema is invalid.');
  }
  const notebook = new KnowledgeNotebook({
    repositoryPath: repoPath,
    selectedRevision: head.notebookCommit,
  });
  const [rev, rawSources] = await Promise.all([
    notebook.readRevisionAsync(head.notebookCommit),
    notebook.readSourcePointersAsync(head.notebookCommit),
  ]);
  addText('workspace-files/knowledge/schema/scope-schema.yaml', scopeSchemaText);
  const knowledgePageRecords: Array<Record<string, unknown>> = [];
  for (const pagePath of Object.keys(rev.files).sort(compareCodeUnits)) {
    const content = rev.files[pagePath]!;
    const bytes = Buffer.from(content, 'utf8');
    addText(posix.join('knowledge/pages', pagePath), content);
    knowledgePageRecords.push({
      path: pagePath,
      revision: head.notebookCommit,
      digest: digestOf(bytes),
      bytes: bytes.byteLength,
    });
  }
  const knowledgeSourceRecords: Array<Record<string, unknown>> = [];
  for (const sourceId of Object.keys(rawSources).sort(compareCodeUnits)) {
    const pointerRaw = rawSources[sourceId]!;
    addText(posix.join('knowledge/sources', `${sourceId}.md`), pointerRaw);
    const pointer = decodeSourcePointer({
      ownerScope: { kind: 'workspace', workspaceId },
      knowledgeBaseId: head.knowledgeBaseId,
      scopeSchemaText,
      id: sourceId,
      content: pointerRaw,
    });
    const ref = pointer.fields.contentRef;
    const mountRecord = mounts.find((candidate) => candidate.name === ref.locator.mount);
    if (!mountRecord) {
      throw new WorkerTaskError(
        'recovery_required',
        `Knowledge Source "${sourceId}" names an unknown mount.`
      );
    }
    if (ref.availability !== 'available' || !mountRecord.default) {
      knowledgeSourceRecords.push({
        ...pointer.source,
        originalAvailability: ref.availability,
        locatorPath: ref.locator.path,
      });
      continue;
    }
    if (
      mountRecord.backend !== 'local' ||
      mountRecord.root !== 'raw' ||
      !ref.locator.path.startsWith('sources/')
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Knowledge Source "${sourceId}" has invalid managed raw mount binding.`
      );
    }
    const rawRoot = resolve(knowledgeRoot, 'raw');
    const rawPath = resolve(rawRoot, ref.locator.path);
    const rel = relative(rawRoot, rawPath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new WorkerTaskError(
        'recovery_required',
        `Knowledge Source "${sourceId}" raw path escapes root.`
      );
    }
    let dirCursor = rawRoot;
    assertCanonicalDirectory(dirCursor);
    for (const segment of ref.locator.path.split('/').slice(0, -1)) {
      dirCursor = join(dirCursor, segment);
      assertCanonicalDirectory(dirCursor);
    }
    const rawStat = lstatSync(rawPath, { throwIfNoEntry: false });
    if (!rawStat || !rawStat.isFile() || rawStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        `Knowledge Source "${sourceId}" raw original is missing.`
      );
    }
    const destRel = posix.join('workspace-files/knowledge/raw', ref.locator.path);
    assertWorkspaceArchiveFilePath(destRel);
    addCopy({
      sourcePath: rawPath,
      destRel,
      expectedByteLength: pointer.fields.byteLength,
      expectedDigest: ref.contentDigest,
    });
    knowledgeSourceRecords.push({
      ...pointer.source,
      originalAvailability: 'available',
      locatorPath: ref.locator.path,
    });
  }
  addJsonl('records/knowledge-pages.jsonl', knowledgePageRecords);
  addJsonl('records/knowledge-sources.jsonl', knowledgeSourceRecords);
  return head.notebookCommit;
}

async function prepareWorkspaceExportPlanAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly databasePath: string;
  readonly snapshot: WorkspaceExportSnapshotOutput;
  readonly lightApps: readonly WorkspaceExportLightAppSnapshot[];
  readonly workerAdmissions: readonly WorkspaceExportWorkerAdmission[];
}): Promise<PlannedWorkspaceExport> {
  const { dataRoot, workspaceId, databasePath, snapshot, lightApps, workerAdmissions } = input;
  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
  const wsConfigPath = join(workspaceRoot, 'config', 'workspace.jsonc');
  if (!lstatSync(wsConfigPath, { throwIfNoEntry: false })) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace export requires config/workspace.jsonc.'
    );
  }
  const wsConfigText = readCanonicalTextFile(wsConfigPath);
  const parsedWsConfig = readRetainedV1(parseJsoncObject(wsConfigText, wsConfigPath), (record) =>
    WorkspaceConfigSchema.parse(record)
  );
  if (parsedWsConfig.workspace.name.trim().length === 0) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace config/workspace.jsonc must contain a non-empty workspace name.'
    );
  }

  const textFiles: Array<{ readonly relPath: string; readonly bytes: Buffer }> = [];
  const streamedCopies: PlannedWorkspaceExportStreamCopy[] = [];
  let totalContentBytes = 0;
  let maxFileBytes = 0;

  const addText = (relPath: string, text: string): void => {
    assertWorkspaceArchiveFilePath(relPath);
    const bytes = Buffer.from(text, 'utf8');
    textFiles.push({ relPath, bytes });
    totalContentBytes += bytes.byteLength;
    if (bytes.byteLength > maxFileBytes) maxFileBytes = bytes.byteLength;
  };
  const addJson = (relPath: string, value: unknown): void => {
    addText(relPath, `${JSON.stringify(value)}\n`);
  };
  const addJsonl = (relPath: string, rows: readonly unknown[], allowEmpty = false): void => {
    if (rows.length === 0 && !allowEmpty) return;
    addText(
      relPath,
      rows.length === 0 ? '' : `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
    );
  };
  const addCopy = (copy: PlannedWorkspaceExportStreamCopy): void => {
    assertWorkspaceArchiveFilePath(copy.destRel);
    streamedCopies.push(copy);
    totalContentBytes += copy.expectedByteLength;
    if (copy.expectedByteLength > maxFileBytes) maxFileBytes = copy.expectedByteLength;
  };

  // 1. Authored Workspace config files (non-secret only).
  addText('workspace-files/config/workspace.jsonc', wsConfigText);
  for (const optionalConfig of ['data-sources.jsonc', 'catalog.jsonc'] as const) {
    const cfgPath = join(workspaceRoot, 'config', optionalConfig);
    if (lstatSync(cfgPath, { throwIfNoEntry: false })) {
      addText(`workspace-files/config/${optionalConfig}`, readCanonicalTextFile(cfgPath));
    }
  }

  // 2. Portable Agent Resource Catalog + retained Skill payloads (canonical catalog/catalog.json owner).
  const catalogExport = projectWorkspaceCatalogExport(dataRoot, workspaceId);
  addJson(AGENT_RESOURCE_CATALOG_EXPORT_PATH, catalogExport.catalog);
  for (const captured of catalogExport.payloads) {
    addJson(captured.path, captured.payload);
  }

  // 3. System Workspace record (no moved name/defaultAgentId/defaults fields) + full History.
  addJson('records/workspace-record.json', snapshot.workspace);
  addJsonl('records/threads.jsonl', snapshot.threads);
  addJsonl('records/turns.jsonl', snapshot.turns);

  const owner: ContentOwner = { kind: 'workspace', workspaceId };
  const mount = contentMount(dataRoot, owner);
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const currentItems: unknown[] = [];
  const itemRevisions: unknown[] = [];
  const turnEvents: unknown[] = [];
  for (const entry of snapshot.productEntries) {
    if (entry.kind === 'item') {
      const item =
        'value' in entry
          ? entry.value
          : decodeItemBody(
              owner,
              utf8.decode(
                readImmutableContentBytes(
                  mount,
                  owner,
                  entry.file.content,
                  CONTENT_BODY_LIMITS.fileBytes
                )
              ),
              entry.file
            );
      itemRevisions.push({
        turnId: entry.turnId,
        threadId: entry.threadId,
        sequence: entry.sequence,
        id: entry.id,
        revision: entry.revision,
        isCurrent: entry.isCurrent,
        item,
      });
      if (entry.isCurrent) currentItems.push(item);
    } else {
      const event =
        'value' in entry
          ? entry.value
          : decodeEventBody(
              owner,
              utf8.decode(
                readImmutableContentBytes(
                  mount,
                  owner,
                  entry.file.content,
                  CONTENT_BODY_LIMITS.fileBytes
                )
              ),
              entry.file
            );
      turnEvents.push({
        turnId: entry.turnId,
        threadId: entry.threadId,
        sequence: entry.sequence,
        id: entry.id,
        revision: entry.revision,
        event,
      });
    }
  }
  addJsonl('records/items.jsonl', currentItems);
  addJsonl('records/item-revisions.jsonl', itemRevisions);
  addJsonl('records/turn-events.jsonl', turnEvents);

  // 4. Turn observations (hydrating file-backed bodies off-Main).
  const hydratedObservations: Array<Record<string, unknown>> = [];
  const hasObservationTruncation = snapshot.turns.some((turn) => turn.observationTruncation);
  for (const obs of snapshot.observations) {
    const { body, content, ...rest } = obs;
    if (!body) {
      hydratedObservations.push(content === undefined ? rest : { ...rest, bodyText: content });
    } else if ('representation' in body.reference) {
      hydratedObservations.push({ ...rest, bodyText: body.reference.body });
    } else {
      const bytes = readImmutableContentBytes(mount, owner, body, CONTENT_BODY_LIMITS.fileBytes);
      hydratedObservations.push({ ...rest, bodyText: utf8.decode(bytes) });
    }
  }
  addJsonl('records/turn-observations.jsonl', hydratedObservations, hasObservationTruncation);

  // 5. Recurring portable history (all three canonical families).
  addJsonl(RECURRING_PORTABLE_PATHS.schedules, snapshot.recurring.schedules, true);
  addJsonl(RECURRING_PORTABLE_PATHS.occurrences, snapshot.recurring.occurrences, true);
  addJsonl(RECURRING_PORTABLE_PATHS.expiredRanges, snapshot.recurring.expiredRanges, true);

  // 6. Artifacts and streaming verified file-backed payloads.
  addJsonl('records/artifact-versions.jsonl', snapshot.artifactVersions);
  for (const versionRecord of snapshot.artifactVersions) {
    const { artifact } = versionRecord;
    if (artifact.content.format === 'file') {
      const payloadPath = artifactFilePayloadPath(workspaceRoot, artifact.id, artifact.version);
      const payloadStat = lstatSync(payloadPath, { throwIfNoEntry: false });
      if (!payloadStat || !payloadStat.isFile() || payloadStat.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Artifact payload file is missing: ${artifact.id}@v${artifact.version}`
        );
      }
      const destRel = posix.join(
        'artifacts',
        artifact.id,
        'versions',
        String(artifact.version),
        'payload'
      );
      addCopy({
        sourcePath: payloadPath,
        destRel,
        expectedByteLength: artifact.content.byteLength,
        expectedDigest: artifact.contentDigest,
      });
    }
  }

  // 7. Knowledge Notebook pages, Sources, and verified raw originals (strict A5 fail-closed).
  const knowledgeNotebookRevision = await planWorkspaceKnowledgeExportAsync({
    workspaceId,
    workspaceRoot,
    knowledgeHead: snapshot.knowledgeHead,
    mounts: parsedWsConfig.workspace.knowledgeMounts ?? [],
    addText,
    addJsonl,
    addCopy,
  });

  // 8. Light Apps (metadata, snapshots, records, AND app-local audit_events).
  const lightAppMetadata = lightApps.map((entry) => entry.app);
  const lightAppSnapshots = lightApps.flatMap((entry) =>
    entry.snapshots.map((snap) => ({ appId: entry.app.appId, ...snap }))
  );
  const lightAppRecords = lightApps.flatMap((entry) => entry.records);
  const lightAppAuditEvents = lightApps.flatMap((entry) =>
    entry.auditEvents.map((event) => ({ appId: entry.app.appId, ...event }))
  );
  addJsonl('records/light-apps.jsonl', lightAppMetadata);
  addJsonl('records/light-app-snapshots.jsonl', lightAppSnapshots);
  addJsonl('records/light-app-records.jsonl', lightAppRecords);
  addJsonl('records/light-app-audit-events.jsonl', lightAppAuditEvents);

  // 9. Portable redacted Worker AEP snapshots and their admissions.
  const threadIds = new Set(snapshot.threads.map((thread) => thread.id));
  const turnToThread = new Map(snapshot.turns.map((turn) => [turn.id, turn.threadId]));
  const aepSnapshots = await listExportableAgentEnvironmentPackageSnapshotsInWorker({
    workspaceId,
    databasePath,
  });
  const aepById = new Map<string, (typeof aepSnapshots)[number]>();
  const aepByLaunchTurn = new Map<string, (typeof aepSnapshots)[number]>();
  const exportedAepRows: Array<Record<string, unknown>> = [];
  for (const record of aepSnapshots) {
    if (
      record.workspaceId !== workspaceId ||
      !threadIds.has(record.threadId) ||
      turnToThread.get(record.turnId) !== record.threadId
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Agent Environment Package snapshot lineage is outside exported Workspace history: ${record.snapshotId}`
      );
    }
    aepById.set(record.snapshotId, record);
    aepByLaunchTurn.set(`${record.turnId}:${record.launchId}`, record);
    exportedAepRows.push({
      ...record,
      snapshot: record.retainedSnapshot,
    });
  }
  const admissionByTurnLaunch = new Map<string, WorkspaceExportWorkerAdmission>();
  for (const admission of workerAdmissions) {
    const expectedThread = turnToThread.get(admission.turnId);
    if (!expectedThread || expectedThread !== admission.threadId) {
      throw new WorkerTaskError(
        'recovery_required',
        `Worker admission references non-exported Turn: ${admission.turnId}`
      );
    }
    const existing = admissionByTurnLaunch.get(`${admission.turnId}:${admission.launchId}`);
    if (existing && existing.packageSnapshotId !== admission.packageSnapshotId) {
      throw new WorkerTaskError(
        'recovery_required',
        `Conflicting Worker package admissions for Turn: ${admission.turnId}`
      );
    }
    admissionByTurnLaunch.set(`${admission.turnId}:${admission.launchId}`, admission);
    const snap = aepById.get(admission.packageSnapshotId);
    if (
      !snap ||
      snap.workspaceId !== workspaceId ||
      snap.turnId !== admission.turnId ||
      snap.threadId !== admission.threadId ||
      snap.launchId !== admission.launchId
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Worker package evidence is missing or mismatched for admitted Turn ${admission.turnId}.`
      );
    }
  }
  for (const checkpoint of snapshot.workerCheckpointLaunches) {
    const expectedThread = turnToThread.get(checkpoint.turnId);
    if (!expectedThread || expectedThread !== checkpoint.threadId) {
      throw new WorkerTaskError(
        'recovery_required',
        `Worker checkpoint references non-exported Turn: ${checkpoint.turnId}`
      );
    }
    const snap = aepByLaunchTurn.get(`${checkpoint.turnId}:${checkpoint.launchId}`);
    if (!snap || snap.threadId !== checkpoint.threadId) {
      throw new WorkerTaskError(
        'recovery_required',
        `Worker package evidence is missing for bound checkpoint Turn ${checkpoint.turnId}.`
      );
    }
  }
  if (exportedAepRows.length > 0) {
    addJsonl('records/agent-environment-package-snapshots.jsonl', exportedAepRows);
  }

  // 10. Vault metadata (never secret material) and remaining raw Workspace tables.
  addJsonl('records/vault-references.jsonl', snapshot.vaultReferences);
  addJsonl('records/vault-grants.jsonl', snapshot.vaultGrants);
  for (const dump of snapshot.tables) {
    if (dump.table === 'recurring_schedules' || dump.table === 'recurring_occurrences') continue;
    addJsonl(`records/tables/${dump.table}.jsonl`, dump.rows);
  }

  const totalFileCount = textFiles.length + streamedCopies.length;
  // Conservative manifest upper bound: ~512 bytes per inventory entry + 32 KiB header/features.
  const manifestEstimateBytes = totalFileCount * 512 + 32_768;
  if (manifestEstimateBytes > maxFileBytes) maxFileBytes = manifestEstimateBytes;

  return {
    textFiles,
    streamedCopies,
    knowledgeNotebookRevision,
    hasPolicyMediation: Boolean(parsedWsConfig.workspace.policy?.mediation?.statements.length),
    hasLightApps: lightApps.length > 0,
    hasGenerativePresentations: snapshot.tables.some(
      (dump) => dump.table === 'generative_presentations' && dump.rows.length > 0
    ),
    hasObservations: hydratedObservations.length > 0 || hasObservationTruncation,
    hasObservationTruncation,
    totalContentBytes,
    manifestEstimateBytes,
    maxFileBytes,
  };
}

async function estimateWorkspaceExportAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly databasePath: string;
  readonly snapshot: WorkspaceExportSnapshotOutput;
  readonly lightApps: readonly WorkspaceExportLightAppSnapshot[];
  readonly workerAdmissions: readonly WorkspaceExportWorkerAdmission[];
}): Promise<FileWorkerWorkspaceExportEstimateResult> {
  try {
    const plan = await prepareWorkspaceExportPlanAsync(input);
    return {
      totalPublicationBytes: plan.totalContentBytes + plan.manifestEstimateBytes,
      maxFileBytes: plan.maxFileBytes,
    };
  } catch (error) {
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : 'Workspace export planning failed.'
    );
  }
}

async function publishWorkspaceExportAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly databasePath: string;
  readonly exportId: string;
  readonly createdAt: string;
  readonly snapshot: WorkspaceExportSnapshotOutput;
  readonly lightApps: readonly WorkspaceExportLightAppSnapshot[];
  readonly workerAdmissions: readonly WorkspaceExportWorkerAdmission[];
  readonly maxAllowedBytes?: number | undefined;
}): Promise<FileWorkerWorkspaceExportPublishResult> {
  const {
    dataRoot,
    workspaceId,
    databasePath,
    exportId,
    createdAt,
    snapshot,
    lightApps,
    workerAdmissions,
    maxAllowedBytes,
  } = input;
  const marker = readDataRootLayoutMarker(dataRoot);
  const plan = await prepareWorkspaceExportPlanAsync({
    dataRoot,
    workspaceId,
    databasePath,
    snapshot,
    lightApps,
    workerAdmissions,
  });
  if (
    maxAllowedBytes !== undefined &&
    plan.totalContentBytes + plan.manifestEstimateBytes > maxAllowedBytes
  ) {
    throw new WorkerTaskError(
      'storage_capacity_unavailable',
      'Workspace export exceeds admitted destination capacity.'
    );
  }

  const exportsRoot = resolveDataRootPath(dataRoot, 'server', 'exports');
  ensureCanonicalDirectory(exportsRoot);
  ensureCanonicalDirectory(join(exportsRoot, 'workspaces'));
  const workspaceExportsDir = join(exportsRoot, 'workspaces', workspaceId);
  ensureCanonicalDirectory(workspaceExportsDir);
  const exportRoot = join(workspaceExportsDir, exportId);
  // Exclusive creation guarantees cleanup only removes this call's own export directory.
  mkdirSync(exportRoot, { mode: 0o700 });

  const syncedDirs = new Set<string>([exportRoot, workspaceExportsDir]);
  const ensureExportParent = (filePath: string): void => {
    const parent = dirname(filePath);
    ensureCanonicalDirectory(parent);
    let cursor = parent;
    while (cursor.startsWith(exportRoot) && cursor.length >= exportRoot.length) {
      syncedDirs.add(cursor);
      const next = dirname(cursor);
      if (next === cursor) break;
      cursor = next;
    }
  };

  try {
    for (const file of plan.textFiles) {
      const dest = join(exportRoot, ...file.relPath.split('/'));
      ensureExportParent(dest);
      atomicWrite(dest, file.bytes);
    }
    for (const copy of plan.streamedCopies) {
      const dest = join(exportRoot, ...copy.destRel.split('/'));
      ensureExportParent(dest);
      await verifyPrivateFileCopy(
        copy.sourcePath,
        { byteLength: copy.expectedByteLength, contentDigest: copy.expectedDigest },
        dest
      );
      syncInstalledFile(dest);
    }

    // Measure every file on disk, compute requiredFeatures, write manifest LAST, sync, and verify.
    const writtenFiles = listRegularExportFilesSync(exportRoot).filter(
      (relPath) => relPath !== WORKSPACE_EXPORT_MANIFEST_FILE
    );
    const contentInventory = writtenFiles.map((relPath) => {
      assertWorkspaceArchiveFilePath(relPath);
      const measured = measureCanonicalFile(join(exportRoot, ...relPath.split('/')));
      return {
        path: relPath,
        digest: measured.contentDigest,
        bytes: measured.byteLength,
      };
    });
    const requiredFeatures: RequiredFeatureId[] = [
      WORKSPACE_EXPORT_CATALOG_FEATURE,
      RECURRING_PORTABLE_FEATURE,
      ...THREAD_REQUIRED_FEATURES,
    ];
    if (plan.hasPolicyMediation) {
      requiredFeatures.push(WORKSPACE_RESOURCE_POLICY_FEATURE);
    }
    if (plan.hasLightApps) {
      requiredFeatures.push('workspace.generative-kernel.v1');
    }
    if (plan.hasGenerativePresentations) {
      requiredFeatures.push('workspace.generative-ui.native-v1');
    }
    if (plan.hasObservations) {
      requiredFeatures.push('openkit.work-observations.v1');
      if (plan.hasObservationTruncation) {
        requiredFeatures.push(WORK_OBSERVATION_TRUNCATION_FEATURE);
      }
    }
    const manifest: WorkspaceExportManifest = WorkspaceExportManifestSchema.parse({
      schemaVersion: 1,
      recordType: 'workspace-export',
      id: exportId,
      ownerScope: 'workspace',
      lineage: { workspaceId },
      createdAt,
      updatedAt: createdAt,
      contentDigest: sha256TextDigest(JSON.stringify(contentInventory)),
      redactionLevel: 'metadata',
      sensitivity: 'internal',
      requiredFeatures,
      extensions: {},
      sourceDeploymentId: marker.deploymentId,
      ...(plan.knowledgeNotebookRevision
        ? { knowledgeNotebookRevision: plan.knowledgeNotebookRevision }
        : {}),
      workspaceId,
      exportCreatedAt: createdAt,
      exportFormatVersion: WORKSPACE_EXPORT_FORMAT_VERSION,
      contentInventory,
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestByteLength = Buffer.byteLength(manifestText, 'utf8');
    const actualWrittenTotal =
      contentInventory.reduce((sum, entry) => sum + entry.bytes, 0) + manifestByteLength;
    if (maxAllowedBytes !== undefined && actualWrittenTotal > maxAllowedBytes) {
      throw new WorkerTaskError(
        'storage_capacity_unavailable',
        'Workspace export exceeded admitted destination capacity.'
      );
    }
    atomicWrite(join(exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE), manifestText);
    const orderedDirs = [...syncedDirs].sort(
      (a, b) => b.length - a.length || compareCodeUnits(a, b)
    );
    for (const dir of orderedDirs) {
      syncCanonicalDirectory(dir);
    }

    const verified = verifyWorkspaceExportTreeSync({
      exportRoot,
      expectedWorkspaceId: workspaceId,
      expectedExportId: exportId,
    });
    return {
      manifest: verified.manifest,
      manifestByteLength: verified.manifestByteLength,
      fileCount: verified.checkedFiles.length,
      totalBytes: verified.totalBytes,
      checkedFiles: verified.checkedFiles,
    };
  } catch (error) {
    try {
      rmSync(exportRoot, { recursive: true, force: true });
      syncCanonicalDirectory(workspaceExportsDir);
    } catch {
      // Preserve the primary publication error.
    }
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : 'Workspace export publication failed.'
    );
  }
}

interface BackupDownloadFileMember {
  readonly path: string;
  readonly fullPath: string;
  readonly bytes: number;
  readonly mode: number;
  readonly sha256: string;
}

interface ActiveBackupDownloadStream {
  files: readonly BackupDownloadFileMember[];
  openFileIndex: number | null;
  fd: number | null;
  before: BigIntStats | null;
  hash: Hash | null;
  remaining: number;
  readTotal: number;
}

const activeBackupDownloadStreams = new Map<string, ActiveBackupDownloadStream>();
const MAX_ACTIVE_BACKUP_DOWNLOAD_STREAMS = 64;

function closeBackupDownloadStreamSync(streamId: string): void {
  const session = activeBackupDownloadStreams.get(streamId);
  if (!session) return;
  activeBackupDownloadStreams.delete(streamId);
  if (session.fd !== null) {
    try {
      closeSync(session.fd);
    } catch {
      // Ignore close failure during teardown.
    }
    session.fd = null;
  }
}

/**
 * Verifies a backup bundle, sorts directories top-down, and registers an off-Main streaming read
 * session so Main never opens bundle files, hashes bytes, or sorts inventories (review2-n1-8e7dd44fa A2).
 */
async function prepareBackupDownloadStream(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly streamId?: string | undefined;
}): Promise<FileWorkerBackupDownloadPlan> {
  if (activeBackupDownloadStreams.size >= MAX_ACTIVE_BACKUP_DOWNLOAD_STREAMS) {
    throw new WorkerTaskError(
      'recovery_required',
      'Too many concurrent Workspace backup download streams.'
    );
  }
  const streamId = input.streamId ?? randomUUID();
  if (activeBackupDownloadStreams.has(streamId)) {
    throw new WorkerTaskError(
      'recovery_required',
      'Duplicate Workspace backup download stream identifier.'
    );
  }
  // The caller may close the stream while the bundle is still being verified.
  const session: ActiveBackupDownloadStream = {
    files: [],
    openFileIndex: null,
    fd: null,
    before: null,
    hash: null,
    remaining: 0,
    readTotal: 0,
  };
  activeBackupDownloadStreams.set(streamId, session);
  const verified = await verifyWorkspaceBackup({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    backupId: input.backupId,
  }).catch((error: unknown) => {
    closeBackupDownloadStreamSync(streamId);
    throw error;
  });
  if (activeBackupDownloadStreams.get(streamId) !== session)
    throw new WorkerTaskError('recovery_required', 'Workspace backup download stream is closed.');
  const orderedDirs = [...verified.manifest.directories]
    .sort(
      (a, b) =>
        a.path.split('/').length - b.path.split('/').length || compareCodeUnits(a.path, b.path)
    )
    .map((dir) => ({ path: dir.path, mode: dir.mode }));
  const files: BackupDownloadFileMember[] = [
    {
      path: WORKSPACE_BACKUP_MANIFEST_FILE,
      fullPath: join(verified.bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE),
      bytes: verified.manifestByteLength,
      mode: 0o600,
      sha256: verified.manifestSha256,
    },
    {
      path: WORKSPACE_BACKUP_SEAL_FILE,
      fullPath: join(verified.bundleDir, WORKSPACE_BACKUP_SEAL_FILE),
      bytes: verified.sealByteLength,
      mode: 0o600,
      sha256: verified.sealSha256,
    },
    ...verified.manifest.inventory.map((entry) => ({
      path: entry.path,
      fullPath: join(verified.bundleDir, ...entry.path.split('/')),
      bytes: entry.bytes,
      mode: entry.mode,
      sha256: entry.sha256,
    })),
  ];
  session.files = files;
  return {
    streamId,
    orderedDirs,
    files: files.map(({ path, bytes, mode }) => ({ path, bytes, mode })),
  };
}

/** Reads one bounded chunk and verifies consumed bytes against the pinned SHA-256 off-Main. */
function readBackupDownloadChunkSync(input: {
  readonly streamId: string;
  readonly fileIndex: number;
  readonly maxBytes: number;
}): FileWorkerBackupDownloadChunkResult {
  const session = activeBackupDownloadStreams.get(input.streamId);
  if (!session) {
    throw new WorkerTaskError('recovery_required', 'Workspace backup download stream is closed.');
  }
  const member = session.files[input.fileIndex];
  if (!member) {
    closeBackupDownloadStreamSync(input.streamId);
    throw new WorkerTaskError('invalid_request', 'Workspace backup download member out of range.');
  }
  const maxBytes = Math.max(1, Math.min(262_144, Math.floor(input.maxBytes)));
  try {
    if (session.openFileIndex !== input.fileIndex) {
      if (session.fd !== null) {
        closeSync(session.fd);
        session.fd = null;
      }
      const fd = openSync(
        member.fullPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(member.bytes)) {
        closeSync(fd);
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace backup member changed before stream: ${member.path}`
        );
      }
      session.openFileIndex = input.fileIndex;
      session.fd = fd;
      session.before = before;
      session.hash = createHash('sha256');
      session.remaining = member.bytes;
      session.readTotal = 0;
    }

    const fd = session.fd!;
    const before = session.before!;
    const hash = session.hash!;
    let chunk: Uint8Array;
    if (session.remaining > 0) {
      const toRead = Math.min(maxBytes, session.remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, null);
      if (bytesRead === 0) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace backup member truncated during stream: ${member.path}`
        );
      }
      const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
      hash.update(slice);
      session.readTotal += bytesRead;
      session.remaining -= bytesRead;
      chunk = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    } else {
      chunk = new Uint8Array(0);
    }

    const done = session.remaining === 0;
    if (done) {
      const after = fstatSync(fd, { bigint: true });
      closeSync(fd);
      session.fd = null;
      session.openFileIndex = null;
      const digest = `sha256:${hash.digest('hex')}`;
      if (
        session.readTotal !== member.bytes ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs ||
        before.size !== after.size ||
        after.nlink !== 1n ||
        digest !== member.sha256
      ) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace backup member changed during stream: ${member.path}`
        );
      }
    }
    return { chunk, done };
  } catch (error) {
    closeBackupDownloadStreamSync(input.streamId);
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : `Workspace backup stream failed: ${member.path}`
    );
  }
}

/**
 * Reads and validates one Workspace's configuration and catalog files strictly off-Main
 * (review2-n1-b3b95754f A1) so Main-thread restore refresh performs zero filesystem I/O.
 */
function readWorkspaceConfigFilesSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly rootDir?: string | undefined;
}): RawWorkspaceConfigFiles {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const sourceRoot = input.rootDir ?? workspaceLiveDir(input.dataRoot, workspaceId);
  const liveRoot = workspaceLiveDir(input.dataRoot, workspaceId);
  assertCanonicalDirectory(sourceRoot);

  const configDir = join(sourceRoot, 'config');
  assertCanonicalDirectory(configDir);
  const wsConfigAbs = join(configDir, 'workspace.jsonc');
  const wsConfigStat = lstatSync(wsConfigAbs, { throwIfNoEntry: false });
  if (!wsConfigStat || !wsConfigStat.isFile() || wsConfigStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Restored Workspace configuration file is missing or unsafe.'
    );
  }
  const wsConfigText = readCanonicalTextFile(wsConfigAbs);
  const parsedWs = parseJsoncObject(wsConfigText, wsConfigAbs);
  const validatedWs = readRetainedV1(parsedWs, (record) => WorkspaceConfigSchema.safeParse(record));
  if (!validatedWs.success) {
    throw new WorkerTaskError(
      'recovery_required',
      'Restored Workspace configuration failed schema validation.'
    );
  }

  let dataSources: RawWorkspaceConfigFiles['dataSources'] = null;
  const dsAbs = join(configDir, 'data-sources.jsonc');
  const dsStat = lstatSync(dsAbs, { throwIfNoEntry: false });
  if (dsStat) {
    if (!dsStat.isFile() || dsStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Restored Workspace data-sources configuration is unsafe.'
      );
    }
    const dsText = readCanonicalTextFile(dsAbs);
    parseWorkspaceDataSourceCatalog(parseJsoncObject(dsText, dsAbs));
    dataSources = {
      path: join(liveRoot, 'config', 'data-sources.jsonc'),
      content: dsText,
    };
  }

  let resourceCatalog: RawWorkspaceConfigFiles['resourceCatalog'] = null;
  const catalogDir = join(sourceRoot, 'catalog');
  const catalogDirStat = lstatSync(catalogDir, { throwIfNoEntry: false });
  if (catalogDirStat) {
    if (!catalogDirStat.isDirectory() || catalogDirStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Restored Workspace catalog directory is unsafe.'
      );
    }
    assertCanonicalDirectory(catalogDir);
    const catalogAbs = join(catalogDir, 'catalog.json');
    const catalogStat = lstatSync(catalogAbs, { throwIfNoEntry: false });
    if (catalogStat) {
      if (!catalogStat.isFile() || catalogStat.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          'Restored Workspace catalog document is unsafe.'
        );
      }
      const catalogText = readCanonicalTextFile(catalogAbs);
      parseLoadedResourceCatalogText(catalogText, { kind: 'workspace', workspaceId });
      resourceCatalog = {
        path: join(liveRoot, 'catalog', 'catalog.json'),
        content: catalogText,
      };
    }
  }

  return {
    workspaceId,
    workspaceConfig: {
      path: join(liveRoot, 'config', 'workspace.jsonc'),
      content: wsConfigText,
    },
    dataSources,
    resourceCatalog,
  };
}

/**
 * Projects a committed `workspace.update` rename into `config/workspace.jsonc` strictly AFTER
 * SQLite commits the Workspace row and receipt (review2-primary-509540216 A1, S-5). Uses a
 * compare-and-swap check on `expectedBaseDigest` so a stale caller can never overwrite a later
 * rename or direct authored configuration edit.
 */
function syncWorkspaceConfigNameSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly expectedBaseDigest: string;
}): FileWorkerSyncWorkspaceConfigNameResult {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const wsRoot = workspaceLiveDir(input.dataRoot, workspaceId);
  assertCanonicalDirectory(wsRoot);
  const configDir = join(wsRoot, 'config');
  assertCanonicalDirectory(configDir);
  const configPath = join(configDir, 'workspace.jsonc');
  const currentText = readCanonicalTextFile(configPath);
  const currentConfig = WorkspaceConfigSchema.parse(parseJsoncObject(currentText, configPath));
  if (sha256Hex(currentText) !== input.expectedBaseDigest) {
    return { synced: false, reason: 'base-changed' };
  }
  if (currentConfig.workspace.name === input.name) {
    return { synced: true, changed: false };
  }
  const updated = WorkspaceConfigSchema.parse({
    ...currentConfig,
    workspace: { ...currentConfig.workspace, name: input.name },
  });
  const nextText = `${JSON.stringify(updated, null, 2)}\n`;
  writeCanonicalFileAtomic(
    configPath,
    nextText,
    Buffer.byteLength(nextText),
    undefined,
    undefined,
    'replace'
  );
  syncCanonicalDirectory(configDir);
  return { synced: true, changed: true };
}

/** Stores a file that must not exist yet. */
function createFile(path: string, content: Uint8Array): void {
  try {
    writeCanonicalFileAtomic(path, content, content.byteLength, undefined, undefined, 'create');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new WorkerTaskError('conflict', 'A file with this name is stored already.');
  }
}

/** The failure of a derived tree that holds something else than plain files and directories. */
class DerivedTreeError extends WorkerTaskError {
  constructor() {
    super('recovery_required', 'Derived files could not be measured safely.');
  }
}

/** One part of a derived text. No text lies in memory a second time as a whole. */
const DERIVED_TEXT_PART_BYTES = 16 * 1024;

/** The parts of a text as UTF-8. A character of two code units stays in one part. */
function* derivedTextParts(text: string): Generator<Buffer> {
  for (let offset = 0; offset < text.length; ) {
    let end = Math.min(text.length, offset + DERIVED_TEXT_PART_BYTES / 4);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    const part = text.slice(offset, end);
    const bytes = Buffer.from(part);
    if (bytes.toString('utf8') !== part)
      throw new WorkerTaskError('invalid_request', 'The text has no UTF-8 form.');
    yield bytes;
    offset = end;
  }
}

/** The disk or the process has no room for the file. A name that is taken counts as no room, too. */
const NO_ROOM = ['ENOSPC', 'EDQUOT', 'EFBIG', 'EMFILE', 'ENFILE', 'EEXIST'];

async function writeDerivedText(
  request: Extract<FileWorkerRequest, { kind: 'write-derived-text' }>
): Promise<void> {
  const digest = createHash('sha256');
  let written = 0;
  try {
    await makePrivateTreeDirectory(request.directory);
    await writePrivateTreeFile({
      path: join(request.directory, request.name),
      source: Readable.from(derivedTextParts(request.text), { objectMode: true, highWaterMark: 1 }),
      signal: new AbortController().signal,
      cancellationMessage: 'The write of a derived text was stopped.',
      onChunk: (bytes) => {
        if (Date.now() > request.deadlineAt)
          throw new WorkerTaskError('storage_capacity_unavailable', 'The write took too long.');
        digest.update(bytes);
      },
      onWritten: (count) => {
        written += count;
      },
      validate: () => {
        if (written !== request.byteLength || digest.digest('hex') !== request.contentDigest)
          throw new WorkerTaskError('conflict', 'The text is not the one that was named.');
      },
    });
  } catch (error) {
    if (NO_ROOM.includes((error as NodeJS.ErrnoException).code ?? ''))
      throw new WorkerTaskError('storage_capacity_unavailable', 'There is no room for the text.');
    throw error;
  }
}

async function readRegularFileNoFollow(filePath: string, maxBytes?: number): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new WorkerTaskError('not_found', 'File not found.');
    }
    throw new WorkerTaskError('recovery_required', 'File could not be opened safely.');
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new WorkerTaskError('recovery_required', 'Target is not a regular file.');
    }
    if (maxBytes !== undefined && stats.size > maxBytes) {
      throw new WorkerTaskError('recovery_required', 'File exceeds maximum allowed size.');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function handleRequest(request: FileWorkerRequest): Promise<unknown> {
  switch (request.kind) {
    case 'exists':
      return { exists: existsSync(request.path) };

    case 'sync-tree':
      await syncCanonicalTreeAsync(request.path);
      return { ok: true };

    case 'read-text': {
      if (request.optional && !existsSync(request.path)) {
        return { exists: false, text: null };
      }
      const bytes = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { exists: true, text };
      } catch {
        throw new WorkerTaskError('recovery_required', 'File is not valid UTF-8.');
      }
    }

    case 'read-verified': {
      const contentRoot = resolve(request.root);
      if (isAbsolute(request.relativePath)) {
        throw new WorkerTaskError(
          'recovery_required',
          'Relative content path must not be absolute.'
        );
      }
      const filePath = resolve(contentRoot, request.relativePath);
      const rel = relative(contentRoot, filePath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new WorkerTaskError('recovery_required', 'Content path escapes root.');
      }
      const parentDir = dirname(filePath);
      let resolvedRoot: string;
      let resolvedParent: string;
      try {
        [resolvedRoot, resolvedParent] = await Promise.all([
          realpath(contentRoot),
          realpath(parentDir),
        ]);
      } catch {
        throw new WorkerTaskError('recovery_required', 'Content directory cannot be verified.');
      }
      if (resolvedRoot !== contentRoot || resolvedParent !== parentDir) {
        throw new WorkerTaskError('recovery_required', 'Content directory symlink mismatch.');
      }
      const bytes = await readRegularFileNoFollow(
        filePath,
        request.maxBytes ?? STORAGE_LIMITS.contentBytes
      );
      if (
        request.expectedByteLength !== undefined &&
        bytes.byteLength !== request.expectedByteLength
      ) {
        throw new WorkerTaskError('recovery_required', 'Content byte length mismatch.');
      }
      if (request.expectedDigest !== undefined && digestOf(bytes) !== request.expectedDigest) {
        throw new WorkerTaskError('recovery_required', 'Content digest mismatch.');
      }
      return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    }

    case 'write-atomic': {
      const targetDir = dirname(request.path);
      if (request.createDirs !== false) {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      }
      if (request.createOnly) createFile(request.path, request.bytes);
      else atomicWrite(request.path, request.bytes);
      if (request.dirSync !== false) {
        syncCanonicalDirectory(targetDir);
      }
      return { byteLength: request.bytes.byteLength, digest: digestOf(request.bytes) };
    }

    case 'write-content-verified': {
      const targetDir = dirname(request.path);
      if (request.createDirs !== false) {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      }
      if (existsSync(request.path)) {
        const existing = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
        if (digestOf(existing) !== request.expectedDigest) {
          throw new WorkerTaskError(
            'recovery_required',
            'Existing immutable content digest mismatch.'
          );
        }
        return { existed: true, byteLength: existing.byteLength, digest: request.expectedDigest };
      }
      atomicWrite(request.path, request.bytes);
      syncCanonicalDirectory(targetDir);
      return {
        existed: false,
        byteLength: request.bytes.byteLength,
        digest: request.expectedDigest,
      };
    }

    case 'ensure-workspace-kb-config': {
      const { workspaceRoot, workspaceId, workspaceName } = request;
      const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');
      const repoPath = join(workspaceRoot, 'knowledge', 'notebook.git');
      if (!existsSync(configPath)) {
        const kbId = allocateEntityId('kb');
        const configDir = dirname(configPath);
        mkdirSync(configDir, { recursive: true, mode: 0o700 });
        const document = writeRetainedV1({
          workspace: {
            name: workspaceName?.trim() || workspaceId,
            defaultKnowledgeBaseId: kbId,
            knowledgeMounts: [creationManagedKnowledgeMount(kbId)],
          },
        });
        atomicWrite(configPath, `${JSON.stringify(document, null, 2)}\n`);
        syncCanonicalDirectory(configDir);
        return { knowledgeBaseId: kbId };
      }
      const raw = readCanonicalTextFile(configPath);
      const parsed = readRetainedV1(parseJsoncObject(raw, configPath), (record) =>
        WorkspaceConfigSchema.parse(record)
      );
      const existingId = parsed.workspace.defaultKnowledgeBaseId;
      const existingMounts = parsed.workspace.knowledgeMounts;
      if (existingId !== undefined) {
        const retained = KnowledgeBaseIdSchema.parse(existingId);
        if (existingMounts !== undefined) {
          return { knowledgeBaseId: retained };
        }
        const sourcesRoot = join(workspaceRoot, 'sources');
        const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
        if (existsSync(repoPath) || hasLegacySources) {
          throw new WorkerTaskError(
            'recovery_required',
            'Orphaned Knowledge storage without mounts.'
          );
        }
        const mounted = applyEdits(
          raw,
          modify(raw, ['workspace', 'knowledgeMounts'], [creationManagedKnowledgeMount(retained)], {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          })
        );
        readRetainedV1(parseJsoncObject(mounted, configPath), (record) =>
          WorkspaceConfigSchema.parse(record)
        );
        atomicWrite(configPath, mounted);
        syncCanonicalDirectory(dirname(configPath));
        return { knowledgeBaseId: retained };
      }
      const sourcesRoot = join(workspaceRoot, 'sources');
      const hasLegacySources = existsSync(sourcesRoot) && readdirSync(sourcesRoot).length > 0;
      if (existsSync(repoPath) || hasLegacySources) {
        throw new WorkerTaskError(
          'recovery_required',
          'Orphaned Knowledge storage without defaultKnowledgeBaseId.'
        );
      }
      const kbId = allocateEntityId('kb');
      const bound = applyEdits(
        raw,
        modify(raw, ['workspace', 'defaultKnowledgeBaseId'], kbId, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      const updated = applyEdits(
        bound,
        modify(bound, ['workspace', 'knowledgeMounts'], [creationManagedKnowledgeMount(kbId)], {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        })
      );
      readRetainedV1(parseJsoncObject(updated, configPath), (record) =>
        WorkspaceConfigSchema.parse(record)
      );
      atomicWrite(configPath, updated);
      syncCanonicalDirectory(dirname(configPath));
      return { knowledgeBaseId: kbId };
    }

    case 'search-knowledge-pages': {
      if (!existsSync(request.repoPath)) {
        return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
      }
      const needle = request.query.toLowerCase();
      if (!needle) {
        return { matches: [] satisfies readonly FileWorkerKnowledgeSearchMatch[] };
      }
      const notebook = new KnowledgeNotebook({
        repositoryPath: request.repoPath,
        selectedRevision: request.revision,
      });
      const snapshot = await notebook.readRevisionWithSourcesAsync(request.revision, {
        sources: false,
      });
      const matches: FileWorkerKnowledgeSearchMatch[] = [];
      for (const [pagePath, content] of Object.entries(snapshot.files)) {
        if (!pagePath.endsWith('.md')) continue;
        const id = pagePath.slice(0, -3);
        const parsed = parseOkfDocument({ path: pagePath, content });
        if (!parsed.ok) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace Knowledge page "${pagePath}" cannot be parsed safely.`
          );
        }
        if (parsed.document.reserved) continue;
        if (
          typeof parsed.document.frontmatter.openkit_status === 'string' &&
          parsed.document.frontmatter.openkit_status !== 'active'
        ) {
          continue;
        }
        const rawRefs = parsed.document.frontmatter.source_refs;
        if (
          rawRefs !== undefined &&
          (!Array.isArray(rawRefs) || rawRefs.some((entry) => typeof entry !== 'string'))
        ) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace Knowledge page "${pagePath}" has invalid source_refs metadata.`
          );
        }
        const rawTitle =
          typeof parsed.document.frontmatter.title === 'string'
            ? parsed.document.frontmatter.title.trim()
            : '';
        const title = rawTitle || id;
        const body = parsed.document.body;
        if (
          !title.toLowerCase().includes(needle) &&
          !id.toLowerCase().includes(needle) &&
          !body.toLowerCase().includes(needle)
        ) {
          continue;
        }
        const sourceRefs = Array.isArray(rawRefs) ? rawRefs : [];
        matches.push({ id, title, sourceRefs });
      }
      matches.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { matches };
    }

    case 'config-list':
      return listConfigFilesSync(request.input);

    case 'config-read':
      return readConfigFileSync(request.input);

    case 'config-read-tree':
      return readConfigTreeSync(request.input);

    case 'config-save':
      return saveConfigFileSync(request.input);

    case 'config-delete':
      return deleteConfigFileSync(request.input);

    case 'append-text-durable': {
      assertCanonicalDirectory(request.parentDir);
      if (!lstatSync(request.dir, { throwIfNoEntry: false })) {
        mkdirSync(request.dir, { mode: 0o700 });
      }
      assertCanonicalDirectory(request.dir);
      const targetPath = join(request.dir, request.fileName);
      const flags =
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
      const fd = openSync(targetPath, flags, 0o600);
      try {
        writeSync(fd, request.text, undefined, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncCanonicalDirectory(request.dir);
      return { ok: true };
    }

    case 'read-jsonl-dir': {
      if (!lstatSync(request.parentDir, { throwIfNoEntry: false })) {
        return { files: [] };
      }
      assertCanonicalDirectory(request.parentDir);
      if (!lstatSync(request.dir, { throwIfNoEntry: false })) {
        return { files: [] };
      }
      assertCanonicalDirectory(request.dir);
      const pattern = new RegExp(request.filePattern);
      const entries = readdirSync(request.dir, { withFileTypes: true }).sort((a, b) =>
        compareCodeUnits(a.name, b.name)
      );
      const files: Array<{ readonly name: string; readonly text: string }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !pattern.test(entry.name)) {
          throw new WorkerTaskError('recovery_required', 'Unexpected file in durable ledger dir.');
        }
        files.push({
          name: entry.name,
          text: readCanonicalTextFile(join(request.dir, entry.name)),
        });
      }
      return { files };
    }

    case 'user-kb-config': {
      const { configPath, memoryRoot, ensure } = request;
      const readExisting = (): string | null => {
        if (!lstatSync(configPath, { throwIfNoEntry: false })) return null;
        try {
          const parsed = readRetainedV1(
            parseJsoncObject(readCanonicalTextFile(configPath)),
            (val) => UserConfigSchema.parse(val)
          );
          return parsed.defaultKnowledgeBaseId ?? null;
        } catch {
          throw new WorkerTaskError('recovery_required', 'User config is unreadable.');
        }
      };
      const existing = readExisting();
      if (!ensure) {
        return { knowledgeBaseId: existing };
      }
      if (existing) {
        if (!lstatSync(memoryRoot, { throwIfNoEntry: false })) {
          throw new WorkerTaskError('recovery_required', 'Orphaned user Knowledge Base config.');
        }
        return { knowledgeBaseId: KnowledgeBaseIdSchema.parse(existing) };
      }
      const knowledgeBaseId = allocateEntityId('kb');
      const mount = creationManagedKnowledgeMount(knowledgeBaseId);
      const configDir = dirname(configPath);
      mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const rawText = existsSync(configPath)
        ? readCanonicalTextFile(configPath)
        : `${JSON.stringify(writeRetainedV1({}))}\n`;
      const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
      let updated = applyEdits(
        rawText,
        modify(rawText, ['defaultKnowledgeBaseId'], knowledgeBaseId, options)
      );
      updated = applyEdits(updated, modify(updated, ['knowledgeMounts'], [mount], options));
      readRetainedV1(parseJsoncObject(updated), (value) => UserConfigSchema.parse(value));
      atomicWrite(configPath, updated);
      syncCanonicalDirectory(configDir);
      return { knowledgeBaseId };
    }

    case 'read-workspace-knowledge-mounts': {
      try {
        const mounts = readKnowledgeMounts({
          dataRoot: request.dataRoot,
          scope: { kind: 'workspace', workspaceId: request.workspaceId },
        });
        return { mounts };
      } catch {
        throw new WorkerTaskError(
          'recovery_required',
          'Workspace Knowledge mounts are unreadable.'
        );
      }
    }

    case 'dir-is-empty': {
      const stat = lstatSync(request.path, { throwIfNoEntry: false });
      if (!stat) return { empty: true };
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', 'Target path is not a canonical directory.');
      }
      return { empty: readdirSync(request.path).length === 0 };
    }

    case 'assert-canonical-dirs': {
      for (const dirPath of request.paths) {
        try {
          assertCanonicalDirectory(dirPath);
        } catch {
          throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.');
        }
      }
      return { ok: true };
    }

    case 'measure-derived-tree':
      if (request.ensure) await makePrivateTreeDirectory(request.root);
      return {
        byteLength: await measureDerivedTreeBytes(
          request.root,
          request.stopAfterBytes,
          DerivedTreeError
        ),
      };

    case 'write-derived-text':
      await writeDerivedText(request);
      return { ok: true };

    case 'remove-derived-tree':
      await removePrivateTree(request.path);
      return { ok: true };

    case 'measure-files': {
      const measurements: Array<{ readonly byteLength: number; readonly contentDigest: string }> =
        [];
      for (const filePath of request.paths) {
        try {
          const measured = measureCanonicalFile(filePath);
          measurements.push({
            byteLength: measured.byteLength,
            contentDigest: measured.contentDigest,
          });
        } catch {
          throw new WorkerTaskError('recovery_required', 'File could not be measured safely.');
        }
      }
      return { measurements };
    }

    case 'install-package-files': {
      return installPackageFilesSync(request);
    }

    case 'remove-package-files': {
      const existingDirs = new Set(request.createdDirectories.filter((dir) => existsSync(dir)));
      removeKnowledgePackageFilesSync(request.copied, existingDirs);
      return { ok: true };
    }

    case 'exec-notebook-git': {
      const root = lstatSync(request.repositoryPath, { throwIfNoEntry: false });
      if (root && (!root.isDirectory() || root.isSymbolicLink())) {
        throw new WorkerTaskError(
          'recovery_required',
          'Notebook repository root is not canonical.'
        );
      }
      const gitArgs = [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.fsync=all',
        '-c',
        'core.fsyncMethod=fsync',
        '-c',
        'core.logAllRefUpdates=false',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        '-c',
        'protocol.allow=never',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.attributesFile=/dev/null',
        `--git-dir=${request.repositoryPath}`,
        ...request.args,
      ];
      try {
        const stdout = await new Promise<Buffer>((resolveStdout, rejectStdout) => {
          const child = execFile(
            'git',
            gitArgs,
            {
              encoding: 'buffer',
              maxBuffer: request.maxBuffer,
              env: {
                PATH: process.env.PATH,
                LANG: 'C',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_TERMINAL_PROMPT: '0',
                GIT_NO_REPLACE_OBJECTS: '1',
                GIT_AUTHOR_NAME: request.author,
                GIT_AUTHOR_EMAIL: 'openkit',
                GIT_COMMITTER_NAME: 'OpenKit',
                GIT_COMMITTER_EMAIL: 'openkit',
              },
            },
            (error, out) => {
              if (error) rejectStdout(error);
              else resolveStdout(out);
            }
          );
          child.stdin?.on('error', rejectStdout);
          child.stdin?.end(request.input === undefined ? undefined : Buffer.from(request.input));
        });
        return { bytes: new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength) };
      } catch {
        throw new WorkerTaskError('recovery_required', 'Notebook Git plumbing command failed.');
      }
    }

    case 'write-knowledge-package-format': {
      for (const dirPath of request.canonicalDirs) {
        try {
          assertCanonicalDirectory(dirPath);
        } catch {
          throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.');
        }
      }
      const metadataDirectory = `${request.directory}-metadata`;
      await createPrivateMetadataDirectory(metadataDirectory);
      try {
        const files: KnowledgePackageFile[] = [];
        for (const item of request.inlineFiles) {
          if (!isKnowledgePackagePath(item.path)) {
            throw new WorkerTaskError('recovery_required', 'Invalid Knowledge package path.');
          }
          const sourcePath = join(metadataDirectory, item.path);
          await writePrivateMetadataText(sourcePath, item.content);
          files.push({
            path: item.path,
            sourcePath,
            contentDigest: `sha256:${sha256Hex(item.content)}`,
            byteLength: Buffer.byteLength(item.content),
          });
        }
        for (const raw of request.rawFiles) {
          files.push(raw);
        }
        const manifest = await writeKnowledgePackageFormat({
          directory: request.directory,
          limits: request.limits,
          files,
          metadata: request.metadata,
        });
        return { manifest };
      } catch (error) {
        if (error instanceof WorkerTaskError) throw error;
        throw new WorkerTaskError(
          'recovery_required',
          error instanceof Error ? error.message : 'Knowledge package capture failed.'
        );
      } finally {
        await removePrivateTree(metadataDirectory).catch(() => undefined);
      }
    }

    case 'verify-knowledge-package-format': {
      try {
        const manifest = await verifyKnowledgePackageFormat({
          directory: request.directory,
          limits: request.limits,
        });
        return { manifest };
      } catch (error) {
        const err = error as NodeJS.ErrnoException | null;
        const missingManifest =
          err?.code === 'ENOENT' &&
          typeof err.path === 'string' &&
          resolve(err.path) === resolve(join(request.directory, 'manifest.json'));
        if (!missingManifest && isWorkerLocalStorageFailure(error)) {
          throw new WorkerTaskError(
            'io_error',
            error instanceof Error ? error.message : 'Knowledge package verification I/O failed.'
          );
        }
        throw new WorkerTaskError(
          'invalid_request',
          error instanceof Error ? error.message : 'Invalid Knowledge package format.'
        );
      }
    }

    case 'estimate-workspace-export': {
      return estimateWorkspaceExportAsync(request);
    }

    case 'publish-workspace-export': {
      return publishWorkspaceExportAsync(request);
    }

    case 'verify-workspace-export': {
      const marker = readDataRootLayoutMarker(request.dataRoot);
      const exportsRoot = resolveDataRootPath(request.dataRoot, 'server', 'exports');
      const exportRoot = join(exportsRoot, 'workspaces', request.workspaceId, request.exportId);
      const verified = verifyWorkspaceExportTreeSync({
        exportRoot,
        expectedWorkspaceId: request.workspaceId,
        expectedExportId: request.exportId,
      });
      return {
        manifest: verified.manifest,
        manifestByteLength: verified.manifestByteLength,
        manifestDigest: verified.manifestDigest,
        fileCount: verified.checkedFiles.length,
        totalBytes: verified.totalBytes,
        checkedFiles: verified.checkedFiles,
        deploymentId: marker.deploymentId,
        ...(marker.predecessorDeploymentId
          ? { predecessorDeploymentId: marker.predecessorDeploymentId }
          : {}),
      } satisfies FileWorkerWorkspaceExportVerifyResult;
    }

    case 'remove-workspace-export': {
      const exportsRoot = resolveDataRootPath(request.dataRoot, 'server', 'exports');
      const workspaceExportsDir = join(exportsRoot, 'workspaces', request.workspaceId);
      const exportRoot = join(workspaceExportsDir, request.exportId);
      if (lstatSync(exportRoot, { throwIfNoEntry: false })) {
        rmSync(exportRoot, { recursive: true, force: true });
        if (lstatSync(workspaceExportsDir, { throwIfNoEntry: false })) {
          syncCanonicalDirectory(workspaceExportsDir);
        }
      }
      return { ok: true };
    }

    case 'estimate-workspace-backup': {
      return estimateWorkspaceBackupSync(request);
    }

    case 'capture-workspace-backup': {
      return captureWorkspaceBackupAsync(request);
    }

    case 'find-workspace-damage': {
      return findWorkspaceDamage(request);
    }

    case 'keep-workspace-as-found': {
      return keepWorkspaceAsFound(request);
    }

    case 'verify-workspace-backup': {
      return await verifyWorkspaceBackup(request);
    }

    case 'stage-workspace-restore-tree': {
      return stageWorkspaceRestoreTreeAsync(request);
    }

    case 'swap-workspace-restore-roots': {
      return swapWorkspaceRestoreRootsSync(request);
    }

    case 'inspect-and-reverse-workspace-restore': {
      return inspectAndReverseWorkspaceRestoreSync(request);
    }

    case 'retire-workspace-restore-slot': {
      retireWorkspaceRestoreSlotSync(request);
      return { ok: true };
    }

    case 'list-workspace-restore-slots': {
      return listWorkspaceRestoreSlotsSync(request);
    }

    case 'verify-placed-workspace-restore': {
      return await verifyPlacedWorkspaceRestore(request);
    }

    case 'read-workspace-config-files': {
      return readWorkspaceConfigFilesSync(request);
    }

    case 'prepare-backup-download-stream': {
      return await prepareBackupDownloadStream(request);
    }

    case 'read-backup-download-chunk': {
      return readBackupDownloadChunkSync(request);
    }

    case 'close-backup-download-stream': {
      closeBackupDownloadStreamSync(request.streamId);
      return { ok: true };
    }

    case 'record-aep-snapshot': {
      try {
        const record = await recordAgentEnvironmentPackageSnapshotInWorker(
          { workspaceId: request.workspaceId, databasePath: request.databasePath },
          { environmentPackage: request.environmentPackage, createdAt: request.createdAt }
        );
        return serializeAepSnapshotRecord(record);
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotPreparationError) {
          throw new WorkerTaskError('invalid_request', 'aep_snapshot_preparation_error');
        }
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error');
        }
        throw error;
      }
    }

    case 'find-aep-snapshot': {
      try {
        const record = await findAgentEnvironmentPackageSnapshotInWorker(
          { workspaceId: request.workspaceId, databasePath: request.databasePath },
          { launchId: request.launchId, snapshotId: request.snapshotId }
        );
        return record ? serializeAepSnapshotRecord(record) : null;
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error');
        }
        throw error;
      }
    }

    case 'list-aep-snapshots': {
      try {
        const records = await listExportableAgentEnvironmentPackageSnapshotsInWorker({
          workspaceId: request.workspaceId,
          databasePath: request.databasePath,
        });
        return records.map(serializeAepSnapshotRecord);
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error');
        }
        throw error;
      }
    }

    case 'read-aep-snapshot-by-id': {
      try {
        const record = await readAgentEnvironmentPackageSnapshotByIdInWorker(
          { workspaceId: request.workspaceId, databasePath: request.databasePath },
          request.snapshotId
        );
        return record ? serializeAepSnapshotRecord(record) : null;
      } catch (error) {
        if (error instanceof AgentEnvironmentSnapshotReadError) {
          throw new WorkerTaskError('not_found', 'aep_snapshot_read_error');
        }
        throw error;
      }
    }

    case 'sync-workspace-config-name': {
      return syncWorkspaceConfigNameSync(request);
    }

    case 'remove-unused-deletion-copies': {
      return removeUnusedDeletionCopies(request);
    }

    case 'seal-workspace-deletion-closure': {
      return sealWorkspaceDeletionClosure(request);
    }

    case 'remove-deleted-workspace': {
      return removeDeletedWorkspace(request);
    }

    case 'observe-gateway-supply': {
      return observeGatewaySupplyInWorker(request);
    }
  }
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (message: FileWorkerRequest) => {
    void handleRequest(message)
      .then((value) => {
        const reply: FileWorkerReply = { id: message.id, ok: true, value };
        port.postMessage(reply);
      })
      .catch((error: unknown) => {
        const reply: FileWorkerReply =
          error instanceof WorkerTaskError
            ? { id: message.id, ok: false, code: error.code, message: error.message }
            : {
                id: message.id,
                ok: false,
                code: 'io_error',
                message: error instanceof Error ? error.message : 'File worker operation failed.',
              };
        port.postMessage(reply);
      });
  });
}
