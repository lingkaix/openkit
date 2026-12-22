import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  AuthoredProviderProfileSchema,
  ProviderKindSchema,
  parseResourceCatalogDocument,
  type WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import { canonicalIdentifierName, compareCodeUnits, readRetainedV1 } from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  CanonicalPublicationError,
  ensureCanonicalDirectory,
  readCanonicalTextFile,
  removeAuthoredFileSync,
} from '@openkit/storage';
import { type ParseError, parse } from 'jsonc-parser';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';
import { parseJsoncObject } from './jsonc.js';

const CONFIG_ROOT = 'config';
const VALID_FILE_NAME = /^[A-Za-z0-9._-]+$/;

/** Closed set of runtime configuration file kinds owned by Config. */
export type RuntimeConfigFileKind =
  | 'server'
  | 'gateway'
  | 'model-catalog'
  | 'internal-role'
  | 'provider'
  | 'agent'
  | 'user'
  | 'workspace'
  | 'data-source';

/** Resolved runtime configuration file descriptor with canonical absolute path. */
export interface RuntimeConfigFileSpec {
  readonly kind: RuntimeConfigFileKind;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly workspaceId?: string | undefined;
  readonly userId?: string | undefined;
}

/** Content-bound file summary matching the public RuntimeConfigFileSummary shape. */
export interface RuntimeConfigFileSummaryData {
  readonly id: string;
  readonly kind: RuntimeConfigFileKind;
  readonly path: string;
  readonly exists: boolean;
  readonly revision: string | null;
  readonly updatedAt: string | null;
}

/** Raw config file text paired with its concrete path on disk. */
export interface RawConfigFileEntry {
  readonly path: string;
  readonly content: string;
}

/** Named raw config file entry under providers/ or agents/. */
export interface NamedRawConfigFileEntry extends RawConfigFileEntry {
  readonly fileName: string;
}

/** Raw personal preference config entry read off-Main. */
export interface RawUserConfigFileEntry extends RawConfigFileEntry {
  readonly userId: string;
}

/** Raw Workspace-scoped config and catalog files read off-Main. */
export interface RawWorkspaceConfigFiles {
  readonly workspaceId: string;
  readonly workspaceConfig: RawConfigFileEntry | null;
  readonly dataSources: RawConfigFileEntry | null;
  readonly resourceCatalog: RawConfigFileEntry | null;
  readonly restoreExecutionHold?: RawConfigFileEntry | null | undefined;
}

/** Sibling control marker keeping restored catalog MCP bindings disabled until re-authorized. */
export const RESTORE_CATALOG_EXECUTION_HOLD_FILE = 'restore-execution-hold.json';

/** Workspace-relative path of the restore catalog execution hold marker. */
export const RESTORE_CATALOG_EXECUTION_HOLD_REL = `catalog/${RESTORE_CATALOG_EXECUTION_HOLD_FILE}`;

/** Parsed pending-reauthorization state for one restored Workspace catalog. */
export type RestoreCatalogExecutionHold =
  | { readonly kind: 'none' }
  | { readonly kind: 'held'; readonly revisions: Readonly<Record<string, number>> }
  | { readonly kind: 'corrupt' };

/** Parses one raw `catalog/restore-execution-hold.json` file, failing closed on any damage. */
export function parseRestoreCatalogExecutionHold(
  raw: RawConfigFileEntry | null | undefined,
  workspaceId: string
): RestoreCatalogExecutionHold {
  if (!raw) return { kind: 'none' };
  try {
    const parsed = JSON.parse(raw.content) as {
      readonly schemaVersion?: unknown;
      readonly workspaceId?: unknown;
      readonly heldMcpBindingRevisions?: unknown;
    };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== 1 ||
      parsed.workspaceId !== workspaceId ||
      !parsed.heldMcpBindingRevisions ||
      typeof parsed.heldMcpBindingRevisions !== 'object' ||
      Array.isArray(parsed.heldMcpBindingRevisions)
    ) {
      return { kind: 'corrupt' };
    }
    const revisions: Record<string, number> = Object.create(null);
    for (const [entryId, rev] of Object.entries(
      parsed.heldMcpBindingRevisions as Record<string, unknown>
    )) {
      if (entryId.length === 0 || typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) {
        return { kind: 'corrupt' };
      }
      revisions[entryId] = rev;
    }
    return { kind: 'held', revisions };
  } catch {
    return { kind: 'corrupt' };
  }
}

