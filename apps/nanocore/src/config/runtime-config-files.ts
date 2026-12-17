import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import {
  type RuntimeConfigFileDeleteRequest,
  type RuntimeConfigFileDiagnostic,
  type RuntimeConfigFileKind,
  type RuntimeConfigFileListResponse,
  RuntimeConfigFileListResponseSchema,
  type RuntimeConfigFileReadResponse,
  RuntimeConfigFileReadResponseSchema,
  type RuntimeConfigFileSummary,
  type RuntimeConfigFileWriteResponse,
  RuntimeConfigFileWriteResponseSchema,
  type RuntimeConfigReloadPlan,
  RuntimeConfigReloadPlanSchema,
  type RuntimeConfigSchemaCatalogResponse,
  RuntimeConfigSchemaCatalogResponseSchema,
  type RuntimeConfigStatus,
  type RuntimeConfigValidationRequest,
  type RuntimeConfigValidationResponse,
  RuntimeConfigValidationResponseSchema,
} from '@openkit/app-api-schemas';
import {
  AuthoredProviderProfileSchema,
  GatewayConfigSchema,
  getConfigSchemaCatalog,
  InternalRoleProfilesConfigWriteSchema,
  ModelCatalogSchema,
  OpenKitConfigSchema,
  ProviderKindSchema,
  parseResourceCatalogDocument,
  parseWorkspaceDataSourceCatalog,
  requireCredentialFreeHttpsGitLocator,
  UserConfigSchema,
  WorkspaceConfigSchema,
  type WorkspaceDataSource,
  type WorkspaceDataSourceCatalog,
  WorkspaceDataSourceCatalogSchema,
} from '@openkit/config-schema';
import {
  type ActorRef,
  allocateEntityId,
  canonicalIdentifierName,
  compareCodeUnits,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  CanonicalPublicationError,
  createPrivateTreeSync,
  ensureCanonicalDirectory,
  populatePrivateOverlayContentsSync,
  readCanonicalTextFile,
  removeAuthoredFileSync,
  removePrivateTreeSync,
} from '@openkit/storage';
import { type ParseError, parse, printParseErrorCode } from 'jsonc-parser';
import { z } from 'zod';
import { AuthoredAgentConfigSchema } from '../agents/manifest.js';
import { prepareServerAuditEvent } from '../audit-events.js';
import { LISTENER_TLS_PLAN_PATH } from '../native-listener-tls.js';
import { writeFileAtomic } from '../storage/canonical-write-capacity.js';
import type { CoreDb } from '../storage/db.js';

import { VaultBackendError } from '../vault/vault-backend.js';
import { workspaceRepositorySource } from '../workspace/repository-source.js';
import { parseJsoncObject } from './jsonc.js';
import {
  NANO_HOST_TRANSPORT_RESTART_PATH,
  type RuntimeConfigManager,
  WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE,
} from './runtime-config.js';
import { unknownConfigKeyMessage, unknownConfigKeys } from './unknown-config-keys.js';

const CONFIG_ROOT = 'config';
const VALID_FILE_NAME = /^[A-Za-z0-9._-]+$/;
const DATA_SOURCE_AUTHORITY_FIELDS = [
  'kind',
  'access',
  'sensitivity',
  'vaultGrantRef',
  'locator',
] as const;

/** Reports restart requirements attributable to the authored candidate and its approval identity. */
export function runtimeConfigCandidateRequiresRestart(plan: RuntimeConfigReloadPlan): boolean {
  return plan.requiresRestart.some(
    (entry) =>
      entry.path !== NANO_HOST_TRANSPORT_RESTART_PATH && entry.path !== LISTENER_TLS_PLAN_PATH
  );
}

/** Authority-bearing data source catalog change emitted after a successful file write. */
export interface RuntimeConfigDataSourceAuthorityChange {
  /** Workspace that owns the catalog file. */
  workspaceId: string;
  /** Source id whose authority fields changed. */
  sourceId: string;
  /** Authority-bearing fields that changed. */
  fields: string[];
  /** Whether the change belongs to the Workspace repository supply feature. */
  workspaceRepository?: true;
  /** Validated public commit for a new or updated repository pin. */
  nextPublicCommit?: string;
}

/** Exact non-secret preferred grant change published in one Workspace config file. */
export interface RuntimeConfigCredentialBindingChange {
  /** Workspace owning the authored binding. */
  workspaceId: string;
  /** Agent whose reusable requirement is bound. */
  agentId: string;
  /** Reusable credential requirement whose preference changed. */
  requirementId: string;
  /** Previously authored grant, or null for a new binding. */
  previousGrantId: string | null;
  /** Newly authored grant, or null for a removed binding. */
  nextGrantId: string | null;
}

/**
 * Runtime config file service construction input.
 */
export interface RuntimeConfigFileServiceOptions {
  /** Original native Server Audit owner; absent only in isolated file-service fixtures. */
  coreDb?: CoreDb;
  /** Original Audit writer supplied by the composition owner. */
  onServerConfigUpdate?: (
    event: ReturnType<typeof prepareServerAuditEvent>
  ) => void | Promise<void>;
  /** Actual mutation actor, including a deterministic Core containment author. */
  actor?: ActorRef;
  /** Data root that owns DATA_ROOT/config. */
  dataRoot: string | null;
  /** Workspace ids authorized for the current request. */
  workspaceIds: string[];
  /** User id that owns the personal preference file exposed by this service. */
  userId: string;
  /** Runtime config manager used for current snapshot and status reads. */
  runtimeConfigManager: RuntimeConfigManager;
  /** Reads stale-session-aware runtime config status for API responses. */
  readRuntimeConfigStatus: () => RuntimeConfigStatus;
  /** Revokes a key profile reference through the existing Vault lifecycle before file removal. */
  revokeProviderSecret?: (secretRef: string) => void | Promise<void>;
  /** Publication Audit of exact Workspace credential preference changes. */
  onCredentialBindingChange?: (
    change: RuntimeConfigCredentialBindingChange
  ) => void | Promise<void>;
  /** Optional hook for durable audit of authority-bearing catalog edits. */
  onDataSourceAuthorityChange?: (
    change: RuntimeConfigDataSourceAuthorityChange
  ) => void | Promise<void>;
}

/**
 * Runtime config file write input used by routes and tests.
 */
export interface RuntimeConfigFileWriteInput {
  /** Runtime config file id, such as server.jsonc. */
  id: string;
  /** Runtime config file kind. */
  kind: RuntimeConfigFileKind;
  /** New source content, or omitted to create from a template. */
  content?: string | undefined;
  /** Current revision expected by the caller. */
  expectedRevision?: string | null | undefined;
}

/**
 * Runtime config API error with an HTTP status code.
 */
export class RuntimeConfigFileServiceError extends Error {
  /** Stable API error code. */
  public readonly code: string;
  /** HTTP status to return. */
  public readonly status: number;

  /**
   * Creates a service error.
   *
   * @param code Stable API error code.
   * @param message Human-readable message.
   * @param status HTTP status.
   */
  public constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * Service for safe runtime config file reads, writes, validation, and schema catalog access.
 */
export class RuntimeConfigFileService {
  private readonly coreDb: CoreDb | undefined;
  private readonly onServerConfigUpdate: RuntimeConfigFileServiceOptions['onServerConfigUpdate'];
  private readonly actor: ActorRef;
  private readonly dataRoot: string;
  private readonly workspaceIds: string[];
  private readonly userId: string;
  private readonly runtimeConfigManager: RuntimeConfigManager;
  private readonly readRuntimeConfigStatus: () => RuntimeConfigStatus;
  private readonly revokeProviderSecret: ((secretRef: string) => void | Promise<void>) | undefined;
  private readonly onCredentialBindingChange:
    | ((change: RuntimeConfigCredentialBindingChange) => void | Promise<void>)
    | undefined;
  private readonly onDataSourceAuthorityChange:
    | ((change: RuntimeConfigDataSourceAuthorityChange) => void | Promise<void>)
    | undefined;

  /**
   * Creates a runtime config file service.
   *
   * @param options Service dependencies.
   */
  public constructor(options: RuntimeConfigFileServiceOptions) {
    if (!options.dataRoot) {
      throw new RuntimeConfigFileServiceError(
        'config_data_root_required',
        'Runtime config file management requires a data root.',
        400
      );
    }

    this.coreDb = options.coreDb;
    this.onServerConfigUpdate = options.onServerConfigUpdate;
    this.actor = options.actor ?? { kind: 'user', id: options.userId };
    this.revokeProviderSecret = options.revokeProviderSecret;
    this.dataRoot = options.dataRoot;
    this.workspaceIds = options.workspaceIds;
    this.userId = options.userId;
    this.runtimeConfigManager = options.runtimeConfigManager;
    this.readRuntimeConfigStatus = options.readRuntimeConfigStatus;
    this.onCredentialBindingChange = options.onCredentialBindingChange;
    this.onDataSourceAuthorityChange = options.onDataSourceAuthorityChange;
  }

