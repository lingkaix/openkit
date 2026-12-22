import { execFile } from 'node:child_process';
import { createHash, type Hash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  chmodSync,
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
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { parentPort } from 'node:worker_threads';
import {
  type AgentEnvironmentPackage,
  digestOpenKitTree,
  parseResourceCatalogDocument,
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
  canonicalJsonText,
  compareCodeUnits,
  KnowledgeBaseIdSchema,
  LaunchIdSchema,
  readRetainedV1,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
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
import { z } from 'zod';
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
import {
  decodeControlKnowledgeHead,
  decodeControlKnowledgeProposal,
  validateProposalReviews,
} from '../knowledge/knowledge-records.js';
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
  existingWorkspaceDeletionClosureRoot,
  WorkspaceDeletionClosureSchema,
} from '../workspace-deletion-evidence.js';
import {
  AgentEnvironmentSnapshotPreparationError,
  AgentEnvironmentSnapshotReadError,
} from './agent-environment-snapshot-errors.js';
import { readArtifactVersionRecord } from './artifacts/artifact-version-records.js';
import { artifactFilePayloadPath } from './artifacts/file-records.js';
import {
  CONTENT_BODY_LIMITS,
  ContentBodySchema,
  type ContentOwner,
  contentMount,
  readInlineContentBody,
  readVerifiedFile,
} from './content-body.js';
import {
  assertEvidenceBundleDirectoryId,
  type EvidenceBundleRow,
  evidenceBundleFromRow,
} from './evidence-bundle-records.js';
import type {
  FileWorkerBackupDownloadChunkResult,
  FileWorkerBackupDownloadPlan,
  FileWorkerErrorCode,
  FileWorkerInstallPackageFilesResult,
  FileWorkerKnowledgeSearchMatch,
  FileWorkerReapDeletedWorkspaceRootResult,
  FileWorkerReply,
  FileWorkerRequest,
  FileWorkerReverseWorkspaceRestoreResult,
  FileWorkerStageWorkspaceRestoreResult,
  FileWorkerSwapWorkspaceRestoreResult,
  FileWorkerSyncWorkspaceConfigNameResult,
  FileWorkerVerifyPlacedRestoreResult,
  FileWorkerWorkspaceBackupEstimateResult,
  FileWorkerWorkspaceBackupVerifyResult,
  FileWorkerWorkspaceDeletionPreparationsResult,
  FileWorkerWorkspaceExportEstimateResult,
  FileWorkerWorkspaceExportPublishResult,
  FileWorkerWorkspaceExportVerifyResult,
  FileWorkerWorkspaceRestoreSlotEntry,
  RawWorkspaceConfigFiles,
  WorkspaceExportLightAppSnapshot,
} from './file-worker-protocol.js';
import {
  readDataRootLayoutMarker,
  resolveDataRootPath,
  WORKSPACE_RESTORE_NAMESPACE_DIR,
  workspaceGenerationPath,
  workspaceLiveDir,
  workspaceRestoreCandidateDir,
  workspaceRestorePredecessorDir,
  workspaceRestoreSlotDir,
} from './fs-layout.js';
import { readImmutableContentBytes } from './immutable-content-read.js';
import {
  isKnowledgePackagePath,
  type KnowledgePackageFile,
  verifyKnowledgePackageFormat,
  writeKnowledgePackageFormat,
} from './knowledge-package/format.js';
import {
  isProvenSqliteSidecarPath,
  LIGHT_APP_DB_BASENAME,
  PORTABLE_WORKSPACE_DB_RELATIVE_PATH,
  snapshotSqliteToPortableCopy,
  verifyPortableSqliteIntegrity,
  withReadOnlySqliteInWorker,
} from './migrate.js';
import {
  RECURRING_PORTABLE_FEATURE,
  RECURRING_PORTABLE_PATHS,
} from './recurring-portable-history.js';
import { THREAD_REQUIRED_FEATURES } from './retained-work-events-v1.js';
import { WORK_OBSERVATION_TRUNCATION_FEATURE } from './work-observation-collection.js';
import {
  assertWorkspaceArchiveFilePath,
  SUPPORTED_WORKSPACE_EXPORT_FEATURES,
  UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS,
  WORKSPACE_EXPORT_MANIFEST_FILE,
} from './workspace-archive.js';
import {
  isLiveLightAppBackupDbPath,
  ServerWorkspaceBackupManifestSchema,
  type ServerWorkspaceBackupOmission,
  type ServerWorkspaceBackupPurpose,
  type ServerWorkspaceBackupRequestBinding,
  ServerWorkspaceBackupSealSchema,
  verifyServerWorkspaceBackupBundleSync,
  verifyServerWorkspaceBackupSealSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
} from './workspace-backup-bundle.js';
import { assertSafeWorkspacePathSegment } from './workspace-path-segment.js';

class WorkerTaskError extends Error {
  constructor(
    public readonly code: FileWorkerErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'WorkerTaskError';
  }
}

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

function syncInstalledFile(filePath: string): void {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('Installed Knowledge package original is not a regular file.');
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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

function listRegularExportFilesSync(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dirPath: string): void => {
    assertCanonicalDirectory(dirPath);
    const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', 'Export tree contains a symbolic link.');
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        if (stat.nlink !== 1) {
          throw new WorkerTaskError(
            'recovery_required',
            'Export tree contains a hard-linked file.'
          );
        }
        const rel = relative(rootDir, fullPath).split(sep).join('/');
        files.push(rel);
      } else {
        throw new WorkerTaskError('recovery_required', 'Export tree contains a special file.');
      }
    }
  };
  walk(rootDir);
  files.sort(compareCodeUnits);
  return files;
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
  if (inventoryPaths.has('records/turn-observations.jsonl')) {
    const obsText = readCanonicalTextFile(
      join(input.exportRoot, 'records', 'turn-observations.jsonl')
    );
    let sawTruncation = false;
    for (const line of obsText.split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as {
        readonly id?: unknown;
        readonly type?: unknown;
        readonly payload?: { readonly reason?: unknown; readonly truncation?: unknown };
      };
      if (isObservationTruncationRecord(row)) {
        sawTruncation = true;
        break;
      }
    }
    if (sawTruncation && !hasTruncationFeature) {
      throw new WorkerTaskError(
        'recovery_required',
        'Truncated work observations require openkit.work-observations.truncation.v1 feature declaration.'
      );
    }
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

const ExportContextPackageFileEntrySchema = z.object({
  path: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

const ExportContextPackageTraceSchema = z.object({
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  fileInventory: z.array(ExportContextPackageFileEntrySchema),
});

const CONTEXT_PACKAGE_MANIFEST_FIELDS = [
  'fileInventory',
  'includedItemIds',
  'knowledgeSelections',
  'materialSelections',
  'policyVersion',
  'sourceFiles',
  'reporting',
  'workerRequestDigest',
  'workerRequestItemId',
] as const;

function parseExportContextPackageTrace(value: unknown, manifestBytes?: Uint8Array) {
  let combined: unknown = value;
  if (manifestBytes !== undefined) {
    const metadata = value as Record<string, unknown> | null;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw new WorkerTaskError('recovery_required', 'Context Package trace metadata is invalid.');
    }
    const manifestText = Buffer.from(manifestBytes).toString('utf8');
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;
    if (manifestText !== canonicalJsonText(manifest)) {
      throw new WorkerTaskError('recovery_required', 'Context Package manifest is not canonical.');
    }
    const manifestInventory = z
      .array(ExportContextPackageFileEntrySchema)
      .parse(manifest.fileInventory);
    combined = {
      ...metadata,
      ...Object.fromEntries(
        CONTEXT_PACKAGE_MANIFEST_FIELDS.filter((field) => Object.hasOwn(manifest, field)).map(
          (field) => [field, manifest[field]]
        )
      ),
      fileInventory: [
        ...manifestInventory,
        {
          path: 'package.json',
          byteLength: manifestBytes.byteLength,
          contentDigest: `sha256:${sha256Hex(manifestBytes)}`,
        },
      ].sort((left, right) => compareCodeUnits(left.path, right.path)),
    };
  }
  const combinedObj = combined as Record<string, unknown> | null;
  if (
    combinedObj &&
    typeof combinedObj === 'object' &&
    !Array.isArray(combinedObj) &&
    typeof combinedObj.contextPackageDigest === 'string'
  ) {
    const { contextPackageDigest, ...traceWithoutDigest } = combinedObj;
    const expected = `ctxpkg_sha256_${sha256Hex(Buffer.from(canonicalJsonText(traceWithoutDigest), 'utf8'))}`;
    if (contextPackageDigest !== expected) {
      throw new WorkerTaskError(
        'recovery_required',
        'Worker Context Package trace digest mismatch.'
      );
    }
  }
  const parsed = ExportContextPackageTraceSchema.parse(combined);
  for (const entry of parsed.fileInventory) {
    assertWorkspaceArchiveFilePath(entry.path);
  }
  return parsed;
}

function isObservationTruncationRecord(row: {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly payload?: { readonly reason?: unknown; readonly truncation?: unknown } | undefined;
}): boolean {
  return (
    row.id === 'capture:full' ||
    (row.type === 'capture.unavailable' && row.payload?.reason === 'truncated') ||
    (row.type === 'turn.reap' && row.payload?.truncation !== undefined)
  );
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
  const snapshotsById = new Map<
    string,
    { readonly turnId: string; readonly threadId: string; readonly launchId: string }
  >();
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
      if (snapshotsById.has(record.snapshotId)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Duplicate exported Agent Environment Package snapshot: ${record.snapshotId}`
        );
      }
      snapshotsById.set(record.snapshotId, {
        turnId: record.turnId,
        threadId: record.threadId,
        launchId: record.launchId,
      });
      if (
        parsedSnapshot.workspace.inputs.some((entry) => entry.materialization?.slotId === 'context')
      ) {
        const expectedTrace = posix.join(
          'threads',
          record.threadId,
          'turns',
          record.turnId,
          'context-package.json'
        );
        if (!inventoryPaths.has(expectedTrace)) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace export is missing Context Package trace: ${expectedTrace}`
          );
        }
      }
    }
  }
  for (const relPath of inventoryPaths) {
    if (!relPath.startsWith('threads/') || !relPath.endsWith('/context-package.json')) continue;
    const rawTrace = JSON.parse(readCanonicalTextFile(join(exportRoot, ...relPath.split('/'))));
    const manifestRel = `${relPath.slice(0, -'.json'.length)}/package.json`;
    const manifestBytes = inventoryPaths.has(manifestRel)
      ? Buffer.from(readCanonicalTextFile(join(exportRoot, ...manifestRel.split('/'))), 'utf8')
      : undefined;
    const trace = parseExportContextPackageTrace(rawTrace, manifestBytes);
    const expectedPath = posix.join(
      'threads',
      trace.threadId,
      'turns',
      trace.turnId,
      'context-package.json'
    );
    const snap = snapshotsById.get(trace.packageSnapshotId);
    if (
      relPath !== expectedPath ||
      trace.workspaceId !== workspaceId ||
      !snap ||
      snap.turnId !== trace.turnId ||
      snap.threadId !== trace.threadId ||
      snap.launchId !== trace.launchId
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Workspace export Context Package trace lineage mismatch: ${relPath}`
      );
    }
    const pkgBase = posix.join('threads', trace.threadId, 'turns', trace.turnId, 'context-package');
    for (const file of trace.fileInventory) {
      const fileRel = posix.join(pkgBase, file.path);
      if (!inventoryPaths.has(fileRel)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace export is missing Context Package file: ${fileRel}`
        );
      }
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

  // 4. Turn observations (hydrating file-backed bodies off-Main) + truncation detection (B1).
  const hydratedObservations: Array<Record<string, unknown>> = [];
  let hasObservationTruncation = snapshot.truncatedTurnIds.length > 0;
  for (const obs of snapshot.observations) {
    if (isObservationTruncationRecord(obs)) {
      hasObservationTruncation = true;
    }
    const { body, ...rest } = obs;
    if (!body) {
      hydratedObservations.push(rest);
    } else if ('representation' in body.reference) {
      hydratedObservations.push({ ...rest, bodyText: body.reference.body });
    } else {
      const bytes = readImmutableContentBytes(mount, owner, body, CONTENT_BODY_LIMITS.fileBytes);
      hydratedObservations.push({ ...rest, bodyText: utf8.decode(bytes) });
    }
  }
  addJsonl('records/turn-observations.jsonl', hydratedObservations);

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

  // 9. Portable redacted Worker AEP snapshots + admission & Context Package verification (A3).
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

  // Verify and include any Worker Context Package traces & verified payload files.
  const contextTurnsRequired = new Set<string>();
  for (const snap of aepSnapshots) {
    if (
      snap.snapshot.workspace.inputs.some((entry) => entry.materialization?.slotId === 'context')
    ) {
      contextTurnsRequired.add(snap.turnId);
    }
  }
  for (const turn of snapshot.turns) {
    const tracePath = join(
      workspaceRoot,
      'threads',
      turn.threadId,
      'turns',
      turn.id,
      'context-package.json'
    );
    const traceStat = lstatSync(tracePath, { throwIfNoEntry: false });
    if (!traceStat) {
      if (contextTurnsRequired.has(turn.id)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Worker Context Package trace is missing for Turn ${turn.id}.`
        );
      }
      continue;
    }
    if (!traceStat.isFile() || traceStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        `Worker Context Package trace is not a regular file for Turn ${turn.id}.`
      );
    }
    const rawTraceText = readCanonicalTextFile(tracePath);
    const pkgDir = join(
      workspaceRoot,
      'threads',
      turn.threadId,
      'turns',
      turn.id,
      'context-package'
    );
    const pkgManifestPath = join(pkgDir, 'package.json');
    const pkgManifestStat = lstatSync(pkgManifestPath, { throwIfNoEntry: false });
    const manifestBytes = pkgManifestStat
      ? Buffer.from(readCanonicalTextFile(pkgManifestPath), 'utf8')
      : undefined;
    const trace = parseExportContextPackageTrace(JSON.parse(rawTraceText), manifestBytes);
    const snap = aepById.get(trace.packageSnapshotId);
    const admission = admissionByTurnLaunch.get(`${trace.turnId}:${trace.launchId}`);
    if (
      trace.workspaceId !== workspaceId ||
      trace.threadId !== turn.threadId ||
      trace.turnId !== turn.id ||
      !snap ||
      snap.turnId !== trace.turnId ||
      snap.threadId !== trace.threadId ||
      snap.launchId !== trace.launchId ||
      (admission && admission.packageSnapshotId !== trace.packageSnapshotId)
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Worker Context Package trace lineage mismatch for Turn ${turn.id}.`
      );
    }
    addText(
      posix.join('threads', turn.threadId, 'turns', turn.id, 'context-package.json'),
      rawTraceText
    );
    const canonicalPkgRoot = resolve(pkgDir);
    for (const file of trace.fileInventory) {
      const sourcePath = resolve(canonicalPkgRoot, ...file.path.split('/'));
      const rel = relative(canonicalPkgRoot, sourcePath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Worker Context Package file escapes package root: ${file.path}`
        );
      }
      const fileStat = lstatSync(sourcePath, { throwIfNoEntry: false });
      if (!fileStat || !fileStat.isFile() || fileStat.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Worker Context Package file is missing: ${file.path}`
        );
      }
      addCopy({
        sourcePath,
        destRel: posix.join(
          'threads',
          turn.threadId,
          'turns',
          turn.id,
          'context-package',
          file.path
        ),
        expectedByteLength: file.byteLength,
        expectedDigest: file.contentDigest,
      });
    }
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
    hasObservations: hydratedObservations.length > 0,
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