/**
 * Reads `catalog/restore-execution-hold.json` from one Workspace root.
 * Only confirmed `ENOENT` means absent; any unreadable, symlinked, or non-regular file fails closed
 * as a corrupt sentinel so restored MCP execution can never be silently re-enabled.
 */
export function readRestoreCatalogExecutionHoldFileSync(
  workspaceRoot: string
): RawConfigFileEntry | null {
  const holdPath = join(workspaceRoot, 'catalog', RESTORE_CATALOG_EXECUTION_HOLD_FILE);
  try {
    const stat = lstatSync(holdPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { path: holdPath, content: '' };
    }
    return { path: holdPath, content: readCanonicalTextFile(holdPath) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    return { path: holdPath, content: '' };
  }
}

/** Enforces pending post-restore authorization across normal load, reload, and boot projections. */
export function applyRestoreCatalogExecutionHold(
  catalog: WorkspaceMcpServerCatalog,
  hold: RestoreCatalogExecutionHold
): WorkspaceMcpServerCatalog {
  if (hold.kind === 'none') return catalog;
  if (hold.kind === 'corrupt') {
    return {
      ...catalog,
      servers: catalog.servers.map((server) => ({ ...server, enabled: false })),
    };
  }
  return {
    ...catalog,
    servers: catalog.servers.map((server) => {
      if (!Object.hasOwn(hold.revisions, server.id)) return server;
      const heldRevision = hold.revisions[server.id]!;
      if ((server.bindingRevision ?? 0) <= heldRevision) {
        return { ...server, enabled: false };
      }
      return server;
    }),
  };
}

/** Off-Main snapshot of raw configuration files under one DATA_ROOT. */
export interface ConfigFileTreeSnapshot {
  readonly server: RawConfigFileEntry | null;
  readonly gateway: RawConfigFileEntry | null;
  readonly modelCatalog: RawConfigFileEntry | null;
  readonly internalRoleProfiles: RawConfigFileEntry | null;
  readonly providers: readonly NamedRawConfigFileEntry[];
  readonly agents: readonly NamedRawConfigFileEntry[];
  readonly users: readonly RawUserConfigFileEntry[];
  readonly workspaces: readonly RawWorkspaceConfigFiles[];
  /** Canonical Skill IDs read for scoped single-file validation; absent or null means unreadable. */
  readonly workspaceSkillIds: Readonly<Record<string, readonly string[] | null>>;
}

/** Structured refusal returned by pure config file operations across worker boundaries. */
export interface ConfigFileRefusal {
  readonly kind: 'refused';
  readonly code: string;
  readonly message: string;
  readonly status: number;
}

/** Input to list runtime config files for one authorized actor scope. */
export interface ConfigListInput {
  readonly dataRoot: string;
  readonly userId: string;
  readonly workspaceIds: readonly string[];
}

/** Result of listing runtime config files off-Main. */
export type ConfigListResult =
  | { readonly kind: 'ok'; readonly files: readonly RuntimeConfigFileSummaryData[] }
  | ConfigFileRefusal;

/** Input to read one runtime config file off-Main. */
export interface ConfigReadInput {
  readonly dataRoot: string;
  readonly userId: string;
  readonly workspaceIds: readonly string[];
  readonly id: string;
}

/** Result of reading one runtime config file off-Main. */
export type ConfigReadResult =
  | {
      readonly kind: 'ok';
      readonly file: RuntimeConfigFileSummaryData;
      readonly content: string;
    }
  | ConfigFileRefusal;

/** Input to read a raw configuration file tree off-Main for validation or reload. */
export type ConfigReadTreeInput =
  | {
      readonly dataRoot: string;
      readonly scope: 'all';
    }
  | {
      readonly dataRoot: string;
      readonly scope: 'scoped';
      readonly userId: string;
      readonly workspaceIds: readonly string[];
      readonly includeSkillCatalogs?: boolean | undefined;
    };

/** Input to atomically CAS-check and write one runtime config file off-Main. */
export interface ConfigSaveInput {
  readonly dataRoot: string;
  readonly userId: string;
  readonly workspaceIds: readonly string[];
  readonly id: string;
  readonly kind: RuntimeConfigFileKind;
  readonly content: string;
  readonly change:
    | { readonly kind: 'create' }
    | { readonly kind: 'update'; readonly expectedRevision: string | null | undefined };
  readonly allowPolicyWrite?: boolean | undefined;
  readonly requireUnchangedWorkspacePolicy?: boolean | undefined;
}

/** Result of an off-Main atomic config save with final revision check. */
export type ConfigSaveResult =
  | {
      readonly kind: 'saved';
      readonly file: RuntimeConfigFileSummaryData;
      readonly previousContent: string | null;
    }
  | ConfigFileRefusal
  | { readonly kind: 'unacknowledged-publication' }
  | { readonly kind: 'write-failed' };

/** Input to prepare or finish removing one Provider config file off-Main. */
export interface ConfigDeleteInput {
  readonly dataRoot: string;
  readonly userId: string;
  readonly workspaceIds: readonly string[];
  readonly id: string;
  readonly kind: RuntimeConfigFileKind;
  readonly expectedRevision: string;
  readonly phase: 'prepare' | 'remove';
}

/** Result of an off-Main Provider config delete step. */
export type ConfigDeleteResult =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'needs-secret-revoke'; readonly secretRef: string; readonly content: string }
  | ConfigFileRefusal;