  /**
   * Lists supported runtime config files that exist on disk.
   *
   * @returns Runtime config file list response.
   */
  public listFiles(): RuntimeConfigFileListResponse {
    const files = [
      this.summaryForSpec(this.resolveFileSpec('server.jsonc')),
      this.summaryForSpec(this.resolveFileSpec('gateway.jsonc')),
      this.summaryForSpec(this.resolveFileSpec('model-catalog.jsonc')),
      this.summaryForSpec(this.resolveFileSpec('internal-role-profiles.jsonc')),
      ...this.listDirectoryFiles('providers', '.provider.jsonc', 'provider'),
      ...this.listDirectoryFiles('agents', '.agent.jsonc', 'agent'),
      this.summaryForSpec(this.resolveFileSpec(`users/${this.userId}/user.jsonc`)),
      ...this.listWorkspaceFiles(),
    ].filter((file) => file.exists);

    return RuntimeConfigFileListResponseSchema.parse({ files });
  }

  /**
   * Reads one supported runtime config file with a revision bound to the returned content.
   * Raw inspection grants no configuration admission; family decoding checks the retained header.
   *
   * @param id Runtime config file id.
   * @returns Runtime config file content response.
   */
  public readFile(id: string): RuntimeConfigFileReadResponse {
    const spec = this.resolveFileSpec(id);
    return readRuntimeConfigFileSpec(spec, () => {
      if (isWorkspaceScopedKind(spec.kind)) {
        this.assertInsideWorkspaceConfigRoot(spec.workspaceId ?? '', spec.absolutePath);
      } else if (spec.kind === 'user') {
        this.assertInsideUserConfigRoot(spec.userId ?? '', spec.absolutePath);
      } else {
        this.assertInsideConfigRoot(spec.absolutePath);
      }
    });
  }

  /**
   * Creates one supported runtime config file.
   *
   * @param input Create request.
   * @returns Write response with the created file summary.
   */
  public async createFile(
    input: RuntimeConfigFileWriteInput
  ): Promise<RuntimeConfigFileWriteResponse> {
    const spec = this.resolveFileSpec(input.id, input.kind);

    if (spec.kind === 'server') {
      throw new RuntimeConfigFileServiceError(
        'config_file_create_unsupported',
        'server.jsonc cannot be created through this endpoint.',
        400
      );
    }

    if (isWorkspaceScopedKind(spec.kind) && !this.workspaceIds.includes(spec.workspaceId ?? '')) {
      throw new RuntimeConfigFileServiceError(
        'config_file_create_unsupported',
        `${input.id} is not an addressable workspace config file.`,
        400
      );
    }

    assertConfigFileAbsent(spec);

    const content = input.content ?? this.templateForSpec(spec);
    const diagnostics = this.validateSingleFile(spec, content);

    if (hasBlockingDiagnostics(diagnostics)) {
      throw invalidConfigContentError(diagnostics);
    }

    this.assertSupportedWorkspaceMaterialization(spec, content);
    if (isSupplyConfigFile(spec)) {
      const file = await saveSupplyConfigFile({
        dataRoot: this.dataRoot,
        spec,
        content,
        change: { kind: 'create' },
      });
      return RuntimeConfigFileWriteResponseSchema.parse({ file, diagnostics });
    }
    const credentialChanges = this.prepareCredentialBindingAudit(spec, null, content);
    this.writeFileAtomically(spec, content);
    await this.auditCatalogAuthorityChanges(spec, null, content, credentialChanges);

    return RuntimeConfigFileWriteResponseSchema.parse({
      file: this.summaryForSpec(spec, content),
      diagnostics,
    });
  }

  /**
   * Updates one supported runtime config file using optimistic revision checking.
   *
   * @param input Update request.
   * @param admission Internal Policy-owner admission after the current human decision; transports cannot supply it.
   * @returns Write response with the updated file summary.
   */
  public async updateFile(
    input: RuntimeConfigFileWriteInput,
    admission?: { readonly policyWrite: true }
  ): Promise<RuntimeConfigFileWriteResponse> {
    if (input.content === undefined) {
      throw new RuntimeConfigFileServiceError(
        'config_file_content_required',
        'Runtime config file updates require content.',
        400
      );
    }

    const spec = this.resolveFileSpec(input.id, input.kind);
    const diagnostics = this.validateSingleFile(spec, input.content);

    if (hasBlockingDiagnostics(diagnostics)) {
      throw invalidConfigContentError(diagnostics);
    }

    if (isSupplyConfigFile(spec)) {
      const file = await saveSupplyConfigFile({
        dataRoot: this.dataRoot,
        spec,
        content: input.content,
        change: { kind: 'update', expectedRevision: input.expectedRevision },
      });
      return RuntimeConfigFileWriteResponseSchema.parse({ file, diagnostics });
    }

    const currentRevision = existsSync(spec.absolutePath)
      ? this.summaryForSpec(spec).revision
      : null;

    if (input.expectedRevision !== currentRevision) {
      throw configRevisionConflict(input.id);
    }

    const currentContent = existsSync(spec.absolutePath)
      ? readFileSync(spec.absolutePath, 'utf8')
      : null;

    if (spec.kind === 'server' && !admission?.policyWrite) {
      const previous = currentContent
        ? (parse(currentContent) as { policy?: { mediation?: unknown } })
        : null;
      const next = parse(input.content) as { policy?: { mediation?: unknown } };
      if (
        canonicalIdentifierName(previous?.policy?.mediation ?? null) !==
        canonicalIdentifierName(next?.policy?.mediation ?? null)
      ) {
        throw new RuntimeConfigFileServiceError(
          'policy_write_required',
          'Policy statements require the governed Policy candidate and human application path.',
          403
        );
      }
    }
    this.assertSupportedWorkspaceMaterialization(spec, input.content);
    const credentialChanges = this.prepareCredentialBindingAudit(
      spec,
      currentContent,
      input.content
    );
    const changedKeys =
      spec.kind === 'server' ? changedServerConfigKeys(currentContent, input.content) : [];
    if (changedKeys.length && this.coreDb && !this.onServerConfigUpdate) {
      throw new RuntimeConfigFileServiceError(
        'config_audit_unavailable',
        'Configuration Audit is unavailable.',
        503
      );
    }
    this.writeFileAtomically(spec, input.content);
    if (changedKeys.length && this.coreDb) {
      try {
        await this.onServerConfigUpdate!(
          prepareServerAuditEvent({
            coreDb: this.coreDb,
            action: 'server.config.update',
            actor: this.actor,
            outcome: 'succeeded',
            resource: 'config:server.jsonc',
            summary: JSON.stringify({ changedKeys }),
          })
        );
      } catch (cause) {
        throw Object.assign(
          new RuntimeConfigFileServiceError(
            'config_file_saved_audit_unknown',
            'Configuration was saved, but its Audit completion is unknown. Inspect the file and Audit before another request.',
            503
          ),
          { cause }
        );
      }
    }
    await this.auditCatalogAuthorityChanges(spec, currentContent, input.content, credentialChanges);

    return RuntimeConfigFileWriteResponseSchema.parse({
      file: this.summaryForSpec(spec, input.content),
      diagnostics,
    });
  }

  /**
   * Removes one contained Provider file after revision validation and secret revocation.
   * Config and Vault have separate effect domains: a failed unlink does not restore a revoked key.
   *
   * @param input Exact file identity and expected existing revision.
   * @throws RuntimeConfigFileServiceError for validation, revision or partial-effect failures.
   */
  public async deleteFile(input: RuntimeConfigFileDeleteRequest): Promise<void> {
    const spec = this.resolveFileSpec(input.id, input.kind);
    const remove = () => {
      this.assertInsideConfigRoot(spec.absolutePath, false);
      if (input.expectedRevision !== this.summaryForSpec(spec).revision)
        throw configRevisionConflict(input.id);
      try {
        removeAuthoredFileSync(spec.absolutePath);
      } catch (cause) {
        throw Object.assign(
          new RuntimeConfigFileServiceError(
            'config_file_delete_failed',
            'Provider file removal failed; inspect the file and Vault inventory before a new request.',
            409
          ),
          { cause }
        );
      }
    };
    const secretRef = await serializeSupplyConfigMutation(() => {
      this.assertInsideConfigRoot(spec.absolutePath, true);
      if (!existsSync(spec.absolutePath)) {
        throw new RuntimeConfigFileServiceError(
          'config_file_not_found',
          'Runtime config file not found.',
          404
        );
      }
      if (input.expectedRevision !== this.summaryForSpec(spec).revision)
        throw configRevisionConflict(input.id);
      const content = readFileSync(spec.absolutePath, 'utf8');
      const diagnostics = this.validateSingleFile(spec, content);
      if (hasBlockingDiagnostics(diagnostics)) throw invalidConfigContentError(diagnostics);
      const profile = readRetainedV1(parse(content), (record) =>
        AuthoredProviderProfileSchema.parse(record)
      );
      if (!profile.secretRef) remove();
      return profile.secretRef;
    });
    if (!secretRef) return;
    if (!this.revokeProviderSecret) {
      throw new RuntimeConfigFileServiceError(
        'vault_storage_unavailable',
        'Vault storage is unavailable.',
        503
      );
    }
    try {
      await this.revokeProviderSecret(secretRef);
    } catch (error) {
      if (error instanceof RuntimeConfigFileServiceError) throw error;
      throw new RuntimeConfigFileServiceError(
        error instanceof VaultBackendError && error.code === 'vault-locked'
          ? 'vault_backend_not_available'
          : 'vault_mutation_failed',
        'Vault mutation failed; inspect inventory before a new request.',
        error instanceof VaultBackendError && error.code === 'vault-locked' ? 423 : 409
      );
    }
    // Recheck after revocation so a concurrently saved revision survives.
    await serializeSupplyConfigMutation(remove);
  }