const DISPOSABLE_WORKSPACE_PROJECTION_DIRS = new Set(['indexes', 'logs', 'projections']);

interface WalkedWorkspaceBackupSource {
  readonly workspaceRoot: string;
  readonly selectedWorkspaceDbPath: string;
  readonly selectedWorkspaceDbBytes: number;
  readonly liveLightAppDbs: readonly {
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
  }[];
  readonly regularFiles: readonly {
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }[];
  readonly directories: readonly { readonly path: string; readonly mode: number }[];
  readonly omissions: readonly ServerWorkspaceBackupOmission[];
  readonly totalBytes: number;
  readonly maxFileBytes: number;
}

function walkWorkspaceSourceForBackupSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly sourceGeneration: number;
}): WalkedWorkspaceBackupSource {
  const workspaceRoot = resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId);
  const rootStat = lstatSync(workspaceRoot, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace root directory is missing or unsafe.'
    );
  }
  assertCanonicalDirectory(workspaceRoot);
  const rootDev = rootStat.dev;

  const selectedWsDbAbs = workspaceGenerationPath(
    workspaceRoot,
    input.workspaceId,
    input.sourceGeneration
  );
  const selectedWsDbRel = relative(workspaceRoot, selectedWsDbAbs).split(sep).join('/');
  const selectedWsDbStat = lstatSync(selectedWsDbAbs, { throwIfNoEntry: false });
  if (!selectedWsDbStat || !selectedWsDbStat.isFile() || selectedWsDbStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Selected Workspace database generation is missing.'
    );
  }
  const selectedWsDbSet = new Set<string>([selectedWsDbRel]);

  // First pass: discover live Light App databases and validate the entire Workspace tree strictly.
  const knownLightAppDbs = new Set<string>();
  const rawRegulars: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }> = [];
  const directories: Array<{ readonly path: string; readonly mode: number }> = [];
  const omissions: ServerWorkspaceBackupOmission[] = [
    { what: 'vault-secret-material', reason: 'vault-scrubbed-on-copy' },
  ];

  const visit = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const meta = lstatSync(childAbs);
      if (meta.dev !== rootDev) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree crosses a filesystem mount at ${childRel}.`
        );
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree contains a symbolic link: ${childRel}.`
        );
      }
      // Top-level checks: explicit disposable projections vs forbidden restore/staging debris.
      if (relPrefix === '') {
        if (
          entry.name === '.restore' ||
          entry.name.startsWith('.restore-stage-gen') ||
          entry.name.startsWith('.restore-predecessor-gen')
        ) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace contains unresolved restore staging directory: ${entry.name}.`
          );
        }
        if (meta.isDirectory() && DISPOSABLE_WORKSPACE_PROJECTION_DIRS.has(entry.name)) {
          omissions.push({
            what: `projection:${entry.name}`,
            reason: 'reconstructible-projection',
          });
          continue;
        }
      }
      // Strict `db/` ownership: only the selected generation file and its exact SQLite sidecars.
      if (relPrefix === 'db' || childRel.startsWith('db/')) {
        if (meta.isDirectory()) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace db directory contains unexpected subdirectory: ${childRel}.`
          );
        }
        if (!meta.isFile()) {
          throw new WorkerTaskError(
            'recovery_required',
            `Workspace db directory contains unsupported entry: ${childRel}.`
          );
        }
        if (childRel === selectedWsDbRel) {
          continue;
        }
        if (
          isProvenSqliteSidecarPath(childRel, selectedWsDbSet) &&
          !childRel.includes('.creating')
        ) {
          continue;
        }
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace db directory contains unselected generation or staging debris: ${childRel}.`
        );
      }

      if (meta.isDirectory()) {
        assertWorkspaceArchiveFilePath(childRel);
        directories.push({ path: childRel, mode: meta.mode & 0o777 });
        visit(childAbs, childRel);
      } else if (meta.isFile()) {
        assertWorkspaceArchiveFilePath(childRel);
        if (isLiveLightAppBackupDbPath(childRel)) {
          knownLightAppDbs.add(childRel);
        }
        rawRegulars.push({
          relPath: childRel,
          sourcePath: childAbs,
          bytes: meta.size,
          mode: meta.mode & 0o777,
        });
      } else {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace tree contains unsupported special file: ${childRel}.`
        );
      }
    }
  };
  visit(workspaceRoot, '');

  const liveLightAppDbs: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
  }> = [];
  const regularFiles: Array<{
    readonly relPath: string;
    readonly sourcePath: string;
    readonly bytes: number;
    readonly mode: number;
  }> = [];
  let totalBytes = selectedWsDbStat.size;
  let maxFileBytes = selectedWsDbStat.size;

  for (const item of rawRegulars) {
    if (knownLightAppDbs.has(item.relPath)) {
      liveLightAppDbs.push({
        relPath: item.relPath,
        sourcePath: item.sourcePath,
        bytes: item.bytes,
      });
      totalBytes += item.bytes;
      if (item.bytes > maxFileBytes) maxFileBytes = item.bytes;
      continue;
    }
    if (isProvenSqliteSidecarPath(item.relPath, knownLightAppDbs)) {
      if (item.relPath.includes('.creating')) {
        throw new WorkerTaskError(
          'recovery_required',
          `Light App contains unresolved staging debris: ${item.relPath}.`
        );
      }
      // Sidecar of an admitted Light App DB is accounted for through SQLite's consistent snapshot.
      continue;
    }
    regularFiles.push(item);
    totalBytes += item.bytes;
    if (item.bytes > maxFileBytes) maxFileBytes = item.bytes;
  }

  return {
    workspaceRoot,
    selectedWorkspaceDbPath: selectedWsDbAbs,
    selectedWorkspaceDbBytes: selectedWsDbStat.size,
    liveLightAppDbs,
    regularFiles,
    directories: directories.sort((a, b) => compareCodeUnits(a.path, b.path)),
    omissions,
    totalBytes,
    maxFileBytes,
  };
}

function estimateWorkspaceBackupSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly sourceGeneration: number;
}): FileWorkerWorkspaceBackupEstimateResult {
  const walked = walkWorkspaceSourceForBackupSync(input);
  // Account for WAL pages folded into SQLite snapshots + manifest/seal metadata overhead.
  const totalFiles = 1 + walked.liveLightAppDbs.length + walked.regularFiles.length;
  const manifestOverhead = (totalFiles + walked.directories.length) * 512 + 65_536;
  const walSlack = Math.max(
    4 * 1024 * 1024,
    walked.selectedWorkspaceDbBytes +
      walked.liveLightAppDbs.reduce((sum, entry) => sum + entry.bytes, 0)
  );
  return {
    totalPublicationBytes: walked.totalBytes + walSlack + manifestOverhead,
    maxFileBytes: Math.max(walked.maxFileBytes, manifestOverhead),
  };
}

function ensureDirectoriesTrackingCreated(
  baseExisting: string,
  segments: readonly string[]
): readonly string[] {
  const created: string[] = [];
  let cursor = baseExisting;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      mkdirSync(cursor, { mode: 0o700 });
      created.push(cursor);
    } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        `Path is not a canonical directory: ${cursor}`
      );
    }
  }
  return created;
}

const LIGHT_APP_DB_EXT = LIGHT_APP_DB_BASENAME.slice(LIGHT_APP_DB_BASENAME.lastIndexOf('.'));
const UUID_STEM_RE = /^[a-f0-9-]{36}$/;
const AEP_SNAPSHOT_REL_RE = /^runtime\/launches\/([^/]+)\/aep-snapshots\/([^/]+)\.json$/;
const CONTEXT_PACKAGE_TRACE_REL_RE = /^threads\/([^/]+)\/turns\/([^/]+)\/context-package\.json$/;
const TRANSCRIPT_PACKAGE_SUMMARY_RE = /Package ([^.\s]+)\.$/;

const RetainedAepSnapshotRecordSchema = z
  .object({
    snapshotId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    turnId: TurnIdSchema,
    threadId: ThreadIdSchema,
    launchId: LaunchIdSchema,
    agentId: z.string().min(1),
    packageId: z.string().min(1),
    runtimeKind: z.string().min(1),
    backendKind: z.string().min(1),
    contentDigest: z.string().min(1),
    snapshot: z.record(z.string(), z.any()),
    createdAt: TimestampSchema,
  })
  .strip();

const RetainedRawWorkspaceCaptureSchema = z
  .object({
    identity: z
      .object({
        workspaceId: WorkspaceIdSchema,
        collectionId: z.string().min(1),
      })
      .passthrough(),
    result: z
      .object({
        outcome: z.literal('candidate'),
        sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
        byteLength: z.number().int().positive(),
      })
      .passthrough(),
  })
  .passthrough();

const RuntimeEvidenceManifestEntryListSchema = z.array(
  z
    .object({
      path: z.string().min(1),
      size: z.number().int().nonnegative(),
      digest: z.string().min(1),
    })
    .strict()
);

function normalizeSha256Digest(raw: string): string {
  if (/^sha256:[a-f0-9]{64}$/.test(raw)) return raw;
  if (/^[a-f0-9]{64}$/.test(raw)) return `sha256:${raw}`;
  throw new Error(`Invalid retained SHA-256 digest format: ${raw}`);
}

/**
 * Shared local reference closure verifier for both server Workspace backup bundles and placed
 * restored Workspace roots (review2-n1-93062c5e2 A1, review2-n1-b3b95754f A3, review2-n1-8e7dd44fa A1,
 * review2-n1-a39ecfd4d A1):
 * verifies every installed Light App DB + snapshot pair, every retained Catalog Skill/Plugin
 * snapshot tree digest, every committed Artifact version (current AND historical) payload and
 * version record via the Artifact owner plus all `artifact-reference` Items and `artifact_reviews`,
 * every Knowledge Notebook head, schema, Git tree, raw source file, Proposal document, and Review,
 * every inline or file-backed `ContentBody` in `control_product_entries` and
 * `control_work_observations`, every retained `evidence_bundles` local file member
 * (`worker-transcript`, `workspace-capture-raw`, `work-observation-body`, and any other
 * `restricted-raw` bundle with local refs, preserving explicit absent/failed/withheld/expired
 * states) plus `runtime_evidence` and `workspace_reconciliation_records` bundle links, every
 * retained AEP snapshot under `runtime/launches/<launchId>/aep-snapshots/<snapshotId>.json`, and
 * every Worker Context Package under `threads/<threadId>/turns/<turnId>/context-package{.json,/*}`
 * against exact owner digests.
 */
