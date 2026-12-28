import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
  GATEWAY_ROUTING_FEATURE,
  GatewayConfigSchema,
  getConfigSchemaCatalog,
  InternalRoleProfilesConfigWriteSchema,
  isNonPublicWorkerSandboxNetworkHost,
  ModelCatalogSchema,
  ModelPresetsConfigSchema,
  OpenKitConfigSchema,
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
  createPrivateTreeSync,
  populatePrivateOverlayContentsSync,
  readCanonicalTextFile,
  removePrivateTreeSync,
} from '@openkit/storage';
import { type ParseError, parse, printParseErrorCode } from 'jsonc-parser';
import { z } from 'zod';
import { AuthoredAgentConfigSchema } from '../agents/manifest.js';
import { recordServerAuditEvent } from '../audit-events.js';
import {
  DEV_WORKER_IMAGE_REF,
  type ReleaseWorkerImageResolution,
} from '../diagnostics/release-identity.js';
import { planLogicalModel } from '../llm/gateway-execution.js';
import { resolveLogicalModelCatalog } from '../llm/logical-models.js';
import { LISTENER_TLS_PLAN_PATH } from '../native-listener-tls.js';
import {
  fileWorkerDeleteConfigFile,
  fileWorkerListConfigFiles,
  fileWorkerReadConfigFile,
  fileWorkerReadConfigTree,
  fileWorkerSaveConfigFile,
} from '../storage/file-worker-client.js';
import { VaultBackendError, VaultChangeUnknownError } from '../vault/vault-backend.js';
import { reserveProviderKeyWrite } from '../vault/vault-references.js';
import { workspaceRepositorySource } from '../workspace/repository-source.js';
import { parseJsoncObject } from './jsonc.js';
import {
  formatFirstZodIssueJsonPath,
  ModelPresetsJsoncError,
  parseModelPresetsJsonc,
  readSuppliedModelPresetsTemplate,
} from './model-presets.js';
import {
  NANO_HOST_TRANSPORT_RESTART_PATH,
  type RuntimeConfigManager,
  WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE,
} from './runtime-config.js';
import {
  assertInsideRuntimeConfigRoot,
  assertInsideUserConfigSourceRoot,
  assertInsideWorkspaceConfigSourceRoot,
  authoredResourcePolicy,
  type ConfigFileRefusal,
  type ConfigFileTreeSnapshot,
  isWorkspaceScopedKind,
  parseConfigFileId,
  type RuntimeConfigFileSpec,
  runtimeConfigFileSummary,
} from './runtime-config-file-ops.js';
import { unknownConfigKeyMessage, unknownConfigKeys } from './unknown-config-keys.js';

const CONFIG_ROOT = 'config';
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
  /** Startup Worker image classification derived once from release-identity.json. */
  releaseWorkerImage: ReleaseWorkerImageResolution;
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
  public constructor(code: string, message: string, status: number, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.status = status;
  }
}

/** Off-Main async view of RuntimeConfigFileService used by all serving operations. */
export interface AsyncRuntimeConfigFileService {
  readonly listFiles: () => Promise<RuntimeConfigFileListResponse>;
  readonly readFile: (id: string) => Promise<RuntimeConfigFileReadResponse>;
  readonly createFile: (
    input: RuntimeConfigFileWriteInput,
    options?: { readonly requireUnchangedWorkspacePolicy?: true }
  ) => Promise<RuntimeConfigFileWriteResponse>;
  readonly updateFile: (
    input: RuntimeConfigFileWriteInput,
    admission?: {
      readonly policyWrite?: true;
      readonly requireUnchangedWorkspacePolicy?: true;
    }
  ) => Promise<RuntimeConfigFileWriteResponse>;
  readonly deleteFile: (input: RuntimeConfigFileDeleteRequest) => Promise<void>;
  readonly validate: (
    input: RuntimeConfigValidationRequest
  ) => Promise<RuntimeConfigValidationResponse>;
  readonly schemaCatalog: () => RuntimeConfigSchemaCatalogResponse;
}

/**
 * Service for safe runtime config file reads, writes, validation, and schema catalog access.
 */
export class RuntimeConfigFileService {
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
  private readonly releaseWorkerImage: ReleaseWorkerImageResolution;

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