  /**
   * Validates runtime config draft files without mutating the real data root.
   *
   * @param input Validation request.
   * @returns Validation response with diagnostics and dry-run plan.
   */
  public validate(input: RuntimeConfigValidationRequest): RuntimeConfigValidationResponse {
    const singleFileDiagnostics = input.files.flatMap((file) => {
      const spec = this.resolveFileSpec(file.id);
      return this.validateSingleFile(spec, file.content);
    });

    if (hasBlockingDiagnostics(singleFileDiagnostics)) {
      return RuntimeConfigValidationResponseSchema.parse({
        valid: false,
        diagnostics: singleFileDiagnostics,
        runtimeConfig: this.readRuntimeConfigStatus(),
        plan: this.runtimeConfigManager.reportCurrentRestart(
          emptyValidationPlan(this.runtimeConfigManager.current().version)
        ),
      });
    }

    const tempRoot = this.createOverlayDataRoot(input);

    try {
      const { snapshot, plan: authoredPlan } = this.runtimeConfigManager.prepareReloadCandidate(
        tempRoot,
        input.mode
      );
      const plan =
        authoredPlan.rejected.length > 0 ||
        (input.mode === 'strict' && authoredPlan.requiresRestart.length > 0)
          ? authoredPlan
          : this.runtimeConfigManager.reportCandidateCapacity(
              authoredPlan,
              this.runtimeConfigManager.current(),
              snapshot
            );
      const runtimeDiagnostics = snapshot.diagnostics.map((diagnostic) =>
        runtimeDiagnosticToFileDiagnostic(diagnostic)
      );
      const diagnostics = [...singleFileDiagnostics];
      for (const diagnostic of runtimeDiagnostics) {
        if (
          !diagnostics.some(
            (existing) =>
              existing.fileId === diagnostic.fileId &&
              existing.severity === diagnostic.severity &&
              existing.message === diagnostic.message
          )
        ) {
          diagnostics.push(diagnostic);
        }
      }

      return RuntimeConfigValidationResponseSchema.parse({
        valid: !hasBlockingDiagnostics(runtimeDiagnostics),
        diagnostics,
        runtimeConfig: this.readRuntimeConfigStatus(),
        plan: this.runtimeConfigManager.reportCurrentRestart(plan),
      });
    } catch (error) {
      return RuntimeConfigValidationResponseSchema.parse({
        valid: false,
        diagnostics: [
          ...singleFileDiagnostics,
          {
            fileId: 'server.jsonc',
            severity: 'error',
            code: 'runtime_config.invalid',
            message: (error as Error).message,
            source: 'server.jsonc',
            jsonPath: null,
            range: null,
          },
        ],
        runtimeConfig: this.readRuntimeConfigStatus(),
        plan: this.runtimeConfigManager.reportCurrentRestart(
          rejectedValidationPlan(this.runtimeConfigManager.current().version, error)
        ),
      });
    } finally {
      removePrivateTreeSync(tempRoot);
    }
  }

  /**
   * Returns JSON Schema catalog entries for editor assistance.
   *
   * @returns Runtime config schema catalog.
   */
  public schemaCatalog(): RuntimeConfigSchemaCatalogResponse {
    return RuntimeConfigSchemaCatalogResponseSchema.parse({
      schemas: [
        ...getConfigSchemaCatalog().filter((entry) =>
          [
            'server',
            'gateway',
            'model-catalog',
            'internal-role',
            'provider',
            'agent',
            'workspace',
            'data-source',
            'user',
          ].includes(entry.kind)
        ),
      ],
    });
  }

  /**
   * Lists workspace-scoped config files addressable by the current user.
   *
   * @returns Existing workspace config file summaries.
   */
  private listWorkspaceFiles(): RuntimeConfigFileSummary[] {
    return this.workspaceIds
      .flatMap((workspaceId) => [
        this.summaryForSpec(this.resolveFileSpec(`workspaces/${workspaceId}/workspace.jsonc`)),
        this.summaryForSpec(this.resolveFileSpec(`workspaces/${workspaceId}/data-sources.jsonc`)),
      ])
      .filter((file) => file.exists);
  }

  /**
   * Lists config files in one supported subdirectory.
   *
   * @param directory Directory below DATA_ROOT/config.
   * @param suffix Required file suffix.
   * @param kind Runtime config file kind.
   * @returns Existing file summaries.
   */
  private listDirectoryFiles(
    directory: 'providers' | 'agents',
    suffix: string,
    kind: RuntimeConfigFileKind
  ): RuntimeConfigFileSummary[] {
    const absoluteDirectory = join(this.configRoot(), directory);

    if (!existsSync(absoluteDirectory)) {
      return [];
    }

    return readdirSync(absoluteDirectory)
      .filter((fileName) => fileName.endsWith(suffix))
      .sort()
      .map((fileName) =>
        this.summaryForSpec(this.resolveFileSpec(`${directory}/${fileName}`, kind))
      );
  }

  /**
   * Resolves and validates one config file id.
   *
   * @param id Runtime config file id.
   * @param expectedKind Optional expected kind.
   * @returns Resolved file spec.
   */
  private resolveFileSpec(id: string, expectedKind?: RuntimeConfigFileKind): RuntimeConfigFileSpec {
    const spec = parseFileId(id);

    if (expectedKind && spec.kind !== expectedKind) {
      throw new RuntimeConfigFileServiceError(
        'config_file_kind_mismatch',
        `${id} is not a ${expectedKind} config file.`,
        400
      );
    }

    const absolutePath = isWorkspaceScopedKind(spec.kind)
      ? this.workspaceConfigPath(spec.workspaceId ?? '', spec.kind)
      : spec.kind === 'user'
        ? this.userConfigPath(spec.userId ?? '')
        : resolve(this.configRoot(), spec.relativePath);

    if (isWorkspaceScopedKind(spec.kind)) {
      if (!this.workspaceIds.includes(spec.workspaceId ?? '')) {
        throw invalidPathError(id);
      }
      this.assertInsideWorkspaceConfigRoot(spec.workspaceId ?? '', absolutePath, true);
    } else if (spec.kind === 'user') {
      if (spec.userId !== this.userId) {
        throw invalidPathError(id);
      }
      this.assertInsideUserConfigRoot(spec.userId ?? '', absolutePath, true);
    } else {
      this.assertInsideConfigRoot(absolutePath, true);
    }

    return {
      ...spec,
      absolutePath,
    };
  }

  /**
   * Returns a summary for one resolved file spec.
   *
   * @param spec Resolved file spec.
   * @param content Already-read content whose revision must match a detail response.
   * @returns Runtime config file summary.
   */
  private summaryForSpec(spec: RuntimeConfigFileSpec, content?: string): RuntimeConfigFileSummary {
    return runtimeConfigFileSummary(spec, content);
  }

  /**
   * Validates one JSONC source document and Workspace Skill references against current catalog authority.
   * Retained headers are checked before family decoding, without repairing or rewriting authored bytes.
   *
   * @param spec Resolved file spec.
   * @param content Source content.
   * @returns File diagnostics.
   */
  private validateSingleFile(
    spec: RuntimeConfigFileSpec,
    content: string
  ): RuntimeConfigFileDiagnostic[] {
    const errors: ParseError[] = [];
    const parsed = parse(content, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    }) as unknown;

    if (errors.length > 0) {
      return errors.map((error) => parseErrorDiagnostic(spec, content, error));
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [
        {
          fileId: spec.relativePath,
          severity: 'error',
          code: 'invalid_jsonc_object',
          message: 'Runtime config files must contain a JSON object.',
          source: spec.relativePath,
          jsonPath: '$',
          range: null,
        },
      ];
    }

