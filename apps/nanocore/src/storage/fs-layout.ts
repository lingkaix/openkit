import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isRegisteredRequiredFeature,
  parseRecordEnvelope,
  REQUIRED_FEATURE_REGISTRY,
  type RequiredFeatureId,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  isEntityId,
  readRetainedV1,
  WorkOwnerSchema,
} from '@openkit/protocol';
import {
  ensureCanonicalDirectory,
  ensureLayoutDirectory,
  readLayoutDirectory,
  syncCanonicalDirectory,
  writeCanonicalFileAtomic,
} from '@openkit/storage';
import { assertScopeAdmitted, isScopeAdmitted, refuseScope } from '../bootstrap/readiness.js';
import { BootConfigError } from '../config/mode.js';
import type { ReleaseWorkerImageResolution } from '../diagnostics/release-identity.js';
import {
  ServerOwnerAdmissionError,
  SPLIT_STORAGE_DB_PATHS,
  type SplitStorageOwner,
} from './migrate.js';

/** A supported foreign record owner violates the shared boundary, not only local record semantics. */
export class WorkOwnershipViolationError extends Error {
  /** Creates the strict cross-owner refusal without exposing record content. */
  constructor(recordHome: string) {
    super(`DATA_ROOT record ownership violation in ${recordHome}.`);
    this.name = 'WorkOwnershipViolationError';
  }
}

/**
 * Rejects supported work ownership that crosses its physical Workspace home.
 * Missing or unsupported owner shapes remain the local record reader's responsibility.
 * @param record Canonical Thread or Turn after envelope support validation.
 * @param workspaceId Workspace selected by the canonical path, not by record content.
 * @throws WorkOwnershipViolationError for a valid Server or different Workspace owner.
 */
export function assertWorkspaceWorkOwner(record: unknown, workspaceId: string): void {
  const parsed = WorkOwnerSchema.safeParse(
    typeof record === 'object' && record !== null && 'owner' in record ? record.owner : undefined
  );
  if (
    parsed.success &&
    (parsed.data.kind !== 'workspace' || parsed.data.workspaceId !== workspaceId)
  ) {
    throw new WorkOwnershipViolationError(`Workspace ${workspaceId}`);
  }
}

const CONFIG_TEMPLATE_SUFFIXES = {
  providers: '.provider.jsonc',
  agents: '.agent.jsonc',
} as const;
/** Provider templates copied as `.example` so they stay discoverable without becoming active first-boot profiles. */
const EXAMPLE_PROVIDER_TEMPLATE_FILES = new Set([
  'openai-compatible-custom.provider.jsonc',
  'openai-flagship.provider.jsonc',
  'openai-codex-subscription.provider.jsonc',
]);
const DATA_ROOT_LAYOUT_VERSION = 1;
const DATA_ROOT_SUPPORTED_CANONICAL_RECORD_TYPES = new Set([
  'data-root-backup',
  'source',
  'thread',
  'workspace-deletion-closure',
  'workspace-export',
]);

/**
 * Paths created by ensureLayout.
 */
export interface FsLayoutPaths {
  /** Data root directory. */
  root: string;
  /** Config directory. */
  config: string;
  /** Provider profile directory. */
  providers: string;
  /** Agent manifest directory. */
  agents: string;
  /** Users root directory. */
  users: string;
  /** Owner-independent Workspace root directory. */
  workspaces: string;
  /** Local-mode runtime data directory. */
  local: string;
  /** Server-mode runtime data directory. */
  server: string;
  /** Server-owned file storage directory. */
  serverFiles: string;
  /** Server-owned SQLite directory. */
  serverDb: string;
  /** Server-owned logs directory. */
  serverLogs: string;
  /** Server-owned evidence directory. */
  serverEvidence: string;
  /** Server-owned export directory. */
  serverExports: string;
  /** Server-owned runtime output directory. */
  serverRuntime: string;
  /** Server-owned resolved config snapshot directory. */
  serverRuntimeConfig: string;
  /** Server-owned agent runtime output directory. */
  serverRuntimeAgents: string;
  /** Server-owned runtime session directory. */
  serverRuntimeSessions: string;
  /** Server-owned migration artifact directory. */
  serverMigrations: string;
  /** Server-owned vendored metadata directory. */
  serverVendor: string;
  /** Versioned models.dev metadata directory. */
  serverModelsDev: string;
  /** Runtime logs directory. */
  logs: string;
}

/** Version marker stored in the server-owned data-root layout file. */
export interface DataRootLayoutMarker {
  /** Marker schema version. */
  schemaVersion: 1;
  /** DATA_ROOT layout version supported by this build. */
  layoutVersion: typeof DATA_ROOT_LAYOUT_VERSION;
  /** Deployment id used for export and backup lineage. */
  deploymentId: string;
  /** Previous deployment id when this data root was moved to a new deployment. */
  predecessorDeploymentId?: string;
}

/**
 * Paths created for one user subtree.
 */
export interface UserLayoutPaths {
  /** User root directory. */
  root: string;
  /** User-owned file directory. */
  files: string;
  /** User-owned durable data directory. */
  data: string;
  /** User-owned SQLite directory. */
  db: string;
  /** User-owned log directory. */
  logs: string;
  /** User-scoped config directory. */
  config: string;
}

/**
 * Paths created for one workspace subtree.
 */