function verifyWorkspaceTreeLocalReferenceClosureSync(input: {
  readonly treeDir: string;
  readonly workspaceDbPath: string;
  readonly workspaceId: string;
  readonly filePathSet: ReadonlySet<string>;
}): void {
  const {
    treeDir: bundleDir,
    workspaceDbPath: wsDbPath,
    workspaceId,
    filePathSet: inventoryPathSet,
  } = input;
  const owner: ContentOwner = { kind: 'workspace', workspaceId };
  const requiredLightAppIds = new Set<string>();
  const threadIds = new Set<string>();
  const turnToThread = new Map<string, string>();
  const verifiedAepById = new Map<
    string,
    {
      readonly launchId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly policyDigest: string;
      readonly hasContextSlot: boolean;
    }
  >();

  // 1. Every entry under bundleDir/light-apps/ represents an installed Light App directory whose
  //    live database (and any recovery snapshot pair) must be present in the tree.
  const lightAppsDir = join(bundleDir, 'light-apps');
  const lightAppsStat = lstatSync(lightAppsDir, { throwIfNoEntry: false });
  if (lightAppsStat) {
    if (!lightAppsStat.isDirectory() || lightAppsStat.isSymbolicLink()) {
      throw new Error('Workspace backup light-apps entry is not a directory.');
    }
    for (const entry of readdirSync(lightAppsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        throw new Error(`Workspace backup light-apps contains invalid entry: ${entry.name}`);
      }
      requiredLightAppIds.add(entry.name);
    }
  }

  // 2. If catalog/catalog.json is present, verify every retained Skill/Plugin snapshot tree.
  if (inventoryPathSet.has('catalog/catalog.json')) {
    const catalogPath = join(bundleDir, 'catalog', 'catalog.json');
    const catalog = parseResourceCatalogDocument(JSON.parse(readCanonicalTextFile(catalogPath)));
    for (const version of catalog.skills.versions) {
      if (version.contentState !== 'retained') continue;
      const digestHex = version.digest.startsWith('sha256:')
        ? version.digest.slice('sha256:'.length)
        : version.digest;
      const snapshotRelPrefix = `catalog/skill-snapshots/${version.entryId}/${digestHex}`;
      const snapshotDir = join(bundleDir, 'catalog', 'skill-snapshots', version.entryId, digestHex);
      const snapshotStat = lstatSync(snapshotDir, { throwIfNoEntry: false });
      if (!snapshotStat || !snapshotStat.isDirectory() || snapshotStat.isSymbolicLink()) {
        throw new Error(
          `Workspace backup omits retained Skill snapshot: ${version.entryId}/${version.digest}`
        );
      }
      assertCanonicalDirectory(snapshotDir);
      const tree = digestOpenKitTree(snapshotDir);
      if (tree.digest !== version.digest) {
        throw new Error(
          `Workspace backup Skill snapshot digest mismatch: ${version.entryId}/${version.digest}`
        );
      }
      for (const item of version.inventory) {
        if (item.kind === 'file') {
          const itemRel = `${snapshotRelPrefix}/${item.path}`;
          if (!inventoryPathSet.has(itemRel)) {
            throw new Error(`Workspace backup inventory omits Skill file: ${itemRel}`);
          }
        }
      }
    }
    for (const version of catalog.plugins.versions) {
      if (!version.digest) continue;
      const digestHex = version.digest.startsWith('sha256:')
        ? version.digest.slice('sha256:'.length)
        : version.digest;
      const snapshotDir = join(
        bundleDir,
        'catalog',
        'plugin-snapshots',
        version.entryId,
        digestHex
      );
      const snapshotStat = lstatSync(snapshotDir, { throwIfNoEntry: false });
      if (!snapshotStat || !snapshotStat.isDirectory() || snapshotStat.isSymbolicLink()) {
        throw new Error(
          `Workspace backup omits retained Plugin snapshot: ${version.entryId}/${version.digest}`
        );
      }
      assertCanonicalDirectory(snapshotDir);
      const tree = digestOpenKitTree(snapshotDir, { maxBytes: 64 * 1024 * 1024, maxEntries: 4096 });
      if (tree.digest !== version.digest) {
        throw new Error(
          `Workspace backup Plugin snapshot digest mismatch: ${version.entryId}/${version.digest}`
        );
      }
    }
  }

  // 2b. Verify every retained AEP snapshot file under runtime/launches/<launchId>/aep-snapshots/.
  for (const relPath of inventoryPathSet) {
    const match = AEP_SNAPSHOT_REL_RE.exec(relPath);
    if (!match) continue;
    const [, pathLaunchId, pathSnapshotId] = match;
    assertSafeWorkspacePathSegment(pathLaunchId!, 'launch ID');
    assertSafeWorkspacePathSegment(pathSnapshotId!, 'snapshot id');
    const rawText = readCanonicalTextFile(join(bundleDir, ...relPath.split('/')));
    const parsed = readRetainedV1(JSON.parse(rawText), (value) =>
      RetainedAepSnapshotRecordSchema.parse(value)
    );
    if (parsed.contentDigest !== sha256Hex(JSON.stringify(parsed.snapshot))) {
      throw new Error(
        `Workspace backup AEP snapshot digest mismatch: ${pathLaunchId}/${pathSnapshotId}`
      );
    }
    const snapshot = RetainedAgentEnvironmentPackageSchema.parse(parsed.snapshot);
    if (
      !isDeepStrictEqual(
        parsed.snapshot,
        redactAgentEnvironmentPackageSnapshot(parsed.snapshot as AgentEnvironmentPackage)
      )
    ) {
      throw new Error(
        `Workspace backup AEP snapshot is not redacted: ${pathLaunchId}/${pathSnapshotId}`
      );
    }
    if (
      parsed.workspaceId !== workspaceId ||
      parsed.launchId !== pathLaunchId ||
      parsed.snapshotId !== pathSnapshotId ||
      snapshot.snapshotId !== parsed.snapshotId ||
      snapshot.scope.workspaceId !== parsed.workspaceId ||
      snapshot.scope.turnId !== parsed.turnId ||
      snapshot.scope.threadId !== parsed.threadId ||
      snapshot.scope.launchId !== parsed.launchId ||
      snapshot.agent.agentId !== parsed.agentId ||
      snapshot.packageId !== parsed.packageId ||
      snapshot.agent.runtimeKind !== parsed.runtimeKind ||
      snapshot.backend.preferred !== parsed.backendKind
    ) {
      throw new Error(
        `Workspace backup AEP snapshot lineage mismatch: ${pathLaunchId}/${pathSnapshotId}`
      );
    }
    if (verifiedAepById.has(parsed.snapshotId)) {
      throw new Error(`Workspace backup contains duplicate AEP snapshot: ${parsed.snapshotId}`);
    }
    verifiedAepById.set(parsed.snapshotId, {
      launchId: parsed.launchId,
      threadId: parsed.threadId,
      turnId: parsed.turnId,
      policyDigest: `sha256:${sha256Hex(JSON.stringify(snapshot.policy))}`,
      hasContextSlot: snapshot.workspace.inputs.some(
        (entry) => entry.materialization?.slotId === 'context'
      ),
    });
  }

  // 3. Inspect the selected Workspace DB read-only for every local owner reference closure and
  //    exact content-digest integrity.
  withReadOnlySqliteInWorker(wsDbPath, (sqlite) => {
    const wsRow = sqlite
      .prepare('SELECT id FROM control_workspaces WHERE id = ?')
      .get(workspaceId) as { readonly id: string } | undefined;
    if (!wsRow) {
      throw new Error('Workspace backup database does not belong to the declared Workspace.');
    }

    const threadRows = sqlite
      .prepare('SELECT id, workspace_id FROM control_threads')
      .all() as Array<{ readonly id: string; readonly workspace_id: string }>;
    for (const row of threadRows) {
      if (row.workspace_id !== workspaceId) {
        throw new Error(`Workspace backup Thread belongs to another Workspace: ${row.id}`);
      }
      threadIds.add(row.id);
    }
    const turnRows = sqlite.prepare('SELECT id, thread_id FROM control_turns').all() as Array<{
      readonly id: string;
      readonly thread_id: string;
    }>;
    for (const row of turnRows) {
      turnToThread.set(row.id, row.thread_id);
    }

    // 3a. Presentations referencing Light Apps.
    const presentations = sqlite
      .prepare('SELECT source_json FROM generative_presentations WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ readonly source_json: string }>;
    for (const row of presentations) {
      const parsed = JSON.parse(row.source_json) as { readonly appId?: unknown };
      if (typeof parsed.appId === 'string' && parsed.appId.length > 0) {
        requiredLightAppIds.add(parsed.appId);
      }
    }

    // 3b. Every committed Artifact version (current AND historical) -> verify record AND exact
    //     payload digest via the Artifact owner, plus verify artifact_reviews lineage.
    const artifactHeads = sqlite
      .prepare(
        'SELECT artifact_id, accepted_version_id, content_digest FROM artifact_version_heads'
      )
      .all() as Array<{
      readonly artifact_id: string;
      readonly accepted_version_id: number;
      readonly content_digest: string;
    }>;
    const verifiedArtifactVersions = new Set<string>();
    for (const head of artifactHeads) {
      const payloadRel = `artifacts/${head.artifact_id}/versions/${head.accepted_version_id}/payload`;
      const recordRel = `artifacts/${head.artifact_id}/versions/${head.accepted_version_id}/version-record.json`;
      if (!inventoryPathSet.has(payloadRel) || !inventoryPathSet.has(recordRel)) {
        throw new Error(
          `Workspace backup omits committed Artifact version files: ${head.artifact_id} v${head.accepted_version_id}`
        );
      }
      const record = readArtifactVersionRecord(
        bundleDir,
        head.artifact_id,
        head.accepted_version_id
      );
      if (
        record.artifact.workspaceId !== workspaceId ||
        record.artifact.contentDigest !== head.content_digest
      ) {
        throw new Error(
          `Workspace backup Artifact record disagrees with accepted owner head: ${head.artifact_id} v${head.accepted_version_id}`
        );
      }
      const payloadMeasured = measureCanonicalFile(join(bundleDir, ...payloadRel.split('/')));
      if (
        payloadMeasured.contentDigest !== head.content_digest ||
        (record.artifact.content.format === 'file' &&
          payloadMeasured.byteLength !== record.artifact.content.byteLength)
      ) {
        throw new Error(
          `Workspace backup Artifact payload disagrees with accepted digest: ${head.artifact_id} v${head.accepted_version_id}`
        );
      }
      verifiedArtifactVersions.add(`${head.artifact_id}:${head.accepted_version_id}`);
    }
    const artifactReviews = sqlite
      .prepare('SELECT artifact_id, artifact_version FROM artifact_reviews')
      .all() as Array<{ readonly artifact_id: string; readonly artifact_version: number }>;
    for (const review of artifactReviews) {
      if (!verifiedArtifactVersions.has(`${review.artifact_id}:${review.artifact_version}`)) {
        throw new Error(
          `Workspace backup Artifact Review references missing committed version: ${review.artifact_id} v${review.artifact_version}`
        );
      }
    }

    // 3c. Knowledge Notebook heads and Proposals -> verify schema/proposal content digests,
    //     Git revision trees, Review records, and managed raw source file digests.
    const knowledgeHeads = sqlite
      .prepare(
        'SELECT knowledge_base_id, record_json FROM knowledge_notebook_heads WHERE workspace_id = ?'
      )
      .all(workspaceId) as Array<{
      readonly knowledge_base_id: string;
      readonly record_json: string;
    }>;
    for (const row of knowledgeHeads) {
      if (!inventoryPathSet.has('knowledge/notebook.git/HEAD')) {
        throw new Error(
          `Workspace backup omits Knowledge Notebook repository for ${row.knowledge_base_id}.`
        );
      }
      const head = readRetainedV1(JSON.parse(row.record_json), decodeControlKnowledgeHead);
      if (head.workspaceId !== workspaceId || head.knowledgeBaseId !== row.knowledge_base_id) {
        throw new Error(
          `Workspace backup Knowledge head identity mismatch: ${row.knowledge_base_id}.`
        );
      }
      const fullSchemaRel = `knowledge/content/${head.schemaContent.reference.locator.path}`;
      if (!inventoryPathSet.has(fullSchemaRel)) {
        throw new Error(`Workspace backup omits Knowledge schema content: ${fullSchemaRel}`);
      }
      const schemaAbs = join(bundleDir, ...fullSchemaRel.split('/'));
      const schemaMeasured = measureCanonicalFile(schemaAbs);
      if (
        schemaMeasured.byteLength !== head.schemaContent.byteLength ||
        schemaMeasured.contentDigest !== head.schemaContent.reference.contentDigest
      ) {
        throw new Error(
          `Workspace backup Knowledge schema bytes disagree with head digest: ${fullSchemaRel}`
        );
      }
      const scopeSchemaText = readCanonicalTextFile(schemaAbs);
      if (!parseScopeKnowledgeSchema(scopeSchemaText).ok) {
        throw new Error(`Workspace backup Knowledge scope schema is invalid: ${fullSchemaRel}`);
      }
      const notebook = new KnowledgeNotebook({
        repositoryPath: join(bundleDir, 'knowledge', 'notebook.git'),
        selectedRevision: head.notebookCommit,
      });
      notebook.readRevision(head.notebookCommit);
      const rawSources = notebook.readSourcePointers(head.notebookCommit);
      for (const [sourceId, pointerRaw] of Object.entries(rawSources)) {
        const pointer = decodeSourcePointer({
          ownerScope: { kind: 'workspace', workspaceId },
          knowledgeBaseId: head.knowledgeBaseId,
          scopeSchemaText,
          id: sourceId,
          content: pointerRaw,
        });
        const ref = pointer.fields.contentRef;
        if (ref.availability !== 'available' || !ref.locator.path.startsWith('sources/')) {
          continue;
        }
        const rawRel = `knowledge/raw/${ref.locator.path}`;
        if (!inventoryPathSet.has(rawRel)) {
          throw new Error(`Workspace backup omits Knowledge source raw original: ${rawRel}`);
        }
        const rawMeasured = measureCanonicalFile(join(bundleDir, ...rawRel.split('/')));
        if (
          rawMeasured.byteLength !== pointer.fields.byteLength ||
          rawMeasured.contentDigest !== ref.contentDigest
        ) {
          throw new Error(
            `Workspace backup Knowledge source bytes disagree with pointer digest: ${rawRel}`
          );
        }
      }
    }

    const knowledgeProposals = sqlite
      .prepare(
        'SELECT knowledge_base_id, proposal_id, record_json, reviews_json FROM knowledge_notebook_proposals WHERE workspace_id = ?'
      )
      .all(workspaceId) as Array<{
      readonly knowledge_base_id: string;
      readonly proposal_id: string;
      readonly record_json: string;
      readonly reviews_json: string;
    }>;
    for (const row of knowledgeProposals) {
      if (!inventoryPathSet.has('knowledge/notebook.git/HEAD')) {
        throw new Error(
          `Workspace backup omits Knowledge Notebook repository for Proposal ${row.proposal_id}.`
        );
      }
      const proposal = readRetainedV1(JSON.parse(row.record_json), decodeControlKnowledgeProposal);
      if (
        proposal.workspaceId !== workspaceId ||
        proposal.knowledgeBaseId !== row.knowledge_base_id ||
        proposal.proposalId !== row.proposal_id
      ) {
        throw new Error(
          `Workspace backup Knowledge Proposal identity mismatch: ${row.proposal_id}.`
        );
      }
      const docRel = `knowledge/content/${proposal.documentContent.reference.locator.path}`;
      if (!inventoryPathSet.has(docRel)) {
        throw new Error(`Workspace backup omits Knowledge Proposal document: ${docRel}`);
      }
      const docMeasured = measureCanonicalFile(join(bundleDir, ...docRel.split('/')));
      if (
        docMeasured.byteLength !== proposal.documentContent.byteLength ||
        docMeasured.contentDigest !== proposal.documentContent.reference.contentDigest
      ) {
        throw new Error(
          `Workspace backup Knowledge Proposal document disagrees with owner digest: ${docRel}`
        );
      }
      validateProposalReviews(proposal, JSON.parse(row.reviews_json) as unknown[]);
      const notebook = new KnowledgeNotebook({
        repositoryPath: join(bundleDir, 'knowledge', 'notebook.git'),
      });
      notebook.readRevision(proposal.baseRevision);
      notebook.readRevision(proposal.candidateRevision);
    }

    // 3d. Work bodies in control_product_entries and control_work_observations -> verify exact
    //     inline and file-backed owner digests, plus artifact-reference Item lineage.
    const verifyContentBody = (rawBody: unknown): string => {
      const content = ContentBodySchema.parse(rawBody);
      const inline = readInlineContentBody(owner, content);
      if (inline !== undefined) return inline;
      const ref = content.reference;
      if ('representation' in ref) {
        throw new Error('Unexpected inline ContentBody state.');
      }
      if (ref.availability !== 'available') {
        throw new Error(
          'Workspace backup contains unavailable file-backed work content reference.'
        );
      }
      if (
        ref.locator.mount !== 'backend-evidence' ||
        ref.locator.ownerScope.kind !== 'workspace' ||
        ref.locator.ownerScope.workspaceId !== workspaceId
      ) {
        throw new Error('Workspace backup work content reference belongs to another owner.');
      }
      const expectedRel = `evidence/backend/${ref.locator.path}`;
      if (!inventoryPathSet.has(expectedRel)) {
        throw new Error(`Workspace backup omits file-backed work content: ${expectedRel}`);
      }
      const fullPath = join(bundleDir, ...expectedRel.split('/'));
      const measured = measureCanonicalFile(fullPath);
      if (
        measured.contentDigest !== ref.contentDigest ||
        measured.byteLength !== content.byteLength
      ) {
        throw new Error(
          `Workspace backup file-backed work content disagrees with owner digest: ${expectedRel}`
        );
      }
      return readVerifiedFile(fullPath, {
        contentDigest: ref.contentDigest,
        byteLength: content.byteLength,
      }).toString('utf8');
    };

    const productEntries = sqlite
      .prepare('SELECT kind, content_json, identity_json FROM control_product_entries')
      .all() as Array<{
      readonly kind: string;
      readonly content_json: string;
      readonly identity_json: string;
    }>;
    for (const row of productEntries) {
      // control_product_entries adds Item `status` beside the ContentBody descriptor (history-records.ts:413).
      const { status: _status, ...descriptor } = JSON.parse(row.content_json) as Record<
        string,
        unknown
      >;
      const verifiedJson = verifyContentBody(descriptor);
      if (row.kind === 'item') {
        const identity = JSON.parse(row.identity_json) as { readonly type?: unknown };
        if (identity.type === 'artifact-reference') {
          const item = JSON.parse(verifiedJson) as {
            readonly artifactId?: unknown;
            readonly artifactVersion?: unknown;
          };
          if (
            typeof item.artifactId !== 'string' ||
            typeof item.artifactVersion !== 'number' ||
            !verifiedArtifactVersions.has(`${item.artifactId}:${item.artifactVersion}`)
          ) {
            throw new Error(
              `Workspace backup artifact-reference Item points to unverified Artifact version: ${String(item.artifactId)} v${String(item.artifactVersion)}`
            );
          }
        }
      }
    }
    const observations = sqlite
      .prepare('SELECT record_json FROM control_work_observations')
      .all() as Array<{ readonly record_json: string }>;
    for (const row of observations) {
      const parsed = JSON.parse(row.record_json) as {
        readonly body?: unknown;
        readonly reference?: unknown;
      };
      if (parsed.body !== undefined) {
        verifyContentBody(parsed.body);
      } else if (parsed.reference !== undefined) {
        verifyContentBody(parsed);
      }
    }

    // 3e. Retained EvidenceBundle local members (`worker-transcript`, `workspace-capture-raw`,
    //     `work-observation-body`, and any other `restricted-raw` bundle with local refs), plus
    //     `runtime_evidence` and `workspace_reconciliation_records` bundle links, preserving
    //     explicit absent, failed, withheld, and expired records (review2-n1-a39ecfd4d A1).
    const evidenceBundleRows = sqlite
      .prepare(
        `SELECT
          schema_version,
          evidence_bundle_id,
          workspace_id,
          thread_id,
          goal_id,
          turn_id,
          launch_id,
          backend_type,
          source_kind,
          summary,
          raw_evidence_refs_json,
          redacted_evidence_refs_json,
          content_digests_json,
          retention_class,
          sensitivity_class,
          import_status,
          required_features_json,
          created_at
        FROM evidence_bundles`
      )
      .all() as EvidenceBundleRow[];
    const verifiedBundles = new Map<string, ReturnType<typeof evidenceBundleFromRow>>();
    const verifiedTranscriptFileSizes = new Map<string, number>();
    for (const row of evidenceBundleRows) {
      const bundle = evidenceBundleFromRow(row);
      if (bundle.workspaceId !== workspaceId) {
        throw new Error(
          `Workspace backup EvidenceBundle belongs to another Workspace: ${bundle.id}`
        );
      }
      assertEvidenceBundleDirectoryId(bundle.id);
      verifiedBundles.set(bundle.id, bundle);

      if (bundle.importStatus === 'expired') {
        if (bundle.rawEvidenceRefs.length > 0) {
          throw new Error(
            `Workspace backup expired EvidenceBundle still declares raw refs: ${bundle.id}`
          );
        }
        continue;
      }

      if (bundle.sourceKind === 'worker-transcript') {
        if (bundle.rawEvidenceRefs.length !== bundle.contentDigests.length) {
          throw new Error(
            `Workspace backup worker-transcript EvidenceBundle ref/digest count mismatch: ${bundle.id}`
          );
        }
        for (let i = 0; i < bundle.rawEvidenceRefs.length; i += 1) {
          const ref = bundle.rawEvidenceRefs[i]!;
          const expectedDigest = normalizeSha256Digest(bundle.contentDigests[i]!);
          if (ref.kind !== 'worker-transcript' || ref.ref.includes('/')) {
            throw new Error(
              `Workspace backup worker-transcript ref is invalid: ${bundle.id}/${ref.ref}`
            );
          }
          assertSafeWorkspacePathSegment(ref.ref, 'Worker transcript evidence file');
          const relPath = `evidence/backend/${bundle.id}/${ref.ref}`;
          if (!inventoryPathSet.has(relPath)) {
            throw new Error(`Workspace backup omits retained Worker transcript file: ${relPath}`);
          }
          const measured = measureCanonicalFile(join(bundleDir, ...relPath.split('/')));
          if (measured.contentDigest !== expectedDigest) {
            throw new Error(
              `Workspace backup Worker transcript file disagrees with owner digest: ${relPath}`
            );
          }
          verifiedTranscriptFileSizes.set(`${bundle.id}\0${ref.ref}`, measured.byteLength);
        }
        continue;
      }

      if (bundle.sourceKind === 'workspace-capture-raw') {
        if (bundle.rawEvidenceRefs.length === 0) continue;
        if (bundle.contentDigests.length !== 1) {
          throw new Error(
            `Workspace backup workspace-capture-raw digest count is invalid: ${bundle.id}`
          );
        }
        const expectedDigest = normalizeSha256Digest(bundle.contentDigests[0]!);
        let collectionMetaRel: string | undefined;
        let completeRel: string | undefined;
        for (const rawRef of bundle.rawEvidenceRefs) {
          assertWorkspaceArchiveFilePath(rawRef.ref);
          if (!rawRef.ref.startsWith('evidence/backend/workspace-capture/')) {
            throw new Error(
              `Workspace backup workspace-capture-raw ref escapes capture root: ${rawRef.ref}`
            );
          }
          if (!inventoryPathSet.has(rawRef.ref)) {
            throw new Error(
              `Workspace backup omits retained workspace-capture-raw file: ${rawRef.ref}`
            );
          }
          if (rawRef.ref.endsWith('/collection.json')) collectionMetaRel = rawRef.ref;
          else if (rawRef.ref.endsWith('/complete')) completeRel = rawRef.ref;
        }
        if (!collectionMetaRel || !completeRel) {
          throw new Error(
            `Workspace backup workspace-capture-raw bundle lacks collection.json or complete: ${bundle.id}`
          );
        }
        const meta = readRetainedV1(
          JSON.parse(readCanonicalTextFile(join(bundleDir, ...collectionMetaRel.split('/')))),
          (value) => RetainedRawWorkspaceCaptureSchema.parse(value)
        );
        if (meta.identity.workspaceId !== workspaceId || meta.result.sha256 !== expectedDigest) {
          throw new Error(
            `Workspace backup workspace-capture-raw metadata disagrees with owner: ${bundle.id}`
          );
        }
        const completeMeasured = measureCanonicalFile(join(bundleDir, ...completeRel.split('/')));
        if (
          completeMeasured.byteLength !== meta.result.byteLength ||
          completeMeasured.contentDigest !== expectedDigest
        ) {
          throw new Error(
            `Workspace backup workspace-capture-raw bytes disagree with owner digest: ${completeRel}`
          );
        }
        continue;
      }

      if (bundle.sourceKind === 'work-observation-body') {
        if (bundle.rawEvidenceRefs.length === 0) continue;
        if (bundle.contentDigests.length !== 1) {
          throw new Error(
            `Workspace backup work-observation-body digest count is invalid: ${bundle.id}`
          );
        }
        const expectedDigest = normalizeSha256Digest(bundle.contentDigests[0]!);
        const relPath = `evidence/backend/${bundle.id}/raw/content`;
        if (bundle.importStatus === 'promoted') {
          if (!inventoryPathSet.has(relPath)) {
            throw new Error(
              `Workspace backup omits promoted work-observation-body file: ${relPath}`
            );
          }
          const measured = measureCanonicalFile(join(bundleDir, ...relPath.split('/')));
          if (measured.contentDigest !== expectedDigest) {
            throw new Error(
              `Workspace backup work-observation-body disagrees with owner digest: ${relPath}`
            );
          }
        } else if (inventoryPathSet.has(relPath)) {
          const measured = measureCanonicalFile(join(bundleDir, ...relPath.split('/')));
          if (measured.contentDigest !== expectedDigest) {
            throw new Error(
              `Workspace backup staged work-observation-body disagrees with owner digest: ${relPath}`
            );
          }
        }
        continue;
      }

      if (bundle.retentionClass === 'restricted-raw' && bundle.rawEvidenceRefs.length > 0) {
        const hasExactDigests = bundle.contentDigests.length === bundle.rawEvidenceRefs.length;
        for (let i = 0; i < bundle.rawEvidenceRefs.length; i += 1) {
          const rawRef = bundle.rawEvidenceRefs[i]!;
          const relPath = rawRef.ref.startsWith('evidence/backend/')
            ? rawRef.ref
            : `evidence/backend/${bundle.id}/${rawRef.ref}`;
          assertWorkspaceArchiveFilePath(relPath);
          if (!inventoryPathSet.has(relPath)) {
            throw new Error(
              `Workspace backup omits retained restricted-raw evidence file: ${relPath}`
            );
          }
          if (hasExactDigests) {
            const expectedDigest = normalizeSha256Digest(bundle.contentDigests[i]!);
            const measured = measureCanonicalFile(join(bundleDir, ...relPath.split('/')));
            if (measured.contentDigest !== expectedDigest) {
              throw new Error(
                `Workspace backup restricted-raw evidence file disagrees with owner digest: ${relPath}`
              );
            }
          }
        }
      }
    }

    const runtimeEvidenceRows = sqlite
      .prepare(
        `SELECT
          runtime_evidence_id,
          workspace_id,
          phase,
          policy_digest,
          download_manifest_json,
          transcript_summary,
          evidence_bundle_ids_json
        FROM runtime_evidence`
      )
      .all() as Array<{
      readonly runtime_evidence_id: string;
      readonly workspace_id: string;
      readonly phase: string;
      readonly policy_digest: string | null;
      readonly download_manifest_json: string;
      readonly transcript_summary: string | null;
      readonly evidence_bundle_ids_json: string;
    }>;
    for (const row of runtimeEvidenceRows) {
      if (row.workspace_id !== workspaceId) {
        throw new Error(
          `Workspace backup runtime_evidence belongs to another Workspace: ${row.runtime_evidence_id}`
        );
      }
      const bundleIds = z.array(z.string().min(1)).parse(JSON.parse(row.evidence_bundle_ids_json));
      for (const bundleId of bundleIds) {
        if (!verifiedBundles.has(bundleId)) {
          throw new Error(
            `Workspace backup runtime_evidence references missing EvidenceBundle: ${row.runtime_evidence_id} -> ${bundleId}`
          );
        }
      }
      if (row.phase === 'transcript-collection') {
        const downloadManifest = RuntimeEvidenceManifestEntryListSchema.parse(
          JSON.parse(row.download_manifest_json)
        );
        const manifestByPath = new Map(downloadManifest.map((entry) => [entry.path, entry]));
        for (const bundleId of bundleIds) {
          const bundle = verifiedBundles.get(bundleId)!;
          if (bundle.sourceKind !== 'worker-transcript' || bundle.importStatus === 'expired') {
            continue;
          }
          for (let i = 0; i < bundle.rawEvidenceRefs.length; i += 1) {
            const name = bundle.rawEvidenceRefs[i]!.ref;
            const digest = normalizeSha256Digest(bundle.contentDigests[i]!);
            const manifestEntry = manifestByPath.get(name);
            if (!manifestEntry) continue;
            const actualBytes = verifiedTranscriptFileSizes.get(`${bundle.id}\0${name}`);
            if (manifestEntry.digest !== digest || manifestEntry.size !== actualBytes) {
              throw new Error(
                `Workspace backup runtime_evidence disagrees with retained Worker transcript file: ${bundle.id}/${name}`
              );
            }
          }
        }
        if (row.policy_digest !== null && row.transcript_summary !== null) {
          const pkgMatch = TRANSCRIPT_PACKAGE_SUMMARY_RE.exec(row.transcript_summary);
          if (pkgMatch) {
            const pkgId = pkgMatch[1]!;
            const snap = verifiedAepById.get(pkgId);
            if (!snap) {
              throw new Error(
                `Workspace backup omits AEP snapshot referenced by runtime_evidence: ${pkgId}`
              );
            }
            if (snap.policyDigest !== row.policy_digest) {
              throw new Error(
                `Workspace backup AEP policy digest disagrees with runtime_evidence: ${pkgId}`
              );
            }
          }
        }
      }
    }

    const reconciliationRows = sqlite
      .prepare(
        'SELECT reconciliation_record_id, workspace_id, payload_json FROM workspace_reconciliation_records'
      )
      .all() as Array<{
      readonly reconciliation_record_id: string;
      readonly workspace_id: string;
      readonly payload_json: string;
    }>;
    for (const row of reconciliationRows) {
      if (row.workspace_id !== workspaceId) {
        throw new Error(
          `Workspace backup reconciliation record belongs to another Workspace: ${row.reconciliation_record_id}`
        );
      }
      const payload = JSON.parse(row.payload_json) as { readonly evidenceBundleIds?: unknown };
      if (Array.isArray(payload.evidenceBundleIds)) {
        for (const bundleId of payload.evidenceBundleIds) {
          if (typeof bundleId !== 'string' || !verifiedBundles.has(bundleId)) {
            throw new Error(
              `Workspace backup reconciliation record references missing EvidenceBundle: ${row.reconciliation_record_id}`
            );
          }
        }
      }
    }

    // 3f. SQLite references to AEP snapshots (`workspace_materialization_records`,
    //     `backend_workspace_handles`, `capability_calls`).
    const materializationPackages = sqlite
      .prepare('SELECT package_snapshot_id FROM workspace_materialization_records')
      .all() as Array<{ readonly package_snapshot_id: string }>;
    for (const row of materializationPackages) {
      if (!verifiedAepById.has(row.package_snapshot_id)) {
        throw new Error(
          `Workspace backup omits AEP snapshot referenced by materialization record: ${row.package_snapshot_id}`
        );
      }
    }
    const handlePackages = sqlite
      .prepare('SELECT package_snapshot_id FROM backend_workspace_handles')
      .all() as Array<{ readonly package_snapshot_id: string }>;
    for (const row of handlePackages) {
      if (!verifiedAepById.has(row.package_snapshot_id)) {
        throw new Error(
          `Workspace backup omits AEP snapshot referenced by backend handle: ${row.package_snapshot_id}`
        );
      }
    }
    const capabilityPackages = sqlite
      .prepare(
        'SELECT DISTINCT package_snapshot_id FROM capability_calls WHERE package_snapshot_id IS NOT NULL'
      )
      .all() as Array<{ readonly package_snapshot_id: string }>;
    for (const row of capabilityPackages) {
      if (!verifiedAepById.has(row.package_snapshot_id)) {
        throw new Error(
          `Workspace backup omits AEP snapshot referenced by capability call: ${row.package_snapshot_id}`
        );
      }
    }
  });

  // 4. Verify every collected Light App has its live database in inventory, matching app_metadata
  //    identity, and intact snapshot metadata/database pairs.
  for (const appId of requiredLightAppIds) {
    const appDbRel = `light-apps/${appId}/${LIGHT_APP_DB_BASENAME}`;
    if (!inventoryPathSet.has(appDbRel)) {
      throw new Error(`Workspace backup omits required Light App database: ${appDbRel}`);
    }
    const appDbPath = join(bundleDir, 'light-apps', appId, LIGHT_APP_DB_BASENAME);
    withReadOnlySqliteInWorker(appDbPath, (appSqlite) => {
      const meta = appSqlite
        .prepare('SELECT workspace_id, app_id FROM app_metadata LIMIT 1')
        .get() as { readonly workspace_id: string; readonly app_id: string } | undefined;
      if (!meta || meta.workspace_id !== workspaceId || meta.app_id !== appId) {
        throw new Error(`Workspace backup Light App database identity mismatch: ${appId}`);
      }
    });
    const snapshotsDir = join(bundleDir, 'light-apps', appId, 'snapshots');
    const snapshotsStat = lstatSync(snapshotsDir, { throwIfNoEntry: false });
    if (snapshotsStat && snapshotsStat.isDirectory() && !snapshotsStat.isSymbolicLink()) {
      for (const snapEntry of readdirSync(snapshotsDir, { withFileTypes: true })) {
        if (!snapEntry.isFile() || snapEntry.isSymbolicLink()) continue;
        if (
          snapEntry.name.endsWith('.json') &&
          UUID_STEM_RE.test(snapEntry.name.slice(0, -'.json'.length))
        ) {
          const snapMeta = JSON.parse(
            readCanonicalTextFile(join(snapshotsDir, snapEntry.name))
          ) as { readonly snapshotId?: unknown; readonly digest?: unknown };
          if (
            typeof snapMeta.snapshotId !== 'string' ||
            `${snapMeta.snapshotId}.json` !== snapEntry.name ||
            typeof snapMeta.digest !== 'string'
          ) {
            throw new Error(
              `Workspace backup Light App snapshot metadata is invalid: ${appId}/${snapEntry.name}`
            );
          }
          const snapDbRel = `light-apps/${appId}/snapshots/${snapMeta.snapshotId}${LIGHT_APP_DB_EXT}`;
          if (!inventoryPathSet.has(snapDbRel)) {
            throw new Error(`Workspace backup omits Light App snapshot database: ${snapDbRel}`);
          }
          const measured = measureCanonicalFile(
            join(snapshotsDir, `${snapMeta.snapshotId}${LIGHT_APP_DB_EXT}`)
          );
          if (measured.contentDigest !== snapMeta.digest) {
            throw new Error(`Workspace backup Light App snapshot digest mismatch: ${snapDbRel}`);
          }
        } else if (
          snapEntry.name.endsWith(LIGHT_APP_DB_EXT) &&
          UUID_STEM_RE.test(snapEntry.name.slice(0, -LIGHT_APP_DB_EXT.length))
        ) {
          const snapMetaRel = `light-apps/${appId}/snapshots/${snapEntry.name.slice(0, -LIGHT_APP_DB_EXT.length)}.json`;
          if (!inventoryPathSet.has(snapMetaRel)) {
            throw new Error(`Workspace backup omits Light App snapshot metadata: ${snapMetaRel}`);
          }
        }
      }
    }
  }

  // 5. Verify every Worker Context Package trace and every file listed in its canonical inventory
  //    against exact byte length and SHA-256 digest, plus reverse check from AEP context slot.
  for (const [snapshotId, snap] of verifiedAepById) {
    if (!snap.hasContextSlot) continue;
    const expectedTraceRel = `threads/${snap.threadId}/turns/${snap.turnId}/context-package.json`;
    if (!inventoryPathSet.has(expectedTraceRel)) {
      throw new Error(
        `Workspace backup omits Worker Context Package trace required by AEP ${snapshotId}: ${expectedTraceRel}`
      );
    }
  }
  for (const relPath of inventoryPathSet) {
    const match = CONTEXT_PACKAGE_TRACE_REL_RE.exec(relPath);
    if (!match) continue;
    const [, pathThreadId, pathTurnId] = match;
    const rawTrace = JSON.parse(readCanonicalTextFile(join(bundleDir, ...relPath.split('/'))));
    const manifestRel = `threads/${pathThreadId}/turns/${pathTurnId}/context-package/package.json`;
    const manifestBytes = inventoryPathSet.has(manifestRel)
      ? Buffer.from(readCanonicalTextFile(join(bundleDir, ...manifestRel.split('/'))), 'utf8')
      : undefined;
    const trace = parseExportContextPackageTrace(rawTrace, manifestBytes);
    const snap = verifiedAepById.get(trace.packageSnapshotId);
    if (
      trace.workspaceId !== workspaceId ||
      trace.threadId !== pathThreadId ||
      trace.turnId !== pathTurnId ||
      !threadIds.has(trace.threadId) ||
      turnToThread.get(trace.turnId) !== trace.threadId ||
      !snap ||
      snap.launchId !== trace.launchId ||
      snap.threadId !== trace.threadId ||
      snap.turnId !== trace.turnId
    ) {
      throw new Error(`Workspace backup Worker Context Package lineage mismatch: ${relPath}`);
    }
    const pkgBase = `threads/${trace.threadId}/turns/${trace.turnId}/context-package`;
    for (const file of trace.fileInventory) {
      const fileRel = `${pkgBase}/${file.path}`;
      assertWorkspaceArchiveFilePath(fileRel);
      if (!inventoryPathSet.has(fileRel)) {
        throw new Error(`Workspace backup omits Worker Context Package file: ${fileRel}`);
      }
      const measured = measureCanonicalFile(join(bundleDir, ...fileRel.split('/')));
      if (
        measured.byteLength !== file.byteLength ||
        measured.contentDigest !== file.contentDigest
      ) {
        throw new Error(
          `Workspace backup Worker Context Package file disagrees with owner digest: ${fileRel}`
        );
      }
    }
  }
}

/** Verifies complete local reference closure of one sealed or staged server Workspace backup bundle. */
function verifyWorkspaceBackupLocalReferenceClosureSync(input: {
  readonly bundleDir: string;
  readonly workspaceId: string;
  readonly inventoryPathSet: ReadonlySet<string>;
}): void {
  verifyWorkspaceTreeLocalReferenceClosureSync({
    treeDir: input.bundleDir,
    workspaceDbPath: join(input.bundleDir, ...PORTABLE_WORKSPACE_DB_RELATIVE_PATH.split('/')),
    workspaceId: input.workspaceId,
    filePathSet: input.inventoryPathSet,
  });
}

async function captureWorkspaceBackupAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly sourceGeneration: number;
  readonly capturedRevision: number;
  readonly purpose: ServerWorkspaceBackupPurpose;
  readonly request: ServerWorkspaceBackupRequestBinding | null;
  readonly knowledgeBaseIds?: readonly string[] | undefined;
  readonly omittedVolumes?: readonly string[] | undefined;
  readonly createdAt: string;
  readonly maxAllowedBytes?: number | undefined;
}): Promise<FileWorkerWorkspaceBackupVerifyResult> {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const walked = walkWorkspaceSourceForBackupSync({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    sourceGeneration: input.sourceGeneration,
  });

  const backupsRoot = resolveDataRootPath(input.dataRoot, 'server', 'backups');
  const createdAncestors = ensureDirectoriesTrackingCreated(input.dataRoot, [
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
  ]);
  const backupParent = join(backupsRoot, 'workspaces', input.workspaceId);
  const finalBundleDir = join(backupParent, input.backupId);
  // Under the Workspace freeze, scan existing sealed backups verifying BOTH manifest AND seal
  // under the same 16 MiB ceiling, failing closed on ANY missing, oversized, unreadable,
  // schema-invalid, or seal-mismatched bundle so damaged metadata never skips a prior request
  // (review2-n1-93062c5e2 A2, review2-n1-8e7dd44fa B1).
  if (input.request !== null) {
    const existingEntries = readdirSync(backupParent, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of existingEntries) {
      const entryAbs = join(backupParent, entry.name);
      const entryMeta = lstatSync(entryAbs);
      if (entryMeta.isSymbolicLink() || !entryMeta.isDirectory()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Unexpected non-directory entry in Workspace backups root requires inspection: ${entry.name}`
        );
      }
      let sealedExisting: ReturnType<typeof verifyServerWorkspaceBackupSealSync>;
      try {
        sealedExisting = verifyServerWorkspaceBackupSealSync({
          bundleDir: entryAbs,
          expectedWorkspaceId: input.workspaceId,
          expectedBackupId: entry.name,
          expectedDeploymentId: marker.deploymentId,
        });
      } catch (inspectError) {
        throw new WorkerTaskError(
          'recovery_required',
          `Existing backup "${entry.name}" failed manifest/seal inspection and requires recovery: ${inspectError instanceof Error ? inspectError.message : 'invalid bundle metadata'}`
        );
      }
      const existingReq = sealedExisting.manifest.request;
      if (
        existingReq !== null &&
        existingReq.command === input.request.command &&
        existingReq.requestId === input.request.requestId &&
        existingReq.actorId === input.request.actorId
      ) {
        if (existingReq.inputHash !== input.request.inputHash) {
          throw new WorkerTaskError(
            'idempotency_key_conflict',
            'A sealed backup already exists for this requestId with different input.'
          );
        }
        throw new WorkerTaskError(
          'recovery_required',
          'A sealed backup already exists for this request without a recorded Core receipt.'
        );
      }
    }
  }
  if (lstatSync(finalBundleDir, { throwIfNoEntry: false })) {
    throw new WorkerTaskError('conflict', 'Workspace backup target already exists.');
  }

  // Stage privately outside `server/backups/workspaces/<ws>` so a crash never leaves unsealed DB files there (RG-TA-6).
  ensureDirectoriesTrackingCreated(backupsRoot, ['.staging', 'workspaces', input.workspaceId]);
  const stagingParent = join(backupsRoot, '.staging', 'workspaces', input.workspaceId);
  const stageDir = join(stagingParent, `stage-${randomUUID()}`);
  mkdirSync(stageDir, { mode: 0o700 });

  const syncedDirs = new Set<string>([stageDir]);
  const ensureStageParent = (filePath: string): void => {
    const parent = dirname(filePath);
    ensureCanonicalDirectory(parent);
    let cursor = parent;
    while (cursor.startsWith(stageDir) && cursor.length >= stageDir.length) {
      syncedDirs.add(cursor);
      const next = dirname(cursor);
      if (next === cursor) break;
      cursor = next;
    }
  };

  try {
    const expectedTargetPaths = new Set<string>();

    // 1. Consistent SQLite snapshot of the selected Workspace DB + Vault scrub on private copy.
    const destWsDbPath = join(stageDir, ...PORTABLE_WORKSPACE_DB_RELATIVE_PATH.split('/'));
    ensureStageParent(destWsDbPath);
    snapshotSqliteToPortableCopy(walked.selectedWorkspaceDbPath, destWsDbPath, {
      scrubVault: true,
    });
    syncInstalledFile(destWsDbPath);
    expectedTargetPaths.add(PORTABLE_WORKSPACE_DB_RELATIVE_PATH);

    // 2. Consistent SQLite snapshots of every live Light App DB (never vacuuming immutable snapshots).
    for (const appDb of walked.liveLightAppDbs) {
      const destPath = join(stageDir, ...appDb.relPath.split('/'));
      ensureStageParent(destPath);
      snapshotSqliteToPortableCopy(appDb.sourcePath, destPath, { scrubVault: false });
      syncInstalledFile(destPath);
      expectedTargetPaths.add(appDb.relPath);
    }

    // 3. Verified streaming copies of every other regular file with exact POSIX modes.
    for (const file of walked.regularFiles) {
      const destPath = join(stageDir, ...file.relPath.split('/'));
      ensureStageParent(destPath);
      const sourceMeasured = measureCanonicalFile(file.sourcePath);
      if (sourceMeasured.byteLength !== file.bytes) {
        throw new WorkerTaskError(
          'recovery_required',
          `Source file changed during Workspace capture: ${file.relPath}`
        );
      }
      await verifyPrivateFileCopy(
        file.sourcePath,
        { byteLength: sourceMeasured.byteLength, contentDigest: sourceMeasured.contentDigest },
        destPath
      );
      chmodSync(destPath, file.mode);
      syncInstalledFile(destPath);
      expectedTargetPaths.add(file.relPath);
    }

    // 4. Recreate every directory (empty AND non-empty) and apply exact POSIX modes bottom-up (A5).
    for (const dir of walked.directories) {
      const destDir = join(stageDir, ...dir.path.split('/'));
      ensureStageParent(destDir);
      if (!lstatSync(destDir, { throwIfNoEntry: false })) {
        mkdirSync(destDir, { mode: 0o700 });
      }
      syncedDirs.add(destDir);
    }
    const bottomUpDirs = [...walked.directories].sort(
      (a, b) => b.path.length - a.path.length || compareCodeUnits(a.path, b.path)
    );
    for (const dir of bottomUpDirs) {
      chmodSync(join(stageDir, ...dir.path.split('/')), dir.mode);
    }

    // 5. Bidirectional source-to-stage verification: build manifest from measured stage bytes and match expectedTargetPaths.
    const stagedFiles = listRegularExportFilesSync(stageDir);
    if (stagedFiles.length !== expectedTargetPaths.size) {
      throw new WorkerTaskError(
        'recovery_required',
        'Workspace capture staged file count does not match walked source.'
      );
    }
    const inventory: Array<{
      readonly path: string;
      readonly bytes: number;
      readonly sha256: string;
      readonly mode: number;
    }> = [];
    let stagedTotalBytes = 0;
    for (const relPath of stagedFiles) {
      if (!expectedTargetPaths.has(relPath)) {
        throw new WorkerTaskError(
          'recovery_required',
          `Workspace capture staged unexpected file: ${relPath}`
        );
      }
      const absPath = join(stageDir, ...relPath.split('/'));
      const stat = lstatSync(absPath);
      const measured = measureCanonicalFile(absPath);
      inventory.push({
        path: relPath,
        bytes: measured.byteLength,
        sha256: measured.contentDigest,
        mode: stat.mode & 0o777,
      });
      stagedTotalBytes += measured.byteLength;
    }

    const combinedOmissions: ServerWorkspaceBackupOmission[] = [
      ...walked.omissions,
      ...(input.omittedVolumes ?? []).map((volumeRef) => ({
        what: `worker-volume:${volumeRef}`,
        reason: 'host-retained-volume-not-in-backup',
      })),
    ];
    const manifest = ServerWorkspaceBackupManifestSchema.parse({
      schemaVersion: 1,
      workspaceId: input.workspaceId,
      backupId: input.backupId,
      sourceDeploymentId: marker.deploymentId,
      sourceGeneration: input.sourceGeneration,
      purpose: input.purpose,
      capturedRevision: input.capturedRevision,
      createdAt: input.createdAt,
      request: input.request,
      ...(input.knowledgeBaseIds ? { knowledgeBaseIds: [...input.knowledgeBaseIds] } : {}),
      inventory,
      directories: walked.directories,
      omissions: combinedOmissions,
    });
    const manifestDigest = `sha256:${sha256CanonicalJson(manifest)}`;
    const seal = ServerWorkspaceBackupSealSchema.parse({
      schemaVersion: 1,
      workspaceId: input.workspaceId,
      backupId: input.backupId,
      manifestDigest,
      sealedAt: input.createdAt,
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const sealText = `${JSON.stringify(seal, null, 2)}\n`;
    const totalWithMeta =
      stagedTotalBytes +
      Buffer.byteLength(manifestText, 'utf8') +
      Buffer.byteLength(sealText, 'utf8');
    if (input.maxAllowedBytes !== undefined && totalWithMeta > input.maxAllowedBytes) {
      throw new WorkerTaskError(
        'storage_capacity_unavailable',
        'Workspace backup exceeded admitted destination capacity.'
      );
    }

    atomicWrite(join(stageDir, WORKSPACE_BACKUP_MANIFEST_FILE), manifestText);
    atomicWrite(join(stageDir, WORKSPACE_BACKUP_SEAL_FILE), sealText);

    // 6. Verify complete staged bundle (including local reference closure) BEFORE publishing.
    const verified = verifyServerWorkspaceBackupBundleSync({
      bundleDir: stageDir,
      expectedWorkspaceId: input.workspaceId,
      expectedBackupId: input.backupId,
      expectedDeploymentId: marker.deploymentId,
      expectedPurposes: [input.purpose],
      expectedSourceGeneration: input.sourceGeneration,
      expectedRequest: input.request,
      verifySqlite: verifyPortableSqliteIntegrity,
      verifyClosure: verifyWorkspaceBackupLocalReferenceClosureSync,
    });

    // 7. Sync staged tree bottom-up, publish exclusively by rename, and sync parent + new ancestors.
    const orderedStageDirs = [...syncedDirs].sort(
      (a, b) => b.length - a.length || compareCodeUnits(a, b)
    );
    for (const dir of orderedStageDirs) {
      syncCanonicalDirectory(dir);
    }
    if (lstatSync(finalBundleDir, { throwIfNoEntry: false })) {
      throw new WorkerTaskError('conflict', 'Workspace backup target already exists.');
    }
    renameSync(stageDir, finalBundleDir);
    syncCanonicalDirectory(backupParent);
    for (const ancestor of [...createdAncestors].reverse()) {
      syncCanonicalDirectory(dirname(ancestor));
    }

    return {
      bundleDir: finalBundleDir,
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      manifestSha256: verified.manifestSha256,
      sealSha256: verified.sealSha256,
      manifestByteLength: verified.manifestByteLength,
      sealByteLength: verified.sealByteLength,
      fileCount: verified.fileCount,
      totalBytes: verified.totalBytes,
    };
  } catch (error) {
    try {
      for (const dir of walked.directories) {
        const abs = join(stageDir, ...dir.path.split('/'));
        if (lstatSync(abs, { throwIfNoEntry: false })) {
          chmodSync(abs, 0o700);
        }
      }
      rmSync(stageDir, { recursive: true, force: true });
      syncCanonicalDirectory(stagingParent);
    } catch {
      // Preserve primary capture error.
    }
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'recovery_required',
      error instanceof Error ? error.message : 'Workspace backup capture failed.'
    );
  }
}

function verifyWorkspaceBackupSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly expectedPurposes?: readonly ServerWorkspaceBackupPurpose[] | undefined;
  readonly expectedSourceGeneration?: number | undefined;
  readonly expectedRequest?: ServerWorkspaceBackupRequestBinding | null | undefined;
}): FileWorkerWorkspaceBackupVerifyResult {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const bundleDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
    input.backupId
  );
  if (
    !lstatSync(bundleDir, { throwIfNoEntry: false }) ||
    !lstatSync(join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE), { throwIfNoEntry: false }) ||
    !lstatSync(join(bundleDir, WORKSPACE_BACKUP_SEAL_FILE), { throwIfNoEntry: false })
  ) {
    throw new WorkerTaskError('not_found', 'Workspace backup was not found.');
  }
  try {
    const verified = verifyServerWorkspaceBackupBundleSync({
      bundleDir,
      expectedWorkspaceId: input.workspaceId,
      expectedBackupId: input.backupId,
      expectedDeploymentId: marker.deploymentId,
      expectedPurposes: input.expectedPurposes,
      expectedSourceGeneration: input.expectedSourceGeneration,
      expectedRequest: input.expectedRequest,
      verifySqlite: verifyPortableSqliteIntegrity,
      verifyClosure: verifyWorkspaceBackupLocalReferenceClosureSync,
    });
    return {
      bundleDir: verified.bundleDir,
      manifest: verified.manifest,
      manifestDigest: verified.manifestDigest,
      manifestSha256: verified.manifestSha256,
      sealSha256: verified.sealSha256,
      manifestByteLength: verified.manifestByteLength,
      sealByteLength: verified.sealByteLength,
      fileCount: verified.fileCount,
      totalBytes: verified.totalBytes,
    };
  } catch (error) {
    if (error instanceof WorkerTaskError) throw error;
    throw new WorkerTaskError(
      'invalid_request',
      error instanceof Error ? error.message : 'Workspace backup verification failed.'
    );
  }
}

const REQUIRED_WORKSPACE_LAYOUT_DIRS = [
  'db',
  'config',
  'content',
  'files',
  'artifacts',
  'light-apps',
  'logs',
  'indexes',
] as const;

const SQLITE_DIRTY_SIDECAR_SUFFIXES = [
  '-wal',
  '-shm',
  '-journal',
  '.creating',
  '.creating-wal',
  '.creating-shm',
  '.creating-journal',
] as const;

function syncTreeBottomUpSync(rootDir: string): void {
  const dirs: string[] = [];
  const rootStat = lstatSync(rootDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkerTaskError('recovery_required', `Not a canonical directory: ${rootDir}`);
  }
  const rootDev = rootStat.dev;
  const walk = (dir: string): void => {
    dirs.push(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== rootDev) {
        throw new WorkerTaskError('recovery_required', `Filesystem mount crossing at ${child}`);
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Unexpected symlink at ${child}`);
      }
      if (meta.isDirectory()) {
        walk(child);
      }
    }
  };
  walk(rootDir);
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    syncCanonicalDirectory(dirs[i]!);
  }
}