    const schema =
      spec.kind === 'workspace'
        ? WorkspaceConfigSchema.superRefine((config, context) => {
            const skillIds = config.workspace.assistant.resources?.skillIds ?? [];
            if (skillIds.length === 0) return;
            const path = ['workspace', 'assistant', 'resources', 'skillIds'];
            try {
              // Catalog path helpers also provision directories; draft validation must only read.
              const workspaceRoot = join(this.dataRoot, 'workspaces', spec.workspaceId ?? '');
              const catalogRoot = join(workspaceRoot, 'catalog');
              for (const directory of [
                this.dataRoot,
                dirname(workspaceRoot),
                workspaceRoot,
                catalogRoot,
              ]) {
                assertCanonicalDirectory(directory);
              }
              const catalog = parseResourceCatalogDocument(
                JSON.parse(readCanonicalTextFile(join(catalogRoot, 'catalog.json')))
              );
              const existing = new Set(catalog.skills.entries.map((entry) => entry.id));
              if (skillIds.some((id) => !existing.has(id))) {
                context.addIssue({
                  code: 'custom',
                  message: 'Selected Skill IDs must exist in this Workspace catalog.',
                  path,
                });
              }
            } catch {
              context.addIssue({
                code: 'custom',
                message: 'Current Workspace Skill catalog is unavailable.',
                path,
              });
            }
          })
        : schemaForKind(spec.kind);
    let result: ReturnType<typeof schema.safeParse>;
    try {
      result =
        spec.kind === 'server' || spec.kind === 'workspace' || spec.kind === 'provider'
          ? readRetainedV1(parsed, (record) => schema.safeParse(record))
          : schema.safeParse(parsed);
    } catch (error) {
      return [
        {
          fileId: spec.relativePath,
          severity: 'error',
          code: `invalid_${spec.kind}_config`,
          message: error instanceof Error ? error.message : 'Unsupported retained record format.',
          source: spec.relativePath,
          jsonPath: '$.schemaVersion',
          range: null,
        },
      ];
    }

    if (result.success) {
      if (spec.kind === 'server' || spec.kind === 'user' || spec.kind === 'workspace') {
        const retained = existsSync(spec.absolutePath)
          ? parseJsoncObject(readCanonicalTextFile(spec.absolutePath))
          : {};
        const binding = (document: Record<string, unknown>): unknown => {
          const owner = spec.kind === 'workspace' ? document.workspace : document;
          return owner && typeof owner === 'object'
            ? (owner as Record<string, unknown>).defaultKnowledgeBaseId
            : undefined;
        };
        let retainedBinding: unknown;
        try {
          retainedBinding =
            existsSync(spec.absolutePath) && (spec.kind === 'server' || spec.kind === 'workspace')
              ? readRetainedV1(retained, (record) => binding(record as Record<string, unknown>))
              : binding(retained);
        } catch (error) {
          return [
            {
              fileId: spec.relativePath,
              severity: 'error',
              code: `invalid_${spec.kind}_config`,
              message:
                error instanceof Error ? error.message : 'Unsupported retained record format.',
              source: spec.relativePath,
              jsonPath: '$.schemaVersion',
              range: null,
            },
          ];
        }
        if (retainedBinding !== binding(parsed as Record<string, unknown>)) {
          return [
            {
              fileId: spec.relativePath,
              severity: 'error',
              code: 'knowledge_base_identity_immutable',
              message:
                'Default Knowledge Base identity is assigned at creation and cannot be edited.',
              source: spec.relativePath,
              jsonPath:
                spec.kind === 'workspace'
                  ? '$.workspace.defaultKnowledgeBaseId'
                  : '$.defaultKnowledgeBaseId',
              range: null,
            },
          ];
        }
      }
      if (spec.kind === 'data-source') {
        try {
          parseWorkspaceDataSourceCatalog(parsed);
        } catch (error) {
          return [
            {
              fileId: spec.relativePath,
              severity: 'error',
              code: 'invalid_data-source_config',
              message: error instanceof Error ? error.message : 'Unsupported data source catalog.',
              source: spec.relativePath,
              jsonPath: '$',
              range: null,
            },
          ];
        }
      }
      if (
        spec.kind === 'server' ||
        spec.kind === 'user' ||
        spec.kind === 'workspace' ||
        spec.kind === 'data-source' ||
        spec.kind === 'agent' ||
        spec.kind === 'gateway' ||
        spec.kind === 'provider' ||
        spec.kind === 'model-catalog' ||
        spec.kind === 'internal-role'
      ) {
        return unknownConfigKeys(spec.kind, parsed, result.data).map((key) => ({
          fileId: spec.relativePath,
          severity: 'warning',
          code: 'authored_config.unknown_key',
          message: unknownConfigKeyMessage(key),
          source: spec.relativePath,
          jsonPath: key.path,
          range: null,
        }));
      }
      return [];
    }

    return [
      {
        fileId: spec.relativePath,
        severity: 'error',
        code: `invalid_${spec.kind}_config`,
        message: z.prettifyError(result.error),
        source: spec.relativePath,
        jsonPath: '$',
        range: null,
      },
    ];
  }

  /**
   * Refuses unsupported work-slot selections at the write boundary, never during authored-file loading.
   * Catalog registration alone stays available; only sources selected by an Agent are checked.
   * An Agent write checks only its own selections against current authored catalogs; a catalog write checks every Agent's selections against prospective catalogs.
   *
   * @param spec Admitted configuration file identity.
   * @param content Schema-validated candidate JSONC bytes.
   * @throws RuntimeConfigFileServiceError before storage for an unsupported materialization selection.
   */
  private assertSupportedWorkspaceMaterialization(
    spec: RuntimeConfigFileSpec,
    content: string
  ): void {
    const blocked = () =>
      new RuntimeConfigFileServiceError(
        'workspace_data_source_blocked',
        WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE,
        409
      );
    if (spec.kind === 'workspace') {
      if (
        readRetainedV1(parse(content), (record) => WorkspaceConfigSchema.parse(record)).workspace
          .roots.length > 0
      )
        throw blocked();
      return;
    }
    if (spec.kind !== 'agent' && spec.kind !== 'data-source') return;

    const manifests =
      spec.kind === 'agent'
        ? [AuthoredAgentConfigSchema.parse(parse(content))]
        : this.listDirectoryFiles('agents', '.agent.jsonc', 'agent').flatMap((file) => {
            const result = AuthoredAgentConfigSchema.safeParse(
              parse(this.readFile(file.id).content)
            );
            return result.success ? [result.data] : [];
          });
    const catalogs = this.listWorkspaceFiles()
      .filter((file) => file.kind === 'data-source' && file.id !== spec.relativePath)
      .map((file) => parseWorkspaceDataSourceCatalog(parse(this.readFile(file.id).content)));
    if (spec.kind === 'data-source') catalogs.push(parseWorkspaceDataSourceCatalog(parse(content)));
    for (const manifest of manifests) {
      for (const input of manifest.workspace?.inputs ?? []) {
        // Authored inline inputs remain loadable; the release importer requires a catalog reference.
        if (spec.kind === 'agent' && !input.sourceRef) throw blocked();
        if (!input.sourceRef) continue;
        const matches = catalogs.flatMap((catalog) =>
          catalog.sources.filter((entry) => entry.id === input.sourceRef)
        );
        // Shared Agents resolve in the Turn's Workspace; one supported match admits the selection.
        // Missing references keep their existing late resolution refusal.
        const supported = matches.some((source) => {
          if (source.kind !== 'git' || source.vaultGrantRef) return false;
          try {
            requireCredentialFreeHttpsGitLocator(source.locator);
            return true;
          } catch {
            return false;
          }
        });
        if (matches.length > 0 && !supported) throw blocked();
      }
    }
  }