export interface WorkspaceLayoutPaths {
  /** Workspace root directory. */
  root: string;
  /** Workspace-owned file directory. */
  files: string;
  /** Workspace-owned SQLite directory. */
  db: string;
  /** Workspace-owned log directory. */
  logs: string;
  /** Workspace NanoCore log directory. */
  logsNanocore: string;
  /** Workspace worker log directory. */
  logsWorker: string;
  /** Workspace-scoped config directory. */
  config: string;
  /** Workspace artifacts directory. */
  artifacts: string;
  /** Workspace knowledge directory. */
  knowledge: string;
  /** Workspace runtime output directory. */
  runtime: string;
  /** Workspace launch runtime directory. */
  runtimeLaunches: string;
  /** Workspace evidence directory. */
  evidence: string;
  /** Workspace backend evidence directory. */
  evidenceBackend: string;
  /** Workspace derived indexes directory. */
  indexes: string;
  /** Workspace catalog metadata and snapshot root. */
  catalog: string;
  /** Immutable Skill snapshot root. */
  catalogSkillSnapshots: string;
  /** Immutable plugin snapshot root. */
  catalogPluginSnapshots: string;
  /** Mutable MCP package-data root. */
  catalogMcpData: string;
  /** Workspace Light App inventory root. */
  lightApps: string;
}

/**
 * Creates the target ownership-scoped data-root directory skeleton.
 *
 * The layout guarantees `config/`, `config/providers/`, `config/agents/`,
 * server-owned runtime directories, target server database ownership, the
 * implicit local user skeleton, owner-independent `workspaces/`, `local/`, and `logs/`.
 *
 * @param root Data root directory to initialize.
 * @returns Absolute or relative paths for the created layout.
 */
export interface EnsureLayoutOptions {
  readonly releaseWorkerImage?: ReleaseWorkerImageResolution | undefined;
  /**
   * When `false`, initializes the directory tree and `server/layout.json` without creating legacy
   * `config/server.jsonc` templates (used for fresh S2 SQLite roots). Defaults to `true`.
   */
  readonly seedLegacyConfigTemplates?: boolean | undefined;
}

export function ensureLayout(root: string, options?: EnsureLayoutOptions): FsLayoutPaths {
  const paths = ensureLayoutDirectories(root, options);
  // A visible marker may remain after a failed publication acknowledgement.
  syncCanonicalDirectory(paths.server);
  verifyNoLegacyOwnershipViolations(root);
  verifyCanonicalDatabaseOwnership(root);
  verifyCanonicalRecordEnvelopeSupport(root);
  return paths;
}

/**
 * Creates the data-root directories and templates without walking stored records.
 *
 * Boot and stopped-process migration own tree verification; request callers only prepare their directories.
 *
 * @param root Data root directory to initialize.
 * @returns Paths for the initialized layout.
 */
export function ensureLayoutDirectories(
  root: string,
  options: EnsureLayoutOptions | undefined
): FsLayoutPaths {
  const serverRoot = resolveDataRootPath(root, 'server');
  const paths: FsLayoutPaths = {
    root,
    config: resolveDataRootPath(root, 'config'),
    providers: resolveDataRootPath(root, 'config', 'providers'),
    agents: resolveDataRootPath(root, 'config', 'agents'),
    users: resolveDataRootPath(root, 'users'),
    workspaces: resolveDataRootPath(root, 'workspaces'),
    local: resolveDataRootPath(root, 'local'),
    server: serverRoot,
    serverFiles: join(serverRoot, 'files'),
    serverDb: join(serverRoot, 'db'),
    serverLogs: join(serverRoot, 'logs'),
    serverEvidence: join(serverRoot, 'evidence'),
    serverExports: join(serverRoot, 'exports'),
    serverRuntime: join(serverRoot, 'runtime'),
    serverRuntimeConfig: join(serverRoot, 'runtime', 'config'),
    serverRuntimeAgents: join(serverRoot, 'runtime', 'agents'),
    serverRuntimeSessions: join(serverRoot, 'runtime', 'sessions'),
    serverMigrations: join(serverRoot, 'migrations'),
    serverVendor: join(serverRoot, 'vendor'),
    serverModelsDev: join(serverRoot, 'vendor', 'models.dev'),
    logs: resolveDataRootPath(root, 'logs'),
  };

  ensureDataRootLayoutMarker(root, options);

  for (const path of Object.values(paths).filter(
    (path) => path !== paths.root && path !== paths.server
  )) {
    ensureLayoutDirectory(path);
  }

  return paths;
}

/**
 * Supplies initial configuration templates only during first initialization before DATA_ROOT/server/layout.json exists.
 *
 * @param root Data root directory to prepare for config loading.
 */
export function ensureConfigTemplateSurface(
  root: string,
  options?: { readonly releaseWorkerImage: ReleaseWorkerImageResolution }
): void {
  const configRoot = resolveDataRootPath(root, 'config');
  const providersRoot = join(configRoot, 'providers');
  const agentsRoot = join(configRoot, 'agents');

  // Config setup can run before the marker writer and create its Data Root ancestors.
  ensureCanonicalDirectory(resolve(root), 0o777, 'retry-creation');
  for (const path of [configRoot, providersRoot, agentsRoot]) {
    ensureLayoutDirectory(path);
  }

  if (existsSync(dataRootLayoutMarkerPath(root))) return;
  copyRootConfigTemplates(configRoot);
  copyFirstInitRootConfigTemplate(configRoot, 'model-presets.jsonc');
  copyConfigTemplates(providersRoot, 'providers');
  copyConfigTemplates(agentsRoot, 'agents', options?.releaseWorkerImage);
}

/**
 * Reads the data-root layout marker.
 *
 * @param root Data root directory.
 * @returns Parsed layout marker.
 * @throws Error when the marker is missing, malformed, or unsupported.
 */