function assertCleanStagedDatabaseTreeSync(
  stageDir: string,
  workspaceId: string,
  generation: number
): void {
  const dbPath = workspaceGenerationPath(stageDir, workspaceId, generation);
  const dbStat = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!dbStat || !dbStat.isFile() || dbStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      `Staged Workspace database generation ${generation} is missing.`
    );
  }
  for (const suffix of SQLITE_DIRTY_SIDECAR_SUFFIXES) {
    if (lstatSync(`${dbPath}${suffix}`, { throwIfNoEntry: false })) {
      throw new WorkerTaskError(
        'recovery_required',
        `Staged Workspace database generation ${generation} has unclean sidecar ${suffix}.`
      );
    }
  }
  verifyPortableSqliteIntegrity(dbPath, 'workspace');

  const appsDir = join(stageDir, 'light-apps');
  const appsStat = lstatSync(appsDir, { throwIfNoEntry: false });
  if (appsStat) {
    if (!appsStat.isDirectory() || appsStat.isSymbolicLink()) {
      throw new WorkerTaskError('recovery_required', 'Staged light-apps entry is not a directory.');
    }
    for (const appEntry of readdirSync(appsDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      const appDir = join(appsDir, appEntry.name);
      const appMeta = lstatSync(appDir);
      if (appMeta.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Staged Light App symlink: ${appEntry.name}`
        );
      }
      if (!appMeta.isDirectory()) continue;
      const appDbPath = join(appDir, LIGHT_APP_DB_BASENAME);
      const appDbStat = lstatSync(appDbPath, { throwIfNoEntry: false });
      if (!appDbStat) continue;
      if (!appDbStat.isFile() || appDbStat.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Invalid Light App database: ${appEntry.name}`
        );
      }
      for (const suffix of SQLITE_DIRTY_SIDECAR_SUFFIXES) {
        if (lstatSync(`${appDbPath}${suffix}`, { throwIfNoEntry: false })) {
          throw new WorkerTaskError(
            'recovery_required',
            `Staged Light App ${appEntry.name} has unclean sidecar ${suffix}.`
          );
        }
      }
      verifyPortableSqliteIntegrity(appDbPath, 'app');
    }
  }
}