  /**
   * Creates a temporary data root containing current config files plus draft overlays.
   *
   * @param input Validation request.
   * @returns Temporary data root path.
   */
  private createOverlayDataRoot(input: RuntimeConfigValidationRequest): string {
    const tempRoot = createPrivateTreeSync(tmpdir(), 'openkit-config-overlay-');
    const sourceConfigRoot = this.configRoot();
    const tempConfigRoot = join(tempRoot, CONFIG_ROOT);

    const copies = this.workspaceIds.flatMap((workspaceId) => [
      {
        sourcePath: this.workspaceConfigPath(workspaceId, 'workspace'),
        targetPath: join(tempRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
      },
      {
        sourcePath: this.workspaceConfigPath(workspaceId, 'data-source'),
        targetPath: join(tempRoot, 'workspaces', workspaceId, 'config', 'data-sources.jsonc'),
      },
    ]);
    copies.push({
      sourcePath: this.userConfigPath(this.userId),
      targetPath: join(tempRoot, 'users', this.userId, 'config', 'user.jsonc'),
    });
    const drafts = input.files.map((file) => {
      const spec = parseFileId(file.id);
      const targetPath = isWorkspaceScopedKind(spec.kind)
        ? join(
            tempRoot,
            'workspaces',
            spec.workspaceId ?? '',
            'config',
            spec.kind === 'data-source' ? 'data-sources.jsonc' : 'workspace.jsonc'
          )
        : spec.kind === 'user'
          ? join(tempRoot, 'users', spec.userId ?? '', 'config', 'user.jsonc')
          : join(tempConfigRoot, spec.relativePath);
      return { targetPath, content: file.content };
    });
    populatePrivateOverlayContentsSync(sourceConfigRoot, tempConfigRoot, copies, drafts);

    return tempRoot;
  }

  /**
   * Writes content to a file through a same-directory temporary file.
   *
   * Existing regular targets keep `mode & 0o777` on the replacement; nonexistent targets keep the writer default.
   *
   * @param spec Resolved file spec.
   * @param content Source content to write.
   */
  private writeFileAtomically(spec: RuntimeConfigFileSpec, content: string): void {
    writeRuntimeConfigFileAtomically(spec, content, (directory) => {
      if (isWorkspaceScopedKind(spec.kind)) {
        this.assertInsideWorkspaceConfigRoot(spec.workspaceId ?? '', directory, true);
      } else if (spec.kind === 'user') {
        this.assertInsideUserConfigRoot(spec.userId ?? '', directory, true);
      } else {
        this.assertInsideConfigRoot(directory, true);
      }
    });
  }

  /** Validates exact old/new binding authority and the Audit owner before file publication. */
  private prepareCredentialBindingAudit(
    spec: RuntimeConfigFileSpec,
    previousContent: string | null,
    nextContent: string
  ): readonly RuntimeConfigCredentialBindingChange[] {
    if (spec.kind !== 'workspace' || !spec.workspaceId) return [];
    const changes = credentialBindingChanges(spec.workspaceId, previousContent, nextContent);
    if (changes.length && !this.onCredentialBindingChange)
      throw new RuntimeConfigFileServiceError(
        'config_binding_audit_unavailable',
        'Credential binding publication requires its Audit owner.',
        503
      );
    return changes;
  }

  /**
   * Joins publication Audit for prepared credential changes and existing data source edits.
   * @param spec Written runtime config file spec.
   * @param previousContent Previous file content, or null when creating.
   * @param nextContent Written file content.
   * @param credentialChanges Exact changes validated before the file was written.
   */
  private async auditCatalogAuthorityChanges(
    spec: RuntimeConfigFileSpec,
    previousContent: string | null,
    nextContent: string,
    credentialChanges: readonly RuntimeConfigCredentialBindingChange[]
  ): Promise<void> {
    if (!spec.workspaceId) {
      return;
    }
    for (const change of credentialChanges) {
      try {
        await this.onCredentialBindingChange!(change);
      } catch (cause) {
        // The file publication is already complete. Do not imply rollback or retry the Audit.
        throw Object.assign(
          new RuntimeConfigFileServiceError(
            'config_file_saved_audit_unknown',
            'Configuration was saved, but its Audit completion is unknown. Inspect the file and Audit before another request. No reload or automatic repair is implied.',
            503
          ),
          { cause }
        );
      }
    }
    if (spec.kind === 'data-source' && this.onDataSourceAuthorityChange) {
      for (const change of dataSourceAuthorityChanges(
        spec.workspaceId,
        previousContent,
        nextContent
      )) {
        try {
          await this.onDataSourceAuthorityChange(change);
        } catch (error) {
          if (!change.workspaceRepository) throw error;
          throw new RuntimeConfigFileServiceError(
            'config_file_saved_audit_unknown',
            'The source catalog was saved. Inspect its Audit before applying it.',
            503
          );
        }
      }
    }
  }

  /**
   * Returns a server-owned template for a new provider, agent, or workspace config file.
   *
   * @param spec Resolved file spec.
   * @returns JSONC template content.
   */
  private templateForSpec(spec: RuntimeConfigFileSpec): string {
    const id =
      spec.kind === 'provider'
        ? basename(spec.relativePath, '.provider.jsonc')
        : basename(spec.relativePath, '.agent.jsonc');

    if (spec.kind === 'workspace') {
      return `${JSON.stringify(
        writeRetainedV1({
          workspace: { name: titleFromId(spec.workspaceId ?? 'workspace'), roots: [] },
          extensions: {},
        }),
        null,
        2
      )}\n`;
    }

    if (spec.kind === 'data-source') {
      return `{
  "schemaVersion": 1,
  "sources": [],
  "extensions": {}
}
`;
    }

    if (spec.kind === 'model-catalog') {
      return `${JSON.stringify({ schemaVersion: 1, providers: {} }, null, 2)}\n`;
    }

    if (spec.kind === 'gateway') {
      return `{
  "schemaVersion": 1,
  "enabled": true,
  "logicalModels": []
}
`;
    }

    if (spec.kind === 'internal-role') {
      return `{
  "schemaVersion": 1,
  "profiles": []
}
`;
    }

    if (spec.kind === 'user') {
      return `{
  "schemaVersion": 1,
  "workspaces": []
}
`;
    }

    if (spec.kind === 'provider') {
      return `${JSON.stringify(
        writeRetainedV1({
          id,
          displayName: titleFromId(id),
          kind: 'custom',
          baseUrl: 'https://openrouter.ai/api/v1',
          models: ['openai/gpt-5.1'],
          defaultModel: 'openai/gpt-5.1',
          secretRef: `vault://${allocateEntityId('vault')}`,
        }),
        null,
        2
      )}\n`;
    }

    return `{
  "schemaVersion": 1,
  "id": "${id}",
  "displayName": "${titleFromId(id)}",
  "requiredFeatures": [],
  "runtime": {
    "kind": "codex",
    "adapter": "codex",
    "version": "0.169.0",
    "image": {
      "kind": "reference",
      "ref": "openkit/worker-runtimes:dev",
      "pullPolicy": "if-not-present"
    },
    "binaries": [
      { "id": "openkit-worker-shim", "path": "/usr/local/bin/openkit-worker-shim" },
      { "id": "node", "path": "/usr/local/bin/node" },
      { "id": "npm", "path": "/usr/local/bin/npm" },
      { "id": "npx", "path": "/usr/local/bin/npx" },
      { "id": "pnpm", "path": "/usr/local/bin/pnpm" },
      { "id": "pnpx", "path": "/usr/local/bin/pnpx" },
      { "id": "git", "path": "/usr/bin/git" },
      { "id": "gh", "path": "/usr/local/bin/gh" },
      { "id": "uv", "path": "/usr/local/bin/uv" },
      { "id": "python", "path": "/opt/openkit/venv/bin/python" },
      { "id": "python3", "path": "/opt/openkit/venv/bin/python3" },
      { "id": "pip", "path": "/opt/openkit/venv/bin/pip" },
      { "id": "pip3", "path": "/opt/openkit/venv/bin/pip3" },
      { "id": "codex", "path": "/usr/local/bin/codex" },
      { "id": "codex-native", "path": "/usr/local/lib/codex/bin/codex" }
    ]
  },
  "models": {
    "preferredLogicalModelId": "smart",
    "allowedLogicalModelIds": "all"
  },
  "profiles": [{ "id": "default" }],
  "defaultProfileId": "default",
  "skills": [],
  "mcp": [],
  "workspace": { "root": "." },
  "sandbox": {
    "filesystem": [],
    "network": [
      {
        "id": "github-git-read",
        "host": "github.com",
        "port": 443,
        "protocol": "rest",
        "rules": [
          { "method": "GET", "path": "/**/info/refs*" },
          { "method": "POST", "path": "/**/git-upload-pack" }
        ],
        "purpose": "Clone and fetch GitHub repositories without push authority.",
        "binaries": ["/usr/bin/git"]
      },
      {
        "id": "github-rest-read",
        "host": "api.github.com",
        "port": 443,
        "protocol": "rest",
        "access": "read-only",
        "purpose": "Read public GitHub REST resources through GitHub CLI.",
        "binaries": ["/usr/local/bin/gh"]
      },
      {
        "id": "npm-registry-read",
        "host": "registry.npmjs.org",
        "port": 443,
        "protocol": "rest",
        "access": "read-only",
        "allowEncodedSlash": true,
        "purpose": "Download Node.js package metadata and archives.",
        "binaries": [
          "/usr/local/bin/node",
          "/usr/local/bin/npm",
          "/usr/local/bin/npx",
          "/usr/local/bin/pnpm",
          "/usr/local/bin/pnpx"
        ]
      },
      {
        "id": "pypi-index-read",
        "host": "pypi.org",
        "port": 443,
        "protocol": "rest",
        "access": "read-only",
        "purpose": "Read Python package index metadata.",
        "binaries": [
          "/usr/local/bin/uv",
          "/opt/openkit/venv/bin/python",
          "/opt/openkit/venv/bin/python3",
          "/opt/openkit/venv/bin/pip",
          "/opt/openkit/venv/bin/pip3"
        ]
      },
      {
        "id": "pypi-files-read",
        "host": "files.pythonhosted.org",
        "port": 443,
        "protocol": "rest",
        "access": "read-only",
        "purpose": "Download Python package archives.",
        "binaries": [
          "/usr/local/bin/uv",
          "/opt/openkit/venv/bin/python",
          "/opt/openkit/venv/bin/python3",
          "/opt/openkit/venv/bin/pip",
          "/opt/openkit/venv/bin/pip3"
        ]
      }
    ],
    "credentialDeclarations": [],
    "backend": {
      "allowedKinds": ["openshell"],
      "preferred": "openshell",
      "requiredCapabilities": ["trusted-worker-inference-relay"]
    }
  },
  "readiness": {
    "status": "unknown",
    "message": "Agent availability has not been probed yet."
  },
  "extensions": {}
}
`;
  }

  /**
   * Returns DATA_ROOT/config for this service.
   *
   * @returns Config root path.
   */
  private configRoot(): string {
    return join(this.dataRoot, CONFIG_ROOT);
  }

  /**
   * Returns the canonical workspace config path.
   *
   * @param workspaceId Workspace id to resolve.
   * @returns Workspace config path.
   */
  private workspaceConfigPath(workspaceId: string, kind: 'workspace' | 'data-source'): string {
    return join(
      this.dataRoot,
      'workspaces',
      workspaceId,
      'config',
      kind === 'data-source' ? 'data-sources.jsonc' : 'workspace.jsonc'
    );
  }

  /** Returns the canonical personal User config path. */
  private userConfigPath(userId: string): string {
    return join(this.dataRoot, 'users', userId, 'config', 'user.jsonc');
  }

  /** Ensures one path remains inside its canonical personal User config root. */
  private assertInsideUserConfigRoot(userId: string, path: string, allowMissing = false): void {
    const root = join(this.dataRoot, 'users', userId, 'config');
    const resolvedRoot = existsSync(root) ? realpathSync(root) : resolve(root);
    const realPath = existsSync(path)
      ? realpathSync(path)
      : allowMissing
        ? resolve(resolvedRoot, relative(resolve(root), resolve(path)))
        : path;
    const relativePath = relative(resolvedRoot, realPath);
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
      throw invalidPathError(`users/${userId}/user.jsonc`);
    }
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
      throw new RuntimeConfigFileServiceError(
        'config_symlink_not_allowed',
        'User config files cannot be symlinks.',
        400
      );
    }
  }

  /**
   * Ensures one path is inside DATA_ROOT/config and not a symlink escape.
   *
   * @param path Path to validate.
   * @param allowMissing Whether the path may not exist yet.
   */
  private assertInsideConfigRoot(path: string, allowMissing = false): void {
    assertInsideRuntimeConfigRoot(this.dataRoot, path, allowMissing);
  }

  /**
   * Ensures one path is inside a canonical workspace config root.
   *
   * @param workspaceId Workspace id whose config root owns the path.
   * @param path Path to validate.
   * @param allowMissing Whether the path may not exist yet.
   */
  private assertInsideWorkspaceConfigRoot(
    workspaceId: string,
    path: string,
    allowMissing = false
  ): void {
    assertInsideWorkspaceConfigSourceRoot(this.dataRoot, workspaceId, path, allowMissing);
  }
}

function configRevisionConflict(id: string): RuntimeConfigFileServiceError {
  return new RuntimeConfigFileServiceError(
    'config_revision_conflict',
    `Runtime config file ${id} changed on disk.`,
    409
  );
}

function isSupplyConfigFile(spec: RuntimeConfigFileSpec): boolean {
  return spec.kind === 'provider' || spec.kind === 'gateway';
}

/** Shares the creation check with its repeat under the save worker's publication turn. */
function assertConfigFileAbsent(spec: RuntimeConfigFileSpec): void {
  if (existsSync(spec.absolutePath)) {
    throw new RuntimeConfigFileServiceError(
      'config_file_exists',
      `${spec.relativePath} already exists.`,
      409
    );
  }
}

/** Uses the canonical publisher and preserves creation and replacement permissions. */
function writeRuntimeConfigFileAtomically(
  spec: RuntimeConfigFileSpec,
  content: string,
  assertDirectory: (directory: string) => void
): void {
  // Historical kind normalization belongs to retained reads, never new writes.
  if (spec.kind === 'provider' && !ProviderKindSchema.safeParse(parse(content).kind).success) {
    throw new RuntimeConfigFileServiceError(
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

type SupplyConfigSave = {
  readonly dataRoot: string;
  readonly spec: RuntimeConfigFileSpec;
  readonly content: string;
  readonly change:
    | { readonly kind: 'create' }
    | { readonly kind: 'update'; readonly expectedRevision: string | null | undefined };
};

type SupplyConfigSaveResult =
  | { kind: 'saved'; file: RuntimeConfigFileSummary }
  | { kind: 'refused'; code: string; message: string; status: number }
  | { kind: 'unacknowledged-publication' }
  | { kind: 'write-failed' };

let supplyConfigMutation: Promise<void> = Promise.resolve();
let supplyConfigWriter: Worker | undefined;

/** Keeps a revision check and its write exclusive across file service instances and Provider deletion. */
function serializeSupplyConfigMutation<T>(mutate: () => T | Promise<T>): Promise<T> {
  const result = supplyConfigMutation.then(mutate);
  supplyConfigMutation = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

/** Rechecks the already admitted path and owns the complete CAS and durability acknowledgement. */
function saveSupplyConfigFileInWorker(input: SupplyConfigSave): SupplyConfigSaveResult {
  const { spec, dataRoot, content, change } = input;
  try {
    assertInsideRuntimeConfigRoot(dataRoot, spec.absolutePath, true);
    if (change.kind === 'create') {
      assertConfigFileAbsent(spec);
    } else if (change.expectedRevision !== runtimeConfigFileSummary(spec).revision) {
      throw configRevisionConflict(spec.relativePath);
    }
    writeRuntimeConfigFileAtomically(spec, content, (directory) =>
      assertInsideRuntimeConfigRoot(dataRoot, directory, true)
    );
  } catch (error) {
    if (error instanceof RuntimeConfigFileServiceError) {
      return { kind: 'refused', code: error.code, message: error.message, status: error.status };
    }
    if (error instanceof CanonicalPublicationError) return { kind: 'unacknowledged-publication' };
    return { kind: 'write-failed' };
  }
  try {
    return { kind: 'saved', file: runtimeConfigFileSummary(spec, content) };
  } catch {
    return { kind: 'unacknowledged-publication' };
  }
}

/** Keeps the idle writer from holding NanoCore open. One serialized request owns each reply. */
function startSupplyConfigWriter(): Worker {
  const options = { workerData: { runtimeSupplyConfigWriter: true } };
  const entry = new URL(import.meta.url);
  const loader = entry.pathname.endsWith('.ts')
    ? pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api'))
    : null;
  const worker = loader
    ? new Worker(
        `import(${JSON.stringify(loader.href)}).then(({register}) => {register(); return import(${JSON.stringify(entry.href)});});`,
        { ...options, eval: true }
      )
    : new Worker(entry, options);
  const forget = () => {
    if (supplyConfigWriter === worker) supplyConfigWriter = undefined;
  };
  worker.once('error', forget);
  worker.once('exit', forget);
  return worker;
}

function saveSupplyConfigFile(input: SupplyConfigSave): Promise<RuntimeConfigFileSummary> {
  return serializeSupplyConfigMutation(
    () =>
      new Promise((resolveWrite, rejectWrite) => {
        supplyConfigWriter ??= startSupplyConfigWriter();
        const worker = supplyConfigWriter;
        const cleanup = () => {
          worker.off('message', onReply);
          worker.off('error', onFailure);
          worker.off('exit', onFailure);
          worker.unref();
        };
        const onFailure = () => {
          cleanup();
          rejectWrite(
            new RuntimeConfigFileServiceError(
              'config_file_write_unknown',
              'The configuration save outcome is unknown. Inspect the file before retrying.',
              409
            )
          );
        };
        const onReply = (result: SupplyConfigSaveResult) => {
          cleanup();
          switch (result.kind) {
            case 'saved':
              resolveWrite(result.file);
              break;
            case 'refused':
              rejectWrite(
                new RuntimeConfigFileServiceError(result.code, result.message, result.status)
              );
              break;
            case 'unacknowledged-publication':
              rejectWrite(
                new RuntimeConfigFileServiceError(
                  'recovery_required',
                  'The configuration file was published, but the save could not be acknowledged. Read back the file and its revision before retrying.',
                  409
                )
              );
              break;
            case 'write-failed':
              rejectWrite(
                new Error('Configuration save failed. Inspect the file before retrying.')
              );
              break;
          }
        };
        worker.ref();
        worker.once('message', onReply);
        worker.once('error', onFailure);
        worker.once('exit', onFailure);
        try {
          worker.postMessage(input);
        } catch {
          onFailure();
        }
      })
  );
}

if (!isMainThread && parentPort && workerData?.runtimeSupplyConfigWriter === true) {
  const port = parentPort;
  port.on('message', (input: SupplyConfigSave) =>
    port.postMessage(saveSupplyConfigFileInWorker(input))
  );
}

/** Exact config-source selectors; native callers cannot choose a path or a User preference file. */
export type RuntimeConfigPolicySourceOwner =
  | { readonly kind: 'server' }
  | { readonly kind: 'workspace'; readonly workspaceId: string };

/**
 * Reads the original path-checked Server or Workspace source without constructing a runtime manager.
 * This is source inspection only; schemas, current loaded identity and authorization keep their owners.
 * @param dataRoot Actual bound product data root.
 * @param owner Exact Server or Workspace source owner.
 * @returns Original source bytes and their existing file revision projection.
 */
export function readRuntimeConfigPolicySource(
  dataRoot: string,
  owner: RuntimeConfigPolicySourceOwner
): RuntimeConfigFileReadResponse {
  if (!dataRoot) {
    throw new RuntimeConfigFileServiceError(
      'config_data_root_required',
      'Runtime config file management requires a data root.',
      400
    );
  }
  const id =
    owner.kind === 'server'
      ? 'server.jsonc'
      : owner.kind === 'workspace'
        ? `workspaces/${owner.workspaceId}/workspace.jsonc`
        : null;
  if (id === null) throw invalidPathError('unsupported config source');
  const parsed = parseFileId(id);
  const spec: RuntimeConfigFileSpec = {
    ...parsed,
    absolutePath:
      parsed.kind === 'workspace'
        ? join(dataRoot, 'workspaces', parsed.workspaceId!, 'config', 'workspace.jsonc')
        : resolve(join(dataRoot, CONFIG_ROOT), parsed.relativePath),
  };
  const assertPath = (allowMissing = false) => {
    if (parsed.kind === 'workspace') {
      assertInsideWorkspaceConfigSourceRoot(
        dataRoot,
        parsed.workspaceId!,
        spec.absolutePath,
        allowMissing
      );
    } else {
      assertInsideRuntimeConfigRoot(dataRoot, spec.absolutePath, allowMissing);
    }
  };
  // Preserve the service's resolution check before its original missing-file/read check.
  assertPath(true);
  return readRuntimeConfigFileSpec(spec, assertPath);
}

/** One source-read body shared by the file service and closed native source selector. */
function readRuntimeConfigFileSpec(
  spec: RuntimeConfigFileSpec,
  assertPath: () => void
): RuntimeConfigFileReadResponse {
  if (!existsSync(spec.absolutePath)) {
    throw new RuntimeConfigFileServiceError(
      'config_file_not_found',
      `${spec.relativePath} was not found.`,
      404
    );
  }
  assertPath();
  const content = readFileSync(spec.absolutePath, 'utf8');
  return RuntimeConfigFileReadResponseSchema.parse({
    file: runtimeConfigFileSummary(spec, content),
    content,
  });
}

/** Existing content-bound file summary; no loaded-state or authorization inference. */
function runtimeConfigFileSummary(
  spec: RuntimeConfigFileSpec,
  content?: string
): RuntimeConfigFileSummary {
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

/** Resolves the original physical config root without loading or publishing configuration. */
function runtimeConfigRootPath(dataRoot: string, allowMissing: boolean): string {
  if (existsSync(join(dataRoot, CONFIG_ROOT))) {
    return realpathSync(join(dataRoot, CONFIG_ROOT));
  }

  if (allowMissing) {
    return resolve(join(dataRoot, CONFIG_ROOT));
  }

  throw new RuntimeConfigFileServiceError(
    'config_root_not_found',
    'DATA_ROOT/config does not exist.',
    404
  );
}

/** Original Server containment and symlink check shared by reads and writes. */
function assertInsideRuntimeConfigRoot(dataRoot: string, path: string, allowMissing = false): void {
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
    throw new RuntimeConfigFileServiceError(
      'config_path_not_allowed',
      'Runtime config paths must stay inside DATA_ROOT/config.',
      400
    );
  }

  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new RuntimeConfigFileServiceError(
      'config_symlink_not_allowed',
      'Runtime config files cannot be symlinks.',
      400
    );
  }
}

/** Original Workspace containment and symlink check shared by reads and writes. */
function assertInsideWorkspaceConfigSourceRoot(
  dataRoot: string,
  workspaceId: string,
  path: string,
  allowMissing = false
): void {
  const root = existsSync(join(dataRoot, 'workspaces', workspaceId, 'config'))
    ? realpathSync(join(dataRoot, 'workspaces', workspaceId, 'config'))
    : resolve(join(dataRoot, 'workspaces', workspaceId, 'config'));
  const realPath = existsSync(path)
    ? realpathSync(path)
    : allowMissing
      ? resolve(
          root,
          relative(resolve(join(dataRoot, 'workspaces', workspaceId, 'config')), resolve(path))
        )
      : path;
  const relativePath = relative(root, realPath);

  if (
    relativePath.startsWith('..') ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`)
  ) {
    throw new RuntimeConfigFileServiceError(
      'config_path_not_allowed',
      'Workspace config paths must stay inside the workspace config root.',
      400
    );
  }

  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new RuntimeConfigFileServiceError(
      'config_symlink_not_allowed',
      'Workspace config files cannot be symlinks.',
      400
    );
  }
}