export function readDataRootLayoutMarker(root: string): DataRootLayoutMarker {
  const markerPath = dataRootLayoutMarkerPath(root);
  const bytes = readFileSync(markerPath);
  let marker: unknown;
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    marker = JSON.parse(raw);
  } catch {
    marker = undefined;
  }

  if (
    typeof marker === 'object' &&
    marker !== null &&
    'schemaVersion' in marker &&
    marker.schemaVersion === 1 &&
    'layoutVersion' in marker &&
    marker.layoutVersion === DATA_ROOT_LAYOUT_VERSION &&
    'deploymentId' in marker &&
    isEntityId('dep', marker.deploymentId) &&
    (!('predecessorDeploymentId' in marker) ||
      (isEntityId('dep', marker.predecessorDeploymentId) &&
        marker.predecessorDeploymentId !== marker.deploymentId))
  ) {
    return marker as DataRootLayoutMarker;
  }

  throw new BootConfigError(
    'data_root_layout_unsupported',
    `The deployment marker at ${markerPath} cannot be read by this release: it is malformed or uses an unsupported format. Nothing in it was changed. If this deployment was started with a different release, stop this container and start the release used before. If not, the marker or the Data Root content may be damaged: keep the deployment stopped and restore the latest backup, as "Backup And Restore" in the operations reference describes.`
  );
}

/**
 * Creates the canonical subtree for one user.
 *
 * @param root Data root directory.
 * @param userId User id whose subtree should exist.
 * @returns Paths created for the user subtree.
 */
export function ensureUserLayout(root: string, userId: string): UserLayoutPaths {
  assertScopeAdmitted(root, 'user', userId);
  const userRoot = resolveDataRootPath(root, 'users', userId);
  const paths: UserLayoutPaths = {
    root: userRoot,
    files: join(userRoot, 'files'),
    data: join(userRoot, 'data'),
    db: join(userRoot, 'db'),
    logs: join(userRoot, 'logs'),
    config: join(userRoot, 'config'),
  };

  ensureLayoutDirectory(root, true);
  ensureLayoutDirectory(resolveDataRootPath(root, 'users'));
  for (const path of Object.values(paths)) {
    ensureLayoutDirectory(path);
  }

  return paths;
}

/**
 * Creates only the root directories and canonical subtree for one workspace without walking records.
 *
 * @param root Data root directory.
 * @param workspaceId Workspace id whose subtree should exist.
 * @returns Paths created for the workspace subtree.
 */
export function ensureWorkspaceLayout(root: string, workspaceId: string): WorkspaceLayoutPaths {
  assertScopeAdmitted(root, 'workspace', workspaceId);
  ensureLayoutDirectory(root, true);
  ensureLayoutDirectory(resolveDataRootPath(root, 'workspaces'));
  return ensureWorkspaceLayoutRoot(resolveDataRootPath(root, 'workspaces', workspaceId));
}

/**
 * Creates the canonical subtree under an already resolved workspace root.
 *
 * @param workspaceRoot Workspace root directory.
 * @returns Paths created for the workspace subtree.
 */
export function ensureWorkspaceLayoutRoot(workspaceRoot: string): WorkspaceLayoutPaths {
  const paths: WorkspaceLayoutPaths = {
    root: workspaceRoot,
    files: join(workspaceRoot, 'files'),
    db: join(workspaceRoot, 'db'),
    logs: join(workspaceRoot, 'logs'),
    logsNanocore: join(workspaceRoot, 'logs', 'nanocore'),
    logsWorker: join(workspaceRoot, 'logs', 'worker'),
    config: join(workspaceRoot, 'config'),
    artifacts: join(workspaceRoot, 'artifacts'),
    knowledge: join(workspaceRoot, 'knowledge'),
    runtime: join(workspaceRoot, 'runtime'),
    runtimeLaunches: join(workspaceRoot, 'runtime', 'launches'),
    evidence: join(workspaceRoot, 'evidence'),
    evidenceBackend: join(workspaceRoot, 'evidence', 'backend'),
    indexes: join(workspaceRoot, 'indexes'),
    catalog: join(workspaceRoot, 'catalog'),
    catalogSkillSnapshots: join(workspaceRoot, 'catalog', 'skill-snapshots'),
    catalogPluginSnapshots: join(workspaceRoot, 'catalog', 'plugin-snapshots'),
    catalogMcpData: join(workspaceRoot, 'catalog', 'mcp-data'),
    lightApps: join(workspaceRoot, 'light-apps'),
  };

  ensureLayoutDirectory(paths.root, true);
  for (const path of Object.values(paths).slice(1)) {
    ensureLayoutDirectory(path);
  }

  return paths;
}

/** Resolves the canonical User Memory root without creating or repairing retained storage. */
export function userMemoryRoot(root: string, userId: string): string {
  if (!isEntityId('usr', userId))
    throw new Error('Canonical User identity is required for Memory storage.');
  return resolveDataRootPath(root, 'users', userId, 'memory');
}

/** Resolves current-deployment Server Knowledge without creating or repairing retained storage. */
export function serverKnowledgeRoot(root: string): string {
  return resolveDataRootPath(root, 'server', 'knowledge');
}

/**
 * Resolves the server-scope Core SQLite file path.
 *
 * @param root Data root directory.
 * @returns Absolute path to the server-owned Core SQLite file.
 */
export function coreDbPath(root: string): string {
  return join(resolveDataRootPath(root, 'server', 'db'), 'core.sqlite');
}