async function stageWorkspaceRestoreTreeAsync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly w7Revision: number;
  readonly nextGeneration: number;
  readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
  readonly maxAllowedBytes?: number | undefined;
}): Promise<FileWorkerStageWorkspaceRestoreResult> {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const bundleDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
    input.backupId
  );
  const verified = verifyServerWorkspaceBackupBundleSync({
    bundleDir,
    expectedWorkspaceId: input.workspaceId,
    expectedBackupId: input.backupId,
    expectedDeploymentId: marker.deploymentId,
    expectedPurposes: input.expectedPurposes,
    verifySqlite: verifyPortableSqliteIntegrity,
    verifyClosure: verifyWorkspaceBackupLocalReferenceClosureSync,
  });

  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const createdAncestors = ensureDirectoriesTrackingCreated(workspacesDir, [
    WORKSPACE_RESTORE_NAMESPACE_DIR,
    input.workspaceId,
    String(input.w7Revision),
  ]);
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  if (
    lstatSync(stageDir, { throwIfNoEntry: false }) ||
    lstatSync(predecessorDir, { throwIfNoEntry: false })
  ) {
    throw new WorkerTaskError(
      'conflict',
      'Workspace restore slot already contains a candidate or predecessor directory.'
    );
  }
  if (lstatSync(workspacesDir).dev !== lstatSync(slotDir).dev) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore slot does not reside on the same filesystem as live Workspaces.'
    );
  }
  for (const ancestor of [...createdAncestors].reverse()) {
    syncCanonicalDirectory(dirname(ancestor));
  }

  mkdirSync(stageDir, { mode: 0o700 });
  const targetGenPath = workspaceGenerationPath(stageDir, input.workspaceId, input.nextGeneration);
  const preCopiedDbPath = `${targetGenPath}.creating`;
  let copiedBytes = 0;
  let copiedFiles = 0;

  for (const entry of verified.manifest.inventory) {
    const srcPath = join(verified.bundleDir, ...entry.path.split('/'));
    const isPortableWsDb = entry.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH;
    const dstPath = isPortableWsDb ? preCopiedDbPath : join(stageDir, ...entry.path.split('/'));
    ensureCanonicalDirectory(dirname(dstPath));
    await verifyPrivateFileCopy(
      srcPath,
      { byteLength: entry.bytes, contentDigest: entry.sha256 },
      dstPath
    );
    // Preserve exact user modes; enforce 0o600 for Workspace DB and live Light App SQLite stores.
    chmodSync(
      dstPath,
      isPortableWsDb || isLiveLightAppBackupDbPath(entry.path) ? 0o600 : entry.mode
    );
    syncInstalledFile(dstPath);
    copiedBytes += entry.bytes;
    copiedFiles += 1;
    if (input.maxAllowedBytes !== undefined && copiedBytes > input.maxAllowedBytes) {
      throw new WorkerTaskError(
        'storage_capacity_unavailable',
        'Workspace restore staging exceeded admitted destination capacity.'
      );
    }
  }

  // Sanitize staged catalog/catalog.json in S before restoring directory modes so every reader
  // (RuntimeConfig, reload, boot, and Worker supply) sees MCP execution disabled from one truth,
  // while leaving the backup bundle verbatim (design-ws-restore-1222.md:53, review2-n1-2625ed8bb A1).
  const stagedCatalogEntry = verified.manifest.inventory.find(
    (entry) => entry.path === 'catalog/catalog.json'
  );
  if (stagedCatalogEntry) {
    const stagedCatalogPath = join(stageDir, 'catalog', 'catalog.json');
    const stagedCatalogStat = lstatSync(stagedCatalogPath, { throwIfNoEntry: false });
    if (!stagedCatalogStat || !stagedCatalogStat.isFile() || stagedCatalogStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Staged restored Workspace catalog document is missing or unsafe.'
      );
    }
    const sanitizedText = sanitizeRestoredCatalogDocumentJson(
      readCanonicalTextFile(stagedCatalogPath),
      input.workspaceId
    );
    writeCanonicalFileAtomic(
      stagedCatalogPath,
      sanitizedText,
      Buffer.byteLength(sanitizedText, 'utf8'),
      undefined,
      undefined,
      'replace'
    );
    chmodSync(stagedCatalogPath, stagedCatalogEntry.mode);
    syncInstalledFile(stagedCatalogPath);
  }

  const declaredDirs = new Set(verified.manifest.directories.map((dir) => dir.path));
  for (const dir of verified.manifest.directories) {
    const dstDir = join(stageDir, ...dir.path.split('/'));
    ensureCanonicalDirectory(dirname(dstDir));
    if (!lstatSync(dstDir, { throwIfNoEntry: false })) {
      mkdirSync(dstDir, { mode: 0o700 });
    }
  }
  const bottomUpRestoreDirs = [...verified.manifest.directories].sort(
    (a, b) => b.path.length - a.path.length || compareCodeUnits(a.path, b.path)
  );
  for (const dir of bottomUpRestoreDirs) {
    // Keep db/ and evidence/backend writable during DB sanitation while restoring exact modes on user dirs.
    const mode =
      dir.path === 'db' || dir.path === 'content' || dir.path === 'evidence'
        ? dir.mode | 0o700
        : dir.mode;
    chmodSync(join(stageDir, ...dir.path.split('/')), mode);
  }

  for (const layoutDir of REQUIRED_WORKSPACE_LAYOUT_DIRS) {
    if (declaredDirs.has(layoutDir)) continue;
    const dstDir = join(stageDir, layoutDir);
    if (!lstatSync(dstDir, { throwIfNoEntry: false })) {
      mkdirSync(dstDir, { mode: 0o700 });
    }
  }

  syncTreeBottomUpSync(stageDir);
  syncCanonicalDirectory(slotDir);

  return {
    stageDir,
    targetGenPath,
    totalBytes: copiedBytes,
    fileCount: copiedFiles,
  };
}