    this.actor = options.actor ?? { kind: 'user', id: options.userId };
    this.revokeProviderSecret = options.revokeProviderSecret;
    this.dataRoot = options.dataRoot;
    this.workspaceIds = options.workspaceIds;
    this.userId = options.userId;
    this.runtimeConfigManager = options.runtimeConfigManager;
    this.readRuntimeConfigStatus = options.readRuntimeConfigStatus;
    this.onCredentialBindingChange = options.onCredentialBindingChange;
    this.onDataSourceAuthorityChange = options.onDataSourceAuthorityChange;
    this.releaseWorkerImage = options.releaseWorkerImage;
  }

  /**
   * Returns an off-Main view where reads, validation, writes, and deletes execute on the shared
   * file worker instead of blocking the Main event loop.
   */
  public asyncView(): AsyncRuntimeConfigFileService {
    return {
      listFiles: () => this.listFilesAsync(),
      readFile: (id) => this.readFileAsync(id),
      createFile: (input, options) => this.createFile(input, options),
      updateFile: (input, admission) => this.updateFile(input, admission),
      deleteFile: (input) => this.deleteFile(input),
      validate: (input) => this.validateAsync(input),
      schemaCatalog: () => this.schemaCatalog(),
    };
  }

  /**
   * Lists supported runtime config files off Main via the shared file worker.
   */
  public async listFilesAsync(): Promise<RuntimeConfigFileListResponse> {
    const result = await fileWorkerListConfigFiles({
      dataRoot: this.dataRoot,
      userId: this.userId,
      workspaceIds: this.workspaceIds,
    });
    if (result.kind === 'refused') throw refusalToServiceError(result);
    return RuntimeConfigFileListResponseSchema.parse({ files: result.files });
  }

  /**
   * Reads one supported runtime config file off Main via the shared file worker.
   */
  public async readFileAsync(id: string): Promise<RuntimeConfigFileReadResponse> {
    const result = await fileWorkerReadConfigFile({
      dataRoot: this.dataRoot,
      userId: this.userId,
      workspaceIds: this.workspaceIds,
      id,
    });
    if (result.kind === 'refused') throw refusalToServiceError(result);
    return RuntimeConfigFileReadResponseSchema.parse({
      file: result.file,
      content: result.content,
    });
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
      this.summaryForSpec(this.resolveFileSpec('model-presets.jsonc')),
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
   * Creates one supported runtime config file off Main via the shared file worker.
   *
   * @param input Create request.
   * @param options Optional route policy guards enforced atomically with the write.
   * @returns Write response with the created file summary.
   */
  public async createFile(
    input: RuntimeConfigFileWriteInput,
    options?: { readonly requireUnchangedWorkspacePolicy?: true }
  ): Promise<RuntimeConfigFileWriteResponse> {
    const spec = this.resolveFileSpecWithoutFs(input.id, input.kind);

    if (spec.kind === 'server') {
      throw new RuntimeConfigFileServiceError(
        'config_file_create_unsupported',
        'server.jsonc cannot be created through this endpoint.',
        400
      );
    }

    const preloaded = await fileWorkerReadConfigTree({
      dataRoot: this.dataRoot,
      scope: 'scoped',
      userId: this.userId,
      workspaceIds: this.workspaceIds,
      includeSkillCatalogs: spec.kind === 'workspace',
    });

    if (readContentFromTree(preloaded, spec) !== null) {
      throw new RuntimeConfigFileServiceError(
        'config_file_exists',
        `${spec.relativePath} already exists.`,
        409
      );
    }

    const content = input.content ?? this.templateForSpec(spec, preloaded);
    if (
      spec.kind === 'workspace' &&
      options?.requireUnchangedWorkspacePolicy &&
      !isDeepStrictEqual(authoredResourcePolicy(undefined), authoredResourcePolicy(content))
    ) {
      throw new RuntimeConfigFileServiceError(
        'resource_policy_confirmation_required',
        'Change Workspace resource Policy through its approved request and confirmation.',
        409
      );
    }
    const diagnostics = [
      ...this.validateSingleFile(spec, content, preloaded),
      ...this.collectModelWorkerSaveWarnings(spec, content, preloaded),
    ];

    if (hasBlockingDiagnostics(diagnostics)) {
      throw invalidConfigContentError(diagnostics);
    }

    this.assertSupportedWorkspaceMaterialization(spec, content, preloaded);
    const credentialChanges = this.prepareCredentialBindingAudit(spec, null, content);
    const saved = await this.saveViaFileWorker({
      id: input.id,
      kind: input.kind,
      content,
      change: { kind: 'create' },
      requireUnchangedWorkspacePolicy: options?.requireUnchangedWorkspacePolicy,
    });
    await this.auditCatalogAuthorityChanges(spec, null, content, credentialChanges);

    return RuntimeConfigFileWriteResponseSchema.parse({
      file: saved.file,
      diagnostics,
    });
  }

  /**
   * Updates one supported runtime config file off Main using optimistic revision checking.
   *
   * @param input Update request.
   * @param admission Internal Policy-owner admission or Workspace Policy guard enforced with the CAS write.
   * @returns Write response with the updated file summary.
   */
  public async updateFile(
    input: RuntimeConfigFileWriteInput,
    admission?: {
      readonly policyWrite?: true;
      readonly requireUnchangedWorkspacePolicy?: true;
    }
  ): Promise<RuntimeConfigFileWriteResponse> {
    if (input.content === undefined) {
      throw new RuntimeConfigFileServiceError(
        'config_file_content_required',
        'Runtime config file updates require content.',
        400
      );
    }

    const spec = this.resolveFileSpecWithoutFs(input.id, input.kind);
    const preloaded = await fileWorkerReadConfigTree({
      dataRoot: this.dataRoot,
      scope: 'scoped',
      userId: this.userId,
      workspaceIds: this.workspaceIds,
      includeSkillCatalogs: spec.kind === 'workspace',
    });
    const preloadedPrevious = readContentFromTree(preloaded, spec);
    if (
      spec.kind === 'workspace' &&
      admission?.requireUnchangedWorkspacePolicy &&
      !isDeepStrictEqual(
        authoredResourcePolicy(preloadedPrevious),
        authoredResourcePolicy(input.content)
      )
    ) {
      throw new RuntimeConfigFileServiceError(
        'resource_policy_confirmation_required',
        'Change Workspace resource Policy through its approved request and confirmation.',
        409
      );
    }
    const diagnostics = [
      ...this.validateSingleFile(spec, input.content, preloaded),
      ...this.collectModelWorkerSaveWarnings(spec, input.content, preloaded),
    ];

    if (hasBlockingDiagnostics(diagnostics)) {
      throw invalidConfigContentError(diagnostics);
    }

    this.assertSupportedWorkspaceMaterialization(spec, input.content, preloaded);
    this.prepareCredentialBindingAudit(spec, preloadedPrevious, input.content);

    const saved = await this.saveViaFileWorker({
      id: input.id,
      kind: input.kind,
      content: input.content,
      change: { kind: 'update', expectedRevision: input.expectedRevision },
      allowPolicyWrite: admission?.policyWrite,
      requireUnchangedWorkspacePolicy: admission?.requireUnchangedWorkspacePolicy,
    });

    const credentialChanges = this.prepareCredentialBindingAudit(
      spec,
      saved.previousContent,
      input.content
    );
    const changedKeys =
      spec.kind === 'server' ? changedServerConfigKeys(saved.previousContent, input.content) : [];
    if (changedKeys.length) {
      try {
        await recordServerAuditEvent(this.dataRoot, {
          action: 'server.config.update',
          actor: this.actor,
          outcome: 'succeeded',
          resource: 'config:server.jsonc',
          summary: JSON.stringify({ changedKeys }),
        });
      } catch (cause) {
        throw new RuntimeConfigFileServiceError(
          'config_file_saved_audit_unknown',
          'Configuration was saved, but its Audit completion is unknown. Inspect the file and Audit before another request.',
          503,
          { cause }
        );
      }
    }
    await this.auditCatalogAuthorityChanges(
      spec,
      saved.previousContent,
      input.content,
      credentialChanges
    );

    return RuntimeConfigFileWriteResponseSchema.parse({
      file: saved.file,
      diagnostics,
    });
  }

  /**
   * Removes one contained Provider file off Main after revision validation and secret revocation.
   * Config and Vault have separate effect domains: a failed unlink does not restore a revoked key.
   *
   * @param input Exact file identity and expected existing revision.
   * @throws RuntimeConfigFileServiceError for validation, revision or partial-effect failures.
   */
  public async deleteFile(input: RuntimeConfigFileDeleteRequest): Promise<void> {
    const spec = this.resolveFileSpecWithoutFs(input.id, input.kind);
    const prepared = await fileWorkerDeleteConfigFile({
      dataRoot: this.dataRoot,
      userId: this.userId,
      workspaceIds: this.workspaceIds,
      id: input.id,
      kind: input.kind,
      expectedRevision: input.expectedRevision,
      phase: 'prepare',
    });
    if (prepared.kind === 'refused') throw refusalToServiceError(prepared);
    if (prepared.kind === 'deleted') return;

    const diagnostics = this.validateSingleFile(spec, prepared.content);
    if (hasBlockingDiagnostics(diagnostics)) throw invalidConfigContentError(diagnostics);

    if (!this.revokeProviderSecret) {
      throw new RuntimeConfigFileServiceError(
        'vault_storage_unavailable',
        'Vault storage is unavailable.',
        503
      );
    }
    const release = reserveProviderKeyWrite(this.dataRoot, prepared.secretRef);
    if (!release) {
      throw new RuntimeConfigFileServiceError(
        'provider_api_key_update_active',
        'The provider key is being updated. Wait for the update to finish before removing the provider.',
        409
      );
    }
    try {
      try {
        await this.revokeProviderSecret(prepared.secretRef);
      } catch (error) {
        if (error instanceof RuntimeConfigFileServiceError) throw error;
        if (error instanceof VaultChangeUnknownError)
          throw new RuntimeConfigFileServiceError(error.code, error.message, error.status, {
            cause: error,
          });
        throw new RuntimeConfigFileServiceError(
          error instanceof VaultBackendError && error.code === 'vault-locked'
            ? 'vault_backend_not_available'
            : 'vault_mutation_failed',
          'Vault mutation failed; inspect inventory before a new request.',
          error instanceof VaultBackendError && error.code === 'vault-locked' ? 423 : 409,
          { cause: error }
        );
      }
      // Recheck after revocation inside the shared worker so a concurrently saved revision survives.
      const removed = await fileWorkerDeleteConfigFile({
        dataRoot: this.dataRoot,
        userId: this.userId,
        workspaceIds: this.workspaceIds,
        id: input.id,
        kind: input.kind,
        expectedRevision: input.expectedRevision,
        phase: 'remove',
      });
      if (removed.kind === 'refused') throw refusalToServiceError(removed);
    } finally {
      release();
    }
  }

  /**
   * Validates runtime config draft files off Main by reading the config tree on the shared file
   * worker and applying drafts in memory without touching the real data root or blocking Main.
   */
  public async validateAsync(
    input: RuntimeConfigValidationRequest
  ): Promise<RuntimeConfigValidationResponse> {
    const specs = input.files.map((file) => ({
      file,
      spec: this.resolveFileSpecWithoutFs(file.id),
    }));
    const tree = await fileWorkerReadConfigTree({
      dataRoot: this.dataRoot,
      scope: 'scoped',
      userId: this.userId,
      workspaceIds: this.workspaceIds,
      includeSkillCatalogs: specs.some(({ spec }) => spec.kind === 'workspace'),
    });
    const singleFileDiagnostics = specs.flatMap(({ file, spec }) =>
      this.validateSingleFile(spec, file.content, tree)
    );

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

    const overlaid = applyDraftsToConfigTree(this.dataRoot, tree, specs);
    try {
      const { snapshot, plan: authoredPlan } =
        this.runtimeConfigManager.prepareReloadCandidateFromTree(overlaid, input.mode);
      if (authoredPlan.rejected.length === 0)
        await this.runtimeConfigManager.checkVaultSource(snapshot);
      return this.finishValidationResponse(
        singleFileDiagnostics,
        input.mode,
        snapshot,
        authoredPlan
      );
    } catch (error) {
      return this.failedValidationResponse(singleFileDiagnostics, error);
    }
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
      return this.finishValidationResponse(
        singleFileDiagnostics,
        input.mode,
        snapshot,
        authoredPlan
      );
    } catch (error) {
      return this.failedValidationResponse(singleFileDiagnostics, error);
    } finally {
      removePrivateTreeSync(tempRoot);
    }
  }

  private finishValidationResponse(
    singleFileDiagnostics: RuntimeConfigFileDiagnostic[],
    mode: RuntimeConfigValidationRequest['mode'],
    snapshot: ReturnType<RuntimeConfigManager['prepareReloadCandidate']>['snapshot'],
    authoredPlan: RuntimeConfigReloadPlan
  ): RuntimeConfigValidationResponse {
    const plan =
      authoredPlan.rejected.length > 0 ||
      (mode === 'strict' && authoredPlan.requiresRestart.length > 0)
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
    if (!hasBlockingDiagnostics(diagnostics) && snapshot.gatewayConfig.enabled) {
      try {
        for (const model of resolveLogicalModelCatalog(
          snapshot.gatewayConfig,
          snapshot.providerRegistry,
          undefined,
          undefined,
          snapshot.modelPresets
        )) {
          if (!planLogicalModel(model, [], () => true).some((selection) => selection.selected)) {
            const message = `Logical model ${model.id} currently has no available supply.`;
            if (
              !diagnostics.some(
                (existing) =>
                  existing.fileId === 'gateway.jsonc' &&
                  existing.severity === 'info' &&
                  existing.message === message
              )
            ) {
              diagnostics.push({
                fileId: 'gateway.jsonc',
                severity: 'info',
                code: 'gateway.logical_model_unavailable',
                message,
                source: 'DATA_ROOT/config/gateway.jsonc',
                jsonPath: null,
                range: null,
              });
            }
          }
        }
      } catch {
        // Blocking structural gateway diagnostics are already reported in snapshot.diagnostics.
      }
    }

    return RuntimeConfigValidationResponseSchema.parse({
      valid: !hasBlockingDiagnostics(runtimeDiagnostics),
      diagnostics,
      runtimeConfig: this.readRuntimeConfigStatus(),
      plan: this.runtimeConfigManager.reportCurrentRestart(plan),
    });
  }

  private failedValidationResponse(
    singleFileDiagnostics: RuntimeConfigFileDiagnostic[],
    error: unknown
  ): RuntimeConfigValidationResponse {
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
  }

  private async saveViaFileWorker(input: {
    readonly id: string;
    readonly kind: RuntimeConfigFileKind;
    readonly content: string;
    readonly change:
      | { readonly kind: 'create' }
      | { readonly kind: 'update'; readonly expectedRevision: string | null | undefined };
    readonly allowPolicyWrite?: boolean | undefined;
    readonly requireUnchangedWorkspacePolicy?: boolean | undefined;
  }): Promise<{
    readonly file: RuntimeConfigFileSummary;
    readonly previousContent: string | null;
  }> {
    const result = await fileWorkerSaveConfigFile({
      dataRoot: this.dataRoot,
      userId: this.userId,
      workspaceIds: this.workspaceIds,
      id: input.id,
      kind: input.kind,
      content: input.content,
      change: input.change,
      allowPolicyWrite: input.allowPolicyWrite,
      requireUnchangedWorkspacePolicy: input.requireUnchangedWorkspacePolicy,
    });
    switch (result.kind) {
      case 'saved':
        return { file: result.file, previousContent: result.previousContent };
      case 'refused':
        throw refusalToServiceError(result);
      case 'unacknowledged-publication':
        throw new RuntimeConfigFileServiceError(
          'recovery_required',
          'The configuration file was published, but the save could not be acknowledged. Read back the file and its revision before retrying.',
          409
        );
      case 'write-failed':
        throw new Error('Configuration save failed. Inspect the file before retrying.');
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
   * Resolves and scope-checks one config file id without touching the filesystem on Main.
   * Final containment and symlink verification run inside the off-Main file worker.
   */
  private resolveFileSpecWithoutFs(
    id: string,
    expectedKind?: RuntimeConfigFileKind
  ): RuntimeConfigFileSpec {
    const spec = parseFileIdOrThrow(id);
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
      if (!this.workspaceIds.includes(spec.workspaceId ?? '')) throw invalidPathError(id);
    } else if (spec.kind === 'user') {
      if (spec.userId !== this.userId) throw invalidPathError(id);
    }
    return { ...spec, absolutePath };
  }

  /**
   * Resolves and validates one config file id.
   *
   * @param id Runtime config file id.
   * @param expectedKind Optional expected kind.
   * @returns Resolved file spec.
   */
  private resolveFileSpec(id: string, expectedKind?: RuntimeConfigFileKind): RuntimeConfigFileSpec {
    const spec = this.resolveFileSpecWithoutFs(id, expectedKind);

    if (isWorkspaceScopedKind(spec.kind)) {
      this.assertInsideWorkspaceConfigRoot(spec.workspaceId ?? '', spec.absolutePath, true);
    } else if (spec.kind === 'user') {
      this.assertInsideUserConfigRoot(spec.userId ?? '', spec.absolutePath, true);
    } else {
      this.assertInsideConfigRoot(spec.absolutePath, true);
    }

    return spec;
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
   * @param preloaded Optional off-Main config tree snapshot so validation does zero sync fs on Main.
   * @returns File diagnostics.
   */
  private validateSingleFile(
    spec: RuntimeConfigFileSpec,
    content: string,
    preloaded?: ConfigFileTreeSnapshot
  ): RuntimeConfigFileDiagnostic[] {
    let parsed: unknown;
    if (spec.kind === 'model-preset') {
      try {
        parsed = parseModelPresetsJsonc(content, `DATA_ROOT/config/${spec.relativePath}`);
      } catch (error) {
        if (error instanceof ModelPresetsJsoncError) {
          const end = error.endLocation ?? error.location;
          const range = error.location
            ? {
                startLine: error.location.line,
                startColumn: error.location.column,
                endLine: end!.line,
                endColumn: end!.column,
              }
            : null;
          return [
            {
              fileId: spec.relativePath,
              severity: 'error',
              code: error.code,
              message: error.message,
              source: `DATA_ROOT/config/${spec.relativePath}`,
              jsonPath: error.jsonPath,
              range,
            },
          ];
        }
        throw error;
      }
    } else {
      const errors: ParseError[] = [];
      parsed = parse(content, errors, {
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
    }

    const schema =
      spec.kind === 'workspace'
        ? WorkspaceConfigSchema.superRefine((config, context) => {
            const skillIds = config.workspace.assistant.resources?.skillIds ?? [];
            if (skillIds.length === 0) return;
            const path = ['workspace', 'assistant', 'resources', 'skillIds'];
            const workspaceId = spec.workspaceId ?? '';
            if (preloaded) {
              const available = preloaded.workspaceSkillIds[workspaceId];
              if (!available) {
                context.addIssue({
                  code: 'custom',
                  message: 'Current Workspace Skill catalog is unavailable.',
                  path,
                });
                return;
              }
              const existing = new Set(available);
              if (skillIds.some((id) => !existing.has(id))) {
                context.addIssue({
                  code: 'custom',
                  message: 'Selected Skill IDs must exist in this Workspace catalog.',
                  path,
                });
              }
              return;
            }
            try {
              // Catalog path helpers also provision directories; draft validation must only read.
              const workspaceRoot = join(this.dataRoot, 'workspaces', workspaceId);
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
    const diagnosticSource =
      spec.kind === 'model-preset' || spec.kind === 'gateway'
        ? `DATA_ROOT/config/${spec.relativePath}`
        : spec.relativePath;
    let result: ReturnType<typeof schema.safeParse>;
    try {
      result =
        spec.kind === 'server' ||
        spec.kind === 'workspace' ||
        spec.kind === 'provider' ||
        spec.kind === 'model-preset'
          ? readRetainedV1(parsed, (record) => schema.safeParse(record))
          : schema.safeParse(parsed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unsupported retained record format.';
      return [
        {
          fileId: spec.relativePath,
          severity: 'error',
          code: `invalid_${spec.kind}_config`,
          message:
            spec.kind === 'model-preset' || spec.kind === 'gateway'
              ? `${diagnosticSource} at $.schemaVersion: ${detail}`
              : detail,
          source: diagnosticSource,
          jsonPath: '$.schemaVersion',
          range: null,
        },
      ];
    }

    if (result.success) {
      if (spec.kind === 'server' || spec.kind === 'user' || spec.kind === 'workspace') {
        const retainedText = preloaded
          ? readContentFromTree(preloaded, spec)
          : existsSync(spec.absolutePath)
            ? readCanonicalTextFile(spec.absolutePath)
            : null;
        const retained = retainedText !== null ? parseJsoncObject(retainedText) : {};
        const binding = (document: Record<string, unknown>): unknown => {
          const owner = spec.kind === 'workspace' ? document.workspace : document;
          return owner && typeof owner === 'object'
            ? (owner as Record<string, unknown>).defaultKnowledgeBaseId
            : undefined;
        };
        let retainedBinding: unknown;
        try {
          retainedBinding =
            retainedText !== null && (spec.kind === 'server' || spec.kind === 'workspace')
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
      if (spec.kind === 'agent' || spec.kind === 'workspace') {
        const retainedText = preloaded
          ? readContentFromTree(preloaded, spec)
          : existsSync(spec.absolutePath)
            ? readCanonicalTextFile(spec.absolutePath)
            : null;
        const networkHostDiagnostics = validateNewSandboxNetworkGrantHosts(
          spec,
          result.data,
          retainedText
        );
        if (networkHostDiagnostics.length > 0) {
          return networkHostDiagnostics;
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
        spec.kind === 'model-preset' ||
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

    const jsonPath = formatFirstZodIssueJsonPath(result.error);
    const detail = z.prettifyError(result.error);
    return [
      {
        fileId: spec.relativePath,
        severity: 'error',
        code: `invalid_${spec.kind}_config`,
        message:
          spec.kind === 'model-preset' || spec.kind === 'gateway'
            ? `${diagnosticSource} at ${jsonPath}: ${detail}`
            : detail,
        source: diagnosticSource,
        jsonPath,
        range: null,
      },
    ];
  }

  /**
   * Collects non-blocking Worker model metadata warnings for Gateway, Provider, and model-catalog
   * saves using the off-Main preloaded config tree.
   */
  private collectModelWorkerSaveWarnings(
    spec: RuntimeConfigFileSpec,
    content: string,
    preloaded: ConfigFileTreeSnapshot
  ): RuntimeConfigFileDiagnostic[] {
    if (spec.kind !== 'gateway' && spec.kind !== 'provider' && spec.kind !== 'model-catalog') {
      return [];
    }
    try {
      const overlaid = applyDraftsToConfigTree(this.dataRoot, preloaded, [
        { file: { id: spec.relativePath, content }, spec },
      ]);
      const { snapshot } = this.runtimeConfigManager.prepareReloadCandidateFromTree(
        overlaid,
        'safe'
      );
      return snapshot.diagnostics
        .filter(
          (diagnostic) =>
            (diagnostic.severity === 'info' || diagnostic.severity === 'warning') &&
            (diagnostic.code === 'gateway.model_defaulted_output_limit' ||
              diagnostic.code === 'gateway.model_defaulted_text_only_input' ||
              diagnostic.code === 'gateway.model_incompatible_worker_inputs' ||
              diagnostic.code === 'provider.unknown_model_context')
        )
        .map(runtimeDiagnosticToFileDiagnostic);
    } catch {
      return [];
    }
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
    content: string,
    preloaded?: ConfigFileTreeSnapshot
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
        : preloaded
          ? preloaded.agents.flatMap((entry) => {
              const result = AuthoredAgentConfigSchema.safeParse(parse(entry.content));
              return result.success ? [result.data] : [];
            })
          : this.listDirectoryFiles('agents', '.agent.jsonc', 'agent').flatMap((file) => {
              const result = AuthoredAgentConfigSchema.safeParse(
                parse(this.readFile(file.id).content)
              );
              return result.success ? [result.data] : [];
            });
    const catalogs = preloaded
      ? preloaded.workspaces.flatMap((entry) =>
          entry.dataSources &&
          `workspaces/${entry.workspaceId}/data-sources.jsonc` !== spec.relativePath
            ? [parseWorkspaceDataSourceCatalog(parse(entry.dataSources.content))]
            : []
        )
      : this.listWorkspaceFiles()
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
      const spec = parseFileIdOrThrow(file.id);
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
        throw new RuntimeConfigFileServiceError(
          'config_file_saved_audit_unknown',
          'Configuration was saved, but its Audit completion is unknown. Inspect the file and Audit before another request. No reload or automatic repair is implied.',
          503,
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
            503,
            { cause: error }
          );
        }
      }
    }
  }

  private defaultAgentLogicalModelId(preloaded?: ConfigFileTreeSnapshot): string {
    const preloadedGatewayContent = preloaded?.gateway?.content;
    if (preloadedGatewayContent !== undefined) {
      const errors: ParseError[] = [];
      const parsed = parse(preloadedGatewayContent, errors, { allowTrailingComma: true });
      if (errors.length === 0) {
        const gateway = GatewayConfigSchema.safeParse(parsed);
        if (gateway.success) {
          const fromDisk = gateway.data.defaultLogicalModelId ?? gateway.data.logicalModels[0]?.id;
          if (fromDisk) return fromDisk;
        }
      }
    }
    const loadedGateway = this.runtimeConfigManager.current().gatewayConfig;
    return loadedGateway.defaultLogicalModelId ?? loadedGateway.logicalModels[0]?.id ?? 'core';
  }

  /**
   * Returns a server-owned template for a new provider, agent, or workspace config file.
   *
   * @param spec Resolved file spec.
   * @param preloaded Optional pre-read config tree for the active Data Root.
   * @returns JSONC template content.
   */
  private templateForSpec(spec: RuntimeConfigFileSpec, preloaded?: ConfigFileTreeSnapshot): string {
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

    if (spec.kind === 'model-preset') {
      return readSuppliedModelPresetsTemplate();
    }

    if (spec.kind === 'gateway') {
      return `{
  "schemaVersion": 1,
  "enabled": true,
  "requiredFeatures": ["${GATEWAY_ROUTING_FEATURE}"],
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

    const workerImage = this.releaseWorkerImage;
    if (workerImage.status === 'missing-in-release') {
      throw new RuntimeConfigFileServiceError(
        'release_worker_image_missing',
        workerImage.reason,
        422
      );
    }
    const preferredLogicalModelId = this.defaultAgentLogicalModelId(preloaded);

    return `{
  "schemaVersion": 1,
  "id": "${id}",
  "displayName": "${titleFromId(id)}",
  "requiredFeatures": [],
  "runtime": {
    "kind": "codex",
    "adapter": "codex",
    "version": "0.180.0",
    "image": {
      "kind": "reference",
      "ref": ${JSON.stringify(workerImage.reference ?? DEV_WORKER_IMAGE_REF)},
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
    "preferredLogicalModelId": ${JSON.stringify(preferredLogicalModelId)},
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
    wrapConfigFileOpError(() =>
      assertInsideUserConfigSourceRoot(this.dataRoot, userId, path, allowMissing)
    );
  }

  /**
   * Ensures one path is inside DATA_ROOT/config and not a symlink escape.
   *
   * @param path Path to validate.
   * @param allowMissing Whether the path may not exist yet.
   */
  private assertInsideConfigRoot(path: string, allowMissing = false): void {
    wrapConfigFileOpError(() => assertInsideRuntimeConfigRoot(this.dataRoot, path, allowMissing));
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
    wrapConfigFileOpError(() =>
      assertInsideWorkspaceConfigSourceRoot(this.dataRoot, workspaceId, path, allowMissing)
    );
  }
}

function refusalToServiceError(refusal: ConfigFileRefusal): RuntimeConfigFileServiceError {
  return new RuntimeConfigFileServiceError(refusal.code, refusal.message, refusal.status);
}

function wrapConfigFileOpError<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof RuntimeConfigFileServiceError) throw error;
    if (error instanceof Error) {
      const coded = error as Error & { code?: unknown; status?: unknown };
      if (typeof coded.code === 'string' && typeof coded.status === 'number') {
        throw new RuntimeConfigFileServiceError(coded.code, error.message, coded.status, {
          cause: error,
        });
      }
    }
    throw error;
  }
}

function parseFileIdOrThrow(id: string): Omit<RuntimeConfigFileSpec, 'absolutePath'> {
  return wrapConfigFileOpError(() => parseConfigFileId(id));
}

function readContentFromTree(
  tree: ConfigFileTreeSnapshot,
  spec: RuntimeConfigFileSpec
): string | null {
  switch (spec.kind) {
    case 'server':
      return tree.server?.content ?? null;
    case 'gateway':
      return tree.gateway?.content ?? null;
    case 'model-catalog':
      return tree.modelCatalog?.content ?? null;
    case 'model-preset':
      return tree.modelPresets?.content ?? null;
    case 'internal-role':
      return tree.internalRoleProfiles?.content ?? null;
    case 'provider': {
      const fileName = basename(spec.relativePath);
      return tree.providers.find((entry) => entry.fileName === fileName)?.content ?? null;
    }
    case 'agent': {
      const fileName = basename(spec.relativePath);
      return tree.agents.find((entry) => entry.fileName === fileName)?.content ?? null;
    }
    case 'user':
      return tree.users.find((entry) => entry.userId === spec.userId)?.content ?? null;
    case 'workspace':
      return (
        tree.workspaces.find((entry) => entry.workspaceId === spec.workspaceId)?.workspaceConfig
          ?.content ?? null
      );
    case 'data-source':
      return (
        tree.workspaces.find((entry) => entry.workspaceId === spec.workspaceId)?.dataSources
          ?.content ?? null
      );
  }
}

/** Overlays draft texts onto a pre-read off-Main config tree without writing temporary files. */
function applyDraftsToConfigTree(
  dataRoot: string,
  base: ConfigFileTreeSnapshot,
  drafts: readonly {
    readonly file: { readonly id: string; readonly content: string };
    readonly spec: RuntimeConfigFileSpec;
  }[]
): ConfigFileTreeSnapshot {
  let server = base.server;
  let gateway = base.gateway;
  let modelCatalog = base.modelCatalog;
  let modelPresets = base.modelPresets;
  let internalRoleProfiles = base.internalRoleProfiles;
  const providers = [...base.providers];
  const agents = [...base.agents];
  const users = [...base.users];
  const workspaces = base.workspaces.map((entry) => ({ ...entry }));

  for (const { file, spec } of drafts) {
    const entry = { path: spec.absolutePath, content: file.content };
    switch (spec.kind) {
      case 'server':
        server = entry;
        break;
      case 'gateway':
        gateway = entry;
        break;
      case 'model-catalog':
        modelCatalog = entry;
        break;
      case 'model-preset':
        modelPresets = entry;
        break;
      case 'internal-role':
        internalRoleProfiles = entry;
        break;
      case 'provider': {
        const fileName = basename(spec.relativePath);
        const index = providers.findIndex((item) => item.fileName === fileName);
        if (index >= 0) providers[index] = { fileName, ...entry };
        else {
          providers.push({ fileName, ...entry });
          providers.sort((a, b) =>
            a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0
          );
        }
        break;
      }
      case 'agent': {
        const fileName = basename(spec.relativePath);
        const index = agents.findIndex((item) => item.fileName === fileName);
        if (index >= 0) agents[index] = { fileName, ...entry };
        else {
          agents.push({ fileName, ...entry });
          agents.sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));
        }
        break;
      }
      case 'user': {
        const userId = spec.userId ?? '';
        const index = users.findIndex((item) => item.userId === userId);
        if (index >= 0) users[index] = { userId, ...entry };
        else {
          users.push({ userId, ...entry });
          users.sort((a, b) => compareCodeUnits(a.userId, b.userId));
        }
        break;
      }
      case 'workspace':
      case 'data-source': {
        const workspaceId = spec.workspaceId ?? '';
        let target = workspaces.find((item) => item.workspaceId === workspaceId);
        if (!target) {
          target = {
            workspaceId,
            workspaceConfig: null,
            dataSources: null,
            resourceCatalog: null,
          };
          workspaces.push(target);
          workspaces.sort((a, b) => compareCodeUnits(a.workspaceId, b.workspaceId));
        }
        if (spec.kind === 'workspace') {
          target.workspaceConfig = {
            path: join(dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc'),
            content: file.content,
          };
        } else {
          target.dataSources = {
            path: join(dataRoot, 'workspaces', workspaceId, 'config', 'data-sources.jsonc'),
            content: file.content,
          };
        }
        break;
      }
    }
  }

  return {
    server,
    gateway,
    modelCatalog,
    modelPresets,
    internalRoleProfiles,
    providers,
    agents,
    users,
    workspaces,
    workspaceSkillIds: base.workspaceSkillIds,
    ...(base.layoutMarkerPresent !== undefined
      ? { layoutMarkerPresent: base.layoutMarkerPresent }
      : {}),
  };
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

  if (kind === 'model-preset') return ModelPresetsConfigSchema;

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

interface SandboxNetworkGrantEntry {
  readonly grantKey: string;
  readonly id: string;
  readonly host: string;
  readonly jsonPath: string;
}

function extractSandboxNetworkGrantEntries(
  kind: 'agent' | 'workspace',
  parsedData: unknown
): SandboxNetworkGrantEntry[] {
  const entries: SandboxNetworkGrantEntry[] = [];
  if (kind === 'agent') {
    const agent = parsedData as {
      readonly sandbox?: { readonly network?: ReadonlyArray<Record<string, unknown>> };
    };
    const grants = agent.sandbox?.network ?? [];
    for (let i = 0; i < grants.length; i += 1) {
      const grant = grants[i];
      if (!grant || typeof grant.host !== 'string' || typeof grant.id !== 'string') continue;
      entries.push({
        grantKey: JSON.stringify(['agent', grant]),
        id: grant.id,
        host: grant.host,
        jsonPath: `$.sandbox.network[${i}].host`,
      });
    }
    return entries;
  }
  const workspace = parsedData as {
    readonly workspace?: {
      readonly agents?: ReadonlyArray<{
        readonly agentId?: string;
        readonly sandbox?: { readonly network?: ReadonlyArray<Record<string, unknown>> };
      }>;
    };
  };
  const agents = workspace.workspace?.agents ?? [];
  for (let ai = 0; ai < agents.length; ai += 1) {
    const binding = agents[ai];
    const agentId = binding?.agentId ?? String(ai);
    const grants = binding?.sandbox?.network ?? [];
    for (let gi = 0; gi < grants.length; gi += 1) {
      const grant = grants[gi];
      if (!grant || typeof grant.host !== 'string' || typeof grant.id !== 'string') continue;
      entries.push({
        grantKey: JSON.stringify([agentId, grant]),
        id: grant.id,
        host: grant.host,
        jsonPath: `$.workspace.agents[${ai}].sandbox.network[${gi}].host`,
      });
    }
  }
  return entries;
}

/**
 * Refuses newly authored or edited Sandbox network grants that target non-public hosts while
 * preserving edits to unrelated fields of retained files whose existing grants remain unchanged.
 */
function validateNewSandboxNetworkGrantHosts(
  spec: RuntimeConfigFileSpec,
  candidateData: unknown,
  retainedText: string | null
): RuntimeConfigFileDiagnostic[] {
  if (spec.kind !== 'agent' && spec.kind !== 'workspace') return [];
  const retainedKeys = new Set<string>();
  if (retainedText !== null) {
    try {
      const retainedParsed = parseJsoncObject(retainedText);
      const retainedResult =
        spec.kind === 'workspace'
          ? readRetainedV1(retainedParsed, (record) => WorkspaceConfigSchema.safeParse(record))
          : AuthoredAgentConfigSchema.safeParse(retainedParsed);
      if (retainedResult.success) {
        for (const entry of extractSandboxNetworkGrantEntries(spec.kind, retainedResult.data)) {
          retainedKeys.add(entry.grantKey);
        }
      }
    } catch {
      // Unparseable retained file grants no carry-over exemption.
    }
  }
  const diagnostics: RuntimeConfigFileDiagnostic[] = [];
  for (const entry of extractSandboxNetworkGrantEntries(spec.kind, candidateData)) {
    if (!isNonPublicWorkerSandboxNetworkHost(entry.host)) continue;
    if (retainedKeys.has(entry.grantKey)) continue;
    diagnostics.push({
      fileId: spec.relativePath,
      severity: 'error',
      code: 'invalid_sandbox_network_host',
      message: `Sandbox network grant "${entry.id}" names the host "${entry.host}", which is not public. Sandbox network grants reach public addresses only. Remove the grant or name a public host.`,
      source: spec.relativePath,
      jsonPath: entry.jsonPath,
      range: null,
    });
  }
  return diagnostics;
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
  const first = diagnostics.find((entry) => entry.severity === 'error') ?? diagnostics[0];
  if (!first) {
    return new RuntimeConfigFileServiceError(
      'config_file_invalid',
      'Runtime config file content is invalid.',
      400
    );
  }
  const parts = [first.message];
  if (first.jsonPath && !first.message.includes(first.jsonPath)) {
    parts.unshift(first.jsonPath);
  }
  if (first.source && !first.message.includes(first.source)) {
    parts.unshift(first.source);
  }
  return new RuntimeConfigFileServiceError('config_file_invalid', parts.join(': '), 400);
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
  severity: 'error' | 'warning' | 'info';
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
