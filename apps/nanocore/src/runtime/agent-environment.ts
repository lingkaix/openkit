import { hashOpenKitAccessTokenSecret, isOpenKitAccessTokenSecret } from '../auth/access-token.js';
import {
  aepVaultGrantScope,
  assertCredentialGrantMatchesDeclaration,
  requireDeclarationGrant,
  requireDeclarationReference,
} from './worker-credential-authority.js';

export { assertCurrentWorkerCredentialAuthority } from './worker-credential-authority.js';

import { existsSync } from 'node:fs';
import { setImmediate as yieldToMain } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { GoalTaskLinkSchema, type MaterializedWorkspaceRoot } from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentCaptureCoverage,
  AgentEnvironmentCaptureCoverageSchema,
  type AgentEnvironmentCredentialDeclaration,
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  DEFAULT_NATIVE_LOG_MAX_BYTES,
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
  planSessionWorkspaceMaterialization,
  requireCredentialFreeHttpsGitLocator,
  resolveWorkspaceDataSourceReference,
  resolveWorkspaceMcpServer,
  type SessionWorkspaceMaterializationPlan,
  WORKER_CREDENTIAL_FILE_REQUIREMENT,
  WORKER_RUNTIME_PROVENANCE_FEATURE,
  type WorkspaceDataSourceCatalog,
  type WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import {
  type ActorRef,
  ActorRefSchema,
  compareCodeUnits,
  ThreadSchema,
  type TurnSchema,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  WORKER_ADAPTER_SUPPLY_FORMS,
  workerSessionInputPaths,
  workerTurnCapturePaths,
} from '@openkit/worker-protocol';
import { ZodError, type z } from 'zod';
import type { ResolvedAgentSetup } from '../agents/setup-resolver.js';
import { publishedErrorMessage } from '../api-errors.js';
import {
  currentScheduledTurnWorkspaceAuthority,
  currentWorkerLineageWorkspaceAuthority,
  readCurrentWorkspacePolicy,
} from '../auth/operation-authorizer.js';
import { isThreadVisible, type ThreadVisibilityReadPort } from '../auth/thread-visibility.js';
import {
  CatalogContentUnavailableError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  composeWorkspaceMcpCatalog,
  loadWorkspaceResourceCatalog,
  readWorkspaceSkillSnapshot,
} from '../catalog/resource-catalog.js';
import { WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE } from '../config/runtime-config.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID } from '../policy/permission-decisions.js';
import { createSecurityCanaryMcpSupply } from '../security/canaries.js';
import { readProduct } from '../storage/control-store-product-records.js';
import { borrowWorkspaceReadDb, type CoreDb, openWorkspaceReadDb } from '../storage/db.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { isTargetIssuedEffectAuthority } from '../storage/workspace-import-authority.js';
import { type VaultBackend, vaultSecretMaterialToString } from '../vault/vault-backend.js';
import type { VaultGrantRecord } from '../vault/vault-grants.js';
import type { VaultReferenceRecord } from '../vault/vault-references.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import { createVaultInjectionPlan } from '../vault-injection-plans.js';
import type { CreateVaultInjectionReceiptInput } from '../vault-injection-receipts.js';
import {
  isSuppliedWorkspaceRepositoryRoot,
  workspaceRepositoryRootId,
  workspaceRepositorySource,
} from '../workspace/repository-source.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import {
  isSchedulerExecutionBusyRefusal,
  listSchedulerExecutionAttemptsForTurn,
} from './execution-attempt-records.js';
import { readNativeGoalView } from './goal-owner.js';
import {
  type NanoHostEnvironmentRead,
  resolvePublicNativeEnvironment,
} from './native-environment.js';
import { createOpenkitGenerativeMcpSupply } from './openkit-generative-supply.js';
import { createOpenkitWorkMcpSupply } from './openkit-work-supply.js';
import { TurnStartValidationError } from './orchestrator.js';
import {
  readConfiguredWorkerProviderAccessShape,
  type WorkerProviderAccessShapeReader,
  type WorkerProviderCredentialBinding,
  WorkerProviderCredentialBindingSchema,
} from './provider-credential-binding.js';
import {
  assertCurrentPublicNetworkGrants,
  canonicalPublicNetworkHost,
  type PublicNetworkConfiguration,
} from './public-network-grants.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';
import {
  assertCurrentWorkspaceSources,
  assertSupportedWorkspaceSourceInputs,
  assertWorkspaceSourcePolicy,
  blockedWorkspaceSource,
  WORKSPACE_REPOSITORY_RECOVERY,
} from './workspace-source-admission.js';

type Turn = z.infer<typeof TurnSchema>;

/** Session-static policy label for the Turn-specific Context Package workspace root. */
const CONTEXT_PACKAGE_FILESYSTEM_RULE_ID = 'openkit-context-package';

/**
 * OpenShell package target for real sandbox materialization.
 */
export interface ResolveOpenShellAgentEnvironmentBackendInput {
  /** Backend target kind. */
  kind: 'openshell';
}

/**
 * Backend package target selected by NanoCore before materialization.
 */
export type ResolveAgentEnvironmentBackendInput = ResolveOpenShellAgentEnvironmentBackendInput;

/** Reference-only Provider preparation; material remains inside the governed binding operation. */
export type ResolvedAgentEnvironmentProviderCredential = WorkerProviderCredentialBinding;

/** Reference-only file supply prepared for the governed private delivery operation. */
export interface ResolvedAgentEnvironmentRuntimeFileCredential {
  /** Exact admitted declaration; transient binding identity, never secret material. */
  readonly declarationId: string;
  /** Original grant that authorizes delivery. */
  readonly grantId: string;
  /** Original immutable injection plan. */
  readonly planId: string;
  /** Existing receipt identity, settled only after realized protection is proved. */
  readonly receiptId: string;
  /** Original Vault reference for restart collection comparison. */
  readonly vaultReferenceId: string;
  /** Exact material generation exposed to this binding. */
  readonly materialVersion: number;

  /** Worker-local path that receives the secret file. */
  readonly targetPath: string;
}

/** Backend-private runtime environment credential material resolved for one sandbox launch. */
export interface ResolvedAgentEnvironmentRuntimeEnvCredential {
  /** Original grant that authorized this environment value. */
  grantId?: string;
  /** Original immutable injection plan. */
  planId?: string;
  /** Original receipt identity, settled only after successful injection. */
  receiptId?: string;
  /** Exact non-secret Vault reference and material version retained for restart collection. */
  vaultReferenceId?: string;
  /** Material version that produced this binding's environment value. */
  materialVersion?: number;
  /** Secret environment variable value resolved from the vault backend. */
  readonly credentialValue: string;
  /** Worker-local environment variable name that receives the secret value. */
  readonly targetEnvVarName: string;
}

/** Backend-private prepared Context Package projected into one exact generated AEP input. */
export interface PreparedWorkerContextPackage {
  /** Package-root digest derived from the complete sorted worker-visible file inventory. */
  readonly contentDigest: string;
  /** Prepared host directory transported through the existing workspace-root channel. */
  readonly workspaceRoot: MaterializedWorkspaceRoot;
}

/**
 * Inputs required to resolve one Agent Environment Package for the current container runtime.
 */
export interface ResolveAgentEnvironmentPackageInput {
  /** Immutable persisted Turn admission binding; never inferred from current configuration. */
  captureCoverage: AgentEnvironmentCaptureCoverage;
  /** Complete manifest and provider selection resolved before materialization. */
  agentSetup: ResolvedAgentSetup;
  /** launch ID that the package will govern. */
  launchId: string;
  /** Exact preparation snapshot for an ordered same-Turn successor. */
  packageSnapshotId?: string;
  /** Container backend target for the package. */
  backend?: ResolveAgentEnvironmentBackendInput;
  /** Reads current public-route authority from the active configuration snapshot. */
  readRuntimeConfig?: (() => PublicNetworkConfiguration) | undefined;
  /** Current backend setup support for the independent public-network recheck. */
  supportedRequiredFeatures?: readonly string[] | undefined;
  /** Optional Core database used to derive durable vault grants into package metadata. */
  coreDb?: CoreDb;
  /** Admitted image-default reads used by both compatibility and launch. */
  readNanoHostEnvironment?: NanoHostEnvironmentRead;
  /** ISO timestamp used for deterministic package tests. */
  createdAt?: string;
  /** Current clock used to recheck a materialization lease. */
  now?: () => string;
  /** Client request id associated with the turn start. */
  requestId?: string | null;
  /** Optional immutable Context Package prepared for this exact worker Turn. */
  preparedContextPackage?: PreparedWorkerContextPackage;
  /** Turn that requested worker execution. */
  turn: Turn;
  /** User-facing turn input that the worker should execute. */
  turnInput?: string;
  /** Exact actor whose action triggered this package resolution. */
  triggerActor: ActorRef;
  /** Host-local cwd selected for this turn. */
  workspaceCwd?: string | null;
  /** Exact admitted retained-storage slot selected before package pinning. */
  workerStorageWorkSlotRef?: string;
  /** Materialized workspace roots captured for this turn. */
  workspaceRoots: MaterializedWorkspaceRoot[];
  /** Optional workspace data source catalog for sourceRef-backed roots. */
  workspaceDataSourceCatalog?: WorkspaceDataSourceCatalog;
  /** Optional Workspace MCP catalog used to resolve manifest-selected servers. */
  workspaceMcpServerCatalog?: WorkspaceMcpServerCatalog;
  /** Optional root-id to sourceRef bindings supplied by manifest resolution. */
  workspaceSourceRefs?: Record<string, string>;
  /** Optional vault backend used to validate grant-derived provider attachments. */
  vaultBackend?: () => VaultBackend;
  /** Optional sink for backend-private provider credential material. */
  providerCredentialSink?: (credential: ResolvedAgentEnvironmentProviderCredential) => void;
  /** Optional sink for backend-private runtime file credential material. */
  runtimeFileCredentialSink?: (credential: ResolvedAgentEnvironmentRuntimeFileCredential) => void;
  /** Optional sink for backend-private runtime environment credential material. */
  runtimeEnvCredentialSink?: (credential: ResolvedAgentEnvironmentRuntimeEnvCredential) => void;
  /** Optional sink for receipt metadata persisted only after physical materialization succeeds. */
  credentialReceiptSink?: (receipt: CreateVaultInjectionReceiptInput) => void;
}