/**
 * Produces the single-authority restored `catalog/catalog.json` representation during restore
 * staging (design-ws-restore-1222.md:53, review2-n1-2625ed8bb A1/A2, review2-primary-cbe08939a A1):
 * preserves all backed-up entries, versions, Skill/Plugin snapshots, Light App definitions,
 * disabledServerIds, and binding declarations while setting every `mcp.bindings[].enabled = false`
 * so runtime configuration, reload, boot, and Worker package supply all read one catalog truth.
 */
function sanitizeRestoredCatalogDocumentJson(rawText: string, workspaceId: string): string {
  parseLoadedResourceCatalogText(rawText, { kind: 'workspace', workspaceId });
  const rawObj = JSON.parse(rawText) as Record<string, unknown>;
  const rawMcp = rawObj.mcp as Record<string, unknown> | undefined;
  if (!rawMcp || !Array.isArray(rawMcp.bindings)) {
    throw new WorkerTaskError(
      'recovery_required',
      'Restored Workspace catalog document is missing mcp.bindings.'
    );
  }
  const sanitizedObj: Record<string, unknown> = {
    ...rawObj,
    mcp: {
      ...rawMcp,
      bindings: rawMcp.bindings.map((binding) => {
        if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
          throw new WorkerTaskError(
            'recovery_required',
            'Restored Workspace catalog contains an invalid MCP binding entry.'
          );
        }
        return { ...(binding as Record<string, unknown>), enabled: false };
      }),
    },
  };
  const sanitizedText = `${JSON.stringify(sanitizedObj, null, 2)}\n`;
  const verified = parseLoadedResourceCatalogText(sanitizedText, {
    kind: 'workspace',
    workspaceId,
  });
  if (verified.mcp.bindings.some((binding) => binding.enabled)) {
    throw new WorkerTaskError(
      'recovery_required',
      'Restored Workspace catalog failed to disable MCP execution.'
    );
  }
  return sanitizedText;
}

const SANITIZED_CONTENT_BLOB_PATTERN = /^(?:content|evidence\/backend)\/sha256\/[0-9a-f]{64}$/;

/**
 * Verifies the complete placed restored Workspace tree at live root `L` off-Main immediately before
 * W1 commits (review2-n1-b3b95754f A3, A-STO-57): confirms exact post-swap file bytes, digests,
 * modes, directories, clean SQLite generation `nextGeneration` with zero dirty sidecars, zero
 * unexpected files, and complete local reference closure, returning a pinned `placedInventoryDigest`.
 */
function verifyPlacedWorkspaceRestoreSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly w7Revision: number;
  readonly predecessorGeneration: number;
  readonly nextGeneration: number;
  readonly expectedManifestDigest: string;
  readonly expectedPurposes: readonly ServerWorkspaceBackupPurpose[];
}): FileWorkerVerifyPlacedRestoreResult {
  const marker = readDataRootLayoutMarker(input.dataRoot);
  const bundleDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    input.workspaceId,
    input.backupId
  );
  const sealed = verifyServerWorkspaceBackupSealSync({
    bundleDir,
    expectedWorkspaceId: input.workspaceId,
    expectedBackupId: input.backupId,
    expectedDeploymentId: marker.deploymentId,
    expectedPurposes: input.expectedPurposes,
    expectedManifestDigest: input.expectedManifestDigest,
  });

  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const liveStat = lstatSync(liveDir, { bigint: true, throwIfNoEntry: false });
  if (!liveStat || !liveStat.isDirectory() || liveStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Placed restored Workspace root is missing or not a canonical directory.'
    );
  }
  assertCanonicalDirectory(liveDir);
  assertCleanStagedDatabaseTreeSync(liveDir, input.workspaceId, input.nextGeneration);

  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDbAbs = workspaceGenerationPath(
    predecessorDir,
    input.workspaceId,
    input.predecessorGeneration
  );
  const predecessorDbStat = lstatSync(predecessorDbAbs, { bigint: true, throwIfNoEntry: false });
  if (!predecessorDbStat || !predecessorDbStat.isFile() || predecessorDbStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'Predecessor Workspace database is missing at P during placed-restore verification.'
    );
  }

  const rootDev = Number(liveStat.dev);
  const dbAbs = workspaceGenerationPath(liveDir, input.workspaceId, input.nextGeneration);
  const expectedGenRel = relative(liveDir, dbAbs).replaceAll(sep, '/');
  const expectedFiles = new Map(
    sealed.manifest.inventory
      .filter((entry) => entry.path !== PORTABLE_WORKSPACE_DB_RELATIVE_PATH)
      .map((entry) => [entry.path, entry])
  );
  const expectedDirs = new Map(
    sealed.manifest.directories.map((dir) => [
      dir.path,
      dir.path === 'db' || dir.path === 'content' || dir.path === 'evidence'
        ? dir.mode | 0o700
        : dir.mode,
    ])
  );
  const permittedExtraEmptyDirs = new Set<string>(REQUIRED_WORKSPACE_LAYOUT_DIRS);

  const actualFiles: string[] = [];
  const actualDirs = new Map<string, number>();
  const walkPlaced = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name);
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const meta = lstatSync(childAbs);
      if (meta.dev !== rootDev) {
        throw new WorkerTaskError(
          'recovery_required',
          `Placed Workspace crosses a filesystem mount at ${childRel}.`
        );
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Placed Workspace contains a symbolic link: ${childRel}.`
        );
      }
      if (meta.isDirectory()) {
        actualDirs.set(childRel, meta.mode & 0o777);
        walkPlaced(childAbs, childRel);
      } else if (meta.isFile()) {
        actualFiles.push(childRel);
      } else {
        throw new WorkerTaskError(
          'recovery_required',
          `Placed Workspace contains an unsupported special file: ${childRel}.`
        );
      }
    }
  };
  walkPlaced(liveDir, '');

  for (const [dirPath, expectedMode] of expectedDirs) {
    const actualMode = actualDirs.get(dirPath);
    if (actualMode === undefined || actualMode !== expectedMode) {
      throw new WorkerTaskError(
        'recovery_required',
        `Placed Workspace directory missing or mode mismatch: ${dirPath}.`
      );
    }
  }
  for (const dirPath of actualDirs.keys()) {
    if (expectedDirs.has(dirPath)) continue;
    if (permittedExtraEmptyDirs.has(dirPath)) continue;
    if (
      dirPath === 'content/sha256' ||
      dirPath === 'evidence/backend' ||
      dirPath === 'evidence/backend/sha256'
    )
      continue;
    throw new WorkerTaskError(
      'recovery_required',
      `Placed Workspace contains unexpected directory: ${dirPath}.`
    );
  }

  const actualFileSet = new Set(actualFiles);
  if (!actualFileSet.has(expectedGenRel)) {
    throw new WorkerTaskError(
      'recovery_required',
      `Placed Workspace omits selected database generation: ${expectedGenRel}.`
    );
  }

  const verifiedInventory: Array<{
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }> = [];
  let totalBytes = 0;

  for (const [relPath, expected] of expectedFiles) {
    if (!actualFileSet.has(relPath)) {
      throw new WorkerTaskError(
        'recovery_required',
        `Placed restored Workspace omits expected file: ${relPath}.`
      );
    }
    const fileAbs = join(liveDir, ...relPath.split('/'));
    const stat = lstatSync(fileAbs);
    const measured = measureCanonicalFile(fileAbs);
    const expectedMode = isLiveLightAppBackupDbPath(relPath) ? 0o600 : expected.mode;
    if (relPath === 'catalog/catalog.json') {
      const sourceCatalogAbs = join(bundleDir, 'catalog', 'catalog.json');
      const sourceMeasured = measureCanonicalFile(sourceCatalogAbs);
      if (
        sourceMeasured.byteLength !== expected.bytes ||
        sourceMeasured.contentDigest !== expected.sha256
      ) {
        throw new WorkerTaskError(
          'recovery_required',
          'Source backup catalog/catalog.json failed integrity check.'
        );
      }
      const expectedSanitizedText = sanitizeRestoredCatalogDocumentJson(
        readCanonicalTextFile(sourceCatalogAbs),
        input.workspaceId
      );
      const expectedSanitizedBytes = Buffer.from(expectedSanitizedText, 'utf8');
      const expectedSanitizedDigest = `sha256:${sha256Hex(expectedSanitizedBytes)}`;
      if (
        measured.byteLength !== expectedSanitizedBytes.byteLength ||
        measured.contentDigest !== expectedSanitizedDigest ||
        (stat.mode & 0o777) !== expectedMode
      ) {
        throw new WorkerTaskError(
          'recovery_required',
          'Placed restored Workspace catalog/catalog.json failed sanitized integrity check.'
        );
      }
    } else if (
      measured.byteLength !== expected.bytes ||
      measured.contentDigest !== expected.sha256 ||
      (stat.mode & 0o777) !== expectedMode
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Placed restored Workspace file failed integrity check: ${relPath}.`
      );
    }
    verifiedInventory.push({
      path: relPath,
      bytes: measured.byteLength,
      sha256: measured.contentDigest,
    });
    totalBytes += measured.byteLength;
  }

  for (const relPath of actualFiles) {
    if (relPath === expectedGenRel || expectedFiles.has(relPath)) continue;
    if (SANITIZED_CONTENT_BLOB_PATTERN.test(relPath)) {
      const measured = measureCanonicalFile(join(liveDir, ...relPath.split('/')));
      verifiedInventory.push({
        path: relPath,
        bytes: measured.byteLength,
        sha256: measured.contentDigest,
      });
      totalBytes += measured.byteLength;
      continue;
    }
    throw new WorkerTaskError(
      'recovery_required',
      `Placed restored Workspace contains unexpected file: ${relPath}.`
    );
  }

  const dbMeasured = measureCanonicalFile(dbAbs);
  const dbBigStat = lstatSync(dbAbs, { bigint: true });
  verifiedInventory.push({
    path: expectedGenRel,
    bytes: dbMeasured.byteLength,
    sha256: dbMeasured.contentDigest,
  });
  totalBytes += dbMeasured.byteLength;

  verifyWorkspaceTreeLocalReferenceClosureSync({
    treeDir: liveDir,
    workspaceDbPath: dbAbs,
    workspaceId: input.workspaceId,
    filePathSet: actualFileSet,
  });

  verifiedInventory.sort((a, b) => compareCodeUnits(a.path, b.path));
  const placedInventoryDigest = `sha256:${sha256CanonicalJson({
    workspaceId: input.workspaceId,
    generation: input.nextGeneration,
    sourceManifestDigest: sealed.manifestDigest,
    files: verifiedInventory,
  })}`;

  return {
    placedInventoryDigest,
    fileCount: verifiedInventory.length,
    totalBytes,
    placementProof: {
      w7Revision: input.w7Revision,
      sourceManifestDigest: sealed.manifestDigest,
      placedInventoryDigest,
      expectedInventoryFileCount: expectedFiles.size,
      liveDev: liveStat.dev.toString(),
      liveIno: liveStat.ino.toString(),
      dbDev: dbBigStat.dev.toString(),
      dbIno: dbBigStat.ino.toString(),
      dbSize: dbMeasured.byteLength,
      predecessorDbDev: predecessorDbStat.dev.toString(),
      predecessorDbIno: predecessorDbStat.ino.toString(),
    },
  };
}

interface BackupDownloadFileMember {
  readonly path: string;
  readonly fullPath: string;
  readonly bytes: number;
  readonly mode: number;
  readonly sha256: string;
}

interface ActiveBackupDownloadStream {
  readonly files: readonly BackupDownloadFileMember[];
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
function prepareBackupDownloadStreamSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly backupId: string;
  readonly streamId?: string | undefined;
}): FileWorkerBackupDownloadPlan {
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
  const verified = verifyWorkspaceBackupSync({
    dataRoot: input.dataRoot,
    workspaceId: input.workspaceId,
    backupId: input.backupId,
  });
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
  activeBackupDownloadStreams.set(streamId, {
    files,
    openFileIndex: null,
    fd: null,
    before: null,
    hash: null,
    remaining: 0,
    readTotal: 0,
  });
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

function inspectWorkspaceRootGenerationSync(
  dirPath: string,
  workspaceId: string,
  expectedGeneration: number,
  expectedDev: number
): 'absent' | 'intact' | 'other-or-invalid' {
  const stat = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!stat) return 'absent';
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== expectedDev) {
    throw new WorkerTaskError('recovery_required', `Workspace restore path is unsafe: ${dirPath}`);
  }
  assertCanonicalDirectory(dirPath);
  const dbPath = workspaceGenerationPath(dirPath, workspaceId, expectedGeneration);
  const dbStat = lstatSync(dbPath, { throwIfNoEntry: false });
  if (!dbStat) return 'other-or-invalid';
  if (!dbStat.isFile() || dbStat.isSymbolicLink() || dbStat.dev !== expectedDev) {
    throw new WorkerTaskError(
      'recovery_required',
      `Workspace generation file is unsafe: ${dbPath}`
    );
  }
  try {
    verifyPortableSqliteIntegrity(dbPath, 'workspace');
    return 'intact';
  } catch {
    return 'other-or-invalid';
  }
}

function swapWorkspaceRestoreRootsSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly previousGeneration: number;
  readonly nextGeneration: number;
}): FileWorkerSwapWorkspaceRestoreResult {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const wsDev = lstatSync(workspacesDir).dev;
  const slotStat = lstatSync(slotDir, { throwIfNoEntry: false });
  if (!slotStat || !slotStat.isDirectory() || slotStat.isSymbolicLink() || slotStat.dev !== wsDev) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore slot is missing or crosses a filesystem boundary.'
    );
  }
  if (lstatSync(predecessorDir, { throwIfNoEntry: false })) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore predecessor location is already occupied.'
    );
  }
  if (
    inspectWorkspaceRootGenerationSync(
      liveDir,
      input.workspaceId,
      input.previousGeneration,
      wsDev
    ) !== 'intact'
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Live predecessor Workspace root failed integrity check before swap.'
    );
  }
  assertCleanStagedDatabaseTreeSync(stageDir, input.workspaceId, input.nextGeneration);
  syncTreeBottomUpSync(stageDir);

  // Two whole-root atomic renames on the same filesystem, syncing both parents after EACH rename.
  renameSync(liveDir, predecessorDir);
  syncCanonicalDirectory(workspacesDir);
  syncCanonicalDirectory(slotDir);

  renameSync(stageDir, liveDir);
  syncCanonicalDirectory(workspacesDir);
  syncCanonicalDirectory(slotDir);

  return { liveDir, predecessorDir };
}

function inspectAndReverseWorkspaceRestoreSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly predecessorGeneration: number;
  readonly candidateGeneration: number;
}): FileWorkerReverseWorkspaceRestoreResult {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const liveDir = workspaceLiveDir(input.dataRoot, input.workspaceId);
  const stageDir = workspaceRestoreCandidateDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const predecessorDir = workspaceRestorePredecessorDir(
    input.dataRoot,
    input.workspaceId,
    input.w7Revision
  );
  const wsDev = lstatSync(workspacesDir).dev;
  const slotStat = lstatSync(slotDir, { throwIfNoEntry: false });
  if (slotStat) {
    if (!slotStat.isDirectory() || slotStat.isSymbolicLink() || slotStat.dev !== wsDev) {
      throw new WorkerTaskError('recovery_required', 'Workspace restore slot is unsafe.');
    }
    assertCanonicalDirectory(slotDir);
  }

  const livePred = inspectWorkspaceRootGenerationSync(
    liveDir,
    input.workspaceId,
    input.predecessorGeneration,
    wsDev
  );
  const liveCand = inspectWorkspaceRootGenerationSync(
    liveDir,
    input.workspaceId,
    input.candidateGeneration,
    wsDev
  );
  const predAtP = inspectWorkspaceRootGenerationSync(
    predecessorDir,
    input.workspaceId,
    input.predecessorGeneration,
    wsDev
  );
  const stageStat = lstatSync(stageDir, { throwIfNoEntry: false });
  if (
    stageStat &&
    (!stageStat.isDirectory() || stageStat.isSymbolicLink() || stageStat.dev !== wsDev)
  ) {
    throw new WorkerTaskError(
      'recovery_required',
      'Workspace restore candidate directory is unsafe.'
    );
  }
  const hasS = stageStat !== undefined;

  // Layout 1: L holds intact predecessor, P is absent (S absent or privately staged).
  if (livePred === 'intact' && predAtP === 'absent') {
    syncCanonicalDirectory(workspacesDir);
    if (slotStat) syncCanonicalDirectory(slotDir);
    return { outcome: 'predecessor-at-live', hasCandidateStage: hasS };
  }

  // Layout 2: P holds intact predecessor, L is absent, S holds candidate.
  if (predAtP === 'intact' && livePred === 'absent' && liveCand === 'absent' && hasS) {
    renameSync(predecessorDir, liveDir);
    syncCanonicalDirectory(workspacesDir);
    syncCanonicalDirectory(slotDir);
    if (
      inspectWorkspaceRootGenerationSync(
        liveDir,
        input.workspaceId,
        input.predecessorGeneration,
        wsDev
      ) !== 'intact'
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        'Predecessor failed verification after moving P back to L.'
      );
    }
    return { outcome: 'predecessor-at-live', hasCandidateStage: true };
  }

  // Layout 3: P holds intact predecessor, L holds candidate, S is absent.
  if (predAtP === 'intact' && liveCand === 'intact' && !hasS) {
    renameSync(liveDir, stageDir);
    syncCanonicalDirectory(workspacesDir);
    syncCanonicalDirectory(slotDir);

    renameSync(predecessorDir, liveDir);
    syncCanonicalDirectory(workspacesDir);
    syncCanonicalDirectory(slotDir);

    if (
      inspectWorkspaceRootGenerationSync(
        liveDir,
        input.workspaceId,
        input.predecessorGeneration,
        wsDev
      ) !== 'intact'
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        'Predecessor failed verification after restoring Layout 3.'
      );
    }
    return { outcome: 'predecessor-at-live', hasCandidateStage: true };
  }

  // Any other combination is contradictory, missing, or damaged — hold all bytes for inspection.
  throw new WorkerTaskError(
    'recovery_required',
    `Contradictory Workspace restore layout for ${input.workspaceId} at W7 revision ${input.w7Revision}.`
  );
}