class ConfigFileOpRefusalError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'ConfigFileOpRefusalError';
  }
}

function toRefusal(error: ConfigFileOpRefusalError): ConfigFileRefusal {
  return { kind: 'refused', code: error.code, message: error.message, status: error.status };
}

function invalidPathOpError(id: string): ConfigFileOpRefusalError {
  return new ConfigFileOpRefusalError(
    'config_path_not_allowed',
    `Runtime config file id is not allowed: ${id}.`,
    400
  );
}

function revisionConflictOpError(id: string): ConfigFileOpRefusalError {
  return new ConfigFileOpRefusalError(
    'config_revision_conflict',
    `Runtime config file ${id} changed on disk.`,
    409
  );
}

/** Checks whether one runtime config kind lives under a Workspace config directory. */
export function isWorkspaceScopedKind(
  kind: RuntimeConfigFileKind
): kind is 'workspace' | 'data-source' {
  return kind === 'workspace' || kind === 'data-source';
}

/** Computes one stable SHA-256 content revision. */
export function contentRevision(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** Reads the exact authored Workspace Policy subtree without stripping unsupported values. */
export function authoredResourcePolicy(content: string | undefined | null): unknown {
  if (!content) return undefined;
  const root: unknown = parse(content);
  if (!root || typeof root !== 'object') return undefined;
  const workspace: unknown = Reflect.get(root, 'workspace');
  return workspace && typeof workspace === 'object' ? Reflect.get(workspace, 'policy') : undefined;
}

/** Parses one runtime config file id into a spec without its absolute path. */
export function parseConfigFileId(id: string): Omit<RuntimeConfigFileSpec, 'absolutePath'> {
  if (id === 'server.jsonc') return { kind: 'server', relativePath: id };
  if (id === 'model-catalog.jsonc') return { kind: 'model-catalog', relativePath: id };
  if (id === 'gateway.jsonc') return { kind: 'gateway', relativePath: id };
  if (id === 'internal-role-profiles.jsonc') return { kind: 'internal-role', relativePath: id };

  const parts = id.split('/');
  if (
    parts.length === 3 &&
    parts[0] === 'workspaces' &&
    (parts[2] === 'workspace.jsonc' || parts[2] === 'data-sources.jsonc') &&
    parts[1] &&
    VALID_FILE_NAME.test(parts[1]) &&
    !parts[1].includes('..')
  ) {
    return {
      kind: parts[2] === 'data-sources.jsonc' ? 'data-source' : 'workspace',
      relativePath: id,
      workspaceId: parts[1],
    };
  }

  if (
    parts.length === 3 &&
    parts[0] === 'users' &&
    parts[2] === 'user.jsonc' &&
    parts[1] &&
    VALID_FILE_NAME.test(parts[1]) &&
    !parts[1].includes('..')
  ) {
    return { kind: 'user', relativePath: id, userId: parts[1] };
  }

  if (parts.length !== 2) throw invalidPathOpError(id);
  const [directory, fileName] = parts;
  if (!fileName || !VALID_FILE_NAME.test(fileName) || fileName.includes('..')) {
    throw invalidPathOpError(id);
  }
  if (directory === 'providers' && fileName.endsWith('.provider.jsonc')) {
    return { kind: 'provider', relativePath: id };
  }
  if (directory === 'agents' && fileName.endsWith('.agent.jsonc')) {
    return { kind: 'agent', relativePath: id };
  }
  throw invalidPathOpError(id);
}

function runtimeConfigRootPath(dataRoot: string, allowMissing: boolean): string {
  const root = join(dataRoot, CONFIG_ROOT);
  if (existsSync(root)) return realpathSync(root);
  if (allowMissing) return resolve(root);
  throw new ConfigFileOpRefusalError(
    'config_root_not_found',
    'DATA_ROOT/config does not exist.',
    404
  );
}

/** Verifies Server config containment and rejects symlink escapes. */
export function assertInsideRuntimeConfigRoot(
  dataRoot: string,
  path: string,
  allowMissing = false
): void {
  const root = runtimeConfigRootPath(dataRoot, allowMissing);
  const realPath = existsSync(path)
    ? realpathSync(path)
    : allowMissing
      ? resolve(root, relative(resolve(join(dataRoot, CONFIG_ROOT)), resolve(path)))
      : path;
  const relativePath = relative(root, realPath);
  if (
    relativePath.startsWith('..') ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`)
  ) {
    throw new ConfigFileOpRefusalError(
      'config_path_not_allowed',
      'Runtime config paths must stay inside DATA_ROOT/config.',
      400
    );
  }
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new ConfigFileOpRefusalError(
      'config_symlink_not_allowed',
      'Runtime config files cannot be symlinks.',
      400
    );
  }
}

/** Verifies Workspace config containment and rejects symlink escapes. */
export function assertInsideWorkspaceConfigSourceRoot(
  dataRoot: string,
  workspaceId: string,
  path: string,
  allowMissing = false
): void {
  const configDir = join(dataRoot, 'workspaces', workspaceId, 'config');
  const root = existsSync(configDir) ? realpathSync(configDir) : resolve(configDir);
  const realPath = existsSync(path)
    ? realpathSync(path)
    : allowMissing
      ? resolve(root, relative(resolve(configDir), resolve(path)))
      : path;
  const relativePath = relative(root, realPath);
  if (
    relativePath.startsWith('..') ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`)
  ) {
    throw new ConfigFileOpRefusalError(
      'config_path_not_allowed',
      'Workspace config paths must stay inside the workspace config root.',
      400
    );
  }
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new ConfigFileOpRefusalError(
      'config_symlink_not_allowed',
      'Workspace config files cannot be symlinks.',
      400
    );
  }
}