/** Non-dispatchable planning projection; capture admission exists only on the constructed AEP. */
export type AgentEnvironmentPackagePreview = Omit<AgentEnvironmentPackage, 'observability'>;

/** Secret-free input used to compute one future Turn's exact AgentSession compatibility key. */
export type ResolveSessionCompatibilityKeyInput = Omit<
  ResolveAgentEnvironmentPackageInput,
  | 'captureCoverage'
  | 'credentialReceiptSink'
  | 'preparedContextPackage'
  | 'providerCredentialSink'
  | 'runtimeEnvCredentialSink'
  | 'runtimeFileCredentialSink'
  | 'vaultBackend'
>;

/**
 * Resolves one container Agent Environment Package slice from NanoCore runtime state.
 *
 * @param input Turn, agent, session, and workspace context.
 * @returns Parsed Agent Environment Package.
 * @throws Error when no supported container backend is selected.
 */
function memoizeRuntimeConfigRead(
  readRuntimeConfig?: (() => PublicNetworkConfiguration) | undefined
): (() => PublicNetworkConfiguration) | undefined {
  if (!readRuntimeConfig) return undefined;
  let cached: PublicNetworkConfiguration | undefined;
  let loaded = false;
  return () => {
    if (!loaded) {
      cached = readRuntimeConfig();
      loaded = true;
    }
    return cached!;
  };
}

export async function resolveAgentEnvironmentPackage(
  input: ResolveAgentEnvironmentPackageInput
): Promise<AgentEnvironmentPackage> {
  if (input.backend?.kind === 'openshell') {
    const captureCoverage = AgentEnvironmentCaptureCoverageSchema.parse(input.captureCoverage);
    const resolved = await resolveOpenShellAgentEnvironmentPackage(
      input,
      input.backend,
      'materialize'
    );
    await yieldToMain();
    const postConfig = memoizeRuntimeConfigRead(input.readRuntimeConfig);
    assertCurrentWorkspaceSources(resolved, postConfig, input.coreDb);
    const nativeLogMaxBytes =
      postConfig?.().openKitConfig.policy?.workDataCapture?.nativeLogMaxBytes ??
      DEFAULT_NATIVE_LOG_MAX_BYTES;
    await yieldToMain();
    return AgentEnvironmentPackageSchema.parse({
      ...resolved,
      observability: {
        captureCoverage,
        audit: { required: true, formats: { preferred: 'ocsf-json' } },
        evidence: {
          collectBackendLogs: true,
          collectSessionFiles: true,
          nativeLogMaxBytes,
        },
      },
    });
  }

  if (input.backend && (input.backend as { kind?: string }).kind === 'host') {
    throw new Error('Host Agent Environment Package backends are not supported.');
  }

  throw new Error('Agent Environment Package resolution requires a container backend.');
}

/**
 * Computes the exact SessionCompatibilityKey from a future Turn's static AEP inputs without secret
 * resolution or durable Vault effects.
 *
 * @param input Future Turn, resolved agent, and static workspace inputs.
 * @returns Exact compatibility key required by scheduler admission and final launch.
 */
export function resolveSessionCompatibilityKey(input: ResolveSessionCompatibilityKeyInput): string {
  const environmentPackage = resolveAgentEnvironmentPackageMetadata(input);
  return (
    environmentPackage.extensions.openkit as {
      sessionWorkspace: SessionWorkspaceMaterializationPlan;
    }
  ).sessionWorkspace.compatibilityKey.digest;
}

/**
 * Resolves non-dispatchable static planning metadata before Turn capture admission.
 *
 * @param input Future Turn, resolved agent, and static workspace inputs.
 * @returns Planning fields with no capture claim, Vault resolution, or durable effects.
 */
export function resolveAgentEnvironmentPackageMetadata(
  input: ResolveSessionCompatibilityKeyInput
): AgentEnvironmentPackagePreview {
  if (input.backend?.kind !== 'openshell') {
    throw new Error('AgentSession compatibility requires a container backend.');
  }
  return resolveOpenShellAgentEnvironmentPackage(
    input,
    input.backend,
    'metadata-only',
    hasWorkerContextPackageCheckpoint(input.coreDb, input.turn)
  );
}

/** Control-loop friendly async variant of {@link resolveAgentEnvironmentPackageMetadata}. */
export async function resolveAgentEnvironmentPackageMetadataAsync(
  input: ResolveSessionCompatibilityKeyInput
): Promise<AgentEnvironmentPackagePreview> {
  if (input.backend?.kind !== 'openshell') {
    throw new Error('AgentSession compatibility requires a container backend.');
  }
  return await resolveOpenShellAgentEnvironmentPackage(
    input,
    input.backend,
    'metadata-only',
    hasWorkerContextPackageCheckpoint(input.coreDb, input.turn),
    true
  );
}

/**
 * Parses static planning components with their existing owners, without claiming a dispatch-valid AEP.
 *
 * @throws DeterministicAgentPreparationError when resolved static package fields violate their schemas.
 */
function parseAgentEnvironmentPlanningFields(
  input: Record<string, unknown>
): AgentEnvironmentPackagePreview {
  const fields = AgentEnvironmentPackageSchema.shape;
  try {
    return {
      schemaVersion: fields.schemaVersion.parse(input.schemaVersion),
      packageId: fields.packageId.parse(input.packageId),
      snapshotId: fields.snapshotId.parse(input.snapshotId),
      createdAt: fields.createdAt.parse(input.createdAt),
      scope: fields.scope.parse(input.scope),
      agent: fields.agent.parse(input.agent),
      runtime: fields.runtime.parse(input.runtime),
      workspace: fields.workspace.parse(input.workspace),
      supply: fields.supply.parse(input.supply),
      control: fields.control.parse(input.control),
      capabilities: fields.capabilities.parse(input.capabilities),
      credentials: fields.credentials.parse(input.credentials),
      vault: fields.vault.parse(input.vault),
      policy: fields.policy.parse(input.policy),
      llm: fields.llm.parse(input.llm),
      resources: fields.resources.parse(input.resources),
      backend: fields.backend.parse(input.backend),
      extensions: fields.extensions.parse(input.extensions),
    };
  } catch (error) {
    if (error instanceof ZodError) {
      throw new DeterministicAgentPreparationError(
        'The Agent Environment Package could not be prepared.'
      );
    }
    throw error;
  }
}

/** Restriction-only physical projection from the loaded Policy and original native Task responsibility. */
function physicalThreadAccess(
  input: Pick<
    ResolveAgentEnvironmentPackageInput,
    'coreDb' | 'readRuntimeConfig' | 'turn' | 'launchId'
  >,
  agentId: string,
  userId: string | null
) {
  const allowed = { network: true, vault: true, write: true };
  if (!input.coreDb || !input.readRuntimeConfig) return allowed;
  const coreDb = input.coreDb;
  const workspaceId = workspaceIdForOwner(input.turn.owner);
  const configured = input
    .readRuntimeConfig()
    .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId);
  // Only the current loaded snapshot owns activation. Raw proposed/imported bytes
  // cannot activate a Policy here; native Workspace readiness remains independent.
  if (!configured) return allowed;
  const authored = configured.config.workspace.policy?.mediation;
  if (!authored?.statements.length) return allowed;
  const policy = readCurrentWorkspacePolicy({ coreDb, workspaceId, policy: authored });
  const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
  try {
    const owner = { kind: 'workspace', workspaceId } as const;
    const workspace = readProduct(db.sqlite, owner, 'workspace', workspaceId);
    if (!workspace) throw new Error('Current Workspace Policy owner is unavailable.');
    const thread = ThreadSchema.parse(
      readProduct(db.sqlite, owner, 'thread', input.turn.threadId)?.record
    );
    // Preparation precedes scheduler admission and binding. The native Goal/Task owner,
    // not an admitted Worker package that cannot yet exist, identifies accountability.
    const row = db.sqlite
      .prepare(
        'SELECT thread_id, goal_id, card_id, payload_json FROM goal_card_tasks WHERE thread_id=?'
      )
      .get(thread.id) as
      | { thread_id: string; goal_id: string; card_id: string; payload_json: string }
      | undefined;
    const link = row ? GoalTaskLinkSchema.parse(JSON.parse(row.payload_json)) : null;
    const goal = link ? readNativeGoalView(db, link.goalId, { useCardId: link.cardId }).goal : null;
    if (
      link &&
      (!row ||
        link.threadId !== row.thread_id ||
        link.goalId !== row.goal_id ||
        link.cardId !== row.card_id ||
        !goal ||
        goal.workspaceId !== workspaceId ||
        goal.activePlanVersionId !== link.planVersionId)
    )
      throw new Error('Current Goal Task Policy responsibility is unavailable.');
    const responsible = goal?.responsibleUserId ?? userId;
    if (!responsible) throw new Error('Current Thread Policy responsibility is unavailable.');
    const store: ThreadVisibilityReadPort = {
      personalWorkspaceCore: coreDb,
      getDataRoot: () => coreDb.dataRoot,
      getWorkspace: () => workspace.record as ReturnType<ThreadVisibilityReadPort['getWorkspace']>,
      getWorkspaceResourceAccess: () => policy,
      getThread: (_workspaceId, id) =>
        ThreadSchema.parse(readProduct(db.sqlite, owner, 'thread', id)?.record),
    };
    const actor = {
      kind: 'agent' as const,
      userId: responsible,
      agentId,
      processId: input.launchId,
    };
    return {
      network: isThreadVisible(store, thread, responsible, false, 'network.egress', actor),
      vault: isThreadVisible(store, thread, responsible, false, 'vault.use', actor),
      write: isThreadVisible(store, thread, responsible, false, 'workspace.write', actor),
    };
  } finally {
    db.sqlite.close();
  }
}

/** Reads whether the existing durable launch path will prepare a Context Package for this Turn. */
function hasWorkerContextPackageCheckpoint(coreDb: CoreDb | undefined, turn: Turn): boolean {
  if (!coreDb) {
    return false;
  }
  const path = workspaceDbPath(coreDb.dataRoot, workspaceIdForOwner(turn.owner));
  if (!existsSync(path)) {
    return false;
  }
  const workspaceId = workspaceIdForOwner(turn.owner);
  const workspaceDb = borrowWorkspaceReadDb(coreDb.dataRoot, workspaceId);
  const checkpointTable = workspaceDb.sqlite
    .prepare(
      `SELECT 1 FROM sqlite_master
         WHERE type = 'table' AND name = 'worker_turn_checkpoints'`
    )
    .get();
  if (!checkpointTable) return false;
  return Boolean(
    workspaceDb.sqlite
      .prepare(
        `SELECT 1 FROM worker_turn_checkpoints
           WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`
      )
      .get(workspaceId, turn.threadId, turn.id)
  );
}