/**
 * Resolves one user-scope SQLite file path.
 *
 * @param root Data root directory.
 * @param userId User id that owns the database.
 * @returns Absolute path to the user-owned SQLite file.
 */
export function userDbPath(root: string, userId: string): string {
  return join(resolveDataRootPath(root, 'users', userId, 'db'), 'user.sqlite');
}

/**
 * Resolves one workspace-scope SQLite file path.
 *
 * @param root Data root directory.
 * @param workspaceId Workspace id that owns the database.
 * @returns Absolute path to the workspace-owned SQLite file.
 */
export function workspaceDbPath(root: string, workspaceId: string): string {
  const workspaceRoot = resolveDataRootPath(root, 'workspaces', workspaceId);
  return resolveWorkspaceDatabase(workspaceRoot, workspaceId, root);
}

type WorkspaceGenerationReader = (
  dataRoot: string,
  workspaceId: string
) => { readonly generation: number | null; readonly state: string } | undefined;

let readSelectedWorkspaceGeneration: WorkspaceGenerationReader | undefined;

/** Binds the Core reader during database owner initialization. This stores no Workspace facts. */
export function bindWorkspaceGenerationReader(read: WorkspaceGenerationReader): void {
  if (readSelectedWorkspaceGeneration && readSelectedWorkspaceGeneration !== read)
    throw new Error('Workspace generation reader already has an owner.');
  readSelectedWorkspaceGeneration = read;
}

/**
 * The public two-value view describes the selected Workspace. A private image has
 * no published lifecycle. This projection never authorizes use of the Workspace.
 */
export function workspaceProductStatus(
  workspaceRoot: string,
  workspaceId: string
): 'active' | 'archived' {
  const dataRoot = dirname(dirname(workspaceRoot));
  return workspaceRoot === join(dataRoot, 'workspaces', workspaceId) &&
    readSelectedWorkspaceGeneration?.(dataRoot, workspaceId)?.state === 'archived'
    ? 'archived'
    : 'active';
}

/** Check the Core selection at the point of use, including the generation of a borrowed file. */
export function isActiveWorkspaceGeneration(
  dataRoot: string,
  workspaceId: string,
  databasePath?: string
) {
  const current = readSelectedWorkspaceGeneration?.(dataRoot, workspaceId);
  return (
    current?.state === 'active' &&
    current.generation !== null &&
    (databasePath === undefined ||
      resolve(databasePath) ===
        workspaceGenerationPath(
          resolve(dataRoot, 'workspaces', workspaceId),
          workspaceId,
          current.generation
        ))
  );
}

/** Interprets a missing registry only for private provisioning or an isolated portable image. */
function resolveWorkspaceDatabase(
  workspaceRoot: string,
  workspaceId: string,
  dataRoot?: string,
  portable = false
): string {
  if (dataRoot && !readSelectedWorkspaceGeneration)
    throw new Error('Workspace generation reader is unavailable.');
  const selected = dataRoot ? readSelectedWorkspaceGeneration!(dataRoot, workspaceId) : undefined;
  if (selected?.generation === null) throw new Error('Workspace has no published database.');
  if (!selected && portable) {
    if (!dataRoot) return join(workspaceRoot, 'db', 'workspace.sqlite');
    try {
      // A provisioned Data Root may have a private first generation before its registry commit.
      readDataRootLayoutMarker(dataRoot);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      return join(workspaceRoot, 'db', 'workspace.sqlite');
    }
  }
  return workspaceGenerationPath(workspaceRoot, workspaceId, selected?.generation ?? 1);
}

/** Names a fresh generation inside the exact Workspace database directory. */
export function workspaceGenerationPath(
  workspaceRoot: string,
  workspaceId: string,
  generation: number
) {
  if (!Number.isSafeInteger(generation) || generation < 1)
    throw new Error('Workspace database generation is invalid.');
  return join(workspaceRoot, 'db', `ws_${workspaceId}.gen_${generation}.sqlite`);
}

/**
 * Returns the server-owned data-root layout marker path.
 *
 * @param root Data root directory.
 * @returns Marker file path.
 */
function dataRootLayoutMarkerPath(root: string): string {
  return join(resolveDataRootPath(root, 'server'), 'layout.json');
}

/**
 * Creates or verifies the data-root layout marker.
 *
 * @param root Data root directory.
 */
function ensureDataRootLayoutMarker(root: string, options?: EnsureLayoutOptions): void {
  const markerPath = dataRootLayoutMarkerPath(root);

  const markerExists = existsSync(markerPath);
  if (!markerExists) {
    verifyNoLegacyRootCore(root);
    const ownerDbDirectory = dirname(coreDbPath(root));
    if (readLayoutDirectory(ownerDbDirectory).some((entry) => entry.name === 'core.sqlite')) {
      throw new BootConfigError(
        'data_root_layout_unsupported',
        'A deployment with an existing Core database must have a valid DATA_ROOT layout marker.'
      );
    }
  }

  ensureCanonicalDirectory(dirname(markerPath), 0o777, 'retry-creation');
  if (markerExists) readDataRootLayoutMarker(root);
  // Direct layout initialization also supplies legacy templates unless opted out for fresh S2 roots.
  const seedLegacyTemplates = options?.seedLegacyConfigTemplates ?? true;
  if (seedLegacyTemplates) {
    ensureConfigTemplateSurface(
      root,
      options?.releaseWorkerImage ? { releaseWorkerImage: options.releaseWorkerImage } : undefined
    );
  }
  if (!markerExists) {
    // A retry can see files whose directory entries were not acknowledged.
    if (seedLegacyTemplates) {
      const config = resolveDataRootPath(root, 'config');
      syncCanonicalDirectory(join(config, 'providers'));
      syncCanonicalDirectory(join(config, 'agents'));
      syncCanonicalDirectory(config);
    }
    writeBootLayoutMarker(markerPath);
  }
}