/** Verifies personal User config containment and rejects symlink escapes. */
export function assertInsideUserConfigSourceRoot(
  dataRoot: string,
  userId: string,
  path: string,
  allowMissing = false
): void {
  const root = join(dataRoot, 'users', userId, 'config');
  const resolvedRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const realPath = existsSync(path)
    ? realpathSync(path)
    : allowMissing
      ? resolve(resolvedRoot, relative(resolve(root), resolve(path)))
      : path;
  const relativePath = relative(resolvedRoot, realPath);
  if (relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw invalidPathOpError(`users/${userId}/user.jsonc`);
  }
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new ConfigFileOpRefusalError(
      'config_symlink_not_allowed',
      'User config files cannot be symlinks.',
      400
    );
  }
}

function assertSpecPathInsideOwner(
  dataRoot: string,
  spec: RuntimeConfigFileSpec,
  path: string,
  allowMissing = false
): void {
  if (isWorkspaceScopedKind(spec.kind)) {
    assertInsideWorkspaceConfigSourceRoot(dataRoot, spec.workspaceId ?? '', path, allowMissing);
  } else if (spec.kind === 'user') {
    assertInsideUserConfigSourceRoot(dataRoot, spec.userId ?? '', path, allowMissing);
  } else {
    assertInsideRuntimeConfigRoot(dataRoot, path, allowMissing);
  }
}