interface RuntimeConfigFileSpec {
  kind: RuntimeConfigFileKind;
  relativePath: string;
  absolutePath: string;
  workspaceId?: string;
  userId?: string;
}

/**
 * Parses one runtime config file id into a file spec without absolute path.
 *
 * @param id Runtime config file id.
 * @returns Partial file spec.
 */
function parseFileId(id: string): Omit<RuntimeConfigFileSpec, 'absolutePath'> {
  if (id === 'server.jsonc') {
    return { kind: 'server', relativePath: id };
  }
  if (id === 'model-catalog.jsonc') {
    return { kind: 'model-catalog', relativePath: id };
  }
  if (id === 'gateway.jsonc') {
    return { kind: 'gateway', relativePath: id };
  }
  if (id === 'internal-role-profiles.jsonc') {
    return { kind: 'internal-role', relativePath: id };
  }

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

  if (parts.length !== 2) {
    throw invalidPathError(id);
  }

  const [directory, fileName] = parts;

  if (!fileName || !VALID_FILE_NAME.test(fileName) || fileName.includes('..')) {
    throw invalidPathError(id);
  }

  if (directory === 'providers' && fileName.endsWith('.provider.jsonc')) {
    return { kind: 'provider', relativePath: id };
  }

  if (directory === 'agents' && fileName.endsWith('.agent.jsonc')) {
    return { kind: 'agent', relativePath: id };
  }

  throw invalidPathError(id);
}