/** Commits the fresh deployment marker with native create permissions. */
function writeBootLayoutMarker(markerPath: string): void {
  const marker: DataRootLayoutMarker = {
    schemaVersion: 1,
    layoutVersion: DATA_ROOT_LAYOUT_VERSION,
    deploymentId: createDataRootDeploymentId(),
  };
  const text = `${JSON.stringify(marker, null, 2)}\n`;
  writeCanonicalFileAtomic(
    markerPath,
    text,
    Buffer.byteLength(text),
    undefined,
    undefined,
    'replace'
  );
}

/**
 * Creates one unique data-root deployment identity.
 *
 * @returns Deployment id with the canonical OpenKit prefix and a shared UUIDv7.
 */
function createDataRootDeploymentId(): string {
  return allocateEntityId('dep');
}

/** Refuses the retired unscoped Core placement before marker publication or ordinary layout use. */
function verifyNoLegacyRootCore(root: string): void {
  const rootCoreDb = resolveDataRootPath(root, 'core.sqlite');
  if (existsSync(rootCoreDb)) {
    throw new Error(`Unsupported legacy root core database: ${rootCoreDb}`);
  }
}

/**
 * Fails closed on legacy paths that violate the ownership-scoped baseline.
 *
 * @param root Data root directory.
 * @throws Error when a known legacy ownership path is present.
 */
function verifyNoLegacyOwnershipViolations(root: string): void {
  verifyNoLegacyRootCore(root);

  const usersRoot = resolveDataRootPath(root, 'users');
  if (!existsSync(usersRoot)) {
    return;
  }

  for (const userId of listChildDirectories(usersRoot)) {
    const workspacesRoot = resolveDataRootPath(root, 'users', userId, 'workspaces');

    if (!existsSync(workspacesRoot)) {
      continue;
    }

    for (const workspaceId of listChildDirectories(workspacesRoot)) {
      const legacyStoreSnapshot = join(workspacesRoot, workspaceId, 'store.json');

      if (existsSync(legacyStoreSnapshot)) {
        throw new Error(`Unsupported legacy workspace store snapshot: ${legacyStoreSnapshot}`);
      }

      const legacyMemory = resolveDataRootPath(
        root,
        'users',
        userId,
        'workspaces',
        workspaceId,
        'memory'
      );

      if (existsSync(legacyMemory)) {
        throw new Error(`Unsupported legacy workspace memory directory: ${legacyMemory}`);
      }
    }

    throw new Error(`Unsupported owner-nested Workspace tree: ${workspacesRoot}`);
  }
}

/**
 * Reads a path inside a Workspace that a restore keeps beside its place.
 *
 * @param reportPath Path below the data root.
 * @returns The Workspace and the path inside it, or null for every other path.
 */
function workspaceSetAside(reportPath: string): { workspaceId: string; path: string } | null {
  const [, workspaceId, path] =
    /^workspaces\/\.restore\/([^/]+)\/[1-9]\d*\/(?:candidate|predecessor)\/(.+)$/.exec(
      reportPath
    ) ?? [];
  return path && isEntityId('ws', workspaceId) ? { workspaceId: workspaceId!, path } : null;
}

/**
 * Fails closed when canonical SQLite filenames appear outside their owner scope.
 *
 * @param root Data root directory.
 * @throws Error when a canonical database file is found in the wrong scope.
 */
function verifyCanonicalDatabaseOwnership(root: string): void {
  for (const path of listDescendantFiles(root)) {
    const placed = toDataRootReportPath(root, path);
    // A restore that a stop of Core interrupted leaves whole Workspaces beside their place. Each
    // follows the layout of its own Workspace; the recovery of the start puts one of them back.
    const set = workspaceSetAside(placed);
    const reportPath = set ? `workspaces/${set.workspaceId}/${set.path}` : placed;

    if (path.endsWith(`${sep}core.sqlite`) && reportPath !== 'server/db/core.sqlite') {
      throw new Error(`DATA_ROOT database ownership violation: ${placed}`);
    }

    if (
      path.endsWith(`${sep}user.sqlite`) &&
      !/^users\/[^/]+\/db\/user\.sqlite$/.test(reportPath)
    ) {
      throw new Error(`DATA_ROOT database ownership violation: ${placed}`);
    }

    const generation = /(?:^|\/)ws_(ws_[^/]+)\.gen_([1-9]\d*)\.sqlite$/.exec(reportPath);
    if (
      generation &&
      reportPath !==
        `workspaces/${generation[1]}/db/ws_${generation[1]}.gen_${generation[2]}.sqlite`
    )
      throw new Error(`DATA_ROOT database ownership violation: ${placed}`);

    if (path.endsWith(`${sep}workspace.sqlite`)) {
      const snapshot =
        /^server\/backups\/workspaces\/([^/]+)\/([^/]+)\/db\/workspace\.sqlite$/.exec(reportPath);
      // The backup owner verifies this portable member before use. Boot does not open it as authority.
      if (snapshot && isEntityId('ws', snapshot[1]) && isEntityId('wsbak', snapshot[2])) continue;
      // An interrupted backup/delete staging tree is reaped by boot preparation once the Data Root lock is held.
      const interruptedStaging =
        /^server\/backups\/workspaces\/([^/]+)\/workspace-capture-[^/]+\//.exec(reportPath);
      if (interruptedStaging && isEntityId('ws', interruptedStaging[1])) continue;
      if (!/^workspaces\/[^/]+\/db\/workspace\.sqlite$/.test(reportPath))
        throw new Error(`DATA_ROOT database ownership violation: ${placed}`);
    }
  }
}