/** Resolves and scope-checks one config file id for an authorized actor scope. */
export function resolveConfigFileSpec(
  dataRoot: string,
  userId: string,
  workspaceIds: readonly string[],
  id: string,
  expectedKind?: RuntimeConfigFileKind
): RuntimeConfigFileSpec {
  const spec = parseConfigFileId(id);
  if (expectedKind && spec.kind !== expectedKind) {
    throw new ConfigFileOpRefusalError(
      'config_file_kind_mismatch',
      `${id} is not a ${expectedKind} config file.`,
      400
    );
  }
  const absolutePath = isWorkspaceScopedKind(spec.kind)
    ? join(
        dataRoot,
        'workspaces',
        spec.workspaceId ?? '',
        'config',
        spec.kind === 'data-source' ? 'data-sources.jsonc' : 'workspace.jsonc'
      )
    : spec.kind === 'user'
      ? join(dataRoot, 'users', spec.userId ?? '', 'config', 'user.jsonc')
      : resolve(join(dataRoot, CONFIG_ROOT), spec.relativePath);

  if (isWorkspaceScopedKind(spec.kind)) {
    if (!workspaceIds.includes(spec.workspaceId ?? '')) throw invalidPathOpError(id);
    assertInsideWorkspaceConfigSourceRoot(dataRoot, spec.workspaceId ?? '', absolutePath, true);
  } else if (spec.kind === 'user') {
    if (spec.userId !== userId) throw invalidPathOpError(id);
    assertInsideUserConfigSourceRoot(dataRoot, spec.userId ?? '', absolutePath, true);
  } else {
    assertInsideRuntimeConfigRoot(dataRoot, absolutePath, true);
  }

  return { ...spec, absolutePath };
}

/** Builds a content-bound summary for one config file spec. */
export function runtimeConfigFileSummary(
  spec: RuntimeConfigFileSpec,
  content?: string
): RuntimeConfigFileSummaryData {
  const exists = existsSync(spec.absolutePath);
  const stat = exists ? statSync(spec.absolutePath) : null;
  const source = content ?? (exists ? readFileSync(spec.absolutePath, 'utf8') : undefined);
  return {
    id: spec.relativePath,
    kind: spec.kind,
    path: spec.relativePath,
    exists,
    revision: source !== undefined ? contentRevision(source) : null,
    updatedAt: stat ? stat.mtime.toISOString() : null,
  };
}

/** Writes one validated config file atomically while preserving existing regular-file permissions. */
export function writeRuntimeConfigFileAtomically(
  spec: RuntimeConfigFileSpec,
  content: string,
  assertDirectory: (directory: string) => void
): void {
  if (spec.kind === 'provider' && !ProviderKindSchema.safeParse(parse(content)?.kind).success) {
    throw new ConfigFileOpRefusalError(
      'config_file_invalid',
      'Provider kind must use a current supported value.',
      400
    );
  }
  const directory = dirname(spec.absolutePath);
  ensureCanonicalDirectory(directory, 0o777);
  assertDirectory(directory);
  let preservedMode: number | undefined;
  if (existsSync(spec.absolutePath)) {
    const current = lstatSync(spec.absolutePath);
    if (current.isFile()) preservedMode = current.mode & 0o777;
  }
  writeFileAtomic(spec.absolutePath, content, preservedMode ?? 0o666 & ~process.umask());
}