/**
 * Creates one invalid path service error.
 *
 * @param id Rejected file id.
 * @returns Runtime config file service error.
 */
function invalidPathError(id: string): RuntimeConfigFileServiceError {
  return new RuntimeConfigFileServiceError(
    'config_path_not_allowed',
    `Runtime config file id is not allowed: ${id}.`,
    400
  );
}

/**
 * Computes one stable content revision.
 *
 * @param content File content.
 * @returns sha256-prefixed content revision.
 */
function contentRevision(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/**
 * Selects the Zod schema for one runtime config file kind.
 *
 * @param kind Runtime config file kind.
 * @returns Zod schema.
 */
function schemaForKind(kind: RuntimeConfigFileKind): z.ZodType {
  if (kind === 'server') {
    return OpenKitConfigSchema;
  }

  if (kind === 'provider') {
    return AuthoredProviderProfileSchema;
  }

  if (kind === 'model-catalog') return ModelCatalogSchema;

  if (kind === 'gateway') {
    return GatewayConfigSchema;
  }

  if (kind === 'internal-role') {
    return InternalRoleProfilesConfigWriteSchema;
  }

  if (kind === 'user') {
    return UserConfigSchema;
  }

  if (kind === 'agent') {
    return AuthoredAgentConfigSchema;
  }

  if (kind === 'data-source') {
    return WorkspaceDataSourceCatalogSchema;
  }

  return WorkspaceConfigSchema;
}

/**
 * Checks whether one runtime config kind is scoped to the current user's workspace config root.
 *
 * @param kind Runtime config file kind.
 * @returns True when the kind is workspace-scoped.
 */
function isWorkspaceScopedKind(kind: RuntimeConfigFileKind): kind is 'workspace' | 'data-source' {
  return kind === 'workspace' || kind === 'data-source';
}

/** Compares validated authored preferences only; it grants no Login use or activation authority. */
function credentialBindingChanges(
  workspaceId: string,
  previousContent: string | null,
  nextContent: string
): RuntimeConfigCredentialBindingChange[] {
  const bindings = (content: string | null) => {
    const result = new Map<string, { agentId: string; requirementId: string; grantId: string }>();
    if (content === null) return result;
    const errors: ParseError[] = [];
    const parsed: unknown = parse(content, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    });
    const config = WorkspaceConfigSchema.safeParse(parsed);
    // Unknown previous authority cannot be reported as an absent preference.
    if (errors.length || !config.success)
      throw new RuntimeConfigFileServiceError(
        'invalid_config_content',
        'Credential binding Audit requires valid Workspace configuration.',
        409
      );
    for (const agent of config.data.workspace.agents) {
      for (const binding of agent.credentialBindings) {
        result.set(JSON.stringify([agent.agentId, binding.requirementId]), {
          agentId: agent.agentId,
          requirementId: binding.requirementId,
          grantId: binding.vaultGrantId,
        });
      }
    }
    return result;
  };
  const previous = bindings(previousContent);
  const next = bindings(nextContent);
  return [...new Set([...previous.keys(), ...next.keys()])].sort().flatMap((key) => {
    const before = previous.get(key);
    const after = next.get(key);
    const previousGrantId = before?.grantId ?? null;
    const nextGrantId = after?.grantId ?? null;
    const binding = after ?? before;
    return binding && previousGrantId !== nextGrantId
      ? [
          {
            workspaceId,
            agentId: binding.agentId,
            requirementId: binding.requirementId,
            previousGrantId,
            nextGrantId,
          },
        ]
      : [];
  });
}