/** A record that this release cannot read, with the first feature that it needs and Core lacks. */
export interface UnsupportedRecord {
  readonly requiredFeature?: string;
}

/**
 * Fails closed when canonical record envelopes require unsupported reader behavior.
 *
 * @param root Data root directory.
 * @throws Error when a canonical envelope uses an unknown family or unsupported feature.
 */
function verifyCanonicalRecordEnvelopeSupport(root: string): void {
  for (const path of listDescendantFiles(root)) {
    const reportPath = toDataRootReportPath(root, path);
    // A copy that a restore did not finish can hold half a record. It is not the Workspace. What was
    // the Workspace is checked when the restore is undone.
    if (workspaceSetAside(reportPath)) continue;
    const found = unsupportedRecordIn(path, reportPath);
    if (!found) continue;
    const owner = /^(workspaces|users)\/([^/]+)\//.exec(reportPath);
    if (!owner) {
      throw new Error(
        `DATA_ROOT unsupported requiredFeatures or canonical record family in ${reportPath}: ${errorMessage(found.cause)}`,
        { cause: found.cause }
      );
    }
    refuseScope(root, {
      scope: owner[1] === 'workspaces' ? 'workspace' : 'user',
      id: owner[2]!,
      check: 'layout',
      ...found.record,
    });
  }
}

/** Finds a record of one Workspace that keeps it closed, with the same rule as the start of Core. */
export function findUnsupportedWorkspaceRecord(
  root: string,
  workspaceId: string
): UnsupportedRecord | null {
  for (const path of listDescendantFiles(join(root, 'workspaces', workspaceId), root)) {
    const found = unsupportedRecordIn(path, toDataRootReportPath(root, path));
    if (found) return found.record;
  }
  return null;
}

function unsupportedRecordIn(
  path: string,
  reportPath: string
): { readonly record: UnsupportedRecord; readonly cause: unknown } | null {
  if (!reportPath.endsWith('.json')) return null;
  const record = readJsonRecord(path);
  const turnHome = /^workspaces\/([^/]+)\/threads\/[^/]+\/turns\/[^/]+\/turn\.json$/.exec(
    reportPath
  );
  if (!turnHome && !isRecordEnvelopeCandidate(record)) return null;

  try {
    if (turnHome) {
      const turn = readRetainedV1(record, (value) => value);
      assertWorkspaceWorkOwner(turn, turnHome[1]!);
      return null;
    }
    const envelope = parseRecordEnvelope(record, {
      supportedFeatures: Object.keys(REQUIRED_FEATURE_REGISTRY) as RequiredFeatureId[],
    });
    if (!DATA_ROOT_SUPPORTED_CANONICAL_RECORD_TYPES.has(envelope.recordType)) {
      throw new Error(`Unsupported canonical record family: ${envelope.recordType}`);
    }
    const threadHome = /^workspaces\/([^/]+)\/threads\/[^/]+\/thread\.json$/.exec(reportPath);
    if (envelope.recordType === 'thread' && threadHome) {
      assertWorkspaceWorkOwner(record, threadHome[1]!);
    }
    return null;
  } catch (error) {
    if (error instanceof WorkOwnershipViolationError) throw error;
    // Carry only a canonical feature identifier, never parser text or other retained content.
    const requiredFeature =
      isRecordEnvelopeCandidate(record) && Array.isArray(record.requiredFeatures)
        ? record.requiredFeatures.find(
            (feature): feature is string =>
              typeof feature === 'string' &&
              /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/.test(feature) &&
              !isRegisteredRequiredFeature(feature)
          )
        : undefined;
    return { record: requiredFeature === undefined ? {} : { requiredFeature }, cause: error };
  }
}

/**
 * Reads a JSON record from disk.
 *
 * @param path JSON file path.
 * @returns Parsed JSON value, or null when the file is not valid JSON.
 */
function readJsonRecord(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Checks whether a parsed JSON value has the common canonical envelope shape.
 *
 * @param value Parsed JSON value.
 * @returns True when the value should be handled as a canonical record envelope.
 */
function isRecordEnvelopeCandidate(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'schemaVersion' in value &&
    'recordType' in value &&
    'id' in value &&
    'ownerScope' in value &&
    'lineage' in value &&
    'requiredFeatures' in value
  );
}

/**
 * Returns a readable error message.
 *
 * @param error Unknown thrown value.
 * @returns Error message string.
 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Lists direct child directory names in stable order.
 *
 * @param path Parent path.
 * @returns Child directory names.
 */
function listChildDirectories(path: string): string[] {
  const directories: string[] = [];

  for (const entry of readLayoutDirectory(path)) {
    const entryPath = join(path, entry.name);

    if (entry.isSymbolicLink()) {
      throw new Error(`DATA_ROOT layout must not contain a symbolic link: ${entryPath}`);
    }
    if (entry.isDirectory()) {
      directories.push(entry.name);
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(`DATA_ROOT layout contains an unsupported entry: ${entryPath}`);
    }
  }

  return directories.sort();
}

/**
 * Lists descendant file paths in stable order.
 *
 * @param path Root path to scan.
 * @returns Descendant file paths.
 */