/** Read-only safety audit of a victim directory BEFORE any entry is unlinked (no partial damage on hold). */
function auditVerifiedVictimTreeSync(
  victimDir: string,
  expectedParentDev: number,
  workspaceId: string,
  expectedGeneration: number
): void {
  const rootStat = lstatSync(victimDir, { throwIfNoEntry: false });
  if (!rootStat) return;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== expectedParentDev) {
    throw new WorkerTaskError('recovery_required', `Victim directory is unsafe: ${victimDir}`);
  }
  assertCanonicalDirectory(victimDir);

  const victimDbDir = join(victimDir, 'db');
  const victimDbDirStat = lstatSync(victimDbDir, { throwIfNoEntry: false });
  if (victimDbDirStat) {
    if (
      !victimDbDirStat.isDirectory() ||
      victimDbDirStat.isSymbolicLink() ||
      victimDbDirStat.dev !== expectedParentDev
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Victim db directory is unsafe: ${victimDbDir}`
      );
    }
    const expectedBase = relative(
      victimDbDir,
      workspaceGenerationPath(victimDir, workspaceId, expectedGeneration)
    );
    for (const entry of readdirSync(victimDbDir, { withFileTypes: true })) {
      const child = join(victimDbDir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev || meta.isSymbolicLink() || !meta.isFile()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Victim db directory contains unsafe entry: ${entry.name}`
        );
      }
      const matchesExpected =
        entry.name === expectedBase ||
        SQLITE_DIRTY_SIDECAR_SUFFIXES.some((suffix) => entry.name === `${expectedBase}${suffix}`);
      if (!matchesExpected) {
        throw new WorkerTaskError(
          'recovery_required',
          `Victim db directory contains unexpected generation file: ${entry.name}`
        );
      }
    }
  }

  const auditDir = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev) {
        throw new WorkerTaskError('recovery_required', `Victim tree mount crossing at ${child}`);
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Victim tree symlink at ${child}`);
      }
      if (meta.isDirectory()) {
        auditDir(child);
      } else if (!meta.isFile()) {
        throw new WorkerTaskError('recovery_required', `Victim tree special file at ${child}`);
      }
    }
  };
  auditDir(victimDir);
}

/** Safe bottom-up victim removal (never follows symlinks, never crosses mounts, removes `db/` sidecars, DB, and root last). */
function removeVerifiedVictimTreeSync(victimDir: string, expectedParentDev: number): void {
  const rootStat = lstatSync(victimDir, { throwIfNoEntry: false });
  if (!rootStat) return;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== expectedParentDev) {
    throw new WorkerTaskError('recovery_required', `Victim directory is unsafe: ${victimDir}`);
  }
  assertCanonicalDirectory(victimDir);

  const removeDirContents = (dir: string, isRoot: boolean, isDbDir: boolean): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    const deferred: typeof entries = [];
    for (const entry of entries) {
      if (isRoot && entry.name === 'db') {
        deferred.push(entry);
        continue;
      }
      if (isDbDir && !SQLITE_DIRTY_SIDECAR_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
        deferred.push(entry);
        continue;
      }
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev) {
        throw new WorkerTaskError('recovery_required', `Victim tree mount crossing at ${child}`);
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Victim tree symlink at ${child}`);
      }
      if (meta.isDirectory()) {
        removeDirContents(child, false, false);
        rmdirSync(child);
      } else if (meta.isFile()) {
        unlinkSync(child);
      } else {
        throw new WorkerTaskError('recovery_required', `Victim tree special file at ${child}`);
      }
    }
    for (const entry of deferred) {
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev || meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Victim db entry is unsafe: ${child}`);
      }
      if (meta.isDirectory()) {
        removeDirContents(child, false, true);
        rmdirSync(child);
      } else if (meta.isFile()) {
        unlinkSync(child);
      } else {
        throw new WorkerTaskError('recovery_required', `Victim db entry is unsafe: ${child}`);
      }
    }
  };

  removeDirContents(victimDir, true, false);
  rmdirSync(victimDir);
}

/**
 * Inspects published `final` backups and retention closures off-Main to detect any sealed
 * deletion preparation left without W8 for a given `(workspaceId, requestId)` (gaps Part 5).
 */
function inspectWorkspaceDeletionPreparationsSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly requestId: string;
  readonly command: 'workspace.delete' | 'workspace.archive';
}): FileWorkerWorkspaceDeletionPreparationsResult {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const matchingBackupIds: string[] = [];
  const matchingClosureIds: string[] = [];

  const wsBackupsDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'backups',
    'workspaces',
    workspaceId
  );
  const backupsStat = lstatSync(wsBackupsDir, { throwIfNoEntry: false });
  if (backupsStat) {
    if (!backupsStat.isDirectory() || backupsStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Workspace backups parent is not a canonical directory.'
      );
    }
    assertCanonicalDirectory(wsBackupsDir);
    for (const entry of readdirSync(wsBackupsDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        entry.name.startsWith('.') ||
        entry.name.startsWith('workspace-capture-')
      ) {
        continue;
      }
      const manifestPath = join(wsBackupsDir, entry.name, 'manifest.json');
      const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
      if (!manifestStat || !manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
      try {
        const parsed = JSON.parse(readCanonicalTextFile(manifestPath)) as {
          readonly purpose?: unknown;
          readonly request?: { readonly command?: unknown; readonly requestId?: unknown } | null;
        };
        if (
          parsed.purpose === 'final' &&
          parsed.request &&
          parsed.request.command === input.command &&
          parsed.request.requestId === input.requestId
        ) {
          matchingBackupIds.push(entry.name);
        }
      } catch {
        // Unreadable manifest in published backups dir fails closed for deletion preparation inspection.
        throw new WorkerTaskError(
          'recovery_required',
          `Published Workspace backup manifest is unreadable: ${entry.name}`
        );
      }
    }
  }

  const wsClosuresDir = resolveDataRootPath(
    input.dataRoot,
    'server',
    'exports',
    'workspace-closures',
    workspaceId
  );
  const closuresStat = lstatSync(wsClosuresDir, { throwIfNoEntry: false });
  if (closuresStat) {
    if (!closuresStat.isDirectory() || closuresStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        'Workspace closures parent is not a canonical directory.'
      );
    }
    assertCanonicalDirectory(wsClosuresDir);
    for (const entry of readdirSync(wsClosuresDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) {
        continue;
      }
      const manifestPath = join(wsClosuresDir, entry.name, 'workspace-closure.json');
      const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
      if (!manifestStat || !manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
      try {
        const parsed = JSON.parse(readCanonicalTextFile(manifestPath)) as {
          readonly deletionRequestId?: unknown;
        };
        if (parsed.deletionRequestId === input.requestId) {
          matchingClosureIds.push(entry.name);
        }
      } catch {
        throw new WorkerTaskError(
          'recovery_required',
          `Published Workspace deletion closure manifest is unreadable: ${entry.name}`
        );
      }
    }
  }

  return {
    hasMatchingBackup: matchingBackupIds.length > 0,
    hasMatchingClosure: matchingClosureIds.length > 0,
    matchingBackupIds,
    matchingClosureIds,
  };
}

/**
 * Victim-only off-Main reaper for committed W8 and W3 Workspace deletions (gaps Part 5, design §Delete and reap #5).
 * Never sweeps by prefix or infers erasure from a failed existence check: verifies parent, mount,
 * protected W8 backup + closure, and exact retired generation BEFORE unlinking a single byte.
 */
function reapDeletedWorkspaceRootSync(
  input:
    | {
        readonly dataRoot: string;
        readonly workspaceId: string;
        readonly edge: 'W8';
        readonly retiredGeneration: number;
        readonly finalBackupId: string;
        readonly finalManifestDigest: string;
        readonly closureId: string;
        readonly closureDigest: string;
      }
    | {
        readonly dataRoot: string;
        readonly workspaceId: string;
        readonly edge: 'W3';
      }
): FileWorkerReapDeletedWorkspaceRootResult {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId);
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  assertCanonicalDirectory(workspacesDir);
  const wsDev = lstatSync(workspacesDir).dev;

  const liveDir = workspaceLiveDir(input.dataRoot, workspaceId);
  const rootStat = lstatSync(liveDir, { throwIfNoEntry: false });
  if (!rootStat) {
    return { outcome: 'cleaned', removed: false };
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== wsDev) {
    throw new WorkerTaskError('recovery_required', `Deleted Workspace root is unsafe: ${liveDir}`);
  }
  assertCanonicalDirectory(liveDir);

  if (input.edge === 'W8') {
    const marker = readDataRootLayoutMarker(input.dataRoot);
    try {
      verifyServerWorkspaceBackupSealSync({
        bundleDir: resolveDataRootPath(
          input.dataRoot,
          'server',
          'backups',
          'workspaces',
          workspaceId,
          input.finalBackupId
        ),
        expectedWorkspaceId: workspaceId,
        expectedBackupId: input.finalBackupId,
        expectedDeploymentId: marker.deploymentId,
        expectedPurposes: ['final'],
        expectedSourceGeneration: input.retiredGeneration,
        expectedManifestDigest: input.finalManifestDigest,
      });
    } catch (error) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 final backup could not be verified before reaping: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    let closureRoot: string;
    try {
      closureRoot = existingWorkspaceDeletionClosureRoot(
        input.dataRoot,
        workspaceId,
        input.closureId
      );
    } catch (error) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 deletion closure root is unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const closureManifestPath = join(closureRoot, 'workspace-closure.json');
    const closureStat = lstatSync(closureManifestPath, { throwIfNoEntry: false });
    if (!closureStat || !closureStat.isFile() || closureStat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 deletion closure manifest is missing: ${input.closureId}`
      );
    }
    const closureManifestText = readCanonicalTextFile(closureManifestPath);
    const closureManifest = WorkspaceDeletionClosureSchema.parse(JSON.parse(closureManifestText));
    const actualClosureDigest = `sha256:${sha256Hex(closureManifestText)}`;
    if (
      closureManifest.sourceDeploymentId !== marker.deploymentId ||
      closureManifest.sourceWorkspaceId !== workspaceId ||
      closureManifest.closureId !== input.closureId ||
      closureManifest.recoveryBackupId !== input.finalBackupId ||
      closureManifest.recoveryBackupManifestDigest !== input.finalManifestDigest ||
      actualClosureDigest !== input.closureDigest
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Protected W8 deletion closure disagrees with committed W8 original: ${input.closureId}`
      );
    }
  }

  const expectedGen = input.edge === 'W8' ? input.retiredGeneration : 1;
  auditVerifiedVictimTreeSync(liveDir, wsDev, workspaceId, expectedGen);
  removeVerifiedVictimTreeSync(liveDir, wsDev);
  syncCanonicalDirectory(workspacesDir);
  return { outcome: 'cleaned', removed: true };
}

function retireWorkspaceRestoreSlotSync(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly w7Revision: number;
  readonly victim: 'predecessor' | 'candidate';
  readonly expectedGeneration: number;
}): void {
  const workspacesDir = resolveDataRootPath(input.dataRoot, 'workspaces');
  const wsDev = lstatSync(workspacesDir).dev;
  const restoreRoot = join(workspacesDir, WORKSPACE_RESTORE_NAMESPACE_DIR);
  const wsRestoreDir = join(restoreRoot, input.workspaceId);
  const slotDir = workspaceRestoreSlotDir(input.dataRoot, input.workspaceId, input.w7Revision);
  const victimDir =
    input.victim === 'predecessor'
      ? workspaceRestorePredecessorDir(input.dataRoot, input.workspaceId, input.w7Revision)
      : workspaceRestoreCandidateDir(input.dataRoot, input.workspaceId, input.w7Revision);

  const slotStat = lstatSync(slotDir, { throwIfNoEntry: false });
  if (!slotStat) return;
  if (!slotStat.isDirectory() || slotStat.isSymbolicLink() || slotStat.dev !== wsDev) {
    throw new WorkerTaskError('recovery_required', 'Workspace restore slot is unsafe to retire.');
  }
  assertCanonicalDirectory(slotDir);

  const victimStat = lstatSync(victimDir, { throwIfNoEntry: false });
  if (victimStat) {
    if (!victimStat.isDirectory() || victimStat.isSymbolicLink() || victimStat.dev !== wsDev) {
      throw new WorkerTaskError(
        'recovery_required',
        'Restore victim directory is unsafe to retire.'
      );
    }
    // If the db directory still exists inside the victim (not yet partially removed), confirm it does not hold another generation.
    const victimDbDir = join(victimDir, 'db');
    const victimDbDirStat = lstatSync(victimDbDir, { throwIfNoEntry: false });
    if (victimDbDirStat && victimDbDirStat.isDirectory() && !victimDbDirStat.isSymbolicLink()) {
      const expectedBase = relative(
        victimDbDir,
        workspaceGenerationPath(victimDir, input.workspaceId, input.expectedGeneration)
      );
      for (const entry of readdirSync(victimDbDir, { withFileTypes: true })) {
        const matchesExpected =
          entry.name === expectedBase ||
          SQLITE_DIRTY_SIDECAR_SUFFIXES.some((suffix) => entry.name === `${expectedBase}${suffix}`);
        if (!matchesExpected) {
          throw new WorkerTaskError(
            'recovery_required',
            `Restore victim db directory contains unexpected generation file: ${entry.name}`
          );
        }
      }
    }
    removeVerifiedVictimTreeSync(victimDir, wsDev);
    syncCanonicalDirectory(slotDir);
  }

  // Prune empty slot and empty per-Workspace restore parent cleanly.
  if (readdirSync(slotDir).length === 0) {
    rmdirSync(slotDir);
    syncCanonicalDirectory(wsRestoreDir);
  }
  if (
    lstatSync(wsRestoreDir, { throwIfNoEntry: false }) &&
    readdirSync(wsRestoreDir).length === 0
  ) {
    rmdirSync(wsRestoreDir);
    syncCanonicalDirectory(restoreRoot);
  }
}

function listWorkspaceRestoreSlotsSync(input: {
  readonly dataRoot: string;
}): readonly FileWorkerWorkspaceRestoreSlotEntry[] {
  const restoreRoot = resolveDataRootPath(
    input.dataRoot,
    'workspaces',
    WORKSPACE_RESTORE_NAMESPACE_DIR
  );
  const rootStat = lstatSync(restoreRoot, { throwIfNoEntry: false });
  if (!rootStat) return [];
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkerTaskError(
      'recovery_required',
      'workspaces/.restore is not a canonical directory.'
    );
  }
  assertCanonicalDirectory(restoreRoot);
  const slots: FileWorkerWorkspaceRestoreSlotEntry[] = [];
  for (const wsEntry of readdirSync(restoreRoot, { withFileTypes: true }).sort((a, b) =>
    compareCodeUnits(a.name, b.name)
  )) {
    if (!wsEntry.isDirectory() || wsEntry.isSymbolicLink()) continue;
    const wsDir = join(restoreRoot, wsEntry.name);
    for (const revEntry of readdirSync(wsDir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      if (!revEntry.isDirectory() || revEntry.isSymbolicLink()) continue;
      if (!/^[1-9]\d*$/.test(revEntry.name)) continue;
      const w7Revision = Number(revEntry.name);
      const slotDir = join(wsDir, revEntry.name);
      slots.push({
        workspaceId: wsEntry.name,
        w7Revision,
        hasCandidate: Boolean(lstatSync(join(slotDir, 'candidate'), { throwIfNoEntry: false })),
        hasPredecessor: Boolean(lstatSync(join(slotDir, 'predecessor'), { throwIfNoEntry: false })),
      });
    }
  }
  return slots;
}

function atomicWrite(path: string, content: string | Uint8Array): void {
  const byteLength = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
  writeCanonicalFileAtomic(path, content, byteLength, undefined, undefined, 'replace');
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

    case 'verify-workspace-backup': {
      return verifyWorkspaceBackupSync(request);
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
      return verifyPlacedWorkspaceRestoreSync(request);
    }

    case 'read-workspace-config-files': {
      return readWorkspaceConfigFilesSync(request);
    }

    case 'prepare-backup-download-stream': {
      return prepareBackupDownloadStreamSync(request);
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

    case 'inspect-workspace-deletion-preparations': {
      return inspectWorkspaceDeletionPreparationsSync(request);
    }

    case 'reap-deleted-workspace-root': {
      return reapDeletedWorkspaceRootSync(request);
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