/**
 * Lists authority-bearing field changes between two data source catalogs.
 *
 * @param workspaceId Workspace that owns the catalog.
 * @param previousContent Previous JSONC content, or null when creating.
 * @param nextContent Written JSONC content.
 * @returns Source-level authority changes.
 */
function dataSourceAuthorityChanges(
  workspaceId: string,
  previousContent: string | null,
  nextContent: string
): RuntimeConfigDataSourceAuthorityChange[] {
  const previous = parseWorkspaceDataSourceCatalogForAudit(previousContent);
  const next = parseWorkspaceDataSourceCatalogForAudit(nextContent);

  if (!next) {
    return [];
  }

  const previousSources = sourceMap(previous);
  const nextSources = sourceMap(next);
  const sourceIds = [...new Set([...previousSources.keys(), ...nextSources.keys()])].sort();
  const previousRepository = workspaceRepositorySource(previous ?? undefined);
  const nextRepository = workspaceRepositorySource(next);

  return sourceIds.flatMap((sourceId) => {
    const previousSource = previousSources.get(sourceId) ?? null;
    const nextSource = nextSources.get(sourceId) ?? null;
    const workspaceRepository =
      previousRepository?.id === sourceId || nextRepository?.id === sourceId;
    const fields = DATA_SOURCE_AUTHORITY_FIELDS.filter(
      (field) =>
        (field !== 'locator' || workspaceRepository) &&
        !isDeepStrictEqual(previousSource?.[field] ?? null, nextSource?.[field] ?? null)
    );
    if (fields.length === 0) return [];
    const commit =
      fields.includes('locator') &&
      nextRepository?.id === sourceId &&
      nextRepository.kind === 'git' &&
      nextRepository.sensitivity === 'public' &&
      !nextRepository.vaultGrantRef
        ? nextRepository.locator.commit
        : undefined;
    return [
      {
        workspaceId,
        sourceId,
        fields,
        ...(workspaceRepository ? { workspaceRepository: true as const } : {}),
        ...(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit)
          ? { nextPublicCommit: commit }
          : {}),
      },
    ];
  });
}

/**
 * Parses a data source catalog for audit diffing.
 *
 * @param content JSONC catalog content.
 * @returns Parsed catalog, or null when no previous valid catalog exists.
 */
function parseWorkspaceDataSourceCatalogForAudit(
  content: string | null
): WorkspaceDataSourceCatalog | null {
  if (!content) {
    return null;
  }

  const errors: ParseError[] = [];
  const parsed = parse(content, errors, { allowTrailingComma: true, disallowComments: false });

  if (errors.length > 0) {
    return null;
  }

  const result = WorkspaceDataSourceCatalogSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/**
 * Indexes catalog sources by id.
 *
 * @param catalog Parsed data source catalog.
 * @returns Source map.
 */
function sourceMap(catalog: WorkspaceDataSourceCatalog | null): Map<string, WorkspaceDataSource> {
  return new Map(catalog?.sources.map((source) => [source.id, source]) ?? []);
}

/**
 * Checks whether diagnostics contain at least one blocking error.
 *
 * @param diagnostics Diagnostics to inspect.
 * @returns True when an error is present.
 */
function hasBlockingDiagnostics(diagnostics: RuntimeConfigFileDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error');
}

/**
 * Creates an invalid content service error.
 *
 * @param diagnostics Diagnostics that blocked the write.
 * @returns Runtime config file service error.
 */
function invalidConfigContentError(
  diagnostics: RuntimeConfigFileDiagnostic[]
): RuntimeConfigFileServiceError {
  return new RuntimeConfigFileServiceError(
    'config_file_invalid',
    diagnostics[0]?.message ?? 'Runtime config file content is invalid.',
    400
  );
}

/**
 * Converts a JSONC parse error into an editor diagnostic.
 *
 * @param spec Runtime config file spec.
 * @param content Source content.
 * @param error Parse error.
 * @returns Runtime config file diagnostic.
 */
function parseErrorDiagnostic(
  spec: RuntimeConfigFileSpec,
  content: string,
  error: ParseError
): RuntimeConfigFileDiagnostic {
  const range = offsetRange(content, error.offset, Math.max(error.length, 1));

  return {
    fileId: spec.relativePath,
    severity: 'error',
    code: 'invalid_jsonc',
    message: `${printParseErrorCode(error.error)} at offset ${error.offset}.`,
    source: spec.relativePath,
    jsonPath: null,
    range,
  };
}

/**
 * Converts a source offset and length to one-based line and column range.
 *
 * @param content Source content.
 * @param offset Zero-based source offset.
 * @param length Source range length.
 * @returns One-based line and column range.
 */
function offsetRange(
  content: string,
  offset: number,
  length: number
): NonNullable<RuntimeConfigFileDiagnostic['range']> {
  const start = offsetPosition(content, offset);
  const end = offsetPosition(content, offset + length);

  return {
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column,
  };
}

/**
 * Converts a source offset to one-based line and column.
 *
 * @param content Source content.
 * @param offset Zero-based source offset.
 * @returns One-based position.
 */
function offsetPosition(content: string, offset: number): { line: number; column: number } {
  const slice = content.slice(0, Math.max(0, offset));
  const lines = slice.split('\n');

  return {
    line: lines.length,
    column: (lines.at(-1)?.length ?? 0) + 1,
  };
}

/**
 * Creates an empty validation plan for invalid draft parsing.
 *
 * @param currentVersion Active runtime config version.
 * @returns Empty reload plan.
 */
function emptyValidationPlan(currentVersion: number): RuntimeConfigReloadPlan {
  return RuntimeConfigReloadPlanSchema.parse({
    previousVersion: currentVersion,
    nextVersion: currentVersion + 1,
    applied: [],
    deferred: [],
    requiresRestart: [],
    rejected: [],
    warnings: [],
  });
}

/**
 * Creates a rejected validation plan when candidate loading fails.
 *
 * @param currentVersion Active runtime config version.
 * @param error Failure reason.
 * @returns Rejected reload plan.
 */
function rejectedValidationPlan(currentVersion: number, error: unknown): RuntimeConfigReloadPlan {
  return RuntimeConfigReloadPlanSchema.parse({
    previousVersion: currentVersion,
    nextVersion: currentVersion + 1,
    applied: [],
    deferred: [],
    requiresRestart: [],
    rejected: [
      {
        path: 'config',
        category: 'rejected',
        action: 'rejected',
        summary: (error as Error).message,
      },
    ],
    warnings: [],
  });
}

/**
 * Converts runtime loader diagnostics into file diagnostics for the editor.
 *
 * @param diagnostic Runtime loader diagnostic.
 * @returns Runtime config file diagnostic.
 */
function runtimeDiagnosticToFileDiagnostic(diagnostic: {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  source: string;
}): RuntimeConfigFileDiagnostic {
  return {
    fileId: sourceToFileId(diagnostic.source),
    severity: diagnostic.severity,
    code: diagnostic.code,
    message: diagnostic.message,
    source: diagnostic.source,
    jsonPath: null,
    range: null,
  };
}

/**
 * Maps a redacted runtime diagnostic source to the nearest config file id.
 *
 * @param source Runtime diagnostic source.
 * @returns Runtime config file id.
 */
function sourceToFileId(source: string): string {
  const scoped = /^DATA_ROOT\/(users|workspaces)\/([^/]+)\/config\/([^/]+)$/.exec(source);
  if (scoped) {
    return `${scoped[1]}/${scoped[2]}/${scoped[3]}`;
  }

  const marker = 'config/';
  const markerIndex = source.indexOf(marker);

  if (markerIndex >= 0) {
    return source.slice(markerIndex + marker.length);
  }

  if (source.includes('provider')) {
    return 'providers';
  }

  if (source.includes('agent')) {
    return 'agents';
  }

  return 'server.jsonc';
}

/**
 * Converts one config id into a human-readable display name.
 *
 * @param id Config id.
 * @returns Display label.
 */
function titleFromId(id: string): string {
  return id
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(' ');
}

/** Lists changed authored paths without carrying any configuration values into Audit. */
function changedServerConfigKeys(previous: string | null, next: string): string[] {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const walk = (before: unknown, after: unknown, path: string): string[] => {
    if (canonicalIdentifierName(before ?? null) === canonicalIdentifierName(after ?? null))
      return [];
    if (record(before) || record(after)) {
      const left = record(before) ? before : {};
      const right = record(after) ? after : {};
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(
        compareCodeUnits
      );
      if (keys.length)
        return keys.flatMap((key) => walk(left[key], right[key], path ? `${path}.${key}` : key));
    }
    return path ? [path] : [];
  };
  return walk(
    previous ? parseJsoncObject(previous, 'server.jsonc') : {},
    parseJsoncObject(next, 'server.jsonc'),
    ''
  );
}