/** Checks immutable defaultKnowledgeBaseId against the live on-disk document inside the CAS turn. */
function assertDefaultKnowledgeBaseUnchanged(
  spec: RuntimeConfigFileSpec,
  previousContent: string | null,
  nextContent: string
): void {
  if (spec.kind !== 'server' && spec.kind !== 'user' && spec.kind !== 'workspace') return;
  const errors: ParseError[] = [];
  const nextParsed = parse(nextContent, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown;
  if (
    errors.length > 0 ||
    !nextParsed ||
    typeof nextParsed !== 'object' ||
    Array.isArray(nextParsed)
  ) {
    return;
  }
  const retained = previousContent !== null ? parseJsoncObject(previousContent) : {};
  const binding = (document: Record<string, unknown>): unknown => {
    const owner = spec.kind === 'workspace' ? document.workspace : document;
    return owner && typeof owner === 'object'
      ? (owner as Record<string, unknown>).defaultKnowledgeBaseId
      : undefined;
  };
  let retainedBinding: unknown;
  try {
    retainedBinding =
      previousContent !== null && (spec.kind === 'server' || spec.kind === 'workspace')
        ? readRetainedV1(retained, (record) => binding(record as Record<string, unknown>))
        : binding(retained);
  } catch (error) {
    throw new ConfigFileOpRefusalError(
      `invalid_${spec.kind}_config`,
      error instanceof Error ? error.message : 'Unsupported retained record format.',
      400,
      { cause: error }
    );
  }
  if (retainedBinding !== binding(nextParsed as Record<string, unknown>)) {
    throw new ConfigFileOpRefusalError(
      'config_file_invalid',
      'Default Knowledge Base identity is assigned at creation and cannot be edited.',
      400
    );
  }
}

/** Lists existing config files visible to one actor scope (executed inside the off-Main worker). */
export function listConfigFilesSync(input: ConfigListInput): ConfigListResult {
  try {
    const { dataRoot, userId, workspaceIds } = input;
    const summaryFor = (id: string, expectedKind?: RuntimeConfigFileKind) =>
      runtimeConfigFileSummary(
        resolveConfigFileSpec(dataRoot, userId, workspaceIds, id, expectedKind)
      );
    const listDir = (
      directory: 'providers' | 'agents',
      suffix: string,
      kind: RuntimeConfigFileKind
    ): RuntimeConfigFileSummaryData[] => {
      const absDir = join(dataRoot, CONFIG_ROOT, directory);
      if (!existsSync(absDir)) return [];
      return readdirSync(absDir)
        .filter((fileName) => fileName.endsWith(suffix))
        .sort()
        .map((fileName) => summaryFor(`${directory}/${fileName}`, kind));
    };
    const workspaceFiles = workspaceIds.flatMap((workspaceId) => [
      summaryFor(`workspaces/${workspaceId}/workspace.jsonc`),
      summaryFor(`workspaces/${workspaceId}/data-sources.jsonc`),
    ]);
    const files = [
      summaryFor('server.jsonc'),
      summaryFor('gateway.jsonc'),
      summaryFor('model-catalog.jsonc'),
      summaryFor('internal-role-profiles.jsonc'),
      ...listDir('providers', '.provider.jsonc', 'provider'),
      ...listDir('agents', '.agent.jsonc', 'agent'),
      summaryFor(`users/${userId}/user.jsonc`),
      ...workspaceFiles,
    ].filter((file) => file.exists);
    return { kind: 'ok', files };
  } catch (error) {
    if (error instanceof ConfigFileOpRefusalError) return toRefusal(error);
    throw error;
  }
}

/** Reads one path-checked config file with its revision (executed inside the off-Main worker). */
export function readConfigFileSync(input: ConfigReadInput): ConfigReadResult {
  try {
    const spec = resolveConfigFileSpec(input.dataRoot, input.userId, input.workspaceIds, input.id);
    if (!existsSync(spec.absolutePath)) {
      throw new ConfigFileOpRefusalError(
        'config_file_not_found',
        `${spec.relativePath} was not found.`,
        404
      );
    }
    assertSpecPathInsideOwner(input.dataRoot, spec, spec.absolutePath, false);
    const content = readFileSync(spec.absolutePath, 'utf8');
    return {
      kind: 'ok',
      file: runtimeConfigFileSummary(spec, content),
      content,
    };
  } catch (error) {
    if (error instanceof ConfigFileOpRefusalError) return toRefusal(error);
    throw error;
  }
}

function readOptionalRawFile(path: string): RawConfigFileEntry | null {
  if (!existsSync(path)) return null;
  return { path, content: readFileSync(path, 'utf8') };
}

function readDirectoryEntries(dirPath: string, suffix: string): NamedRawConfigFileEntry[] {
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath)
    .filter((fileName) => fileName.endsWith(suffix))
    .sort()
    .map((fileName) => {
      const path = join(dirPath, fileName);
      return { fileName, path, content: readFileSync(path, 'utf8') };
    });
}

function readCanonicalWorkspaceSkillIds(
  dataRoot: string,
  workspaceId: string
): readonly string[] | null {
  try {
    const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
    const catalogRoot = join(workspaceRoot, 'catalog');
    for (const directory of [dataRoot, dirname(workspaceRoot), workspaceRoot, catalogRoot]) {
      assertCanonicalDirectory(directory);
    }
    const catalog = parseResourceCatalogDocument(
      JSON.parse(readCanonicalTextFile(join(catalogRoot, 'catalog.json')))
    );
    return catalog.skills.entries.map((entry) => entry.id);
  } catch {
    return null;
  }
}