function listDescendantFiles(path: string, dataRoot: string = path): string[] {
  const files: string[] = [];

  for (const entry of readLayoutDirectory(path).sort((left, right) =>
    compareCodeUnits(left.name, right.name)
  )) {
    const childPath = join(path, entry.name);

    if (entry.isSymbolicLink()) {
      throw new Error(`DATA_ROOT layout must not contain a symbolic link: ${childPath}`);
    }
    if (entry.isDirectory()) {
      const owner = /^(workspaces|users)\/([^/]+)$/.exec(toDataRootReportPath(dataRoot, childPath));
      const scope = owner?.[1] === 'workspaces' ? 'workspace' : 'user';
      if (owner && !isScopeAdmitted(dataRoot, scope, owner[2]!)) continue;
      try {
        files.push(...listDescendantFiles(childPath, dataRoot));
      } catch (error) {
        // Known-scope I/O loss is local. Unsafe topology and cross-owner violations still escape.
        const code = (error as NodeJS.ErrnoException).code;
        if (!owner || !['EACCES', 'EPERM', 'EIO', 'ENOENT', 'ENOTDIR'].includes(code ?? ''))
          throw error;
        refuseScope(dataRoot, { scope, id: owner[2]!, check: 'layout' });
      }
      continue;
    }
    if (entry.isFile()) {
      files.push(childPath);
      continue;
    }

    throw new Error(`DATA_ROOT layout contains an unsupported entry: ${childPath}`);
  }

  return files;
}

/**
 * Converts a DATA_ROOT path to a stable slash-separated report path.
 *
 * @param root Data root directory.
 * @param path Path below DATA_ROOT.
 * @returns Slash-separated relative path.
 */
function toDataRootReportPath(root: string, path: string): string {
  return relative(resolve(root), path).split(sep).join('/');
}

/**
 * Resolves a path under DATA_ROOT and rejects path escapes.
 *
 * @param root Data root directory.
 * @param segments Relative path segments to resolve under DATA_ROOT.
 * @returns Absolute resolved path below DATA_ROOT.
 * @throws Error when a segment is absolute or contains a parent-directory escape.
 */
export function resolveDataRootPath(root: string, ...segments: string[]): string {
  for (const segment of segments) {
    if (isAbsolute(segment)) {
      throw new Error(`DATA_ROOT path segment must be relative, not absolute: ${segment}`);
    }

    if (segment.split(/[\\/]+/).includes('..')) {
      throw new Error(
        `DATA_ROOT path segment must not contain parent-directory escapes: ${segment}`
      );
    }
  }

  const dataRoot = resolve(root);
  const resolved = resolve(dataRoot, ...segments);
  const relativePath = relative(dataRoot, resolved);

  if (relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath))) {
    return resolved;
  }

  throw new Error(`Resolved path escapes DATA_ROOT: ${segments.join('/')}`);
}

/**
 * Copies Server-scoped root config templates into the data root when missing.
 *
 * @param configRoot Config directory under the data root.
 */
function copyRootConfigTemplates(configRoot: string): void {
  for (const fileName of [
    'server.jsonc',
    'gateway.jsonc',
    'internal-role-profiles.jsonc',
    'model-catalog.jsonc',
  ]) {
    const sourcePath = findConfigTemplateFile(fileName);
    const targetPath = join(configRoot, fileName);
    if (sourcePath && !existsSync(targetPath)) copyFileSync(sourcePath, targetPath);
  }
}

function copyFirstInitRootConfigTemplate(configRoot: string, fileName: string): void {
  const sourcePath = findConfigTemplateFile(fileName);
  if (!sourcePath) throw new Error(`Missing configuration template for ${fileName}.`);
  const targetPath = join(configRoot, fileName);
  if (existsSync(targetPath)) return;
  const content = readFileSync(sourcePath, 'utf8');
  writeCanonicalFileAtomic(
    targetPath,
    content,
    Buffer.byteLength(content),
    undefined,
    {},
    'create'
  );
}

/**
 * Copies committed config templates into the data root when missing.
 *
 * @param targetRoot Config directory under the data root.
 * @param templateKind Config template kind.
 */
function copyConfigTemplates(
  targetRoot: string,
  templateKind: 'providers' | 'agents',
  releaseWorkerImage?: ReleaseWorkerImageResolution
): void {
  const templateRoot = findConfigTemplateRoot(templateKind);

  if (!templateRoot) throw new Error(`Missing configuration templates for ${templateKind}.`);

  const pinnedWorkerImageRef =
    templateKind === 'agents' && releaseWorkerImage?.status === 'pinned'
      ? releaseWorkerImage.reference
      : null;

  const files = readdirSync(templateRoot)
    .filter((name) => name.endsWith(CONFIG_TEMPLATE_SUFFIXES[templateKind]))
    .sort();
  // Before the marker, a subset of shipped names can be an interrupted copy.
  if (
    templateKind === 'agents' &&
    readdirSync(targetRoot).some(
      (name) => name.endsWith(CONFIG_TEMPLATE_SUFFIXES.agents) && !files.includes(name)
    )
  )
    return;

  for (const fileName of files) {
    const sourcePath = join(templateRoot, fileName);
    const seededName =
      templateKind === 'providers' && EXAMPLE_PROVIDER_TEMPLATE_FILES.has(fileName)
        ? `${fileName}.example`
        : fileName;
    const targetPath = join(targetRoot, seededName);

    if (!statSync(sourcePath).isFile() || existsSync(targetPath)) {
      continue;
    }

    const template = readFileSync(sourcePath, 'utf8');
    // Each first-published Provider template retains its own independent Vault candidate, and a
    // release build writes its digest-pinned Worker image into freshly copied Agent templates.
    const content =
      templateKind === 'providers'
        ? template.replace(
            /("secretRef"\s*:\s*)"vault:\/\/[^"\n]+"/,
            (_match, field) => `${field}${JSON.stringify(`vault://${allocateEntityId('vault')}`)}`
          )
        : pinnedWorkerImageRef
          ? template.replace(
              /("ref"\s*:\s*)"openkit\/worker-runtimes:dev"/,
              (_match, field) => `${field}${JSON.stringify(pinnedWorkerImageRef)}`
            )
          : template;
    // An interrupted copy may be retried. Never expose a partial file or replace an authored one.
    writeCanonicalFileAtomic(
      targetPath,
      content,
      Buffer.byteLength(content),
      undefined,
      {},
      'create'
    );
  }
}