/**
 * Resolves an OpenShell-backed package from NanoCore runtime state.
 *
 * @param input Turn, agent, session, and workspace context.
 * @param backend OpenShell backend target.
 * @returns Parsed OpenShell package.
 * @throws DeterministicAgentPreparationError when authored manifest requirements cannot resolve.
 */
function resolveOpenShellAgentEnvironmentPackage(
  input: Omit<ResolveAgentEnvironmentPackageInput, 'captureCoverage'>,
  backend: ResolveOpenShellAgentEnvironmentBackendInput,
  credentialResolution: 'metadata-only',
  includeExpectedContextPackage?: boolean,
  yieldBeforeParse?: false
): AgentEnvironmentPackagePreview;
function resolveOpenShellAgentEnvironmentPackage(
  input: Omit<ResolveAgentEnvironmentPackageInput, 'captureCoverage'>,
  backend: ResolveOpenShellAgentEnvironmentBackendInput,
  credentialResolution: 'metadata-only',
  includeExpectedContextPackage: boolean,
  yieldBeforeParse: true
): Promise<AgentEnvironmentPackagePreview>;
function resolveOpenShellAgentEnvironmentPackage(
  input: Omit<ResolveAgentEnvironmentPackageInput, 'captureCoverage'>,
  backend: ResolveOpenShellAgentEnvironmentBackendInput,
  credentialResolution: 'materialize',
  includeExpectedContextPackage?: boolean,
  yieldBeforeParse?: boolean
): Promise<AgentEnvironmentPackagePreview>;
function resolveOpenShellAgentEnvironmentPackage(
  input: Omit<ResolveAgentEnvironmentPackageInput, 'captureCoverage'>,
  backend: ResolveOpenShellAgentEnvironmentBackendInput,
  credentialResolution: 'materialize' | 'metadata-only',
  includeExpectedContextPackage = false,
  yieldBeforeParse = false
): AgentEnvironmentPackagePreview | Promise<AgentEnvironmentPackagePreview> {
  if (Object.keys(backend).some((key) => key !== 'kind')) {
    throw new Error('Agent Environment Package backends cannot select retired placement or URLs.');
  }
  const triggerActor = ActorRefSchema.parse(input.triggerActor);
  const responsibleUserId =
    triggerActor.kind === 'user' ? triggerActor.id : triggerActor.responsibleUserId;
  const manifest = input.agentSetup.manifest;
  assertSupportedWorkspaceSourceInputs(manifest);
  // No execution backend currently enforces authored resource limits; preserve intent by refusing it.
  if (manifest.resources && Object.keys(manifest.resources).length > 0) {
    throw new DeterministicAgentPreparationError(
      'Agent resources is not supported; leave resources empty or absent.'
    );
  }
  const readRuntimeConfig = memoizeRuntimeConfigRead(input.readRuntimeConfig);
  const configInput =
    readRuntimeConfig === input.readRuntimeConfig ? input : { ...input, readRuntimeConfig };
  const workspaceSourceInputs = input.workspaceRoots.map((root) => ({
    access: root.access,
    id: root.id,
    kind: 'directory' as const,
    materialization: workspaceInputMaterialization(root),
    source: workspaceInputSource(root, configInput),
    target: root.workerPath,
  }));
  const agent = projectAgentEnvironmentIdentity(input.agentSetup);
  const logicalModels = input.agentSetup.logicalModels;
  const sandboxAccess = manifest.sandbox ?? {
    credentialDeclarations: [],
    filesystem: [],
    network: [],
  };
  const mcpCatalog = input.coreDb
    ? composeWorkspaceMcpCatalog({
        dataRoot: input.coreDb.dataRoot,
        workspaceId: workspaceIdForOwner(input.turn.owner),
        workspaceCatalog: input.workspaceMcpServerCatalog ?? { schemaVersion: 1, servers: [] },
      })
    : input.workspaceMcpServerCatalog;
  const snapshotId = input.packageSnapshotId ?? `aepsnap_${input.turn.id}_${input.launchId}`;
  const physical = physicalThreadAccess(configInput, agent.agentId, responsibleUserId);
  const publicGrants = physical.network
    ? sandboxAccess.network.filter(
        (grant) => 'publicAccess' in grant && grant.publicAccess !== undefined
      )
    : [];
  if (publicGrants.length > 0) {
    if (!input.coreDb || !readRuntimeConfig) {
      throw new Error('Public network current admission metadata is required.');
    }
    const lineage = {
      workspaceId: workspaceIdForOwner(input.turn.owner),
      threadId: input.turn.threadId,
      turnId: input.turn.id,
      triggerActor,
    };
    const authority =
      credentialResolution === 'metadata-only'
        ? currentScheduledTurnWorkspaceAuthority(input.coreDb, lineage, 'runtime.launch', true)
        : currentWorkerLineageWorkspaceAuthority(
            input.coreDb,
            {
              ...lineage,
              launchId: input.launchId,
              packageSnapshotId: snapshotId,
            },
            'runtime.launch',
            true
          );
    if (!authority) throw new Error('Public network current actor authority is unavailable.');
    assertCurrentPublicNetworkGrants(
      {
        agentId: manifest.id,
        profileId: input.agentSetup.profileId,
        logicalModelId: logicalModels.preferredLogicalModelId,
        workspaceId: workspaceIdForOwner(input.turn.owner),
        sandbox: sandboxAccess,
        mcp: manifest.mcp,
      },
      readRuntimeConfig(),
      mcpCatalog,
      input.supportedRequiredFeatures
    );
  }
  const backendRequirements = sandboxAccess.backend;
  const requiredCapabilities = backendRequirements?.requiredCapabilities ?? [];
  const workspaceRoot = '/workspace';
  const workSlotRef =
    input.workerStorageWorkSlotRef ??
    workerStorageDefaultWorkSlotRef(workspaceIdForOwner(input.turn.owner), input.turn.threadId);
  const workingDirectory = `${workspaceRoot}/worktrees/${workSlotRef}`;
  const packageId = `aepkg_${input.turn.id}_${input.launchId}`;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const { packagePath: workerPackagePath, contextRoot } = workerSessionInputPaths(input.launchId);
  const runtimeProvenanceRequired = requiredCapabilities.includes(
    WORKER_RUNTIME_PROVENANCE_FEATURE
  );

  const llmMode = sandboxAccess.credentialDeclarations.some(
    (declaration) =>
      declaration.visibility === 'runtime-token' && declaration.consumer === 'codex-login'
  )
    ? ('harness' as const)
    : ('gateway' as const);
  const nativeModels = new Map(
    llmMode === 'harness'
      ? logicalModels.allowed.map((logicalModel) => {
          const models = new Set(logicalModel.routes.map((route) => route.providerModel));
          const model = models.values().next().value;
          if (llmMode === 'harness' && (models.size !== 1 || !model))
            throw new DeterministicAgentPreparationError(
              'Logical model has no exact native Login mapping.'
            );
          return [logicalModel.id, model] as const;
        })
      : []
  );

  const turnInput = input.turnInput?.trim() || 'Continue the assigned OpenKit turn.';
  const backendAllowedKinds = backendRequirements?.allowedKinds ?? ['openshell'];

  if (!backendAllowedKinds.includes('openshell')) {
    throw new DeterministicAgentPreparationError(
      'The selected OpenShell backend is not allowed by the agent manifest.'
    );
  }

  const runtimeBinaryPaths = manifest.runtime.binaries.map((binary) => binary.path);
  const controlBinaryPaths = ['/usr/local/bin/node', '/usr/local/bin/openkit-worker-shim'] as const;
  for (const binaryPath of controlBinaryPaths) {
    if (!runtimeBinaryPaths.includes(binaryPath)) {
      throw new DeterministicAgentPreparationError(
        `Agent manifest does not declare required control binary: ${binaryPath}`
      );
    }
  }

  const workerSkills = resolveWorkerSkillSupply(
    manifest.skills ?? [],
    manifest.runtime.adapter,
    workspaceIdForOwner(input.turn.owner),
    input.coreDb?.dataRoot,
    input.launchId,
    input.turn.skillSelections
  );
  const capturePaths = workerTurnCapturePaths(
    input.turn.threadId,
    manifest.runtime.adapter,
    input.turn.id
  );
  const workerMcpServers = [
    ...resolveWorkerMcpServerSupply(
      (manifest.mcp ?? []).map((server) => server.id),
      input.workspaceMcpServerCatalog || mcpCatalog?.servers.length ? mcpCatalog : undefined
    ),
    createOpenkitGenerativeMcpSupply(),
    createOpenkitWorkMcpSupply(),
  ];
  const preparedContextPackage = input.preparedContextPackage
    ? requirePreparedWorkerContextPackage(
        input.turn,
        input.launchId,
        input.workspaceRoots,
        input.preparedContextPackage
      )
    : null;
  const contextPackageWorkspaceRoot =
    preparedContextPackage?.workspaceRoot ??
    (credentialResolution === 'metadata-only' && includeExpectedContextPackage
      ? {
          access: 'read-only' as const,
          id: `context_${input.turn.id}`,
          sourceKind: 'materialized-dir' as const,
          sourcePath: '/openkit/context-package-metadata',
          workerPath: contextRoot,
        }
      : null);
  const contextPackageContentDigest =
    preparedContextPackage?.contentDigest ?? `sha256:${'0'.repeat(64)}`;
  const workspaceInputs = [
    ...workspaceSourceInputs,
    ...(contextPackageWorkspaceRoot
      ? [
          {
            access: 'read-only' as const,
            id: contextPackageWorkspaceRoot.id,
            kind: 'generated' as const,
            materialization: {
              contentDigest: contextPackageContentDigest,
              slotId: 'context',
              strategy: 'filesystem',
            },
            source: {
              kind: 'generated',
              pathRef: `threads/${input.turn.threadId}/turns/${input.turn.id}/context-package`,
            },
            target: contextRoot,
          },
        ]
      : []),
  ];
  const credentialArtifacts = resolveWorkerCredentialDeclarations({
    agentId: agent.agentId,
    launchId: input.launchId,
    declarations: physical.vault ? sandboxAccess.credentialDeclarations : [],
    ...(input.coreDb ? { coreDb: input.coreDb } : {}),
    now: () => createdAt,
    authorityNow: input.now ?? (() => new Date().toISOString()),
    packageSnapshotId: snapshotId,
    threadId: input.turn.threadId,
    turnId: input.turn.id,
    responsibleUserId,
    triggerActor,
    workspaceId: workspaceIdForOwner(input.turn.owner),
    credentialResolution,
    readProviderAccessShape: (profileId) =>
      readConfiguredWorkerProviderAccessShape(readRuntimeConfig?.().gatewayConfig, profileId),
    ...(input.providerCredentialSink
      ? { providerCredentialSink: input.providerCredentialSink }
      : {}),
    ...(input.runtimeEnvCredentialSink
      ? { runtimeEnvCredentialSink: input.runtimeEnvCredentialSink }
      : {}),
    ...(input.runtimeFileCredentialSink
      ? { runtimeFileCredentialSink: input.runtimeFileCredentialSink }
      : {}),
    ...(input.credentialReceiptSink ? { credentialReceiptSink: input.credentialReceiptSink } : {}),
    ...(input.vaultBackend ? { vaultBackend: input.vaultBackend } : {}),
  });
  const finish = (
    credentialArtifacts: ResolvedWorkerCredentialDeclarationArtifacts
  ): AgentEnvironmentPackagePreview => {
    const workerProviderId = 'openkit-gateway';

    const environmentPackage = parseAgentEnvironmentPlanningFields({
      schemaVersion: 1,
      packageId,
      snapshotId,
      createdAt,
      scope: {
        workspaceId: workspaceIdForOwner(input.turn.owner),
        threadId: input.turn.threadId,
        turnId: input.turn.id,
        launchId: input.launchId,
        triggerActor,
        requestId: input.requestId ?? null,
      },
      agent: {
        agentId: agent.agentId,
        profileId: agent.profileId,
        displayName: agent.displayName,
        runtimeKind: manifest.runtime.kind,
        // Unverified author label; measured harness identity is the binding-time image digest.
        runtimeVersion: manifest.runtime.version ?? 'unversioned',
        profileKind: null,
        instructions: [],
        capabilityRequests: [],
      },
      runtime: {
        environment: resolvePublicNativeEnvironment(
          input.coreDb,
          manifest,
          input.readNanoHostEnvironment
        ),
        image: resolveRuntimeImage(manifest.runtime.image),
        binaries: manifest.runtime.binaries,
        command: {
          argv: ['openkit-worker-shim'],
          workingDirectory,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
        process: {},
        session: {
          reuse: 'same-launch',
          resumeHandleRef: null,
        },
      },
      workspace: {
        root: workspaceRoot,
        inputs: workspaceInputs,
        generatedFiles: [
          {
            access: 'read-only',
            contentRef: `agent-environment-package://${snapshotId}`,
            id: 'agent-environment-package',
            target: workerPackagePath,
          },
        ],
        outputs: input.workspaceRoots
          .filter((root) => root.access === 'read-write')
          .map((root) => ({
            id: `${root.id}-output`,
            path: root.workerPath,
            registerAsArtifacts: true,
            retention: 'sync-on-turn-end',
          })),
      },
      supply: {
        skills: workerSkills,
        mcpServers: workerMcpServers,
        services: [],
      },
      control: {
        protocol: 'openkit-worker-control-v1',
        mode: 'sandbox-integration',
        bindings: {
          capabilities: {
            pathPrefix: '/capabilities/',
            tokenRef: 'runtime://openkit/capability-token',
          },
          inference: {
            pathPrefix: '/inference/',
            tokenRef: 'runtime://openkit/inference-token',
          },
          workerControl: {
            pathPrefix: '/worker-control/',
            tokenRef: 'runtime://openkit/worker-control-token',
          },
        },
        transcript: {
          root: capturePaths.root,
          eventsPath: capturePaths.eventsPath,
          itemsPath: capturePaths.itemsPath,
          flush: 'line',
          import: 'turn-end',
          required: true,
          ...(runtimeProvenanceRequired
            ? {
                runtimeProvenance: {
                  maxStreamCount: 64,
                  maxTotalBytes: 256 * 1024 * 1024,
                  nativeOriginIndexPath: capturePaths.nativeOriginIndexPath,
                  rawStreamsRoot: capturePaths.rawStreamsRoot,
                  streamManifestPath: capturePaths.streamManifestPath,
                },
              }
            : {}),
        },
        channels: {
          events: 'batch',
          artifacts: 'batch',
          heartbeats: true,
          logs: 'summary-only',
        },
        events: [
          'worker.ready',
          'worker.heartbeat',
          'item.created',
          'artifact.created',
          'turn.completed',
          'turn.failed',
        ],
        adapter: {
          kind: 'openkit-worker-shim',
          targetRuntime: manifest.runtime.adapter,
        },
      },
      capabilities: {
        protocol: 'openkit-worker-capability-v1',
        ...(workerMcpServers.length > 0
          ? {
              mode: 'enabled' as const,
              routes: [
                'mcp.list-servers' as const,
                'mcp.list-tools' as const,
                'mcp.call-tool' as const,
              ],
            }
          : { mode: 'disabled' as const, routes: [] as const }),
      },
      credentials: {
        declarations: [...credentialArtifacts.declarations],
      },
      vault: {
        references: [...credentialArtifacts.vaultReferences],
        grants: [...credentialArtifacts.vaultGrants],
      },
      policy: {
        snapshotId: WORKER_TURN_LAUNCH_POLICY_SNAPSHOT_ID,
        filesystem: {
          default: 'deny',
          enforcement: 'openshell',
          rules: [
            ...input.workspaceRoots.map((root) => ({
              id: root.id,
              access: physical.write ? root.access : ('read-only' as const),
              workerPath: root.workerPath,
            })),
            // Every native Turn reads the existing context slot, including ordinary outcome Turns.
            // Its static access envelope must not change merely because this Turn carries S39 files.
            {
              access: 'read-only' as const,
              id: CONTEXT_PACKAGE_FILESYSTEM_RULE_ID,
              workerPath: contextRoot,
            },
            ...(input.workspaceRoots.length === 0 && workingDirectory.startsWith('/workspace/')
              ? [
                  {
                    access: physical.write ? 'read-write' : 'read-only',
                    id: 'openkit-working-directory',
                    workerPath: workingDirectory,
                  },
                ]
              : []),
            ...sandboxAccess.filesystem.map((grant) => ({
              access: physical.write ? grant.access : ('read-only' as const),
              id: grant.id,
              purpose: grant.purpose,
              scope: grant.scope,
              workerPath: grant.targetPath,
            })),
          ],
        },
        network: {
          default: 'deny',
          enforcement: 'openshell',
          rules: (physical.network ? sandboxAccess.network : []).map((grant) => ({
            action: 'allow' as const,
            binaries: grant.binaries,
            host:
              'publicAccess' in grant && grant.publicAccess
                ? canonicalPublicNetworkHost(grant.host)
                : grant.host,
            ...('publicAccess' in grant && grant.publicAccess
              ? { publicAccess: { ...grant.publicAccess } }
              : {}),
            ...('allowEncodedSlash' in grant && grant.allowEncodedSlash !== undefined
              ? { allowEncodedSlash: grant.allowEncodedSlash }
              : {}),
            id: grant.id,
            port: grant.port,
            protocol: grant.protocol,
            purpose: grant.purpose,
            ...('rules' in grant && grant.rules
              ? { rules: grant.rules.map((rule) => ({ ...rule })) }
              : { access: grant.access }),
            scope: grant.scope,
          })),
        },
        process: {
          default: 'allow',
          enforcement: 'openshell',
          rules: [],
        },
        inference: {
          mode: llmMode,
        },
        secrets: {
          visibility: 'none',
        },
        artifacts: {
          outputsMustBeDeclared: true,
        },
      },
      llm: {
        mode: llmMode,
        ...(input.turn.reasoningEffort !== undefined
          ? { reasoningEffort: input.turn.reasoningEffort }
          : {}),
        preferredLogicalModelId: logicalModels.preferredLogicalModelId,
        routes: logicalModels.allowed.map((logicalModel) => ({
          credentialVisibility:
            llmMode === 'harness' ? ('runtime-token' as const) : ('placeholder' as const),
          endpoint:
            llmMode === 'harness'
              ? {
                  kind: 'openai-compatible' as const,
                  workerBaseUrl: 'https://chatgpt.com/backend-api',
                }
              : {
                  kind: 'openai-compatible' as const,
                  upstream: {
                    baseUrlRef: workerProviderId,
                    kind: 'nanocore-gateway' as const,
                  },
                },
          id: logicalModel.id,
          model: llmMode === 'harness' ? nativeModels.get(logicalModel.id)! : logicalModel.id,
          // The resolver owns the complete coherent contract; unequal members retain these inputs.
          ...(logicalModel.modelParameters
            ? { modelParameters: logicalModel.modelParameters }
            : {}),
          ...(logicalModel.reasoningEffortLevels !== undefined
            ? { reasoningEffortLevels: logicalModel.reasoningEffortLevels }
            : {}),
          providerInstanceId: llmMode === 'harness' ? 'codex-native' : workerProviderId,
        })),
      },
      resources: {},
      backend: {
        preferred: backendRequirements?.preferred ?? 'openshell',
        allowedKinds: backendAllowedKinds,
        requiredCapabilities: uniqueStrings([
          ...openShellRequiredCapabilities(),
          'trusted-worker-inference-relay',
          ...requiredCapabilities,
        ]),
        degrade: {
          hardenedSandbox: true,
        },
        extensions: {
          openshell: openShellBackendExtension(),
        },
      },
      extensions: {
        openkit: {
          turnInput,
          workerStorage: { workSlotRef },
        },
      },
    });
    let sessionWorkspace: SessionWorkspaceMaterializationPlan;
    try {
      sessionWorkspace = planSessionWorkspaceMaterialization({ environmentPackage, workSlotRef });
    } catch (error) {
      // This planner is a pure projection of the already resolved static package and slot.
      if (error instanceof Error) {
        throw new DeterministicAgentPreparationError(publishedErrorMessage(error));
      }
      throw error;
    }
    // The workspace planner owns session-static layout; logical-model admission adds an exact
    // continuity dimension without making the current preferred model a binding identity.
    const allowedLogicalModelIds = logicalModels.allowed.map((model) => model.id).sort();
    sessionWorkspace.compatibilityKey.digest = sha256Digest(
      JSON.stringify({
        sessionWorkspaceKey: sessionWorkspace.compatibilityKey.digest,
        allowedLogicalModelIds,
      })
    );
    const materializedWorkspaceInputs = environmentPackage.workspace.inputs.map(
      (workspaceInput) => {
        const materializationInput = sessionWorkspace.materialization.inputs.find(
          (candidate) => candidate.inputId === workspaceInput.id
        );
        const slot = sessionWorkspace.layout.slots.find(
          (candidate) => candidate.id === materializationInput?.slotId
        );

        if (!slot) {
          throw new Error(`Session workspace target missing for input: ${workspaceInput.id}`);
        }

        return {
          ...workspaceInput,
          target: slot.path,
        };
      }
    );
    const materializedTargets = new Map(
      materializedWorkspaceInputs.map((workspaceInput) => [
        workspaceInput.id,
        workspaceInput.target,
      ])
    );
    const openkitExtensions = environmentPackage.extensions.openkit as Record<string, unknown>;

    return parseAgentEnvironmentPlanningFields({
      ...environmentPackage,
      workspace: {
        ...environmentPackage.workspace,
        inputs: materializedWorkspaceInputs,
        outputs: [
          ...environmentPackage.workspace.outputs.map((output) => {
            const rootId = output.id.endsWith('-output')
              ? output.id.slice(0, -'-output'.length)
              : null;
            const target = rootId ? materializedTargets.get(rootId) : undefined;
            return target ? { ...output, path: target } : output;
          }),
          {
            // Authored roots retain `${id}-output`; this fixed identity cannot share that suffix.
            id: 'turn-output-root',
            path: sessionWorkspace.layout.slots.find((slot) => slot.id === 'turn-output')!.path,
            registerAsArtifacts: true,
            retention: 'sync-on-turn-end',
          },
        ],
      },
      policy: {
        ...environmentPackage.policy,
        ...(environmentPackage.policy.filesystem
          ? {
              filesystem: {
                ...environmentPackage.policy.filesystem,
                rules: environmentPackage.policy.filesystem.rules.map((rule) => {
                  if (!rule || typeof rule !== 'object' || !('id' in rule)) return rule;
                  const target = materializedTargets.get(String(rule.id));
                  return target ? { ...rule, workerPath: target } : rule;
                }),
              },
            }
          : {}),
      },
      extensions: {
        ...environmentPackage.extensions,
        openkit: {
          ...openkitExtensions,
          sessionWorkspace,
        },
      },
    });
  };
  if (credentialArtifacts instanceof Promise) {
    return credentialArtifacts.then(async (resolved) => {
      await yieldToMain();
      return finish(resolved);
    });
  }
  if (credentialResolution === 'materialize' || yieldBeforeParse) {
    return yieldToMain().then(() => finish(credentialArtifacts));
  }
  return finish(credentialArtifacts);
}

/**
 * Resolves authored reference or build image authority into the immutable AEP form.
 *
 * @param image Authored agent runtime image declaration.
 * @returns Exact reference selection or content-addressed build declaration.
 * @throws DeterministicAgentPreparationError when the authored build context is unsupported.
 */
function resolveRuntimeImage(
  image: ResolvedAgentSetup['manifest']['runtime']['image']
): AgentEnvironmentPackage['runtime']['image'] {
  if (image.kind === 'reference') {
    return image;
  }
  if (image.contextRef !== EMPTY_BUILD_CONTEXT_REF) {
    throw new DeterministicAgentPreparationError(
      'Agent image build requires the exact V1 empty build context.'
    );
  }

  const argumentsJson = JSON.stringify(
    Object.fromEntries(
      Object.entries(image.arguments).sort(([left], [right]) => compareCodeUnits(left, right))
    )
  );
  return {
    arguments: image.arguments,
    argumentsDigest: sha256Digest(argumentsJson),
    contextDigest: EMPTY_BUILD_CONTEXT_DIGEST,
    contextRef: image.contextRef,
    egress: image.egress,
    input: {
      ...image.input,
      digest: sha256Digest(image.input.content),
    },
    kind: 'build',
    layerLimit: image.layerLimit,
    outputLimitBytes: image.outputLimitBytes,
    timeLimitSeconds: image.timeLimitSeconds,
  };
}

/** Returns the canonical SHA-256 label for deterministic authored image material. */
function sha256Digest(value: string): string {
  return `sha256:${sha256Hex(value)}`;
}

/**
 * Validates the one backend-private root allowed to become the exact S39 generated input.
 *
 * @param turn Worker Turn that owns the Context Package.
 * @param workspaceRoots Existing configured workspace roots.
 * @param contextPackage Prepared Context Package projection.
 * @returns The validated unchanged Context Package projection.
 * @throws Error when the root or digest does not match the accepted S39 tuple.
 */
function requirePreparedWorkerContextPackage(
  turn: Turn,
  launchId: string,
  workspaceRoots: readonly MaterializedWorkspaceRoot[],
  contextPackage: PreparedWorkerContextPackage
): PreparedWorkerContextPackage {
  const expectedId = `context_${turn.id}`;
  const root = contextPackage.workspaceRoot;

  if (!/^sha256:[0-9a-f]{64}$/.test(contextPackage.contentDigest)) {
    throw new Error('Prepared Context Package requires one canonical package-root digest.');
  }
  if (
    root.id !== expectedId ||
    root.sourceKind !== 'materialized-dir' ||
    root.access !== 'read-only' ||
    root.workerPath !== workerSessionInputPaths(launchId).contextRoot
  ) {
    throw new Error(`Prepared Context Package root does not match worker Turn ${turn.id}.`);
  }
  if (workspaceRoots.some((candidate) => candidate.id === expectedId)) {
    throw new Error(`Prepared Context Package root duplicates workspace input ${expectedId}.`);
  }

  return contextPackage;
}

/**
 * Resolves the AEP source snapshot for one workspace root.
 *
 * @param root Remote Git root admitted by the NanoHost materialization selector.
 * @param input AEP resolver input.
 * @returns Worker-visible source snapshot.
 */
function workspaceInputSource(
  root: MaterializedWorkspaceRoot,
  input: Omit<ResolveAgentEnvironmentPackageInput, 'captureCoverage'>
): Record<string, unknown> {
  const sourceRef = input.workspaceSourceRefs?.[root.id];
  const authored = input.agentSetup.manifest.workspace?.inputs?.find(
    (entry) => entry.id === root.id
  );
  const attached = !authored && isSuppliedWorkspaceRepositoryRoot(root);
  const retrySource =
    'Reload source configuration and submit a new request, or remove this source input.';
  if (!sourceRef || !input.workspaceDataSourceCatalog) {
    throw blockedWorkspaceSource(
      `Workspace data source catalog required for sourceRef: ${sourceRef ?? root.id}. ${retrySource}`
    );
  }
  const workspaceId = workspaceIdForOwner(input.turn.owner);
  let current: ReturnType<NonNullable<typeof input.readRuntimeConfig>> | undefined;
  try {
    current = input.readRuntimeConfig?.();
  } catch {
    throw blockedWorkspaceSource(
      `Current workspace source authority is unavailable. ${retrySource}`
    );
  }
  const currentCatalog = current?.workspaceDataSourceCatalogs?.find(
    (entry) => entry.workspaceId === workspaceId
  )?.catalog;
  const recovery =
    attached && workspaceRepositorySource(currentCatalog)
      ? WORKSPACE_REPOSITORY_RECOVERY
      : undefined;
  assertWorkspaceSourcePolicy(current, workspaceId, input.turn.threadId, input.coreDb, recovery);
  if (!currentCatalog) {
    throw blockedWorkspaceSource(`Current workspace source catalog is unavailable. ${retrySource}`);
  }
  if (authored && (authored.sourceRef !== sourceRef || authored.access !== root.access)) {
    throw blockedWorkspaceSource(
      'Workspace source selection changed before dispatch. Refresh the selected source and submit a new request.'
    );
  }

  let resolved: ReturnType<typeof resolveWorkspaceDataSourceReference>;
  let locator: ReturnType<typeof requireCredentialFreeHttpsGitLocator>;
  try {
    const request = { access: root.access, slotKind: 'worktree' as const, sourceRef };
    resolved = resolveWorkspaceDataSourceReference({
      ...request,
      catalog: input.workspaceDataSourceCatalog,
    });
    const live = resolveWorkspaceDataSourceReference({ ...request, catalog: currentCatalog });
    locator = requireCredentialFreeHttpsGitLocator(resolved.locator);
    if (
      attached &&
      (workspaceRepositorySource(input.workspaceDataSourceCatalog)?.id !== sourceRef ||
        workspaceRepositoryRootId(resolved.catalogEntryDigest) !== root.id)
    ) {
      throw new Error('The attached repository changed after this Turn was queued.');
    }
    if (
      live.catalogEntryDigest !== resolved.catalogEntryDigest ||
      resolved.sourceKind !== 'git' ||
      resolved.vaultGrantRef ||
      locator.commit !== root.sourceCommit
    ) {
      throw new Error('Remote Git source authority changed before dispatch.');
    }
  } catch (error) {
    throw blockedWorkspaceSource(
      `${error instanceof Error ? error.message : String(error)} ${recovery ?? 'Refresh the selected source and submit a new request, or remove this source input.'}`
    );
  }

  return {
    catalogEntryDigest: resolved.catalogEntryDigest,
    commit: root.sourceCommit,
    kind: 'git',
    sensitivity: resolved.sensitivity,
    sourceId: resolved.sourceId,
    sourceRef,
    url: locator.url,
  };
}

/**
 * Refuses run choices that would add undeclared Skill supply, at admission and current resolution.
 * @param skills Skills included by the current composed Agent setup.
 * @param selections Exact run input retained on the canonical Turn, if supplied.
 * @throws TurnStartValidationError when a selected Skill is absent from the setup.
 */
export function assertRunSkillSelectionsIncluded(
  skills: readonly { readonly id: string }[],
  selections: z.infer<typeof TurnSchema>['skillSelections']
): void {
  if (selections?.some((selection) => !skills.some((skill) => skill.id === selection.skillId))) {
    throw new TurnStartValidationError(
      'invalid_skill_selection',
      'Run Skill selections must name Skills included in the composed Agent setup.',
      409
    );
  }
}

/**
 * Verifies exact catalog Skill snapshots against release-owned adapter supply qualification.
 *
 * @param skills Included Skill references from the composed Agent setup.
 * @param adapter Runtime adapter that will consume the supply.
 * @param workspaceId Workspace owning the Skill catalog.
 * @param dataRoot Core data root containing the catalog.
 * @param launchId Exact launch ID owning the supply input paths.
 * @param runSelections Exact run input from the canonical Turn, without any catalog mutation.
 * @returns Catalog-resolved Skill supply entries.
 * @throws DeterministicAgentPreparationError when the adapter has no declared filesystem Skill form.
 * @throws CatalogNotFoundError or CatalogIntegrityError when selected retained supply is unavailable or changed.
 */
function resolveWorkerSkillSupply(
  skills: readonly { readonly id: string; readonly digest?: string | undefined }[],
  adapter: string,
  workspaceId: string,
  dataRoot: string | undefined,
  launchId: string,
  runSelections: z.infer<typeof TurnSchema>['skillSelections']
) {
  assertRunSkillSelectionsIncluded(skills, runSelections);
  if (skills.length === 0) return [];
  const runDigests = new Map(runSelections?.map(({ skillId, digest }) => [skillId, digest]));
  if (!dataRoot) {
    throw new Error('Workspace Skill catalog requires a data root.');
  }
  const allowedRuntimeAdapters = Object.entries(WORKER_ADAPTER_SUPPLY_FORMS)
    .filter(([, forms]) => forms.includes('skill-filesystem-copy'))
    .map(([id]) => id);
  const catalog = loadWorkspaceResourceCatalog(dataRoot, workspaceId);
  const { supplyRoot } = workerSessionInputPaths(launchId);
  const selected = skills.map((skill) => {
    const skillId = skill.id;
    const entry = catalog.skills.entries.find((item) => item.id === skillId);
    const pin = catalog.skills.pins.find((item) => item.entryId === skillId);
    const runDigest = runDigests.get(skillId);
    const digest = runDigest ?? skill.digest ?? pin?.digest ?? entry?.currentDigest;
    if (!entry || entry.availability !== 'available' || !digest) {
      throw new CatalogNotFoundError(`Worker supply catalog entry not found: skill:${skillId}`);
    }
    if (!allowedRuntimeAdapters.includes(adapter)) {
      throw new DeterministicAgentPreparationError(
        `Worker skill catalog entry is not allowed for ${adapter}: ${entry.id}`
      );
    }
    const { version } = readWorkspaceSkillSnapshot({
      dataRoot,
      digest,
      entryId: skillId,
      workspaceId,
    });
    const selectionSource = runDigest
      ? ('run' as const)
      : skill.digest
        ? ('setup' as const)
        : pin?.digest
          ? ('pin' as const)
          : ('current' as const);
    return {
      digest,
      entry,
      version,
      selectionSource,
      // Capture the same catalog observation that selected this version, not a later pin.
      ...(selectionSource === 'pin' && pin?.pinAuditRef ? { pinAuditRef: pin.pinAuditRef } : {}),
    };
  });
  // Recheck the complete selection after collection; a later Skill read can revoke an earlier entry.
  const current = loadWorkspaceResourceCatalog(dataRoot, workspaceId);
  return selected.map(({ digest, entry, selectionSource, pinAuditRef, version }) => {
    const retained = current.skills.versions.find(
      (item) => item.entryId === entry.id && item.digest === digest
    );
    if (
      !current.skills.entries.some(
        (item) => item.id === entry.id && item.availability === 'available'
      ) ||
      !retained
    ) {
      throw new CatalogNotFoundError(`Worker supply catalog entry not found: skill:${entry.id}`);
    }
    if (retained.contentState === 'purged') {
      throw new CatalogContentUnavailableError(`Skill content was purged: ${entry.id}/${digest}`);
    }
    if (!isDeepStrictEqual(retained, version)) {
      throw new CatalogIntegrityError(
        `Skill version changed during Worker supply admission: ${entry.id}/${digest}`
      );
    }
    const targetPath = `${supplyRoot}/${entry.id}`;
    return {
      allowedRuntimeAdapters,
      allowedWorkspaceScopes: ['workspace'],
      digestFormat: version.digestFormat,
      id: entry.id,
      integrity: { sha256: digest },
      inventory: version.inventory,
      lineage: {
        baseDigest: version.provenance.baseDigest,
        pluginMemberKey: version.provenance.pluginMemberKey,
        pluginVersionDigest: version.provenance.pluginVersionDigest,
        ...(pinAuditRef === undefined ? {} : { pinAuditRef }),
      },
      materialization: {
        kind: 'filesystem-copy' as const,
        targetPath,
      },
      policyRefIds: [],
      reviewStatus: 'approved' as const,
      secretRefIds: [],
      selectionSource,
      sourceRef: `catalog:skill:${entry.id}:${digest}`,
      target: targetPath,
      version: version.publisherVersion ?? digest,
    };
  });
}

/**
 * Resolves requested MCP server ids into catalog-approved AEP supply snapshots.
 *
 * @param mcpServerIds Worker MCP server ids requested by the selected agent.
 * @param catalog Workspace-owned MCP catalog captured for this Turn.
 * @returns Catalog-resolved MCP server supply entries.
 * @throws Error when the catalog or a selected enabled server is unavailable.
 */
function resolveWorkerMcpServerSupply(
  mcpServerIds: string[],
  catalog: WorkspaceMcpServerCatalog | undefined
) {
  if (mcpServerIds.length === 0) return [];
  return mcpServerIds.map((mcpServerId) => {
    const canary = createSecurityCanaryMcpSupply();
    if (mcpServerId === canary.id) return canary;
    if (!catalog)
      throw new Error('Workspace MCP server catalog is required by the selected Agent.');
    const entry = resolveWorkspaceMcpServer({ catalog, serverId: mcpServerId });
    if (
      entry.componentVersionDigest === undefined ||
      entry.bindingRevision === undefined ||
      entry.lineage === undefined
    ) {
      throw new Error(
        `Workspace MCP server lineage is required by the selected Agent: ${mcpServerId}`
      );
    }

    return {
      allowedTools: [...entry.allowedTools],
      bindingRevision: entry.bindingRevision,
      bindingScope: entry.scope === 'server' ? 'server' : 'workspace',
      catalogDigest: entry.catalogDigest,
      componentVersionDigest: entry.componentVersionDigest,
      id: entry.id,
      lineage: {
        pluginMemberKey: entry.lineage.pluginMemberKey,
        pluginVersionDigest: entry.lineage.pluginVersionDigest,
      },
      pinnedSchemaSnapshotId: entry.pinnedSchemaSnapshotId,
      schemaPolicy: entry.schemaPolicy,
    };
  });
}

/** Redacted records produced by worker credential declarations. */
interface ResolvedWorkerCredentialDeclarationArtifacts {
  /** Sanitized declarations retained in the Agent Environment Package. */
  readonly declarations: AgentEnvironmentCredentialDeclaration[];
  /** Redacted vault grants projected into the package. */
  readonly vaultGrants: AgentEnvironmentPackage['vault']['grants'];
  /** Redacted vault references projected into the package. */
  readonly vaultReferences: AgentEnvironmentPackage['vault']['references'];
}

/** Input used to resolve worker credential declarations into backend-private sinks. */
interface ResolveWorkerCredentialDeclarationsInput {
  /** Agent receiving the credential injection. */
  readonly agentId: string;
  /** AgentSession receiving the credential injection. */
  readonly launchId: string;
  /** Core database that stores vault metadata and injection records. */
  readonly coreDb?: CoreDb;
  /** Credential declarations requested for this package. */
  readonly declarations: readonly AgentEnvironmentCredentialDeclaration[];
  /** Whether secret material and durable injection effects are allowed. */
  readonly credentialResolution: 'materialize' | 'metadata-only';
  /** Deterministic clock for created records. */
  readonly now: () => string;
  /** Current clock for lease liveness independent of package creation time. */
  readonly authorityNow: () => string;
  /** Agent Environment Package snapshot id receiving the declarations. */
  readonly packageSnapshotId: string;
  /** Current source-configured static intent; missing data never permits preparation. */
  readonly readProviderAccessShape: WorkerProviderAccessShapeReader;
  /** Exact product Thread and Turn admitted for this credential declaration. */
  readonly threadId: string;
  readonly turnId: string;
  /** Optional sink for backend-private provider credential material. */
  readonly providerCredentialSink?: (
    credential: ResolvedAgentEnvironmentProviderCredential
  ) => void;
  /** Optional sink for backend-private runtime environment credential material. */
  readonly runtimeEnvCredentialSink?: (
    credential: ResolvedAgentEnvironmentRuntimeEnvCredential
  ) => void;
  /** Optional sink for backend-private runtime file credential material. */
  readonly runtimeFileCredentialSink?: (
    credential: ResolvedAgentEnvironmentRuntimeFileCredential
  ) => void;
  /** Sink for redacted receipt metadata completed by the physical materializer. */
  readonly credentialReceiptSink?: (receipt: CreateVaultInjectionReceiptInput) => void;
  /** Vault backend used to resolve secret material after metadata validation. */
  readonly vaultBackend?: () => VaultBackend;
  /** Responsible user derived from the exact trigger actor for user-scoped Vault authority. */
  readonly responsibleUserId: string | null;
  /** Exact AEP actor whose current Workspace authority governs credential use. */
  readonly triggerActor: ActorRef;
  /** Workspace that owns the package being resolved. */
  readonly workspaceId: string;
}

/**
 * Resolves credential declarations into redacted AEP records and backend-private secret sinks.
 *
 * @param input Declarations, vault metadata, and package lineage.
 * @returns Redacted provider, declaration, and vault records for the AEP.
 */
function resolveWorkerCredentialDeclarations(
  input: ResolveWorkerCredentialDeclarationsInput
):
  | ResolvedWorkerCredentialDeclarationArtifacts
  | Promise<ResolvedWorkerCredentialDeclarationArtifacts> {
  const artifacts: ResolvedWorkerCredentialDeclarationArtifacts = {
    declarations: [],
    vaultGrants: [],
    vaultReferences: [],
  };

  if (input.declarations.length === 0) {
    return artifacts;
  }

  const coreDb = requireCoreDb(input);

  // Admit the complete list before any plan, material resolution or sink can expose a value.
  // The same owner rechecks each use because an earlier sink may change current authority.
  const admit = (declaration: AgentEnvironmentCredentialDeclaration) => {
    const grant = requireDeclarationGrant(coreDb, declaration);
    const reference = requireDeclarationReference(coreDb, grant);
    assertCredentialGrantMatchesDeclaration(input, declaration, grant, reference);
    if (declaration.visibility === 'sandbox-provider') {
      const shape = input.readProviderAccessShape(declaration.provider.profileId);
      if (!shape || shape.credentialKey !== declaration.provider.credentialKey)
        throw new TurnStartValidationError(
          'credential_declaration_invalid',
          'Provider access shape is unavailable.',
          400
        );
    }
    if (input.credentialResolution === 'materialize') {
      assertCredentialSinkAvailable(input, declaration);
    }
    const effectAuthority =
      grant.issuance === 'target' &&
      (grant.approvalId === null ||
        (isTargetIssuedEffectAuthority(grant.approvalId) && grant.policyDecisionId !== null));
    const turnLineage = {
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      turnId: input.turnId,
      triggerActor: input.triggerActor,
    };
    const authorized =
      input.credentialResolution === 'metadata-only'
        ? currentScheduledTurnWorkspaceAuthority(coreDb, turnLineage, 'vault.use', effectAuthority)
        : currentWorkerLineageWorkspaceAuthority(
            coreDb,
            {
              ...turnLineage,
              launchId: input.launchId,
              packageSnapshotId: input.packageSnapshotId,
            },
            'vault.use',
            effectAuthority
          );
    const leases =
      input.credentialResolution === 'materialize'
        ? listSchedulerExecutionAttemptsForTurn(coreDb, turnLineage).filter(
            (lease) =>
              lease.launchId === input.launchId &&
              lease.inputRef === input.packageSnapshotId &&
              !isSchedulerExecutionBusyRefusal(lease)
          )
        : [];
    const lease = leases.length === 1 ? leases[0] : null;
    const timestamp = input.authorityNow?.() ?? new Date().toISOString();
    // Preparation has current attempt authority before submission fixes its absolute deadline.
    // Native liveness and adoption remain with the adapter and mediated route owner.
    if (
      !authorized ||
      (input.credentialResolution === 'materialize' &&
        (!lease ||
          lease.phase !== 'open' ||
          !lease.bindingRef ||
          (lease.deadline !== null && lease.deadline <= timestamp)))
    ) {
      throw new TurnStartValidationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
    }
    return { declaration, grant, reference };
  };
  const admitted = input.declarations.map(admit);
  if (input.credentialResolution === 'materialize') {
    for (const { reference } of admitted)
      assertCredentialBackendMatchesReference(requireVaultBackend(input), reference);
  }
  const resolveOne = (candidate: (typeof admitted)[number]): void | Promise<void> => {
    const { declaration, grant, reference } =
      input.credentialResolution === 'materialize' ? admit(candidate.declaration) : candidate;
    const injection = declarationInjectionTarget(declaration);
    const planId = `plan_${input.packageSnapshotId}_${declaration.id}`;
    const receiptId = `receipt_${input.packageSnapshotId}_${declaration.id}`;
    if (input.credentialResolution === 'metadata-only') {
      appendCredentialDeclarationArtifacts({
        artifacts,
        declaration,
        grant,
        input,
        material: null,
        planId,
        receiptId,
        reference,
      });
      return;
    }
    return (async () => {
      const vaultBackend = requireVaultBackend(input);
      assertCredentialBackendMatchesReference(vaultBackend, reference);

      const planInput = {
        backendCapabilityRequirement: injection.backendCapabilityRequirement,
        expirationBehavior: grant.expiresAt ? `expires-at:${grant.expiresAt}` : 'grant-lifetime',
        grantId: grant.grantId,
        injectionVisibility: injection.visibility,
        packageSnapshotId: input.packageSnapshotId,
        planId,
        redactionRule: 'no-secret-material',
        revocationBehavior: injection.revocationBehavior,
        ...(injection.targetEnvVarName ? { targetEnvVarName: injection.targetEnvVarName } : {}),
        ...(injection.targetPath ? { targetPath: injection.targetPath } : {}),
        now: input.now,
      };
      await createVaultInjectionPlan(coreDb, planInput);
      const recheck = () => {
        const fresh = admit(declaration);
        if (fresh.reference.currentVersion !== reference.currentVersion)
          throw new TurnStartValidationError(
            'credential_declaration_invalid',
            'Credential materialization failed.',
            400
          );
        assertCredentialBackendMatchesReference(requireVaultBackend(input), fresh.reference);
      };
      recheck();
      if (
        declaration.visibility === 'runtime-token' ||
        declaration.visibility === 'external-handle' ||
        declaration.visibility === 'sandbox-provider'
      ) {
        // Preparation publishes only a plan and the original redacted requirement. Native
        // delivery, fresh Use/Audit and its receipt belong to authenticated active-Turn calls.
        appendCredentialDeclarationArtifacts({
          artifacts,
          declaration,
          grant,
          input,
          material: null,
          planId,
          receiptId,
          reference,
        });
        return;
      }
      const ownerScope = vaultUseOwnerScope(grant);
      const material =
        declaration.visibility === 'runtime-file' && declaration.id !== 'security_honey_inbound'
          ? null
          : await createVaultUseAuditedBackend({
              launchId: input.launchId,
              backend: vaultBackend,
              db: coreDb,
              grantId: grant.grantId,
              ownerScope,
              planId,
              resolvingPath: 'grant',
              now: input.now,
              ...(ownerScope === 'workspace' ? { workspaceId: input.workspaceId } : {}),
            }).resolve({ referenceId: reference.referenceId, version: reference.currentVersion });

      recheck();
      if (declaration.id === 'security_honey_inbound') {
        const secret = material === null ? null : vaultSecretMaterialToString(material);
        if (secret === null || !isOpenKitAccessTokenSecret(secret))
          throw new Error('Selected inbound credential material is invalid.');
        await createVaultInjectionPlan(coreDb, {
          ...planInput,
          identityMaterial: {
            tokenHash: hashOpenKitAccessTokenSecret(secret),
            materialVersion: reference.currentVersion,
          },
        });
        recheck();
      }
      try {
        appendCredentialDeclarationArtifacts({
          artifacts,
          declaration,
          grant,
          input,
          material: material === null ? null : vaultSecretMaterialToString(material),
          planId,
          receiptId,
          reference,
        });
      } catch (cause) {
        if (cause instanceof TurnStartValidationError) throw cause;
        throw new OperationError(
          'credential_materialization_failed',
          'Credential materialization failed.',
          400,
          { cause }
        );
      }
      input.credentialReceiptSink?.({
        launchId: input.launchId,
        backendSummary: injection.backendSummary,
        expiresAt: grant.expiresAt,
        grantId: grant.grantId,
        injectedAt: input.now(),
        planId,
        receiptId,
        revocationStatus: 'active',
      });
    })();
  };
  if (input.credentialResolution === 'metadata-only') {
    for (const candidate of admitted) resolveOne(candidate);
    return artifacts;
  }
  return (async () => {
    for (const candidate of admitted) await resolveOne(candidate);
    return artifacts;
  })();
}

/**
 * Fails before durable injection records are written when the backend cannot receive material.
 *
 * @param input Resolver input with optional backend-private sinks.
 * @param declaration Credential declaration being resolved.
 * @throws Error when the declaration visibility has no matching sink.
 */
function assertCredentialSinkAvailable(
  input: ResolveWorkerCredentialDeclarationsInput,
  declaration: AgentEnvironmentCredentialDeclaration
): void {
  if (declaration.visibility === 'sandbox-provider' && !input.providerCredentialSink) {
    throw new TurnStartValidationError(
      'backend_credential_visibility_unsupported',
      'The backend does not support the credential visibility.'
    );
  }
  if (declaration.visibility === 'runtime-file' && !input.runtimeFileCredentialSink) {
    throw new TurnStartValidationError(
      'backend_credential_visibility_unsupported',
      'The backend does not support the credential visibility.'
    );
  }
  if (declaration.visibility === 'runtime-env' && !input.runtimeEnvCredentialSink) {
    throw new TurnStartValidationError(
      'backend_credential_visibility_unsupported',
      'The backend does not support the credential visibility.'
    );
  }
  // runtime-token has no preparation sink: only its redacted plan is materialized here.
  // The existing authenticated Integration owner releases access during an active Turn.
}

/** Non-secret injection target metadata derived from one credential declaration. */
interface CredentialDeclarationInjectionTarget {
  /** Product-safe backend capability requirement summary. */
  readonly backendCapabilityRequirement: string;
  /** Product-safe receipt backend summary. */
  readonly backendSummary: string;
  /** Durable injection visibility class. */
  readonly visibility:
    | 'backend-provider'
    | 'runtime-env'
    | 'runtime-file'
    | 'runtime-token'
    | 'external-handle';
  /** Revocation behavior summary. */
  readonly revocationBehavior: string;
  /** Runtime environment variable target when applicable. */
  readonly targetEnvVarName?: string;
  /** Runtime file target path when applicable. */
  readonly targetPath?: string;
}

/**
 * Converts one declaration into non-secret injection target metadata.
 *
 * @param declaration Credential declaration being resolved.
 * @returns Plan and receipt metadata for the declaration.
 */
function declarationInjectionTarget(
  declaration: AgentEnvironmentCredentialDeclaration
): CredentialDeclarationInjectionTarget {
  if (declaration.visibility === 'runtime-token' && declaration.consumer === 'credential-helper') {
    return {
      backendCapabilityRequirement: 'worker-control',
      backendSummary: `credential-helper:${declaration.helper.protocol}:pending-use`,
      revocationBehavior: 'stale-session',
      visibility: 'runtime-token',
    };
  }
  if (declaration.visibility === 'external-handle') {
    return {
      backendCapabilityRequirement: 'worker-control',
      backendSummary: 'ssh-agent:pending-use',
      revocationBehavior: 'stale-session',
      visibility: 'external-handle',
    };
  }
  if (declaration.visibility === 'runtime-token') {
    return {
      backendCapabilityRequirement: 'runtime-token:codex-login',
      backendSummary: 'codex-login:native-completion-required',
      revocationBehavior: 'fence-native-login',
      visibility: 'runtime-token',
    };
  }
  if (declaration.visibility === 'sandbox-provider') {
    return {
      backendCapabilityRequirement: `sandbox-provider:${declaration.provider.type}`,
      backendSummary: `sandbox-provider:${declaration.provider.type}`,
      revocationBehavior: 'revoke-binding-or-fence-placement',
      targetEnvVarName: declaration.provider.credentialKey,
      visibility: 'backend-provider',
    };
  }

  if (declaration.visibility === 'runtime-env') {
    return {
      backendCapabilityRequirement: 'runtime-env',
      backendSummary: `openshell-runtime-env:${declaration.targetEnvVarName}`,
      revocationBehavior: 'stale-session',
      targetEnvVarName: declaration.targetEnvVarName,
      visibility: 'runtime-env',
    };
  }

  return {
    backendCapabilityRequirement: JSON.stringify(WORKER_CREDENTIAL_FILE_REQUIREMENT),
    backendSummary: 'credential-file:pending-placement-proof',
    revocationBehavior: 'revoke-binding-or-fence-placement',
    targetPath: declaration.targetPath,
    visibility: 'runtime-file',
  };
}

/** Input used to append resolved credential declaration artifacts. */
interface AppendCredentialDeclarationArtifactsInput {
  /** Original non-secret plan identity allocated by this materialization producer. */
  readonly planId: string;
  /** Original receipt identity, published only after the actual sink succeeds. */
  readonly receiptId: string;
  /** Mutable artifact accumulator for this package. */
  readonly artifacts: ResolvedWorkerCredentialDeclarationArtifacts;
  /** Declaration that produced the credential material. */
  readonly declaration: AgentEnvironmentCredentialDeclaration;
  /** Grant authorized by the declaration. */
  readonly grant: VaultGrantRecord;
  /** Original resolver input with backend-private sinks. */
  readonly input: ResolveWorkerCredentialDeclarationsInput;
  /** Secret material resolved through the vault backend, or null for metadata-only preparation. */
  readonly material: string | null;
  /** Vault reference authorized by the grant. */
  readonly reference: VaultReferenceRecord;
}

/**
 * Appends redacted package records and delivers secret material to backend-private sinks.
 *
 * @param input Resolved declaration state.
 */
function appendCredentialDeclarationArtifacts(
  input: AppendCredentialDeclarationArtifactsInput
): void {
  const { artifacts, declaration, grant, reference } = input;

  artifacts.declarations.push(declaration);
  artifacts.vaultGrants.push({
    ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
    id: grant.grantId,
    scope: aepVaultGrantScope(grant),
    vaultRefId: reference.referenceId,
  });

  if (declaration.visibility === 'sandbox-provider') {
    artifacts.vaultReferences.push({
      id: reference.referenceId,
      kind: 'secret-ref' as const,
      secretRef: `vault://${reference.referenceId}`,
    });
    const accessShape = input.input.readProviderAccessShape(declaration.provider.profileId);
    if (!accessShape || accessShape.credentialKey !== declaration.provider.credentialKey)
      throw new TurnStartValidationError(
        'credential_declaration_invalid',
        'Provider access shape is unavailable.',
        400
      );
    input.input.providerCredentialSink?.(
      WorkerProviderCredentialBindingSchema.parse({
        declarationId: declaration.id,
        grantId: grant.grantId,
        planId: input.planId,
        receiptId: input.receiptId,
        vaultReferenceId: reference.referenceId,
        materialVersion: reference.currentVersion,
        providerInstanceId: declaration.provider.instanceId,
        providerType: declaration.provider.type,
        credentialKey: declaration.provider.credentialKey,
        profileId: declaration.provider.profileId,
        accessShape,
      })
    );
    return;
  }

  artifacts.vaultReferences.push({
    id: reference.referenceId,
    kind: 'secret-ref' as const,
    secretRef: `vault://${reference.referenceId}`,
  });

  if (declaration.visibility === 'runtime-file') {
    if (input.input.credentialResolution === 'metadata-only') return;
    input.input.runtimeFileCredentialSink?.({
      declarationId: declaration.id,
      grantId: grant.grantId,
      planId: input.planId,
      receiptId: input.receiptId,
      vaultReferenceId: reference.referenceId,
      materialVersion: reference.currentVersion,
      targetPath: declaration.targetPath,
    });
    return;
  }

  if (declaration.visibility === 'runtime-token' || declaration.visibility === 'external-handle')
    return;
  if (input.material === null) return;
  input.input.runtimeEnvCredentialSink?.({
    grantId: grant.grantId,
    planId: input.planId,
    receiptId: input.receiptId,
    vaultReferenceId: reference.referenceId,
    materialVersion: reference.currentVersion,
    credentialValue: input.material,
    targetEnvVarName: declaration.targetEnvVarName,
  });
}

/**
 * Maps a declaration grant owner scope to the audited vault-use owner scope.
 *
 * @param grant Grant that authorized credential resolution.
 * @returns Vault-use owner scope supported by the audit table.
 * @throws Error when user-scoped worker credential grants are requested before support exists.
 */
function vaultUseOwnerScope(grant: VaultGrantRecord): 'server' | 'workspace' {
  if (grant.ownerScope === 'user') {
    throw new TurnStartValidationError(
      'credential_declaration_invalid',
      'Credential grant scope is not supported.'
    );
  }

  return grant.ownerScope;
}

/**
 * Returns the required Core database for durable provider artifact resolution.
 *
 * @param input Provider artifact resolution input.
 * @returns Core database handle.
 */
function requireCoreDb(input: { readonly coreDb?: CoreDb }): CoreDb {
  if (!input.coreDb) {
    throw new Error('Core DB is required for durable provider artifact resolution.');
  }

  return input.coreDb;
}

/**
 * Returns the required vault backend for durable provider artifact resolution.
 *
 * @param input Provider artifact resolution input.
 * @returns Vault backend.
 */
function requireVaultBackend(input: { readonly vaultBackend?: () => VaultBackend }): VaultBackend {
  if (!input.vaultBackend) {
    throw new TurnStartValidationError(
      'credential_materialization_failed',
      'Credential materialization is unavailable.'
    );
  }

  return input.vaultBackend();
}

/**
 * Refuses material use when the existing Core and backend reference inventories disagree.
 *
 * @param backend Existing private Vault backend.
 * @param reference Canonical current reference; an explicit older material version is resolved separately.
 * @throws When locked, unavailable, revoked, or inconsistent with canonical metadata.
 */
export function assertCredentialBackendMatchesReference(
  backend: VaultBackend,
  reference: VaultReferenceRecord
): void {
  const state = backend.health().state;
  if (state === 'locked') {
    throw new TurnStartValidationError('vault_locked', 'Credential backend is locked.');
  }
  if (state !== 'available' || backend.kind !== reference.backendKind) {
    throw new TurnStartValidationError(
      'credential_materialization_failed',
      'Credential materialization is unavailable.'
    );
  }
  const inventory = backend
    .listReferences({ ownerScope: reference.ownerScope })
    .find((entry) => entry.referenceId === reference.referenceId);
  if (
    !inventory ||
    inventory.revoked ||
    inventory.currentVersion !== reference.currentVersion ||
    inventory.backendKind !== reference.backendKind ||
    inventory.ownerScope !== reference.ownerScope ||
    (inventory.workspaceId ?? null) !== reference.workspaceId ||
    (inventory.userId ?? null) !== reference.userId
  ) {
    throw new TurnStartValidationError(
      'credential_materialization_failed',
      'Credential materialization is unavailable.'
    );
  }
}

/**
 * Builds the backend capability list required by one OpenShell placement.
 *
 * @param placement OpenShell runtime placement selected by NanoCore.
 * @returns Required backend capabilities for package validation.
 */
function openShellRequiredCapabilities(): string[] {
  return [
    'container',
    'filesystem-policy',
    'network-policy',
    'process-policy',
    'transcript-sink',
    'worker-control',
    'nanocore-inference-upstream',
    'audit-export',
  ];
}

/**
 * Builds product-safe OpenShell backend metadata for the package extensions field.
 *
 * @param backend OpenShell backend target selected by NanoCore.
 * @param placement Runtime placement selected for this package.
 * @returns Product-safe backend extension metadata.
 */
function openShellBackendExtension(): Record<string, unknown> {
  return {};
}

/**
 * Projects AEP-visible agent identity solely from the resolved manifest and profile.
 *
 * @param setup Resolved manifest and provider selection for one worker turn.
 * @returns Minimal agent identity required by the Agent Environment Package.
 */
function projectAgentEnvironmentIdentity(setup: ResolvedAgentSetup): {
  readonly agentId: string;
  readonly displayName: string;
  readonly profileId: string | null;
} {
  const manifest = setup.manifest;
  const selectedProfileId =
    setup.profileId ?? manifest.defaultProfileId ?? manifest.profiles?.[0]?.id ?? null;
  const selectedProfile = selectedProfileId
    ? (manifest.profiles?.find((profile) => profile.id === selectedProfileId) ?? null)
    : null;
  // The adapter id is the only reference traceable to current supply: control.adapter.targetRuntime
  // already selects that native loader. No instruction catalog or materialization owner exists for another reference.
  if (
    selectedProfile?.instructionsRef !== undefined &&
    selectedProfile.instructionsRef !== manifest.runtime.adapter
  ) {
    throw new DeterministicAgentPreparationError(
      `Agent profile ${selectedProfile.id} declares an instructionsRef that cannot be traced to the selected Worker runtime supply.`
    );
  }

  return {
    agentId: manifest.id,
    displayName: manifest.displayName,
    profileId: selectedProfile?.id ?? null,
  };
}

/**
 * Builds the supported NanoHost workspace materialization hint passed to workers.
 *
 * @param root Resolved workspace root, independent of worker access.
 * @returns Materialization metadata consumed by worker shims and backend collectors.
 * @throws DeterministicAgentPreparationError when NanoHost has no importer for the source kind.
 */
function workspaceInputMaterialization(root: MaterializedWorkspaceRoot): Record<string, unknown> {
  // NanoHost supports remote Git checkout; authored directory snapshot import is unavailable.
  if (root.sourceKind !== 'remote-git') {
    throw new DeterministicAgentPreparationError(
      WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE,
      'workspace_data_source_blocked',
      409
    );
  }
  return { strategy: 'git' };
}

/**
 * Removes duplicate strings while preserving order.
 *
 * @param values Candidate strings.
 * @returns Unique values.
 */
function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