/** Reads all raw config files for validation or reload inside the off-Main file worker. */
export function readConfigTreeSync(input: ConfigReadTreeInput): ConfigFileTreeSnapshot {
  const { dataRoot } = input;
  const configRoot = join(dataRoot, CONFIG_ROOT);
  const server = readOptionalRawFile(join(configRoot, 'server.jsonc'));
  const gateway = readOptionalRawFile(join(configRoot, 'gateway.jsonc'));
  const modelCatalog = readOptionalRawFile(join(configRoot, 'model-catalog.jsonc'));
  const internalRoleProfiles = readOptionalRawFile(
    join(configRoot, 'internal-role-profiles.jsonc')
  );
  const providers = readDirectoryEntries(join(configRoot, 'providers'), '.provider.jsonc');
  const agents = readDirectoryEntries(join(configRoot, 'agents'), '.agent.jsonc');

  const users: RawUserConfigFileEntry[] = [];
  if (input.scope === 'all') {
    const usersRoot = join(dataRoot, 'users');
    if (existsSync(usersRoot)) {
      for (const entry of readdirSync(usersRoot, { withFileTypes: true }).sort((a, b) =>
        compareCodeUnits(a.name, b.name)
      )) {
        if (!entry.isDirectory()) continue;
        const path = join(usersRoot, entry.name, 'config', 'user.jsonc');
        if (!existsSync(path)) continue;
        users.push({ userId: entry.name, path, content: readFileSync(path, 'utf8') });
      }
    }
  } else {
    const path = join(dataRoot, 'users', input.userId, 'config', 'user.jsonc');
    if (existsSync(path)) {
      users.push({ userId: input.userId, path, content: readFileSync(path, 'utf8') });
    }
  }

  const workspaceIds: string[] = [];
  if (input.scope === 'all') {
    const workspacesRoot = join(dataRoot, 'workspaces');
    if (existsSync(workspacesRoot)) {
      for (const entry of readdirSync(workspacesRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .sort((a, b) => compareCodeUnits(a.name, b.name))) {
        workspaceIds.push(entry.name);
      }
    }
  } else {
    workspaceIds.push(...[...new Set(input.workspaceIds)].sort(compareCodeUnits));
  }

  const workspaceSkillIds: Record<string, readonly string[] | null> = {};
  const workspaces: RawWorkspaceConfigFiles[] = [];
  for (const workspaceId of workspaceIds) {
    const workspaceConfig = readOptionalRawFile(
      join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc')
    );
    const dataSources = readOptionalRawFile(
      join(dataRoot, 'workspaces', workspaceId, 'config', 'data-sources.jsonc')
    );
    const resourceCatalog =
      input.scope === 'all'
        ? readOptionalRawFile(join(dataRoot, 'workspaces', workspaceId, 'catalog', 'catalog.json'))
        : null;
    const restoreExecutionHold =
      input.scope === 'all'
        ? readRestoreCatalogExecutionHoldFileSync(join(dataRoot, 'workspaces', workspaceId))
        : null;
    if (input.scope === 'scoped' && input.includeSkillCatalogs) {
      workspaceSkillIds[workspaceId] = readCanonicalWorkspaceSkillIds(dataRoot, workspaceId);
    }
    if (workspaceConfig || dataSources || resourceCatalog) {
      workspaces.push({
        workspaceId,
        workspaceConfig,
        dataSources,
        resourceCatalog,
        restoreExecutionHold,
      });
    }
  }

  return {
    server,
    gateway,
    modelCatalog,
    internalRoleProfiles,
    providers,
    agents,
    users,
    workspaces,
    workspaceSkillIds,
  };
}

/**
 * Executes the final CAS revision check, containment verification, authority guards, and atomic
 * write in one indivisible worker turn off Main.
 */
export function saveConfigFileSync(input: ConfigSaveInput): ConfigSaveResult {
  let spec: RuntimeConfigFileSpec;
  let previousContent: string | null = null;
  try {
    spec = resolveConfigFileSpec(
      input.dataRoot,
      input.userId,
      input.workspaceIds,
      input.id,
      input.kind
    );
    const exists = existsSync(spec.absolutePath);
    if (input.change.kind === 'create') {
      if (exists) {
        throw new ConfigFileOpRefusalError(
          'config_file_exists',
          `${spec.relativePath} already exists.`,
          409
        );
      }
    } else {
      const currentRevision = exists ? runtimeConfigFileSummary(spec).revision : null;
      if (input.change.expectedRevision !== currentRevision) {
        throw revisionConflictOpError(input.id);
      }
      previousContent = exists ? readFileSync(spec.absolutePath, 'utf8') : null;
    }

    assertDefaultKnowledgeBaseUnchanged(spec, previousContent, input.content);

    if (spec.kind === 'server' && !input.allowPolicyWrite) {
      const previous = previousContent
        ? (parse(previousContent) as { policy?: { mediation?: unknown } })
        : null;
      const next = parse(input.content) as { policy?: { mediation?: unknown } };
      if (
        canonicalIdentifierName(previous?.policy?.mediation ?? null) !==
        canonicalIdentifierName(next?.policy?.mediation ?? null)
      ) {
        throw new ConfigFileOpRefusalError(
          'policy_write_required',
          'Policy statements require the governed Policy candidate and human application path.',
          403
        );
      }
    }

    if (spec.kind === 'workspace' && input.requireUnchangedWorkspacePolicy) {
      if (
        !isDeepStrictEqual(
          authoredResourcePolicy(previousContent),
          authoredResourcePolicy(input.content)
        )
      ) {
        throw new ConfigFileOpRefusalError(
          'resource_policy_confirmation_required',
          'Change Workspace resource Policy through its approved request and confirmation.',
          409
        );
      }
    }

    writeRuntimeConfigFileAtomically(spec, input.content, (directory) =>
      assertSpecPathInsideOwner(input.dataRoot, spec, directory, true)
    );
  } catch (error) {
    if (error instanceof ConfigFileOpRefusalError) return toRefusal(error);
    if (error instanceof CanonicalPublicationError) return { kind: 'unacknowledged-publication' };
    return { kind: 'write-failed' };
  }

  try {
    return {
      kind: 'saved',
      file: runtimeConfigFileSummary(spec, input.content),
      previousContent,
    };
  } catch {
    return { kind: 'unacknowledged-publication' };
  }
}

/**
 * Executes either the prepare phase (with immediate unlink when no Vault secret is attached) or
 * the post-revocation final CAS removal of a Provider config file in one worker turn off Main.
 */
export function deleteConfigFileSync(input: ConfigDeleteInput): ConfigDeleteResult {
  try {
    const spec = resolveConfigFileSpec(
      input.dataRoot,
      input.userId,
      input.workspaceIds,
      input.id,
      input.kind
    );
    const remove = (): ConfigDeleteResult => {
      assertInsideRuntimeConfigRoot(input.dataRoot, spec.absolutePath, false);
      if (input.expectedRevision !== runtimeConfigFileSummary(spec).revision) {
        throw revisionConflictOpError(input.id);
      }
      try {
        removeAuthoredFileSync(spec.absolutePath);
      } catch (cause) {
        throw new ConfigFileOpRefusalError(
          'config_file_delete_failed',
          'Provider file removal failed; inspect the file and Vault inventory before a new request.',
          409,
          { cause }
        );
      }
      return { kind: 'deleted' };
    };

    if (input.phase === 'remove') {
      return remove();
    }

    assertInsideRuntimeConfigRoot(input.dataRoot, spec.absolutePath, true);
    if (!existsSync(spec.absolutePath)) {
      throw new ConfigFileOpRefusalError(
        'config_file_not_found',
        'Runtime config file not found.',
        404
      );
    }
    if (input.expectedRevision !== runtimeConfigFileSummary(spec).revision) {
      throw revisionConflictOpError(input.id);
    }
    const content = readFileSync(spec.absolutePath, 'utf8');
    const parsedErrors: ParseError[] = [];
    const parsed = parse(content, parsedErrors, {
      allowTrailingComma: true,
      disallowComments: false,
    }) as unknown;
    if (parsedErrors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ConfigFileOpRefusalError(
        'config_file_invalid',
        'Runtime config file content is invalid.',
        400
      );
    }
    let profile: ReturnType<typeof AuthoredProviderProfileSchema.parse>;
    try {
      profile = readRetainedV1(parsed, (record) => AuthoredProviderProfileSchema.parse(record));
    } catch (cause) {
      throw new ConfigFileOpRefusalError(
        'config_file_invalid',
        cause instanceof Error ? cause.message : 'Runtime config file content is invalid.',
        400,
        { cause }
      );
    }
    if (!profile.secretRef) {
      return remove();
    }
    return { kind: 'needs-secret-revoke', secretRef: profile.secretRef, content };
  } catch (error) {
    if (error instanceof ConfigFileOpRefusalError) return toRefusal(error);
    throw error;
  }
}