/**
 * Finds a committed config template directory from source or built runtime paths.
 *
 * @param templateKind Config template kind.
 * @returns Template directory path when found.
 */
function findConfigTemplateRoot(templateKind: 'providers' | 'agents'): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), 'apps', 'nanocore', 'data-templates', 'config', templateKind),
    join(process.cwd(), 'data-templates', 'config', templateKind),
    join(here, '..', '..', 'data-templates', 'config', templateKind),
    join(here, '..', 'data-templates', 'config', templateKind),
  ];

  return candidates.find((path) => existsSync(path)) ?? null;
}

/**
 * Finds a committed config template file from source or built runtime paths.
 *
 * @param fileName Config template file name.
 * @returns Template file path when found.
 */
export function findConfigTemplateFile(fileName: string): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), 'apps', 'nanocore', 'data-templates', 'config', fileName),
    join(process.cwd(), 'data-templates', 'config', fileName),
    join(here, '..', '..', 'data-templates', 'config', fileName),
    join(here, '..', 'data-templates', 'config', fileName),
  ];

  return candidates.find((path) => existsSync(path)) ?? null;
}

/** Relative path under `dataRoot` for one split Server owner's SQLite database. */
export function serverOwnerRelativePath(owner: SplitStorageOwner): string {
  return SPLIT_STORAGE_DB_PATHS[owner];
}

/** Resolves an installed Server owner to its canonical SQLite path. */
export function serverStoragePath(
  dataRoot: string,
  owner: 'control-kernel' | SplitStorageOwner
): string {
  return owner === 'control-kernel'
    ? coreDbPath(dataRoot)
    : resolveDataRootPath(dataRoot, ...serverOwnerRelativePath(owner).split('/'));
}

/** Returns absent only for a missing filesystem entry. */
async function serverOwnerMetadata(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Inspects a Server owner path without creating it or following owner-directory/file aliases. */
export async function inspectServerOwnerFile(
  dataRoot: string,
  owner: 'control-kernel' | SplitStorageOwner
) {
  const path = serverStoragePath(dataRoot, owner);
  let directory = dataRoot;
  for (const part of relative(dataRoot, dirname(path)).split(sep)) {
    directory = join(directory, part);
    const metadata = await serverOwnerMetadata(directory);
    if (!metadata) return undefined;
    if (!metadata.isDirectory()) throw new ServerOwnerAdmissionError('unsupported');
  }
  const file = await serverOwnerMetadata(path);
  if (file && (!file.isFile() || file.nlink !== 1))
    throw new ServerOwnerAdmissionError('unsupported');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = await serverOwnerMetadata(`${path}${suffix}`);
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1))
      throw new ServerOwnerAdmissionError('unsupported');
    if (sidecar && !file) throw new ServerOwnerAdmissionError('recovery-required');
  }
  if (file?.size === 0) throw new ServerOwnerAdmissionError('corrupt');
  return file;
}

/** Resolves one Light App directory. */
export function lightAppRoot(dataRoot: string, workspaceId: string, appId: string): string {
  return resolveDataRootPath(dataRoot, 'workspaces', workspaceId, 'light-apps', appId);
}

/** Resolves one Light App SQLite path. */
export function lightAppDbPath(dataRoot: string, workspaceId: string, appId: string): string {
  return join(lightAppRoot(dataRoot, workspaceId, appId), 'data.sqlite');
}

/** Reserved sibling namespace under `workspaces/` holding whole-root restore trees (`design-ws-restore-1222.md`). */
export const WORKSPACE_RESTORE_NAMESPACE_DIR = '.restore';

/** Resolves the fixed live root `workspaces/<workspaceId>` (`L`). */
export function workspaceLiveDir(dataRoot: string, workspaceId: string): string {
  return resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
}

/** Resolves the reserved restore slot `workspaces/.restore/<workspaceId>/<w7Revision>`. */
export function workspaceRestoreSlotDir(
  dataRoot: string,
  workspaceId: string,
  w7Revision: number
): string {
  if (!Number.isSafeInteger(w7Revision) || w7Revision <= 0) {
    throw new Error('Workspace restore slot requires a positive W7 revision.');
  }
  return resolveDataRootPath(
    dataRoot,
    'workspaces',
    WORKSPACE_RESTORE_NAMESPACE_DIR,
    workspaceId,
    String(w7Revision)
  );
}

/** Resolves the private candidate root `S` inside one restore slot. */
export function workspaceRestoreCandidateDir(
  dataRoot: string,
  workspaceId: string,
  w7Revision: number
): string {
  return join(workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision), 'candidate');
}

/** Resolves the private predecessor root `P` inside one restore slot. */
export function workspaceRestorePredecessorDir(
  dataRoot: string,
  workspaceId: string,
  w7Revision: number
): string {
  return join(workspaceRestoreSlotDir(dataRoot, workspaceId, w7Revision), 'predecessor');
}
