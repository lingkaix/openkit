import { join, relative } from 'node:path';

import type {
  RuntimeConfigChangeSchema,
  RuntimeConfigReloadPlanSchema,
  RuntimeConfigReloadRequest,
  RuntimeConfigReloadResponse,
  RuntimeConfigReloadSummarySchema,
  SetupDiagnosticsResponse,
} from '@openkit/app-api-schemas';
import {
  BLOCKED_DELEGATED_REFRESH_STRATEGIES,
  type ConfigEntityKey,
  GATEWAY_PRESET_TIER_IDS,
  GATEWAY_ROUTING_FEATURE,
  type GatewayConfig,
  GatewayConfigSchema,
  type InternalRoleProfilesConfig,
  InternalRoleProfilesConfigSchema,
  isGatewayConcreteRouteMember,
  type ModelCatalog,
  type ModelPresetsConfig,
  NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS,
  type ProviderConfigV2,
  ProviderConfigV2Schema,
  type ProviderProfile,
  ProviderProfileSchema,
  parseWorkspaceDataSourceCatalog,
  parseWorkspacePolicyDocument,
  type ResourceCatalogDocument,
  resolveProviderSubscriptionFamily,
  type ServerRuntimeConfigV1,
  SubscriptionProviderIdSchema,
  type UserConfig,
  UserConfigSchema,
  type WorkspaceConfig,
  WorkspaceConfigSchema,
  type WorkspaceDataSourceCatalog,
  type WorkspaceDataSourcesConfigV2,
  type WorkspaceMcpServerCatalog,
  type WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import {
  canonicalJsonText,
  compareCodeUnits,
  readRetainedV1,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type { CaptureCoverageBinding } from '@openkit/worker-protocol';
import { z } from 'zod';
import type { AgentManifest } from '../agents/manifest.js';
import { assertAppUpdateSecretPath } from '../app-update/host-transport.js';
import { refuseScope } from '../bootstrap/readiness.js';
import {
  parseLoadedResourceCatalogText,
  projectEffectiveWorkspaceMcpCatalog,
} from '../catalog/resource-catalog.js';
import { projectCommittedSupplyMcpSnapshot } from '../catalog/supply-catalog-sql.js';
import { carryWorkerImageNotices } from '../diagnostics/setup.js';
import {
  assertConfiguredModelsHaveKnownContext,
  defaultUnstatedOutputLimit,
  findConfiguredModelsMissingKnownContext,
  hasKnownContext,
  resolveEffectiveModelMetadata,
  resolveLogicalModelCatalog,
} from '../llm/logical-models.js';
import type { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { officialProviderBaseUrl } from '../llm/stock-providers.js';
import { LISTENER_TLS_PLAN_PATH, type NativeTlsReloadCheck } from '../native-listener-tls.js';
import { OperationError } from '../operation-error-core.js';
import { type CompiledServerPolicy, compileServerPolicy } from '../policy/admitted-document.js';
import { registerCompiledPolicyDocument } from '../policy/compiled-policy.js';
import type { ProviderDiagnosticsSnapshot } from '../providers/diagnostics.js';
import { createProviderDiagnostics } from '../providers/diagnostics.js';
import { type ProviderCredentialConfigured, ProviderRegistry } from '../providers/registry.js';
import { fileWorkerReadConfigTree } from '../storage/file-worker-client.js';
import {
  WORKSPACE_REPOSITORY_EXTENSION,
  WORKSPACE_REPOSITORY_SOURCE,
} from '../workspace/repository-source.js';
import { parseAgentManifestsFromEntries } from './agents-loader.js';
import {
  assertEarlierReleaseRootRefused,
  type BootLaunchView,
  type BootProcessEnv,
  type DataRootConfigAuthority,
  loadBootConfig,
  type ResolvedBootConfig,
} from './boot-config.js';
import { type CommittedConfigRevisionRef, configEntityRefKey } from './config-spine-contract.js';
import type {
  PinnedTurnConfigBlockCode,
  PinnedTurnConfigResolution,
} from './config-turn-continuity.js';
import { parseJsoncObject } from './jsonc.js';
import { BootConfigError, type CoreMode } from './mode.js';
import { extendProviderModelMetadata, parseModelCatalogFromText } from './model-catalog.js';
import {
  formatFirstZodIssueJsonPath,
  ModelPresetsJsoncError,
  parseModelPresetsFromText,
} from './model-presets.js';
import {
  type OpenKitConfig,
  type OpenKitConfigDiagnostic,
  parseOpenKitConfigWithDiagnosticsFromText,
} from './openkit-config.js';
import { parseProviderProfilesFromEntries } from './providers-loader.js';
import { type ConfigFileTreeSnapshot, readConfigTreeSync } from './runtime-config-file-ops.js';
import {
  type TolerantConfigKind,
  type UnknownConfigKey,
  unknownConfigKeyMessage,
  unknownConfigKeys,
} from './unknown-config-keys.js';
import { findWorkspaceConfig, type LoadedWorkspaceConfig } from './workspace-config-lookup.js';

/** Shared truthful refusal for source kinds outside the release's work-slot importer. */
export const WORKSPACE_MATERIALIZATION_UNSUPPORTED_MESSAGE =
  'Only credential-free remote Git sources can be materialized into a work slot in this release. Folder and other source kinds are not supported yet. Work without a source input still runs.';

/**
 * Projects a committed SQLite `workspace.data-sources/default` (v2) document into the runtime
 * `WorkspaceDataSourceCatalog` (v1) representation used by Worker source selection and setup
 * resolution. Strips the v2 locator discriminant (`kind`) so remote Git locators carry exact
 * `{ url, commit }` fields and maps the typed core `repository` designation
 * (`role: 'primary', worktreeMode: 'public-readonly'` on `workspace-repository`) onto
 * `WORKSPACE_REPOSITORY_EXTENSION` so live publication, restart hydration, restore reload, and
 * Turn pinned replay agree identically.
 */
export function projectWorkspaceDataSourcesV2ToCatalog(
  document: WorkspaceDataSourcesConfigV2
): WorkspaceDataSourceCatalog {
  return parseWorkspaceDataSourceCatalog({
    schemaVersion: 1,
    ...(document.requiredFeatures ? { requiredFeatures: document.requiredFeatures } : {}),
    ...(document.extensions ? { extensions: document.extensions } : {}),
    sources: document.sources.map((source) => {
      const { kind: _locatorKind, ...locatorFields } = source.locator;
      const isAttachedWorkspaceRepository =
        source.id === WORKSPACE_REPOSITORY_SOURCE &&
        source.kind === 'git' &&
        source.repository?.role === 'primary' &&
        source.repository.worktreeMode === 'public-readonly';
      const extensions = isAttachedWorkspaceRepository
        ? { ...(source.extensions ?? {}), [WORKSPACE_REPOSITORY_EXTENSION]: 1 }
        : source.extensions;
      return {
        id: source.id,
        kind: source.kind,
        displayName: source.displayName,
        locator: locatorFields,
        access: source.access,
        sensitivity: source.sensitivity,
        ...(source.vaultGrantRef !== undefined ? { vaultGrantRef: source.vaultGrantRef } : {}),
        allowedSlotKinds: source.allowedSlotKinds,
        status: source.status,
        ...(source.syncOptions !== undefined ? { syncHints: source.syncOptions } : {}),
        requiredFeatures: source.requiredFeatures,
        ...(extensions !== undefined ? { extensions } : {}),
      };
    }),
  });
}

type RuntimeConfigChange = z.infer<typeof RuntimeConfigChangeSchema>;
type RuntimeConfigReloadPlan = z.infer<typeof RuntimeConfigReloadPlanSchema>;
type RuntimeConfigReloadSummary = z.infer<typeof RuntimeConfigReloadSummarySchema>;

/** Runtime plan path for the current NanoHost transport fence. */
export const NANO_HOST_TRANSPORT_RESTART_PATH = 'nanohost.transport';

interface RuntimeConfigSnapshotConstructionInput {
  dataRoot: string | null;
  version: number;
  loadedAt?: string;
  sources: RuntimeConfigSource[];
  openKitConfig: OpenKitConfig;
  providerRegistry: ProviderRegistry;
  /** Deployment model extension metadata captured with the Provider registry. */
  modelCatalog: ModelCatalog;
  /** Server-scoped default model presets, or null when absent. */
  modelPresets: ModelPresetsConfig | null;
  providerDiagnostics: ProviderDiagnosticsSnapshot;
  agentManifests: AgentManifest[];
  gatewayConfig: GatewayConfig;
  internalRoleProfiles: InternalRoleProfilesConfig;
  userConfigs: LoadedUserConfig[];
  workspaceConfigs: LoadedWorkspaceConfig[];
  workspaceDataSourceCatalogs: LoadedWorkspaceDataSourceCatalog[];
  workspaceMcpServerCatalogs: LoadedWorkspaceMcpServerCatalog[];
  diagnostics: RuntimeConfigDiagnostic[];
  /** Active S2 SQLite standing configuration revision refs carried by this immutable snapshot. */
  committedConfigRefs?: ReadonlyMap<string, CommittedConfigRevisionRef> | undefined;
  /** Fixed non-secret Boot launch view captured once at startup, when booted via S2 Boot. */
  bootLaunchView?: BootLaunchView | null | undefined;
}

export { type CommittedConfigRevisionRef, configEntityRefKey };

/**
 * Selects ONLY the exact committed S2 standing configuration references actually used to admit
 * one Worker Turn (S2 §4.8). Never blanket-pins all heads, omits unused providers/agents/scopes,
 * and preserves empty applicable sets when no committed S2 revisions apply.
 */
export function selectAdmittedTurnConfigRefs(
  snapshot: RuntimeConfigSnapshot,
  selected: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly agentId: string;
    readonly providerIds: readonly string[];
    readonly usesModelPresets: boolean;
    readonly usesModelCatalog: boolean;
    readonly usesSupplyCatalog: boolean;
    readonly usesWorkspaceDataSources: boolean;
  }
): readonly CommittedConfigRevisionRef[] {
  if (snapshot.committedConfigRefs.size === 0) return [];
  const candidateKeys: ConfigEntityKey[] = [
    { scopeKind: 'server', ownerId: 'server', kind: 'server.runtime', instanceId: 'default' },
    { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
    { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: selected.agentId },
    {
      scopeKind: 'workspace',
      ownerId: selected.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    },
    {
      scopeKind: 'user',
      ownerId: selected.userId,
      kind: 'user.preferences',
      instanceId: 'default',
    },
  ];
  if (selected.usesModelPresets) {
    candidateKeys.push({
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'model-presets',
      instanceId: 'default',
    });
  }
  if (selected.usesModelCatalog) {
    candidateKeys.push({
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'model-catalog',
      instanceId: 'default',
    });
  }
  for (const providerId of new Set(selected.providerIds)) {
    candidateKeys.push({
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: providerId,
    });
  }
  if (selected.usesWorkspaceDataSources) {
    candidateKeys.push({
      scopeKind: 'workspace',
      ownerId: selected.workspaceId,
      kind: 'workspace.data-sources',
      instanceId: 'default',
    });
  }
  if (selected.usesSupplyCatalog) {
    candidateKeys.push({
      scopeKind: 'workspace',
      ownerId: selected.workspaceId,
      kind: 'supply.catalog',
      instanceId: 'default',
    });
  }
  const refs: CommittedConfigRevisionRef[] = [];
  for (const key of candidateKeys) {
    const ref = snapshot.committedConfigRefs.get(configEntityRefKey(key));
    if (ref) refs.push(ref);
  }
  return refs.sort((left, right) =>
    compareCodeUnits(configEntityRefKey(left.key), configEntityRefKey(right.key))
  );
}

/**
 * Runtime config source input loaded from disk.
 */
interface RuntimeConfigSource {
  /** Source kind. */
  kind:
    | 'server-config'
    | 'gateway-config'
    | 'internal-role-profiles'
    | 'model-catalog'
    | 'model-presets'
    | 'provider-profiles'
    | 'agent-configs'
    | 'user-configs'
    | 'workspace-configs'
    | 'workspace-data-source-catalogs'
    | 'workspace-mcp-server-catalogs';
  /** Source path or glob-like description. */
  path: string;
}

/** Parsed User preference config loaded from its canonical User path. */
interface LoadedUserConfig {
  /** User id that owns this config. */
  userId: string;
  /** Absolute source path loaded from disk. */
  path: string;
  /** Parsed User preference config. */
  config: UserConfig;
}

/**
 * Parsed workspace data source catalog loaded from its canonical Workspace path.
 */
interface LoadedWorkspaceDataSourceCatalog {
  /** Workspace id that owns this catalog. */
  workspaceId: string;
  /** Absolute source path loaded from disk. */
  path: string;
  /** Parsed workspace data source catalog. */
  catalog: WorkspaceDataSourceCatalog;
}

/** Parsed Workspace MCP server catalog loaded from its canonical Workspace path. */
interface LoadedWorkspaceMcpServerCatalog {
  /** Workspace id that owns this catalog. */
  workspaceId: string;
  /** Absolute source path loaded from disk. */
  path: string;
  /** Parsed Workspace MCP server catalog. */
  catalog: WorkspaceMcpServerCatalog;
  /** Present when loaded from the Workspace catalog document. */
  entryIdentities?: ReadonlyMap<string, WorkspaceMcpEntryIdentity>;
}

/** Entry identity retained only in memory, including entries without a Gateway projection. */
export type WorkspaceMcpEntryIdentity = Pick<
  ResourceCatalogDocument['mcp']['entries'][number],
  'availability' | 'currentVersionDigest'
> & { bindingRevision: number | null };

/** S2 SQLite Workspace standing-configuration snapshot loaded off-Main after a Workspace swap. */
export interface RecoveredWorkspaceSqlConfig {
  readonly workspaceName?: string | undefined;
  readonly workspaceSettings: {
    readonly revisionId: string;
    readonly documentDigest: string;
    readonly document: WorkspaceSettingsConfigV2;
  };
  readonly workspaceDataSources?: {
    readonly revisionId: string;
    readonly documentDigest: string;
    readonly document: WorkspaceDataSourcesConfigV2;
  } | null;
  readonly workspaceMcpCatalog?: {
    readonly revisionId: string;
    readonly documentDigest: string;
    readonly catalog: WorkspaceMcpServerCatalog;
    readonly entryIdentities?: ReadonlyMap<string, WorkspaceMcpEntryIdentity>;
  } | null;
}

/**
 * Runtime config diagnostic collected while loading a snapshot.
 */
interface RuntimeConfigDiagnostic {
  /** Stable diagnostic code. */
  code: string;
  /** Redacted source path or source kind. */
  source: string;
  /** Human-readable diagnostic message. */
  message: string;
  /** Diagnostic severity. */
  severity: 'info' | 'warning' | 'error';
}

/**
 * Immutable runtime config inputs used by NanoCore routes.
 */
export interface RuntimeConfigSnapshot {
  /** Monotonic snapshot version. */
  version: number;
  /** Snapshot load timestamp. */
  loadedAt: string;
  /** Stable hash of redacted semantic runtime inputs. */
  contentHash: string;
  /** Loaded source descriptors. */
  sources: RuntimeConfigSource[];
  /** Parsed OpenKit server config. */
  openKitConfig: OpenKitConfig;
  /** Server Policy parsed and digested once for this immutable config snapshot. */
  compiledServerPolicy: CompiledServerPolicy;
  /** Runtime provider registry. */
  providerRegistry: ProviderRegistry;
  /** Deployment model extension metadata captured with the Provider registry. */
  modelCatalog: ModelCatalog;
  /** Server-scoped default model presets, or null when absent. */
  modelPresets: ModelPresetsConfig | null;
  /** Redacted provider diagnostics. */
  providerDiagnostics: ProviderDiagnosticsSnapshot;
  /** Authored agent manifests. */
  agentManifests: AgentManifest[];
  /** Server-scoped logical model and private route configuration. */
  gatewayConfig: GatewayConfig;
  /** Server-scoped Internal Role Execution Profiles. */
  internalRoleProfiles: InternalRoleProfilesConfig;
  /** Parsed personal preference configs discovered under DATA_ROOT/users. */
  userConfigs: LoadedUserConfig[];
  /** Parsed workspace configs discovered under DATA_ROOT/workspaces. */
  workspaceConfigs: LoadedWorkspaceConfig[];
  /** Parsed workspace data source catalogs discovered under DATA_ROOT/workspaces. */
  workspaceDataSourceCatalogs: LoadedWorkspaceDataSourceCatalog[];
  /** Parsed MCP server catalogs discovered under DATA_ROOT/workspaces. */
  workspaceMcpServerCatalogs: LoadedWorkspaceMcpServerCatalog[];
  /** Runtime config diagnostics. */
  diagnostics: RuntimeConfigDiagnostic[];
  /** Active S2 SQLite standing configuration revision refs carried by this immutable snapshot. */
  readonly committedConfigRefs: ReadonlyMap<string, CommittedConfigRevisionRef>;
  /** Fixed non-secret Boot launch view captured once at startup, when booted via S2 Boot. */
  readonly bootLaunchView?: BootLaunchView | null | undefined;
}

/**
 * Options used when loading a runtime config snapshot from disk.
 */
interface LoadRuntimeConfigOptions {
  /** Snapshot version to assign. */
  version?: number;
  /** Timestamp to assign for deterministic tests. */
  loadedAt?: string;
  /** Live API-key presence, inspected without resolving Vault material. */
  providerCredentialConfigured?: ProviderCredentialConfigured | undefined;
  /** Live subscription owner for network-free Gateway supply admission. */
  subscriptionAccounts?:
    | Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>
    | undefined;
  /** Boot load only: refuse one malformed Workspace instead of failing the snapshot. */
  quarantineMalformedWorkspaceConfig?: boolean;
}

/**
 * Runtime config manager construction input.
 */
interface RuntimeConfigManagerOptions {
  /** Data root to reload from. */
  dataRoot: string | null;
  /** The listener owner's bounded check for a new valid public certificate generation. */
  checkListenerTlsChange?: NativeTlsReloadCheck | undefined;
  /** Authenticate a replacement unlock source without unlocking or initializing a store. */
  verifyVaultKeyFile?: (path: string) => Promise<void>;
  /** Optional initial snapshot for tests or already-loaded startup state. */
  initialSnapshot?: RuntimeConfigSnapshot;
  /** Reports the current resident's exact comparable aggregate bound, when available. */
  readNanoHostResidentTurnLimit?: (() => number | null) | undefined;
  /** Reports the connected NanoHost's effective and machine Sandbox limits, when available. */
  readNanoHostSandboxCapacity?:
    | (() => { readonly effective: number; readonly machineMax: number } | null)
    | undefined;
  /** Live API-key presence, inspected without resolving Vault material. */
  providerCredentialConfigured?: ProviderCredentialConfigured | undefined;
  /** Live subscription owner reused at initial load and candidate reload. */
  subscriptionAccounts?:
    | Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>
    | undefined;
  /** Marks the manager as S2-SQLite-active from startup (converted or fresh S2 root). */
  s2ConfigActive?: boolean | undefined;
  /** Fixed non-secret Boot launch view captured once at startup for restart-drift observation. */
  bootLaunchView?: BootLaunchView | null | undefined;
}

/**
 * Last-known-good runtime config manager.
 */
/** Thrown internally when a live Workspace refresh races with a newer committed publication. */
export class StaleWorkspaceConfigRefreshError extends Error {
  readonly workspaceId: string;

  constructor(workspaceId: string) {
    super(`Workspace ${workspaceId} configuration changed during live refresh.`);
    this.name = 'StaleWorkspaceConfigRefreshError';
    this.workspaceId = workspaceId;
  }
}

/**
 * O(1) check that one specific Workspace currently has both its projected settings and its
 * authoritative `workspace.settings/default` SQLite revision reference installed (no rescan).
 */
export function hasInstalledWorkspaceSettings(
  snapshot: RuntimeConfigSnapshot,
  workspaceId: string
): boolean {
  return (
    findWorkspaceConfig(snapshot, workspaceId) !== undefined &&
    snapshot.committedConfigRefs.has(
      configEntityRefKey({
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      })
    )
  );
}

export interface RuntimeConfigManager {
  /** Returns the captured storage root for exact-target lifecycle dependency binding. */
  getDataRoot(): string | null;
  /** Returns the fixed non-secret Boot launch view captured at startup, if any. */
  bootLaunchView(): BootLaunchView | null;
  /** True once S2 SQLite standing configuration is active on this Data Root. */
  hasActiveS2Config(): boolean;
  /** Latches positive S2 SQLite standing-configuration evidence discovered on this Data Root. */
  markS2ConfigActive(): void;
  /** Returns the active runtime config snapshot. */
  current(): RuntimeConfigSnapshot;
  /** Binds the App's transport fence and returns a reader for the lifetime admission latch. */
  bindNanoHostTransportFence(fence: () => Promise<void>): () => boolean;
  /** Calls `listener` each time that an administrator ends the pause of agent work. Returns its removal. */
  onAgentWorkResumed(listener: () => void): () => void;
  /** Confirms the installed identity and effect of just the saved entry. Null means no proof. */
  matchesWorkspaceMcpEntry(
    workspaceId: string,
    entryId: string,
    saved: ResourceCatalogDocument
  ): boolean | null;
  /** Adds current process restart reasons to a candidate or failed plan for reporting. */
  reportCurrentRestart(plan: RuntimeConfigReloadPlan): RuntimeConfigReloadPlan;
  /** Adds the capacity effect implied by a validated candidate and the current resident. */
  reportCandidateCapacity(
    plan: RuntimeConfigReloadPlan,
    previous: RuntimeConfigSnapshot,
    next: RuntimeConfigSnapshot
  ): RuntimeConfigReloadPlan;
  /**
   * Whether no Channel may act in this Workspace now. That is also so while its settings are not
   * loaded, and after a refusal whose storage or publication failed.
   */
  refusesChannels(workspaceId: string): boolean;
  /**
   * Refuses Channels at once, whatever the settings say. Only a later choice that was stored in full
   * ends it. A reload does not, because the files can lack the refusal. (A-COM-40)
   */
  blockChannels(workspaceId: string): void;
  unblockChannels(workspaceId: string): void;
  /** Whether such a refusal stands now. A restore keeps it, because the present file may lack it. */
  isBlockingChannels(workspaceId: string): boolean;
  /** Publishes the stored choice of a Workspace about Channels and no other saved edit. */
  publishWorkspaceChannels(workspaceId: string, channels: 'on' | 'off'): Promise<void>;
  /**
   * Projects one committed SQLite S2 standing configuration revision directly into the live
   * runtime snapshot at its declared activation boundary without writing files or calling reload.
   */
  publishCommittedConfigRevision(
    key: ConfigEntityKey,
    document: unknown | null,
    removed: boolean,
    meta?:
      | {
          readonly revisionId: string;
          readonly documentDigest: string;
          readonly workspaceName?: string | undefined;
        }
      | undefined
  ): void;
  /**
   * Drops the cached Workspace MCP server catalog and its `supply.catalog/default` committed ref
   * when post-commit activation cannot confirm the committed SQLite revision, so stale pre-change
   * authorization never remains active on uncertainty.
   */
  invalidateWorkspaceMcpCatalog(workspaceId: string): void;
  /** Installs one exact saved Workspace source catalog without applying any other authored changes. */
  publishWorkspaceSourceCatalog(
    workspaceId: string,
    catalog: WorkspaceDataSourceCatalog,
    validate: () => void
  ): Promise<void>;
  /**
   * Monotonic per-Workspace publication counter incremented synchronously on every Workspace
   * runtime-config install so a live refresh can refuse to overwrite a newer publication.
   */
  workspacePublicationSeq(workspaceId: string): number;
  /**
   * Installs the configuration of one restored Workspace from pre-read off-Main S2 SQLite heads
   * without touching any legacy file on disk. `assertCurrent` runs immediately before the swap.
   * When `expectedPublicationSeq` is supplied, throws `StaleWorkspaceConfigRefreshError` if a newer
   * publication for `workspaceId` already installed before the swap.
   */
  reloadRecoveredWorkspaceFromSql(
    workspaceId: string,
    loaded: RecoveredWorkspaceSqlConfig,
    assertCurrent?: () => void,
    expectedPublicationSeq?: number
  ): RuntimeConfigSnapshot;
  /** Plans the draft or saved candidate with the same checks and live supply predicates. */
  prepareReloadCandidate(
    dataRoot: string,
    mode: RuntimeConfigReloadRequest['mode']
  ): { snapshot: RuntimeConfigSnapshot; plan: RuntimeConfigReloadPlan };
  /** Plans a pre-read off-Main configuration tree without touching the filesystem on Main. */
  prepareReloadCandidateFromTree(
    tree: ConfigFileTreeSnapshot,
    mode: RuntimeConfigReloadRequest['mode']
  ): { snapshot: RuntimeConfigSnapshot; plan: RuntimeConfigReloadPlan };
  /** Checks that a new unlock source of a candidate opens the Vault. */
  checkVaultSource(candidate: RuntimeConfigSnapshot): Promise<void>;
  /** Checks listener material without modifying the running TLS contexts. */
  checkListenerTlsCandidate(): Promise<RuntimeConfigChange | undefined>;
  /** Reloads runtime config from the configured data root. */
  reload(
    input: RuntimeConfigReloadRequest
  ): RuntimeConfigReloadResponse | Promise<RuntimeConfigReloadResponse>;
  /** Returns redacted runtime config status. */
  status(): SetupDiagnosticsResponse['runtimeConfig'];
}

/** Service paths in the order reported by validation and reload. */
const SERVICE_CONFIG_PATHS = [
  'mode',
  'auth.signup.enabled',
  'auth.trustedProxyHops',
  'server.bind',
  'server.cors.origins',
  'server.publicBaseUrl',
  'server.fileReserveBytes',
  'vault',
  'appUpdate',
  'channels',
  'nanohost.bind',
  'nanohost.credentialRef',
  'nanohost.credentialSlots',
  'nanohost.deploymentId',
  'nanohost.identityId',
  'nanohost.additionalIdentityIds',
  'nanohost.rendezvousUrl',
] as const;

/**
 * Resolves authored capture intent from Server to Workspace to the exact Workspace-scoped Task.
 *
 * @param config Parsed server.jsonc configuration.
 * @param workspace Optional parsed Workspace configuration; absence inherits the Server.
 * @param taskId Trusted Task identity from the admission owner, never a Goal card id.
 * @returns Immutable pair for admission; omitted Server policy is on.
 */
export function captureCoverageBindingFromOpenKitConfig(
  config: OpenKitConfig,
  workspace?: Pick<WorkspaceConfig, 'workspace'>,
  taskId?: string | null
): CaptureCoverageBinding {
  return resolveCaptureCoverageBinding(
    { scope: 'server', value: config.policy?.workDataCapture?.value ?? 'on' },
    workspace,
    taskId
  );
}

/** Reads the capture setting that a new Turn of this Workspace and Task gets from the loaded configuration. */
export function captureCoverageOf(
  snapshot: RuntimeConfigSnapshot,
  workspaceId?: string,
  taskId?: string | null
): CaptureCoverageBinding {
  return captureCoverageBindingFromOpenKitConfig(
    snapshot.openKitConfig,
    workspaceId ? findWorkspaceConfig(snapshot, workspaceId)?.config : undefined,
    taskId
  );
}

/** Resolves lower authored scopes against the installed Server pair, without allocating durable state. */
export function resolveCaptureCoverageBinding(
  server: CaptureCoverageBinding,
  workspace?: Pick<WorkspaceConfig, 'workspace'>,
  taskId?: string | null
): CaptureCoverageBinding {
  const override = workspace?.workspace.policy?.workDataCapture;
  const task = taskId ? override?.tasks?.[taskId] : undefined;
  if (task) return { scope: 'task', value: task.value };
  if (override?.value !== undefined) return { scope: 'workspace', value: override.value };
  return structuredClone(server);
}

/**
 * Builds one runtime config snapshot from an off-Main-read raw file tree without filesystem I/O.
 *
 * @param dataRoot Data root that owns DATA_ROOT/config.
 * @param tree Pre-read raw configuration file tree.
 * @param options Optional version and timestamp controls.
 * @returns Runtime config snapshot.
 */
export function loadRuntimeConfigFromTree(
  dataRoot: string,
  tree: ConfigFileTreeSnapshot,
  options: LoadRuntimeConfigOptions = {}
): RuntimeConfigSnapshot {
  const initializedDeployment = tree.layoutMarkerPresent ?? false;
  const serverPath = tree.server?.path ?? join(dataRoot, 'config', 'server.jsonc');
  if (initializedDeployment && tree.server === null) {
    throw new BootConfigError(
      'missing_server_config',
      'Missing required configuration file DATA_ROOT/config/server.jsonc. Restore DATA_ROOT/config/server.jsonc before starting NanoCore.'
    );
  }
  const configLoadResult = parseOpenKitConfigWithDiagnosticsFromText(
    tree.server?.content ?? null,
    serverPath
  );
  const authoredDiagnostics: RuntimeConfigDiagnostic[] = [];
  if (initializedDeployment && tree.modelCatalog === null) {
    authoredDiagnostics.push({
      code: 'config.model_catalog_missing',
      message:
        'Configuration file DATA_ROOT/config/model-catalog.jsonc is absent. Deployment model catalog extensions are empty until DATA_ROOT/config/model-catalog.jsonc is created or restored.',
      severity: 'warning',
      source: 'DATA_ROOT/config/model-catalog.jsonc',
    });
  }
  if (initializedDeployment && tree.internalRoleProfiles === null) {
    authoredDiagnostics.push({
      code: 'config.internal_role_profiles_missing',
      message:
        'Configuration file DATA_ROOT/config/internal-role-profiles.jsonc is absent. Internal role profiles are empty until DATA_ROOT/config/internal-role-profiles.jsonc is created or restored.',
      severity: 'warning',
      source: 'DATA_ROOT/config/internal-role-profiles.jsonc',
    });
  }
  const reportUnknownKey = (key: UnknownConfigKey, path: string): void => {
    authoredDiagnostics.push({
      code: 'authored_config.unknown_key',
      message: unknownConfigKeyMessage(key),
      severity: 'warning',
      source: `DATA_ROOT/${relative(dataRoot, path)}`,
    });
  };
  const modelCatalogPath =
    tree.modelCatalog?.path ?? join(dataRoot, 'config', 'model-catalog.jsonc');
  const modelCatalog = parseModelCatalogFromText(
    tree.modelCatalog?.content ?? null,
    modelCatalogPath,
    reportUnknownKey
  );
  const modelPresetsPath =
    tree.modelPresets?.path ?? join(dataRoot, 'config', 'model-presets.jsonc');
  const modelPresets = parseModelPresetsFromText(
    tree.modelPresets?.content ?? null,
    'DATA_ROOT/config/model-presets.jsonc',
    (key) => reportUnknownKey(key, modelPresetsPath)
  );
  if (modelPresets) {
    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      for (const [index, entry] of modelPresets.tiers[tier].entries()) {
        if (
          officialProviderBaseUrl(entry.provider) === null &&
          !SubscriptionProviderIdSchema.safeParse(entry.provider).success
        ) {
          authoredDiagnostics.push({
            code: 'model_presets.unknown_provider',
            message: `Unknown official provider ${JSON.stringify(entry.provider)} at $.tiers.${tier}[${index}].provider in DATA_ROOT/config/model-presets.jsonc; preset tiers only match connected official providers.`,
            severity: 'warning',
            source: 'DATA_ROOT/config/model-presets.jsonc',
          });
        }
      }
    }
  }
  const providerProfiles = parseProviderProfilesFromEntries(
    tree.providers,
    modelCatalog,
    reportUnknownKey
  );
  const providerLoadResult = {
    modelCatalog,
    providerRegistry: new ProviderRegistry(providerProfiles.profiles),
    providerDiagnostics: createProviderDiagnostics(providerProfiles),
  };
  const agentLoadResult = parseAgentManifestsFromEntries(tree.agents);
  const gatewayDiagnostics: RuntimeConfigDiagnostic[] = [];
  if (initializedDeployment && tree.gateway === null) {
    gatewayDiagnostics.push({
      code: 'config.gateway_missing',
      message:
        'Configuration file DATA_ROOT/config/gateway.jsonc is absent. Gateway logical models are empty until DATA_ROOT/config/gateway.jsonc is created or restored.',
      severity: 'warning',
      source: 'DATA_ROOT/config/gateway.jsonc',
    });
  }
  const gatewayConfig = parseServerScopedConfigText(
    tree.gateway,
    GatewayConfigSchema,
    {
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: [GATEWAY_ROUTING_FEATURE],
      logicalModels: [],
    },
    { diagnostics: gatewayDiagnostics, dataRoot, kind: 'gateway' }
  );
  const internalRoleProfiles = parseServerScopedConfigText(
    tree.internalRoleProfiles,
    InternalRoleProfilesConfigSchema,
    { schemaVersion: 1, profiles: [] },
    { diagnostics: authoredDiagnostics, dataRoot, kind: 'internal-role' }
  );
  const userConfigs = parseUserConfigsFromTree(dataRoot, tree.users, authoredDiagnostics);
  const quarantinedWorkspaceIds = options.quarantineMalformedWorkspaceConfig
    ? new Set<string>()
    : undefined;
  const workspaceConfigs = parseWorkspaceConfigsFromTree(
    dataRoot,
    tree.workspaces,
    authoredDiagnostics,
    quarantinedWorkspaceIds
  );
  const workspaceDataSourceCatalogs = parseWorkspaceDataSourceCatalogsFromTree(
    dataRoot,
    tree.workspaces,
    authoredDiagnostics,
    quarantinedWorkspaceIds
  );
  const workspaceMcpServerCatalogs = parseWorkspaceMcpServerCatalogsFromTree(
    tree.workspaces,
    quarantinedWorkspaceIds
  );
  const diagnostics: RuntimeConfigDiagnostic[] = [
    ...configLoadResult.diagnostics.map(configDiagnostic),
    ...authoredDiagnostics,
    ...providerLoadResult.providerDiagnostics.summaries.map((diagnostic) => ({
      code: diagnostic.code,
      message: diagnostic.message,
      severity: 'error' as const,
      source: diagnostic.source,
    })),
    ...agentLoadResult.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      message: diagnostic.message,
      severity: diagnostic.severity,
      source: redactSourcePath(diagnostic.path),
    })),
    ...gatewayDiagnostics,
    ...gatewayCompositionDiagnostics(
      gatewayConfig,
      providerLoadResult.providerRegistry,
      modelPresets
    ),
  ];
  const snapshot = createRuntimeConfigSnapshot({
    dataRoot,
    openKitConfig: configLoadResult.config,
    providerRegistry: providerLoadResult.providerRegistry,
    modelCatalog: providerLoadResult.modelCatalog,
    modelPresets,
    providerDiagnostics: providerLoadResult.providerDiagnostics,
    agentManifests: agentLoadResult.manifests,
    gatewayConfig,
    internalRoleProfiles,
    userConfigs,
    workspaceConfigs,
    workspaceDataSourceCatalogs,
    workspaceMcpServerCatalogs,
    version: options.version ?? 1,
    diagnostics,
    sources: [
      {
        kind: 'server-config',
        path: configLoadResult.path ?? 'DATA_ROOT/config/server.jsonc',
      },
      { kind: 'model-catalog', path: 'DATA_ROOT/config/model-catalog.jsonc' },
      { kind: 'model-presets', path: 'DATA_ROOT/config/model-presets.jsonc' },
      { kind: 'provider-profiles', path: 'DATA_ROOT/config/providers/*.provider.jsonc' },
      { kind: 'agent-configs', path: 'DATA_ROOT/config/agents/*.agent.jsonc' },
      { kind: 'gateway-config', path: 'DATA_ROOT/config/gateway.jsonc' },
      { kind: 'internal-role-profiles', path: 'DATA_ROOT/config/internal-role-profiles.jsonc' },
      { kind: 'user-configs', path: 'DATA_ROOT/users/*/config/user.jsonc' },
      {
        kind: 'workspace-mcp-server-catalogs',
        path: 'DATA_ROOT/workspaces/*/catalog/catalog.json',
      },
    ],
    ...(options.loadedAt ? { loadedAt: options.loadedAt } : {}),
  });

  return Object.freeze(snapshot);
}

/**
 * Builds the pre-database initial runtime snapshot for an S2 Data Root strictly from
 * `ResolvedBootConfig`, without requiring or reading legacy `config/server.jsonc`.
 * Standing configuration revisions are hydrated from SQLite `config_heads` during module recovery.
 */
export function createBootRuntimeConfigSnapshot(
  dataRoot: string,
  boot: ResolvedBootConfig,
  options: LoadRuntimeConfigOptions = {}
): RuntimeConfigSnapshot {
  const openKitConfig: OpenKitConfig = {
    schemaVersion: 1,
    mode: boot.launchView.mode,
    server: {
      bind: {
        host: boot.launchView.bindHost,
        port: boot.launchView.bindPort,
      },
    },
    ...(boot.launchView.vaultKeyFilePath
      ? { vault: { encryptedFile: { keyFilePath: boot.launchView.vaultKeyFilePath } } }
      : {}),
    ...(boot.document?.nanohost ? { nanohost: boot.document.nanohost } : {}),
  };
  const providerRegistry = new ProviderRegistry([]);
  const gatewayConfig: GatewayConfig = {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [GATEWAY_ROUTING_FEATURE],
    logicalModels: [],
  };
  return Object.freeze(
    createRuntimeConfigSnapshot({
      dataRoot,
      openKitConfig,
      providerRegistry,
      modelCatalog: { schemaVersion: 1, providers: {} },
      modelPresets: null,
      providerDiagnostics: createProviderDiagnostics({ profiles: [], diagnostics: [] }),
      agentManifests: [],
      gatewayConfig,
      internalRoleProfiles: { schemaVersion: 1, profiles: [] },
      userConfigs: [],
      workspaceConfigs: [],
      workspaceDataSourceCatalogs: [],
      workspaceMcpServerCatalogs: [],
      version: options.version ?? 1,
      diagnostics: [],
      sources: [
        {
          kind: 'server-config',
          path: boot.launchView.bootFilePresent
            ? 'DATA_ROOT/config/boot.jsonc'
            : 'sqlite://core/config_heads',
        },
      ],
      bootLaunchView: boot.launchView,
      ...(options.loadedAt ? { loadedAt: options.loadedAt } : {}),
    })
  );
}

/** Startup boot + initial runtime-config resolution produced by `loadStartupBootAndConfig`. */
export interface StartupConfigResolution {
  readonly authority: DataRootConfigAuthority;
  readonly mode: CoreMode;
  readonly boot: ResolvedBootConfig | null;
  readonly initialSnapshot: RuntimeConfigSnapshot;
  readonly s2ConfigActive: boolean;
}

/**
 * Real NanoCore startup entry point for pre-database boot configuration (S2 §§4.6, 5.4).
 *
 * Refuses any Data Root that still carries `config/server.jsonc`, then loads Boot and the
 * S2 SQLite standing-configuration snapshot. This release never boots a legacy file root.
 */
export function loadStartupBootAndConfig(options: {
  readonly dataRoot: string;
  readonly env?: BootProcessEnv | undefined;
  readonly runtimeConfigOptions?: LoadRuntimeConfigOptions | undefined;
  readonly hasActiveS2Config?: boolean | undefined;
}): StartupConfigResolution {
  const { dataRoot, env = process.env as BootProcessEnv } = options;
  assertEarlierReleaseRootRefused(dataRoot);
  const boot = loadBootConfig({ dataRoot, env });
  const initialSnapshot = createBootRuntimeConfigSnapshot(
    dataRoot,
    boot,
    options.runtimeConfigOptions
  );
  return {
    authority: 's2-sqlite',
    mode: boot.launchView.mode,
    boot,
    initialSnapshot,
    s2ConfigActive: true,
  };
}

/**
 * Loads one runtime config snapshot from a data root.
 *
 * @param dataRoot Data root that owns DATA_ROOT/config.
 * @param options Optional version and timestamp controls.
 * @returns Runtime config snapshot.
 */
export function loadRuntimeConfig(
  dataRoot: string,
  options: LoadRuntimeConfigOptions = {}
): RuntimeConfigSnapshot {
  return loadRuntimeConfigFromTree(
    dataRoot,
    readConfigTreeSync({ dataRoot, scope: 'all' }),
    options
  );
}

const gatewayCompositionCodes = {
  speechAsChat: 'gateway.speech_model_as_chat',
  unknownContext: 'provider.unknown_model_context',
  invalidLogicalModel: 'gateway.invalid_logical_model',
  missingModelPresets: 'gateway.model_preset_missing',
  delegatedRefreshBlocked: 'credential_delegation_blocked',
  modelDefaultedOutputLimit: 'gateway.model_defaulted_output_limit',
  modelDefaultedTextOnlyInput: 'gateway.model_defaulted_text_only_input',
  modelIncompatibleWorkerInputs: 'gateway.model_incompatible_worker_inputs',
};
const effectiveGatewayDiagnosticCodes = new Set([
  gatewayCompositionCodes.speechAsChat,
  gatewayCompositionCodes.invalidLogicalModel,
  gatewayCompositionCodes.missingModelPresets,
  gatewayCompositionCodes.delegatedRefreshBlocked,
  gatewayCompositionCodes.modelDefaultedOutputLimit,
  gatewayCompositionCodes.modelDefaultedTextOnlyInput,
  gatewayCompositionCodes.modelIncompatibleWorkerInputs,
]);

/** Checks the exact Gateway and Provider combination without contacting an upstream. */
function gatewayCompositionDiagnostics(
  gatewayConfig: GatewayConfig,
  providerRegistry: ProviderRegistry,
  modelPresets: ModelPresetsConfig | null
): RuntimeConfigDiagnostic[] {
  const gatewayDiagnostics: RuntimeConfigDiagnostic[] = [];
  if (modelPresets === null) {
    const presetTiers = gatewayConfig.logicalModels
      .filter((model) => model.routes === 'preset')
      .map((model) => model.id);
    if (presetTiers.length > 0) {
      gatewayDiagnostics.push({
        code: gatewayCompositionCodes.missingModelPresets,
        message: `Model preset file DATA_ROOT/config/model-presets.jsonc is missing, required by preset routes in DATA_ROOT/config/gateway.jsonc (${presetTiers.join(', ')}). Create DATA_ROOT/config/model-presets.jsonc or author explicit routes in DATA_ROOT/config/gateway.jsonc.`,
        severity: 'error',
        source: 'DATA_ROOT/config/model-presets.jsonc',
      });
    }
  }
  const inspectedModels = new Set<string>();
  for (const model of gatewayConfig.logicalModels) {
    if (!Array.isArray(model.routes)) continue;
    for (const route of model.routes) {
      if (!isGatewayConcreteRouteMember(route)) continue;
      const profile = providerRegistry.get(route.providerProfileId);
      if (profile?.extensions?.openkit?.localBackend?.backendId === 'sherpa-onnx-asr') {
        gatewayDiagnostics.push({
          code: gatewayCompositionCodes.speechAsChat,
          message: `Logical model ${model.id} names speech model ${route.providerModel}.`,
          severity: 'error',
          source: 'DATA_ROOT/config/gateway.jsonc',
        });
        continue;
      }
      if (!profile || !profile.models.includes(route.providerModel)) continue;
      const key = `${route.providerProfileId}\0${route.providerModel}`;
      if (inspectedModels.has(key)) continue;
      inspectedModels.add(key);
      const effective = resolveEffectiveModelMetadata(profile, route.providerModel);
      if (hasKnownContext(effective) && effective.limit?.output === undefined) {
        const outputLimit = defaultUnstatedOutputLimit(
          effective.limit!.context!,
          model.contextManagement[0]?.compactThreshold ?? 0
        );
        gatewayDiagnostics.push({
          code: gatewayCompositionCodes.modelDefaultedOutputLimit,
          message: `Model ${route.providerProfileId}/${route.providerModel} does not state limit.output; OpenKit caps replies at ${outputLimit} tokens. Set limit.output in DATA_ROOT/config/model-catalog.jsonc or the provider's modelMetadata to use the model's real limit.`,
          severity: 'info',
          source: 'DATA_ROOT/config/gateway.jsonc',
        });
      }
      const declaredInput = effective.modalities?.input;
      if (declaredInput === undefined) {
        gatewayDiagnostics.push({
          code: gatewayCompositionCodes.modelDefaultedTextOnlyInput,
          message: `Model ${route.providerProfileId}/${route.providerModel} does not state modalities.input; OpenKit treats it as text-only (["text"]). Set modalities.input in DATA_ROOT/config/model-catalog.jsonc or the provider's modelMetadata if the model accepts other input kinds.`,
          severity: 'info',
          source: 'DATA_ROOT/config/gateway.jsonc',
        });
      } else if (!declaredInput.includes('text')) {
        const kinds = declaredInput.length > 0 ? declaredInput.join(', ') : 'none';
        gatewayDiagnostics.push({
          code: gatewayCompositionCodes.modelIncompatibleWorkerInputs,
          message: `Model ${route.providerProfileId}/${route.providerModel} declares modalities.input (${kinds}) without "text"; the Assistant can use it, but a Worker cannot start with it.`,
          severity: 'warning',
          source: 'DATA_ROOT/config/gateway.jsonc',
        });
      }
    }
  }
  // #604: a rotating-family refresh shape stays parseable; its delivery refuses before effects.
  for (const shape of gatewayConfig.providerAccessShapes ?? []) {
    if (shape.refresh && BLOCKED_DELEGATED_REFRESH_STRATEGIES.includes(shape.refresh.strategy))
      gatewayDiagnostics.push({
        code: gatewayCompositionCodes.delegatedRefreshBlocked,
        message: `Provider access shape ${shape.id} cannot delegate refresh: rotating-family recovery is unproved.`,
        severity: 'warning',
        source: 'DATA_ROOT/config/gateway.jsonc',
      });
  }
  for (const missing of findConfiguredModelsMissingKnownContext(providerRegistry, gatewayConfig)) {
    gatewayDiagnostics.push({
      code: gatewayCompositionCodes.unknownContext,
      message: missing.message,
      severity: 'warning',
      source: 'DATA_ROOT/config/providers/*.provider.jsonc',
    });
  }
  try {
    // Structural/contract admission runs on load and reload; missing supply stays silent here.
    resolveLogicalModelCatalog(gatewayConfig, providerRegistry, undefined, undefined, modelPresets);
  } catch (error) {
    gatewayDiagnostics.push({
      code: gatewayCompositionCodes.invalidLogicalModel,
      message:
        error instanceof Error ? error.message : 'Gateway logical model configuration is invalid.',
      severity: 'error',
      source: 'DATA_ROOT/config/gateway.jsonc',
    });
  }
  return gatewayDiagnostics;
}

/** Tells the reload loop that another snapshot was installed while its files were read. */
const READ_AGAIN = Symbol('runtime-config-read-again');

/**
 * Creates a runtime config manager backed by one data root.
 *
 * @param options Manager construction input.
 * @returns Runtime config manager.
 */
export function createRuntimeConfigManager(
  options: RuntimeConfigManagerOptions
): RuntimeConfigManager {
  let current =
    options.initialSnapshot ??
    loadRuntimeConfig(requireDataRoot(options.dataRoot), {
      quarantineMalformedWorkspaceConfig: true,
      subscriptionAccounts: options.subscriptionAccounts,
      providerCredentialConfigured: options.providerCredentialConfigured,
    });
  let lastReload: RuntimeConfigReloadSummary | null = null;
  let lastFailedReload: RuntimeConfigReloadSummary | null = null;
  let pendingRestart: RuntimeConfigChange[] = [];
  const s2ConfigActive = Boolean(options.s2ConfigActive);
  const authoredS2Providers = new Map<string, ProviderProfile>();
  const capturedBootLaunchView: BootLaunchView | null =
    options.bootLaunchView ?? current.bootLaunchView ?? null;
  const authUrlOverridden = Boolean(process.env.BETTER_AUTH_URL);
  const bindOverrides = [
    process.env.OPENKIT_BIND_HOST ? 'OPENKIT_BIND_HOST' : undefined,
    process.env.PORT !== undefined ? 'PORT' : undefined,
  ].filter(Boolean);
  let fenceNanoHostTransport: (() => Promise<void>) | undefined;
  let nanoHostTransportFenced = false;

  /** Check the actual service inputs, not the temporary tree used for draft validation. */
  function validateServiceChanges(previous: OpenKitConfig, next: OpenKitConfig) {
    if (
      options.verifyVaultKeyFile &&
      previous.vault?.encryptedFile?.keyFilePath &&
      !next.vault?.encryptedFile?.keyFilePath
    )
      throw new Error('vault.encryptedFile.keyFilePath: a replacement source is required.');
    if (next.appUpdate && !equalSemantic(previous.appUpdate, next.appUpdate)) {
      try {
        assertAppUpdateSecretPath(next.appUpdate.identityFile, options.dataRoot);
        assertAppUpdateSecretPath(next.appUpdate.knownHostsFile, options.dataRoot);
      } catch (cause) {
        throw new Error('appUpdate: SSH identity or known hosts file is unavailable.', { cause });
      }
    }
  }

  /** The unlock source of a candidate when it is another one than the installed one. */
  function replacedVaultSource({ openKitConfig }: RuntimeConfigSnapshot): string | undefined {
    const path = openKitConfig.vault?.encryptedFile?.keyFilePath;
    return path === current.openKitConfig.vault?.encryptedFile?.keyFilePath ? undefined : path;
  }

  /** Plans a reload candidate from a candidate snapshot using the installed restart-held fields. */
  function planCandidateSnapshot(
    candidate: RuntimeConfigSnapshot,
    mode: RuntimeConfigReloadRequest['mode']
  ) {
    const previous = current;
    const plan = diffRuntimeConfig(previous, candidate, options);
    const bind = plan.requiresRestart.find((entry) => entry.path === 'server.bind');
    const origin = plan.applied.find((entry) => entry.path === 'server.publicBaseUrl');
    if (origin && authUrlOverridden)
      origin.summary =
        'App origin changed for later requests. BETTER_AUTH_URL still determines the authentication URL.';
    if (bind && bindOverrides.length > 0)
      bind.summary = `The authored server.bind changed. Launch overrides (${bindOverrides.join(', ')}) still take precedence after restart.`;
    if (plan.rejected.length > 0) {
      return { snapshot: candidate, plan: { ...plan, applied: [], deferred: [] } };
    }

    if (previous.modelPresets !== null && candidate.modelPresets === null) {
      return {
        snapshot: candidate,
        plan: {
          ...plan,
          applied: [],
          deferred: [],
          rejected: [
            ...plan.rejected,
            change(
              'modelPresets',
              'rejected',
              'rejected',
              'Missing model presets DATA_ROOT/config/model-presets.jsonc: cannot remove a loaded model presets file during reload. Restore or recreate DATA_ROOT/config/model-presets.jsonc and reload again.'
            ),
          ],
        },
      };
    }

    assertCatalogContextRemovalIsValid(previous, candidate);
    if (mode === 'strict' || plan.requiresRestart.length === 0) {
      validateServiceChanges(previous.openKitConfig, candidate.openKitConfig);
      return { snapshot: candidate, plan };
    }

    const snapshot = applySafeRuntimeConfigReload(previous, candidate, plan);
    validateServiceChanges(previous.openKitConfig, snapshot.openKitConfig);
    const diagnostics = runtimeConfigPlanDiagnostics(snapshot);
    return {
      snapshot,
      plan: {
        ...plan,
        ...diagnostics,
        applied: diagnostics.rejected.length > 0 ? [] : plan.applied,
        deferred: diagnostics.rejected.length > 0 ? [] : plan.deferred,
      },
    };
  }

  /** Uses the installed generation for restart-held fields before checking safe-mode compatibility. */
  function prepareReloadCandidate(dataRoot: string, mode: RuntimeConfigReloadRequest['mode']) {
    const candidate = loadRuntimeConfig(dataRoot, {
      version: current.version + 1,
      subscriptionAccounts: options.subscriptionAccounts,
      providerCredentialConfigured: options.providerCredentialConfigured,
    });
    return planCandidateSnapshot(candidate, mode);
  }

  /** Plans one candidate directly from an off-Main-read raw configuration file tree. */
  function prepareReloadCandidateFromTree(
    tree: ConfigFileTreeSnapshot,
    mode: RuntimeConfigReloadRequest['mode']
  ) {
    const dataRoot = requireDataRoot(options.dataRoot);
    const rawCandidate = loadRuntimeConfigFromTree(dataRoot, tree, {
      version: current.version + 1,
      subscriptionAccounts: options.subscriptionAccounts,
      providerCredentialConfigured: options.providerCredentialConfigured,
    });
    const sqliteMcpCatalogs = current.workspaceMcpServerCatalogs.filter((entry) =>
      entry.path.startsWith('sqlite://')
    );
    const candidate =
      sqliteMcpCatalogs.length === 0
        ? rawCandidate
        : createRuntimeConfigSnapshot({
            ...rawCandidate,
            dataRoot,
            workspaceMcpServerCatalogs: [
              ...rawCandidate.workspaceMcpServerCatalogs.filter(
                (entry) => !sqliteMcpCatalogs.some((s) => s.workspaceId === entry.workspaceId)
              ),
              ...sqliteMcpCatalogs,
            ],
            committedConfigRefs: current.committedConfigRefs,
          });
    return planCandidateSnapshot(candidate, mode);
  }

  /** Keep the privileged installation callback out of public plans and validation responses. */
  async function stageListenerTls() {
    const candidate = await options.checkListenerTlsChange?.();
    if (!candidate) return;
    const install = typeof candidate === 'function' ? candidate : undefined;
    const entry = install
      ? change(
          LISTENER_TLS_PLAN_PATH,
          'hot-swappable',
          'applied',
          'TLS certificate changed for new connections.'
        )
      : change(
          LISTENER_TLS_PLAN_PATH,
          'restart-required',
          'requires-restart',
          'The configured TLS certificate generation requires a NanoCore restart.'
        );
    return { entry, install };
  }

  async function checkListenerTlsCandidate(): Promise<RuntimeConfigChange | undefined> {
    return (await stageListenerTls())?.entry;
  }

  const resumeListeners = new Set<() => void>();
  const workspacePublicationSeqs = new Map<string, number>();
  const bumpWorkspacePublication = (workspaceId: string): void => {
    workspacePublicationSeqs.set(workspaceId, (workspacePublicationSeqs.get(workspaceId) ?? 0) + 1);
  };
  const isPaused = ({ openKitConfig }: RuntimeConfigSnapshot) =>
    openKitConfig.security?.pauseAgentWork === true;

  /** Replaces the installed snapshot in one synchronous step; every later decision reads the new one. */
  function installSnapshot(
    next: RuntimeConfigSnapshot,
    validate: () => void = () => {},
    installed: (previous: RuntimeConfigSnapshot, active: RuntimeConfigSnapshot) => void = () => {},
    installTls?: () => void
  ): void {
    validate();
    if (next === current) return;
    const previous = current;
    installTls?.();
    current = next;
    carryWorkerImageNotices(previous.agentManifests, next.agentManifests);
    installed(previous, next);
    if (isPaused(previous) && !isPaused(next)) for (const resumed of resumeListeners) resumed();
  }

  type AuthoredWorkspace = RuntimeConfigSnapshot['workspaceConfigs'][number]['config']['workspace'];

  /** Installs one edited field on an already-hydrated Workspace snapshot. */
  function publishWorkspaceField(
    workspaceId: string,
    isPublished: (workspace: AuthoredWorkspace) => boolean,
    edit: Partial<Record<keyof AuthoredWorkspace, unknown>>
  ): void {
    WorkspaceIdSchema.parse(workspaceId);
    const previous = findWorkspaceConfig(current, workspaceId);
    if (previous && isPublished(previous.config.workspace)) return;
    if (!previous) throw new Error('Committed Workspace configuration is unavailable.');
    const config = WorkspaceConfigSchema.parse({
      ...previous.config,
      workspace: { ...previous.config.workspace, ...edit },
    });
    installSnapshot(
      createRuntimeConfigSnapshot({
        ...current,
        dataRoot: requireDataRoot(options.dataRoot),
        version: current.version + 1,
        loadedAt: new Date().toISOString(),
        workspaceConfigs: replaceWorkspaceConfigEntries(
          current.workspaceConfigs,
          [{ ...previous, config }],
          workspaceId
        ),
        diagnostics: current.diagnostics,
      }),
      undefined,
      () => bumpWorkspacePublication(workspaceId)
    );
  }

  /** Workspaces that refuse Channels although their loaded settings do not say so yet. */
  const channelsBlocked = new Set<string>();

  return {
    current: () => current,
    refusesChannels: (workspaceId) => {
      const loaded = findWorkspaceConfig(current, workspaceId);
      return (
        !loaded || loaded.config.workspace.channels === 'off' || channelsBlocked.has(workspaceId)
      );
    },
    blockChannels: (workspaceId) => {
      channelsBlocked.add(workspaceId);
    },
    unblockChannels: (workspaceId) => {
      channelsBlocked.delete(workspaceId);
    },
    isBlockingChannels: (workspaceId) => channelsBlocked.has(workspaceId),
    publishWorkspaceChannels: async (workspaceId, choice) => {
      const channels = choice === 'off' ? choice : undefined;
      publishWorkspaceField(workspaceId, (workspace) => workspace.channels === channels, {
        channels,
      });
    },
    publishCommittedConfigRevision: (key, document, removed, meta) => {
      const dataRoot = options.dataRoot;
      const now = new Date().toISOString();
      const nextRefs = new Map(current.committedConfigRefs);
      if (removed) {
        nextRefs.delete(configEntityRefKey(key));
      } else if (meta) {
        nextRefs.set(configEntityRefKey(key), {
          key,
          revisionId: meta.revisionId,
          documentDigest: meta.documentDigest,
        });
      }
      if (key.kind === 'supply.catalog') {
        if (key.scopeKind === 'workspace') {
          if (removed || !document) {
            installSnapshot(
              createRuntimeConfigSnapshot({
                ...current,
                dataRoot,
                version: current.version + 1,
                loadedAt: now,
                workspaceMcpServerCatalogs: replaceWorkspaceConfigEntries(
                  current.workspaceMcpServerCatalogs,
                  [],
                  key.ownerId
                ),
                committedConfigRefs: nextRefs,
              }),
              undefined,
              () => bumpWorkspacePublication(key.ownerId)
            );
            return;
          }
          if (!meta) {
            throw new OperationError(
              'recovery_required',
              'Committed supply.catalog projection requires verified revisionId and documentDigest.',
              409
            );
          }
          const projected = projectCommittedSupplyMcpSnapshot({
            key,
            revisionId: meta.revisionId,
            documentDigest: meta.documentDigest,
            document,
          });
          nextRefs.set(configEntityRefKey(key), {
            key,
            revisionId: projected.revisionId,
            documentDigest: projected.documentDigest,
          });
          installSnapshot(
            createRuntimeConfigSnapshot({
              ...current,
              dataRoot,
              version: current.version + 1,
              loadedAt: now,
              workspaceMcpServerCatalogs: replaceWorkspaceConfigEntries(
                current.workspaceMcpServerCatalogs,
                [
                  {
                    workspaceId: key.ownerId,
                    path: `sqlite://workspaces/${key.ownerId}/supply.catalog/default`,
                    catalog: projected.catalog,
                    entryIdentities: projected.entryIdentities,
                  },
                ],
                key.ownerId
              ),
              committedConfigRefs: nextRefs,
            }),
            undefined,
            () => bumpWorkspacePublication(key.ownerId)
          );
          return;
        }
        if (!removed && document) {
          if (!meta) {
            throw new OperationError(
              'recovery_required',
              'Committed supply.catalog projection requires verified revisionId and documentDigest.',
              409
            );
          }
          const projected = projectCommittedSupplyMcpSnapshot({
            key,
            revisionId: meta.revisionId,
            documentDigest: meta.documentDigest,
            document,
          });
          nextRefs.set(configEntityRefKey(key), {
            key,
            revisionId: projected.revisionId,
            documentDigest: projected.documentDigest,
          });
        }
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }
      if (key.kind === 'server.runtime') {
        const sr = !removed && document ? (document as ServerRuntimeConfigV1) : null;
        const {
          auth: _prevAuth,
          server: prevServer,
          security: _prevSecurity,
          defaults: _prevDefaults,
          appUpdate: _prevAppUpdate,
          knowledgeMounts: _prevKnowledgeMounts,
          knowledgeMaintenance: _prevKnowledgeMaintenance,
          nanohost: prevNanohost,
          policy: prevPolicy,
          ...bootPreserved
        } = current.openKitConfig;

        const bootBind = prevServer?.bind;
        const nextServer: OpenKitConfig['server'] =
          bootBind !== undefined ||
          sr?.server?.fileReserveBytes !== undefined ||
          sr?.server?.cors !== undefined ||
          sr?.server?.publicBaseUrl !== undefined
            ? {
                ...(bootBind !== undefined ? { bind: bootBind } : {}),
                ...(sr?.server?.fileReserveBytes !== undefined
                  ? { fileReserveBytes: sr.server.fileReserveBytes }
                  : {}),
                ...(sr?.server?.cors !== undefined ? { cors: sr.server.cors } : {}),
                ...(sr?.server?.publicBaseUrl !== undefined
                  ? { publicBaseUrl: sr.server.publicBaseUrl }
                  : {}),
              }
            : undefined;

        const nextNanohost: OpenKitConfig['nanohost'] = prevNanohost
          ? (() => {
              const {
                maxSandboxes: _prevMaxSandboxes,
                maxActiveTurnsPerSandbox: _prevMaxActiveTurnsPerSandbox,
                ...bootNanohost
              } = prevNanohost;
              return {
                ...bootNanohost,
                ...(sr?.nanohost?.maxSandboxes !== undefined
                  ? { maxSandboxes: sr.nanohost.maxSandboxes }
                  : {}),
                ...(sr?.nanohost?.maxActiveTurnsPerSandbox !== undefined
                  ? { maxActiveTurnsPerSandbox: sr.nanohost.maxActiveTurnsPerSandbox }
                  : {}),
              };
            })()
          : undefined;

        const nextPolicy: OpenKitConfig['policy'] =
          prevPolicy?.mediation !== undefined || sr?.workDataCapture !== undefined
            ? {
                ...(prevPolicy?.mediation !== undefined ? { mediation: prevPolicy.mediation } : {}),
                ...(sr?.workDataCapture !== undefined
                  ? { workDataCapture: sr.workDataCapture }
                  : {}),
              }
            : undefined;

        const nextOpenKitConfig: OpenKitConfig = {
          ...bootPreserved,
          ...(sr?.auth !== undefined ? { auth: sr.auth } : {}),
          ...(nextServer !== undefined ? { server: nextServer } : {}),
          ...(sr?.security !== undefined ? { security: sr.security } : {}),
          ...(sr?.defaults !== undefined ? { defaults: sr.defaults } : {}),
          ...(nextPolicy !== undefined ? { policy: nextPolicy } : {}),
          ...(sr?.appUpdate !== undefined ? { appUpdate: sr.appUpdate } : {}),
          ...(sr?.knowledgeMounts !== undefined ? { knowledgeMounts: sr.knowledgeMounts } : {}),
          ...(sr?.knowledgeMaintenance !== undefined
            ? { knowledgeMaintenance: sr.knowledgeMaintenance }
            : {}),
          ...(nextNanohost !== undefined ? { nanohost: nextNanohost } : {}),
        };
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            openKitConfig: nextOpenKitConfig,
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      if (key.kind === 'gateway' && !removed && document) {
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            gatewayConfig: document as GatewayConfig,
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      if (key.kind === 'model-presets' && !removed && document) {
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            modelPresets: document as ModelPresetsConfig,
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      if (key.kind === 'model-catalog') {
        const nextModelCatalog: ModelCatalog =
          !removed && document ? (document as ModelCatalog) : { schemaVersion: 1, providers: {} };
        const nextProfiles = current.providerRegistry
          .list()
          .map((profile) =>
            extendProviderModelMetadata(
              authoredS2Providers.get(profile.id) ?? profile,
              nextModelCatalog
            )
          );
        const nextRegistry = new ProviderRegistry(nextProfiles);
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            modelCatalog: nextModelCatalog,
            providerRegistry: nextRegistry,
            providerDiagnostics: {
              redactedSnapshot: nextRegistry.summarize(),
              summaries: current.providerDiagnostics.summaries,
            },
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      if (key.kind === 'internal-roles' && !removed && document) {
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            internalRoleProfiles: document as InternalRoleProfilesConfig,
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      if (key.kind === 'agent') {
        const nextAgents = current.agentManifests.filter((entry) => entry.id !== key.instanceId);
        if (!removed && document) {
          const agentDoc = document as Record<string, unknown>;
          nextAgents.push({
            ...agentDoc,
            schemaVersion: 1,
          } as unknown as AgentManifest);
        }
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            agentManifests: nextAgents,
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      if (key.kind === 'provider') {
        const existingProfiles = current.providerRegistry
          .list()
          .filter((p) => p.id !== key.instanceId);
        if (!removed && document) {
          const rawProfile = projectProviderConfigV2ToProfile(document as ProviderConfigV2);
          authoredS2Providers.set(key.instanceId, rawProfile);
          existingProfiles.push(extendProviderModelMetadata(rawProfile, current.modelCatalog));
        } else {
          authoredS2Providers.delete(key.instanceId);
        }
        const nextRegistry = new ProviderRegistry(existingProfiles);
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            providerRegistry: nextRegistry,
            providerDiagnostics: createProviderDiagnostics({
              profiles: existingProfiles,
              diagnostics: [],
            }),
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      if (key.kind === 'workspace.settings' && !removed && document) {
        const ws = document as WorkspaceSettingsConfigV2;
        const previous = findWorkspaceConfig(current, key.ownerId);
        const resolvedName = meta?.workspaceName?.trim() || previous?.config.workspace.name?.trim();
        if (!resolvedName) {
          throw new OperationError(
            'recovery_required',
            `Workspace ${key.ownerId} settings projection requires an authoritative Workspace name.`,
            409
          );
        }
        const prevPolicy = previous?.config.workspace.policy;
        const nextWsPolicy =
          prevPolicy?.mediation !== undefined || ws.workDataCapture !== undefined
            ? {
                ...(prevPolicy?.mediation !== undefined ? { mediation: prevPolicy.mediation } : {}),
                ...(ws.workDataCapture !== undefined
                  ? { workDataCapture: ws.workDataCapture }
                  : {}),
              }
            : undefined;
        const defaultKnowledgeBaseId =
          previous?.config.workspace.defaultKnowledgeBaseId ??
          ws.knowledgeMounts?.find((mount) => mount.default)?.knowledgeBaseId;
        const mergedConfig = WorkspaceConfigSchema.parse({
          schemaVersion: 1,
          workspace: {
            name: resolvedName,
            ...(defaultKnowledgeBaseId !== undefined ? { defaultKnowledgeBaseId } : {}),
            ...(ws.channels === 'off' ? { channels: 'off' } : {}),
            ...(ws.defaultAgentId !== undefined ? { defaultAgentId: ws.defaultAgentId } : {}),
            ...(ws.knowledgeMounts !== undefined ? { knowledgeMounts: ws.knowledgeMounts } : {}),
            ...(ws.knowledgeMaintenance !== undefined
              ? { knowledgeMaintenance: ws.knowledgeMaintenance }
              : {}),
            ...(nextWsPolicy !== undefined ? { policy: nextWsPolicy } : {}),
            agents: ws.agents,
            internalRoles: ws.internalRoles,
            assistant: ws.assistant,
            roots: ws.roots,
          },
        });
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            workspaceConfigs: replaceWorkspaceConfigEntries(
              current.workspaceConfigs,
              [
                {
                  workspaceId: key.ownerId,
                  path:
                    previous?.path ??
                    `sqlite://workspaces/${key.ownerId}/workspace.settings/default`,
                  config: mergedConfig,
                },
              ],
              key.ownerId
            ),
            committedConfigRefs: nextRefs,
          }),
          undefined,
          () => bumpWorkspacePublication(key.ownerId)
        );
        return;
      }

      if (key.kind === 'workspace.data-sources') {
        const nextCatalogs: LoadedWorkspaceDataSourceCatalog[] =
          !removed && document
            ? [
                {
                  workspaceId: key.ownerId,
                  path: `sqlite://workspaces/${key.ownerId}/workspace.data-sources/default`,
                  catalog: projectWorkspaceDataSourcesV2ToCatalog(
                    document as WorkspaceDataSourcesConfigV2
                  ),
                },
              ]
            : [];
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            workspaceDataSourceCatalogs: replaceWorkspaceConfigEntries(
              current.workspaceDataSourceCatalogs,
              nextCatalogs,
              key.ownerId
            ),
            committedConfigRefs: nextRefs,
          }),
          undefined,
          () => bumpWorkspacePublication(key.ownerId)
        );
        return;
      }

      if (key.kind === 'user.preferences') {
        const nextUsers = current.userConfigs.filter((u) => u.userId !== key.ownerId);
        if (!removed && document) {
          nextUsers.push({
            userId: key.ownerId,
            path: `sqlite://users/${key.ownerId}/user.preferences/default`,
            config: document as UserConfig,
          });
        }
        installSnapshot(
          createRuntimeConfigSnapshot({
            ...current,
            dataRoot,
            version: current.version + 1,
            loadedAt: now,
            userConfigs: nextUsers,
            committedConfigRefs: nextRefs,
          })
        );
        return;
      }

      installSnapshot(
        createRuntimeConfigSnapshot({
          ...current,
          dataRoot,
          version: current.version + 1,
          loadedAt: now,
          committedConfigRefs: nextRefs,
        }),
        undefined,
        key.scopeKind === 'workspace' ? () => bumpWorkspacePublication(key.ownerId) : undefined
      );
    },
    invalidateWorkspaceMcpCatalog: (workspaceId) => {
      WorkspaceIdSchema.parse(workspaceId);
      const dataRoot = options.dataRoot;
      const nextRefs = new Map(current.committedConfigRefs);
      nextRefs.delete(
        configEntityRefKey({
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'supply.catalog',
          instanceId: 'default',
        })
      );
      installSnapshot(
        createRuntimeConfigSnapshot({
          ...current,
          dataRoot,
          version: current.version + 1,
          loadedAt: new Date().toISOString(),
          workspaceMcpServerCatalogs: replaceWorkspaceConfigEntries(
            current.workspaceMcpServerCatalogs,
            [],
            workspaceId
          ),
          committedConfigRefs: nextRefs,
        }),
        undefined,
        () => bumpWorkspacePublication(workspaceId)
      );
    },
    publishWorkspaceSourceCatalog: async (workspaceId, catalog, validate) => {
      WorkspaceIdSchema.parse(workspaceId);
      const dataRoot = requireDataRoot(options.dataRoot);
      installSnapshot(
        createRuntimeConfigSnapshot({
          ...current,
          dataRoot,
          version: current.version + 1,
          loadedAt: new Date().toISOString(),
          workspaceDataSourceCatalogs: replaceWorkspaceConfigEntries(
            current.workspaceDataSourceCatalogs,
            [
              {
                workspaceId,
                catalog,
                path: `sqlite://workspaces/${workspaceId}/workspace.data-sources/default`,
              },
            ],
            workspaceId
          ),
        }),
        validate,
        () => bumpWorkspacePublication(workspaceId)
      );
    },
    getDataRoot: () => options.dataRoot,
    bootLaunchView: () => capturedBootLaunchView,
    hasActiveS2Config: () => s2ConfigActive,
    markS2ConfigActive: () => {
      // Authority is the boot decision. A later call cannot change it.
    },
    workspacePublicationSeq: (workspaceId) => workspacePublicationSeqs.get(workspaceId) ?? 0,
    reloadRecoveredWorkspaceFromSql: (
      workspaceId,
      loaded,
      assertCurrent,
      expectedPublicationSeq
    ) => {
      WorkspaceIdSchema.parse(workspaceId);
      const dataRoot = requireDataRoot(options.dataRoot);
      const now = new Date().toISOString();
      const ws = loaded.workspaceSettings.document;
      const previous = findWorkspaceConfig(current, workspaceId);
      const resolvedName = loaded.workspaceName?.trim() || previous?.config.workspace.name?.trim();
      if (!resolvedName) {
        throw new OperationError(
          'recovery_required',
          `Restored Workspace ${workspaceId} projection requires an authoritative Workspace name.`,
          409
        );
      }
      const prevPolicy = previous?.config.workspace.policy;
      const nextWsPolicy =
        prevPolicy?.mediation !== undefined || ws.workDataCapture !== undefined
          ? {
              ...(prevPolicy?.mediation !== undefined ? { mediation: prevPolicy.mediation } : {}),
              ...(ws.workDataCapture !== undefined ? { workDataCapture: ws.workDataCapture } : {}),
            }
          : undefined;
      const defaultKnowledgeBaseId =
        ws.knowledgeMounts !== undefined
          ? ws.knowledgeMounts.find((mount) => mount.default)?.knowledgeBaseId
          : previous?.config.workspace.defaultKnowledgeBaseId;
      const mergedConfig = WorkspaceConfigSchema.parse({
        schemaVersion: 1,
        workspace: {
          name: resolvedName,
          ...(defaultKnowledgeBaseId !== undefined ? { defaultKnowledgeBaseId } : {}),
          ...(ws.channels === 'off' ? { channels: 'off' } : {}),
          ...(ws.defaultAgentId !== undefined ? { defaultAgentId: ws.defaultAgentId } : {}),
          ...(ws.knowledgeMounts !== undefined ? { knowledgeMounts: ws.knowledgeMounts } : {}),
          ...(ws.knowledgeMaintenance !== undefined
            ? { knowledgeMaintenance: ws.knowledgeMaintenance }
            : {}),
          ...(nextWsPolicy !== undefined ? { policy: nextWsPolicy } : {}),
          agents: ws.agents,
          internalRoles: ws.internalRoles,
          assistant: ws.assistant,
          roots: ws.roots,
        },
      });
      const nextDataSources: LoadedWorkspaceDataSourceCatalog[] = loaded.workspaceDataSources
        ? [
            {
              workspaceId,
              path: `sqlite://workspaces/${workspaceId}/workspace.data-sources/default`,
              catalog: projectWorkspaceDataSourcesV2ToCatalog(loaded.workspaceDataSources.document),
            },
          ]
        : [];
      const nextMcpCatalogs: LoadedWorkspaceMcpServerCatalog[] = loaded.workspaceMcpCatalog
        ? [
            {
              workspaceId,
              path: `sqlite://workspaces/${workspaceId}/supply.catalog/default`,
              catalog: loaded.workspaceMcpCatalog.catalog,
              ...(loaded.workspaceMcpCatalog.entryIdentities
                ? { entryIdentities: loaded.workspaceMcpCatalog.entryIdentities }
                : {}),
            },
          ]
        : [];

      const nextRefs = new Map(current.committedConfigRefs);
      const workspacePrefix = `workspace:${workspaceId}:`;
      for (const refKey of [...nextRefs.keys()]) {
        if (refKey.startsWith(workspacePrefix)) nextRefs.delete(refKey);
      }
      const settingsKey: ConfigEntityKey = {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      };
      nextRefs.set(configEntityRefKey(settingsKey), {
        key: settingsKey,
        revisionId: loaded.workspaceSettings.revisionId,
        documentDigest: loaded.workspaceSettings.documentDigest,
      });
      if (loaded.workspaceDataSources) {
        const dsKey: ConfigEntityKey = {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.data-sources',
          instanceId: 'default',
        };
        nextRefs.set(configEntityRefKey(dsKey), {
          key: dsKey,
          revisionId: loaded.workspaceDataSources.revisionId,
          documentDigest: loaded.workspaceDataSources.documentDigest,
        });
      }
      if (loaded.workspaceMcpCatalog) {
        const supplyKey: ConfigEntityKey = {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'supply.catalog',
          instanceId: 'default',
        };
        nextRefs.set(configEntityRefKey(supplyKey), {
          key: supplyKey,
          revisionId: loaded.workspaceMcpCatalog.revisionId,
          documentDigest: loaded.workspaceMcpCatalog.documentDigest,
        });
      }

      const sources = new Set([
        `sqlite://workspaces/${workspaceId}/workspace.settings/default`,
        `sqlite://workspaces/${workspaceId}/workspace.data-sources/default`,
        `DATA_ROOT/workspaces/${workspaceId}/catalog/catalog.json`,
      ]);
      const next = createRuntimeConfigSnapshot({
        ...current,
        dataRoot,
        version: current.version + 1,
        loadedAt: now,
        workspaceConfigs: replaceWorkspaceConfigEntries(
          current.workspaceConfigs,
          [
            {
              workspaceId,
              path: `sqlite://workspaces/${workspaceId}/workspace.settings/default`,
              config: mergedConfig,
            },
          ],
          workspaceId
        ),
        workspaceDataSourceCatalogs: replaceWorkspaceConfigEntries(
          current.workspaceDataSourceCatalogs,
          nextDataSources,
          workspaceId
        ),
        workspaceMcpServerCatalogs: replaceWorkspaceConfigEntries(
          current.workspaceMcpServerCatalogs,
          nextMcpCatalogs,
          workspaceId
        ),
        diagnostics: current.diagnostics.filter((entry) => !sources.has(entry.source)),
        committedConfigRefs: nextRefs,
      });
      installSnapshot(
        next,
        () => {
          if (
            expectedPublicationSeq !== undefined &&
            (workspacePublicationSeqs.get(workspaceId) ?? 0) !== expectedPublicationSeq
          ) {
            throw new StaleWorkspaceConfigRefreshError(workspaceId);
          }
          assertCurrent?.();
        },
        () => bumpWorkspacePublication(workspaceId)
      );
      return current;
    },
    prepareReloadCandidate,
    prepareReloadCandidateFromTree,
    checkVaultSource: async (candidate) => {
      const path = replacedVaultSource(candidate);
      if (path) await options.verifyVaultKeyFile?.(path);
    },
    checkListenerTlsCandidate,
    reload: async (input) => {
      const startedAt = new Date().toISOString();
      let nextVersion = current.version + 1;
      const respond = (
        status: RuntimeConfigReloadResponse['status'],
        plan: RuntimeConfigReloadPlan,
        capacityChange?: { previous: RuntimeConfigSnapshot; next: RuntimeConfigSnapshot }
      ) => {
        const fence =
          !input.dryRun && !nanoHostTransportFenced && hasNanoHostRestartChange(plan)
            ? fenceNanoHostTransport
            : undefined;
        // Latch before native readiness I/O. A failed acknowledgement must leave admission closed.
        if (fence) nanoHostTransportFenced = true;
        const residentTurnLimit = readResidentTurnLimit();
        const sandboxCapacity = readSandboxCapacity();
        const responsePlan = capacityChange
          ? reportCandidateCapacity(
              plan,
              capacityChange.previous,
              capacityChange.next,
              residentTurnLimit,
              sandboxCapacity
            )
          : plan;
        const response = {
          status,
          runtimeConfig: createRuntimeConfigStatus(residentTurnLimit, sandboxCapacity),
          plan: reportCurrentRestart(responsePlan),
        };
        return fence ? fence().then(() => response) : response;
      };
      const failed = (error: unknown) => {
        const message = redactRuntimeConfigReloadError(error, options.dataRoot);
        const plan = failedReloadPlan(current, nextVersion, message);

        lastFailedReload = reloadSummary(
          startedAt,
          input,
          current.version,
          current.version,
          'failed',
          message
        );

        return respond('failed', plan);
      };

      /** Plans and installs in one step. A new unlock source is checked before, and named here. */
      const run = async (
        tree: ConfigFileTreeSnapshot,
        tls?: Awaited<ReturnType<typeof stageListenerTls>>,
        checkedVaultSource?: string,
        installedBeforeRead?: RuntimeConfigSnapshot
      ): Promise<RuntimeConfigReloadResponse | typeof READ_AGAIN> => {
        nextVersion = current.version + 1;
        try {
          const previous = current;
          const { snapshot, plan } = prepareReloadCandidateFromTree(tree, input.mode);
          const presetBlocking = snapshot.diagnostics.filter(
            (entry) => entry.severity === 'error' && entry.code === 'gateway.model_preset_missing'
          );
          const presetMissingRejection = plan.rejected.find(
            (entry) => entry.path === 'modelPresets'
          );
          if (presetMissingRejection || presetBlocking.length > 0) {
            const summaryMessage =
              presetMissingRejection?.summary ??
              presetBlocking.map((entry) => `${entry.source}: ${entry.message}`).join('; ');
            lastReload = reloadSummary(
              startedAt,
              input,
              current.version,
              current.version,
              'rejected',
              summaryMessage
            );
            return respond('rejected', {
              ...plan,
              applied: [],
              deferred: [],
              rejected: [change('modelPresets', 'rejected', 'rejected', summaryMessage)],
            });
          }
          assertNoBlockingDiagnostics(snapshot);
          const vaultSource = replacedVaultSource(snapshot);
          if (vaultSource && vaultSource !== checkedVaultSource && options.verifyVaultKeyFile) {
            await options.verifyVaultKeyFile(vaultSource);
            // Another configuration can be installed by now, so the plan is made again.
            return await run(tree, tls, vaultSource, installedBeforeRead);
          }
          if (tls) {
            if (tls.install) plan.applied.push(tls.entry);
            else plan.requiresRestart.push(tls.entry);
          }

          if (input.mode === 'strict' && plan.requiresRestart.length > 0) {
            pendingRestart = plan.requiresRestart;
            lastReload = reloadSummary(
              startedAt,
              input,
              current.version,
              current.version,
              'rejected',
              tls?.entry.path ?? null
            );

            return respond('rejected', {
              ...plan,
              rejected: [
                ...plan.rejected,
                ...plan.requiresRestart.map((change) => ({
                  ...change,
                  action: 'rejected' as const,
                  category: 'rejected' as const,
                })),
              ],
            });
          }

          if (input.dryRun) {
            lastReload = reloadSummary(
              startedAt,
              input,
              current.version,
              current.version,
              'dry-run',
              tls?.entry.path ?? null
            );

            return respond('dry-run', plan, { previous, next: snapshot });
          }

          // A publication or another reload can install while the files are read or the unlock
          // source is checked. Installing the older tree here would drop what it carried. No
          // wait stands between this check and the synchronous installation.
          if (current !== installedBeforeRead) return READ_AGAIN;
          installSnapshot(
            snapshot,
            () => {
              validateServiceChanges(previous.openKitConfig, snapshot.openKitConfig);
              if (
                plan.applied.some(({ path }) => path === 'providers') &&
                providerCredentialHandoverRequired(
                  previous.providerRegistry,
                  snapshot.providerRegistry,
                  options
                )
              )
                throw new Error(
                  'Provider credential supply changed during configuration publication.'
                );
            },
            () => {
              pendingRestart = plan.requiresRestart;
            },
            tls?.install
          );
          lastReload = reloadSummary(
            startedAt,
            input,
            snapshot.version - 1,
            current.version,
            'applied',
            tls?.install ? `${LISTENER_TLS_PLAN_PATH}: installed the new certificate chain.` : null
          );
          return respond('applied', plan, { previous, next: current });
        } catch (error) {
          if (
            error instanceof ModelPresetsJsoncError ||
            (error instanceof BootConfigError && error.code === 'invalid_model_presets_config')
          ) {
            const message = redactRuntimeConfigReloadError(error, options.dataRoot);
            lastReload = reloadSummary(
              startedAt,
              input,
              current.version,
              current.version,
              'rejected',
              message
            );
            return respond('rejected', {
              previousVersion: current.version,
              nextVersion,
              applied: [],
              deferred: [],
              requiresRestart: [],
              rejected: [change('modelPresets', 'rejected', 'rejected', message)],
              warnings: runtimeConfigWarnings(current),
            });
          }
          return failed(error);
        }
      };

      try {
        const dataRoot = requireDataRoot(options.dataRoot);
        for (;;) {
          const installedBeforeRead = current;
          const [tree, tls] = await Promise.all([
            fileWorkerReadConfigTree({ dataRoot, scope: 'all' }),
            options.checkListenerTlsChange ? stageListenerTls() : Promise.resolve(undefined),
          ]);
          const outcome = await run(tree, tls, undefined, installedBeforeRead);
          // The files are read again when anything was installed while they were read; the new
          // read carries it. Every installation is one synchronous step, so an installation that
          // answers is never replaced by a tree that ended before it.
          if (outcome === READ_AGAIN) continue;
          return outcome;
        }
      } catch (error) {
        return await failed(error);
      }
    },
    bindNanoHostTransportFence: (fence) => {
      fenceNanoHostTransport = fence;
      return () => nanoHostTransportFenced;
    },
    onAgentWorkResumed: (listener) => {
      resumeListeners.add(listener);
      return () => {
        resumeListeners.delete(listener);
      };
    },
    matchesWorkspaceMcpEntry: (workspaceId, entryId, saved) => {
      const installed = current.workspaceMcpServerCatalogs.find(
        (entry) => entry.workspaceId === workspaceId
      );
      const expectedIdentity = projectWorkspaceMcpEntryIdentities(saved).get(entryId);
      if (!installed?.entryIdentities || !expectedIdentity) return null;
      if (!equalSemantic(expectedIdentity, installed.entryIdentities.get(entryId))) return false;
      const expected = projectEffectiveWorkspaceMcpCatalog(saved).servers.find(
        (entry) => entry.id === entryId
      );
      const active = installed.catalog.servers.find((entry) => entry.id === entryId);
      return equalSemantic(expected, active);
    },
    reportCurrentRestart,
    reportCandidateCapacity,
    status: createRuntimeConfigStatus,
  };

  /** A latched fence is a current process condition. It must stay outside candidate decisions. */
  function currentRestartReasons(restartChanges: RuntimeConfigChange[]): RuntimeConfigChange[] {
    if (!nanoHostTransportFenced) return restartChanges;
    return [
      ...restartChanges,
      change(
        NANO_HOST_TRANSPORT_RESTART_PATH,
        'restart-required',
        'requires-restart',
        'NanoHost transport admission is fenced until NanoCore restarts.'
      ),
    ];
  }

  /** Projects current restart reasons into a plan after candidate decisions finish. */
  function reportCurrentRestart(plan: RuntimeConfigReloadPlan): RuntimeConfigReloadPlan {
    return { ...plan, requiresRestart: currentRestartReasons(plan.requiresRestart) };
  }

  /** A fresh startup difference would fence the resident that currently supplies the live bound. */
  function hasNanoHostRestartChange(plan: RuntimeConfigReloadPlan): boolean {
    return plan.requiresRestart.some((entry) => entry.path.startsWith('nanohost.'));
  }

  /** Reads the live aggregate ceiling only while the process can admit through the resident. */
  function readResidentTurnLimit(): number | null {
    return nanoHostTransportFenced ? null : (options.readNanoHostResidentTurnLimit?.() ?? null);
  }

  /** Reads the live Host Sandbox capacity only while transport admission stays open. */
  function readSandboxCapacity(): {
    readonly effective: number;
    readonly machineMax: number;
  } | null {
    return nanoHostTransportFenced ? null : (options.readNanoHostSandboxCapacity?.() ?? null);
  }

  /** Combines the observed resident bound with the supplied admission setting. */
  function observeNanoHostTurnCapacity(desired: number, resident: number | null) {
    return { desired, effective: resident === null ? null : Math.min(desired, resident) };
  }

  /** Describes an immediate lower setting or a resident-bound increase. */
  function reportCandidateCapacity(
    plan: RuntimeConfigReloadPlan,
    previous: RuntimeConfigSnapshot,
    next: RuntimeConfigSnapshot,
    residentTurnLimit = readResidentTurnLimit(),
    sandboxCapacity = readSandboxCapacity()
  ): RuntimeConfigReloadPlan {
    let updatedPlan = plan;
    const before = configuredNanoHostTurnLimit(previous);
    const desired = configuredNanoHostTurnLimit(next);
    if (before !== undefined && desired !== undefined && before !== desired) {
      const { effective } = observeNanoHostTurnCapacity(
        desired,
        hasNanoHostRestartChange(updatedPlan) ? null : residentTurnLimit
      );
      const summary =
        effective === null
          ? `The configured NanoHost active Turn limit is ${desired}. The resident bound is unavailable.`
          : `The configured NanoHost active Turn limit is ${desired}. The effective bound is ${effective}.`;
      if (desired < before || effective === desired) {
        updatedPlan = {
          ...updatedPlan,
          applied: [
            ...updatedPlan.applied,
            change('nanohost.maxActiveTurnsPerSandbox', 'hot-swappable', 'applied', summary),
          ],
        };
      } else {
        updatedPlan = {
          ...updatedPlan,
          deferred: [
            ...updatedPlan.deferred,
            change('nanohost.maxActiveTurnsPerSandbox', 'hot-swappable', 'deferred', summary),
          ],
        };
      }
    }

    const prevHost = previous.openKitConfig.nanohost;
    const nextHost = next.openKitConfig.nanohost;
    if (prevHost && nextHost && prevHost.maxSandboxes !== nextHost.maxSandboxes) {
      const desiredSandboxes = nextHost.maxSandboxes ?? null;
      const live = hasNanoHostRestartChange(updatedPlan) ? null : sandboxCapacity;
      if (desiredSandboxes !== null && live !== null && desiredSandboxes > live.machineMax) {
        updatedPlan = {
          ...updatedPlan,
          deferred: [
            ...updatedPlan.deferred,
            change(
              'nanohost.maxSandboxes',
              'hot-swappable',
              'deferred',
              `The configured NanoHost Sandbox limit is ${desiredSandboxes}, which exceeds the Host machine limit of ${live.machineMax}. Effective capacity stays capped at ${live.machineMax} on the next NanoHost connection.`
            ),
          ],
        };
      } else if (
        desiredSandboxes !== null &&
        live !== null &&
        desiredSandboxes === live.effective
      ) {
        updatedPlan = {
          ...updatedPlan,
          applied: [
            ...updatedPlan.applied,
            change(
              'nanohost.maxSandboxes',
              'hot-swappable',
              'applied',
              `The configured NanoHost Sandbox limit is ${desiredSandboxes}. The effective bound is ${live.effective}.`
            ),
          ],
        };
      } else {
        const targetText =
          desiredSandboxes === null ? 'the Host machine default' : String(desiredSandboxes);
        const liveText =
          live === null
            ? 'The Host is not connected.'
            : `Currently effective: ${live.effective} (machine limit: ${live.machineMax}).`;
        updatedPlan = {
          ...updatedPlan,
          deferred: [
            ...updatedPlan.deferred,
            change(
              'nanohost.maxSandboxes',
              'hot-swappable',
              'deferred',
              `The configured NanoHost Sandbox limit is ${targetText}. It takes effect on the next NanoHost connection. ${liveText}`
            ),
          ],
        };
      }
    }

    return updatedPlan;
  }

  /** Creates status from the active snapshot, reload outcomes, and current restart reasons. */
  function createRuntimeConfigStatus(
    residentTurnLimit = readResidentTurnLimit(),
    sandboxCapacity = readSandboxCapacity()
  ): SetupDiagnosticsResponse['runtimeConfig'] {
    const desired = configuredNanoHostTurnLimit(current);
    const host = current.openKitConfig.nanohost;
    return {
      currentVersion: current.version,
      loadedAt: current.loadedAt,
      lastReload,
      lastFailedReload,
      pendingRestart: currentRestartReasons(pendingRestart),
      ...(desired === undefined
        ? {}
        : { nanoHostTurnCapacity: observeNanoHostTurnCapacity(desired, residentTurnLimit) }),
      ...(host === undefined
        ? {}
        : {
            nanoHostSandboxCapacity: {
              desired: host.maxSandboxes ?? null,
              effective: sandboxCapacity?.effective ?? null,
              machineMax: sandboxCapacity?.machineMax ?? null,
            },
          }),
    };
  }
}

/** Returns the admission owner's configured default only when NanoHost is enabled. */
function configuredNanoHostTurnLimit(snapshot: RuntimeConfigSnapshot): number | undefined {
  const host = snapshot.openKitConfig.nanohost;
  return host ? (host.maxActiveTurnsPerSandbox ?? NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS) : undefined;
}

/** Rejects a catalog edit that removes the last context source for a still-listed model; new unknown models keep their warning. */
function assertCatalogContextRemovalIsValid(
  previous: RuntimeConfigSnapshot,
  next: RuntimeConfigSnapshot
): void {
  const profiles = next.providerRegistry.list().flatMap((profile) => {
    const before = previous.providerRegistry.get(profile.id);
    if (!before) return [];
    const key = before.vendor ?? before.id;
    const previousModels = previous.modelCatalog.providers[key]?.models;
    const nextModels = next.modelCatalog.providers[key]?.models;
    const models = profile.models.filter(
      (id) =>
        before.models.includes(id) &&
        previousModels?.[id]?.limit?.context !== undefined &&
        nextModels?.[id]?.limit?.context === undefined
    );
    return models.length ? [{ ...profile, models }] : [];
  });
  assertConfiguredModelsHaveKnownContext(new ProviderRegistry(profiles), next.gatewayConfig);
}

/**
 * Applies a runtime reload candidate while preserving restart-required live fields.
 *
 * @param previous Active runtime config snapshot.
 * @param next Candidate runtime config snapshot loaded from disk.
 * @param plan Semantic reload plan computed for the candidate.
 * @returns Snapshot that exposes only changes safe for the running process.
 */
function applySafeRuntimeConfigReload(
  previous: RuntimeConfigSnapshot,
  next: RuntimeConfigSnapshot,
  plan: RuntimeConfigReloadPlan
): RuntimeConfigSnapshot {
  const openKitConfig = cloneJsonValue(next.openKitConfig);
  const restartPaths = new Set(plan.requiresRestart.map((change) => change.path));
  const retainProviders = restartPaths.has('providers') || restartPaths.has('modelCatalog');
  const providerRegistry = retainProviders ? previous.providerRegistry : next.providerRegistry;
  const gatewayConfig = restartPaths.has('gateway') ? previous.gatewayConfig : next.gatewayConfig;
  const modelPresets = restartPaths.has('modelPresets') ? previous.modelPresets : next.modelPresets;
  let diagnostics = next.diagnostics;
  if (retainProviders) {
    // Unknown context in a saved Provider remains actionable before restart.
    const authoredContextWarning = diagnostics.find(
      (entry) => entry.code === gatewayCompositionCodes.unknownContext
    );
    diagnostics = [
      ...diagnostics.filter((entry) => !effectiveGatewayDiagnosticCodes.has(entry.code)),
      ...gatewayCompositionDiagnostics(gatewayConfig, providerRegistry, modelPresets).filter(
        (entry) =>
          entry.code !== gatewayCompositionCodes.unknownContext ||
          entry.message !== authoredContextWarning?.message
      ),
    ];
  }

  for (const restartChange of plan.requiresRestart) {
    // The optional NanoHost envelope has required children. Restore its whole prior shape across addition or removal so capacity cannot leave an invalid partial envelope.
    const path =
      restartChange.path.startsWith('nanohost.') &&
      (!previous.openKitConfig.nanohost || !next.openKitConfig.nanohost)
        ? 'nanohost'
        : restartChange.path;
    restorePath(openKitConfig, previous.openKitConfig, path);
  }

  return Object.freeze(
    createRuntimeConfigSnapshot({
      sources: next.sources,
      version: next.version,
      loadedAt: next.loadedAt,
      dataRoot: null,
      openKitConfig,
      modelCatalog: restartPaths.has('modelCatalog') ? previous.modelCatalog : next.modelCatalog,
      modelPresets,
      providerRegistry,
      providerDiagnostics: retainProviders
        ? previous.providerDiagnostics
        : next.providerDiagnostics,
      agentManifests: restartPaths.has('agents') ? previous.agentManifests : next.agentManifests,
      gatewayConfig,
      internalRoleProfiles: next.internalRoleProfiles,
      userConfigs: next.userConfigs,
      workspaceConfigs: next.workspaceConfigs,
      workspaceDataSourceCatalogs: next.workspaceDataSourceCatalogs,
      workspaceMcpServerCatalogs: next.workspaceMcpServerCatalogs,
      diagnostics,
    })
  );
}

/**
 * Clones JSON-compatible config data.
 *
 * @param value JSON-compatible config value.
 * @returns Deep cloned config value.
 */
function cloneJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Restores one dotted config path from the previous live config into a candidate config.
 *
 * @param target Candidate config object to mutate.
 * @param source Previous live config object.
 * @param path Dotted config path.
 */
function restorePath(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  path: string
): void {
  const parts = path.split('.');
  const sourceValue = readPath(source, path);
  let current: Record<string, unknown> = target;

  for (const part of parts.slice(0, -1)) {
    const next = current[part];

    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      current[part] = {};
    }

    current = current[part] as Record<string, unknown>;
  }

  const leaf = parts.at(-1);

  if (!leaf) {
    return;
  }

  if (sourceValue === undefined) {
    delete current[leaf];
    pruneEmptyPath(target, parts.slice(0, -1));
    return;
  }

  current[leaf] = cloneJsonValue(sourceValue);
}

/**
 * Removes empty objects left after restoring absent config fields.
 *
 * @param target Config object to prune.
 * @param path Dotted path parts to inspect.
 */
function pruneEmptyPath(target: Record<string, unknown>, path: string[]): void {
  for (let index = path.length; index > 0; index -= 1) {
    const parentPath = path.slice(0, index - 1);
    const key = path[index - 1];
    const parent = readObjectPath(target, parentPath);

    if (!key || !parent) {
      break;
    }

    const value = parent?.[key];

    if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0
    ) {
      delete parent[key];
      continue;
    }

    break;
  }
}

/**
 * Reads an object at a path of object keys.
 *
 * @param value Root object to read from.
 * @param path Object key path.
 * @returns Object at the path, or null.
 */
function readObjectPath(
  value: Record<string, unknown>,
  path: string[]
): Record<string, unknown> | null {
  return path.reduce<Record<string, unknown> | null>((current, part) => {
    if (!current) {
      return null;
    }

    const next = current[part];

    return typeof next === 'object' && next !== null && !Array.isArray(next)
      ? (next as Record<string, unknown>)
      : null;
  }, value);
}

/**
 * Computes a semantic reload plan between two snapshots.
 *
 * @param previous Active runtime config snapshot.
 * @param next Candidate runtime config snapshot.
 * @returns Runtime config reload plan.
 */
export function diffRuntimeConfig(
  previous: RuntimeConfigSnapshot,
  next: RuntimeConfigSnapshot,
  supply?: Pick<
    RuntimeConfigManagerOptions,
    'providerCredentialConfigured' | 'subscriptionAccounts' | 'verifyVaultKeyFile'
  >
): RuntimeConfigReloadPlan {
  const applied: RuntimeConfigChange[] = [];
  const deferred: RuntimeConfigChange[] = [];
  const requiresRestart: RuntimeConfigChange[] = [];

  const providersChanged = !equalSemantic(providerSummary(previous), providerSummary(next));
  const handoverRequired =
    providersChanged &&
    providerCredentialHandoverRequired(previous.providerRegistry, next.providerRegistry, supply);
  // A pending credential change holds the same Gateway bundle across every edited path.
  const planSupplyChange = (path: string, summary: string) => {
    if (handoverRequired) {
      requiresRestart.push(change(path, 'restart-required', 'requires-restart', summary));
    } else {
      applied.push(change(path, 'hot-swappable', 'applied', summary));
    }
  };
  if (!equalSemantic(previous.modelCatalog, next.modelCatalog)) {
    planSupplyChange(
      'modelCatalog',
      handoverRequired
        ? 'The catalog waits for the Provider credential binding to take effect.'
        : 'Model extension catalog changed.'
    );
  }
  if (providersChanged) {
    planSupplyChange(
      'providers',
      handoverRequired
        ? 'The new Provider credential binding is not ready. Check supply and reload again.'
        : 'Provider registry changed.'
    );
  }
  if (
    (previous.openKitConfig.security?.pauseAgentWork ?? false) !==
    (next.openKitConfig.security?.pauseAgentWork ?? false)
  ) {
    applied.push(
      change(
        'security.pauseAgentWork',
        'hot-swappable',
        'applied',
        'Agent work pause changed for admission and dispatch.'
      )
    );
  }
  if (!equalSemantic(previous.openKitConfig.defaults ?? {}, next.openKitConfig.defaults ?? {})) {
    applied.push(change('defaults', 'hot-swappable', 'applied', 'Runtime defaults changed.'));
  }
  if (
    !equalSemantic(
      previous.openKitConfig.policy?.workDataCapture,
      next.openKitConfig.policy?.workDataCapture
    )
  ) {
    applied.push(
      change(
        'policy.workDataCapture',
        'hot-swappable',
        'applied',
        'Work-data capture switch changed for later Turns.'
      )
    );
  }
  if (!equalSemantic(previous.gatewayConfig, next.gatewayConfig)) {
    planSupplyChange(
      'gateway',
      handoverRequired
        ? 'Gateway routes wait for the Provider credential binding to take effect.'
        : 'Gateway logical models or private routes changed.'
    );
  }
  if (!equalSemantic(previous.modelPresets, next.modelPresets)) {
    planSupplyChange(
      'modelPresets',
      handoverRequired
        ? 'Default model presets wait for the Provider credential binding to take effect.'
        : 'Default model presets changed.'
    );
  }
  if (!equalSemantic(agentSummary(previous), agentSummary(next))) {
    deferred.push(
      change(
        'agents',
        'session-scoped',
        'deferred',
        'Agent config changed for later composed setups and Turns.'
      )
    );
  }
  if (!equalSemantic(previous.internalRoleProfiles, next.internalRoleProfiles)) {
    deferred.push(
      change(
        'internalRoles',
        'session-scoped',
        'deferred',
        'Internal-role profiles changed for later role executions.'
      )
    );
  }
  if (!equalSemantic(previous.userConfigs, next.userConfigs)) {
    applied.push(change('users', 'hot-swappable', 'applied', 'User preferences changed.'));
  }
  if (!equalSemantic(workspaceConfigSummary(previous), workspaceConfigSummary(next))) {
    deferred.push(
      change(
        'workspaces',
        'session-scoped',
        'deferred',
        'Workspace config changed for future sessions.'
      )
    );
  }
  if (
    !equalSemantic(
      workspaceDataSourceCatalogSummary(previous),
      workspaceDataSourceCatalogSummary(next)
    )
  ) {
    deferred.push(
      change(
        'workspaceDataSources',
        'session-scoped',
        'deferred',
        'Workspace data source catalog changed for future sessions.'
      )
    );
  }
  if (
    !equalSemantic(
      workspaceMcpServerCatalogSummary(previous),
      workspaceMcpServerCatalogSummary(next)
    )
  ) {
    deferred.push(
      change(
        'workspaceMcpServers',
        'session-scoped',
        'deferred',
        'Workspace MCP server catalog changed for future sessions.'
      )
    );
  }

  for (const path of SERVICE_CONFIG_PATHS) {
    if (equalSemantic(readPath(previous.openKitConfig, path), readPath(next.openKitConfig, path)))
      continue;
    if (
      path === 'auth.signup.enabled' ||
      path === 'auth.trustedProxyHops' ||
      path === 'server.cors.origins' ||
      path === 'server.publicBaseUrl' ||
      path === 'server.fileReserveBytes' ||
      path === 'appUpdate' ||
      path === 'channels'
    ) {
      applied.push(change(path, 'hot-swappable', 'applied', `${path} changed for later requests.`));
    } else if (path === 'vault' && supply?.verifyVaultKeyFile) {
      applied.push(
        change(
          'vault.encryptedFile.keyFilePath',
          'hot-swappable',
          'applied',
          'Vault source changed for the next unlock.'
        )
      );
    } else {
      requiresRestart.push(
        change(path, 'restart-required', 'requires-restart', `${path} requires restart.`)
      );
    }
  }

  return {
    previousVersion: previous.version,
    nextVersion: next.version,
    applied,
    deferred,
    requiresRestart,
    ...runtimeConfigPlanDiagnostics(next),
  };
}

/**
 * Resolves the shared Workspace Agent preference and final Server fallback.
 *
 * @param snapshot Runtime config snapshot to inspect.
 * @param workspaceId Workspace whose default Agent should be selected.
 * @returns Selected Agent id, or null when neither scope selects one.
 */
export function resolveDefaultAgentId(
  snapshot: RuntimeConfigSnapshot,
  workspaceId: string,
  userId?: string
): string | null {
  return (
    findUserWorkspacePreference(snapshot, userId, workspaceId)?.agentId ??
    findWorkspaceConfig(snapshot, workspaceId)?.config.workspace.defaultAgentId ??
    snapshot.openKitConfig.defaults?.defaultAgentId ??
    null
  );
}

/** Finds one User's personal preference for a Workspace. */
export function findUserWorkspacePreference(
  snapshot: RuntimeConfigSnapshot,
  userId: string | undefined,
  workspaceId: string
): UserConfig['workspaces'][number] | null {
  if (!userId) {
    return null;
  }
  return (
    snapshot.userConfigs
      .find((entry) => entry.userId === userId)
      ?.config.workspaces.find((workspace) => workspace.workspaceId === workspaceId) ?? null
  );
}

/**
 * Rejects candidate snapshots that contain blocking loader diagnostics.
 *
 * @param snapshot Candidate runtime config snapshot.
 */
function assertNoBlockingDiagnostics(snapshot: RuntimeConfigSnapshot): void {
  const diagnostics = snapshot.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');

  if (diagnostics.length === 0) {
    return;
  }

  throw new Error(
    `Runtime config has blocking diagnostics: ${diagnostics
      .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`)
      .join('; ')}`
  );
}

/**
 * Creates one runtime config snapshot from resolved pieces.
 *
 * @param input Snapshot construction input.
 * @returns Runtime config snapshot.
 */
function createRuntimeConfigSnapshot(
  input: RuntimeConfigSnapshotConstructionInput
): RuntimeConfigSnapshot {
  const loadedAt = input.loadedAt ?? new Date().toISOString();
  const compiledServerPolicy = compileServerPolicy(input.openKitConfig.policy?.mediation);
  const openKitConfig =
    !compiledServerPolicy.invalidError && input.openKitConfig.policy?.mediation !== undefined
      ? {
          ...input.openKitConfig,
          policy: {
            ...input.openKitConfig.policy,
            mediation: compiledServerPolicy.document,
          },
        }
      : input.openKitConfig;
  const workspaceConfigs = input.workspaceConfigs.map((entry) => {
    const configured = entry.config.workspace.policy?.mediation;
    if (configured === undefined) return entry;
    try {
      const normalized = registerCompiledPolicyDocument(
        parseWorkspacePolicyDocument(entry.workspaceId, configured)
      );
      if (normalized === configured) return entry;
      return {
        ...entry,
        config: {
          ...entry.config,
          workspace: {
            ...entry.config.workspace,
            policy: {
              ...entry.config.workspace.policy,
              mediation: normalized,
            },
          },
        },
      };
    } catch {
      return entry;
    }
  });
  const snapshot = {
    ...input,
    openKitConfig,
    workspaceConfigs,
    compiledServerPolicy,
    committedConfigRefs: input.committedConfigRefs ?? new Map(),
    loadedAt,
    contentHash: '',
  };

  return {
    ...snapshot,
    contentHash: sha256CanonicalJson(snapshotSemanticSummary(snapshot)),
  };
}

/**
 * Maps OpenKit config loader diagnostics into runtime config diagnostics.
 */
function configDiagnostic(diagnostic: OpenKitConfigDiagnostic): RuntimeConfigDiagnostic {
  return {
    code: 'openkit_config.warning',
    message: diagnostic.message,
    severity: diagnostic.severity,
    source: 'DATA_ROOT/config/server.jsonc',
  };
}

/** Adds located, value-free warnings for ignored fields in one authored file. */
function addUnknownConfigDiagnostics(
  diagnostics: RuntimeConfigDiagnostic[],
  kind: TolerantConfigKind,
  raw: unknown,
  parsed: unknown,
  dataRoot: string,
  path: string
): void {
  const source = `DATA_ROOT/${relative(dataRoot, path)}`;
  for (const key of unknownConfigKeys(kind, raw, parsed)) {
    diagnostics.push({
      code: 'authored_config.unknown_key',
      message: unknownConfigKeyMessage(key),
      severity: 'warning',
      source,
    });
  }
}

/**
 * Creates one reload summary.
 */
function reloadSummary(
  at: string,
  input: RuntimeConfigReloadRequest,
  previousVersion: number,
  currentVersion: number,
  status: RuntimeConfigReloadSummary['status'],
  message: string | null = null
): RuntimeConfigReloadSummary {
  return {
    at,
    dryRun: input.dryRun ?? false,
    mode: input.mode,
    previousVersion,
    currentVersion,
    status,
    message,
  };
}

/**
 * Creates one failed reload plan.
 */
function failedReloadPlan(
  current: RuntimeConfigSnapshot,
  nextVersion: number,
  message: string
): RuntimeConfigReloadPlan {
  return {
    previousVersion: current.version,
    nextVersion,
    applied: [],
    deferred: [],
    requiresRestart: [],
    rejected: [
      change('config', 'rejected', 'rejected', `Runtime config reload failed: ${message}`),
    ],
    warnings: runtimeConfigWarnings(current),
  };
}

/** Keeps plans tied to the diagnostics of the snapshot the caller would install. */
function runtimeConfigPlanDiagnostics(
  snapshot: RuntimeConfigSnapshot
): Pick<RuntimeConfigReloadPlan, 'rejected' | 'warnings'> {
  return {
    rejected: snapshot.diagnostics.some((diagnostic) => diagnostic.severity === 'error')
      ? [
          change(
            'config.diagnostics',
            'rejected',
            'rejected',
            'Runtime config contains blocking diagnostics.'
          ),
        ]
      : [],
    warnings: runtimeConfigWarnings(snapshot),
  };
}

/** Projects warning diagnostics through the existing redacted reload-plan channel. */
function runtimeConfigWarnings(
  snapshot: RuntimeConfigSnapshot
): RuntimeConfigReloadPlan['warnings'] {
  return snapshot.diagnostics
    .filter((diagnostic) => diagnostic.severity === 'warning')
    .map((diagnostic) => ({
      code: diagnostic.code,
      message: `${diagnostic.source}: ${diagnostic.message}`,
    }));
}

/**
 * Redacts the configured data root from one reload failure.
 *
 * @param error Reload failure to project.
 * @param dataRoot Configured data root that must not enter public errors.
 * @returns Product-safe reload failure message.
 */
function redactRuntimeConfigReloadError(error: unknown, dataRoot: string | null): string {
  const message = error instanceof Error ? error.message : String(error);

  return dataRoot ? message.replaceAll(dataRoot, 'DATA_ROOT') : message;
}

/**
 * Creates one redacted runtime config change.
 */
function change(
  path: string,
  category: RuntimeConfigChange['category'],
  action: RuntimeConfigChange['action'],
  summary: string
): RuntimeConfigChange {
  return { path, category, action, summary };
}

/**
 * Requires a data root for live reload.
 */
function requireDataRoot(dataRoot: string | null): string {
  if (!dataRoot) {
    throw new Error('Runtime config reload requires a data root.');
  }

  return dataRoot;
}

/**
 * Reads a dotted path from an object.
 */
function readPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, part) => {
    if (typeof current !== 'object' || current === null || !(part in current)) {
      return undefined;
    }

    return (current as Record<string, unknown>)[part];
  }, value);
}

/** The admitted call owns its registry. A new binding needs current supply before publication. */
function providerCredentialHandoverRequired(
  previous: ProviderRegistry,
  next: ProviderRegistry,
  supply:
    | Pick<RuntimeConfigManagerOptions, 'providerCredentialConfigured' | 'subscriptionAccounts'>
    | undefined
): boolean {
  return previous.list().some((profile) => {
    const replacement = next.get(profile.id);
    const binding = providerCredentialBinding(replacement);
    if (equalSemantic(providerCredentialBinding(profile), binding)) return false;
    if (!replacement) {
      // Removing a key profile requires revocation; removing a subscription never revokes its account.
      return Boolean(
        profile.secretRef &&
          supply?.providerCredentialConfigured?.(profile.secretRef, 'removal') !== false
      );
    }
    if (binding?.accountSlotId) {
      if (!binding.subscriptionProviderId) return true;
      return (
        supply?.subscriptionAccounts?.gatewayUnavailableReason({
          subscriptionProviderId: binding.subscriptionProviderId,
          accountSlotId: binding.accountSlotId,
        }) !== null
      );
    }
    return !next.canActivateKeyBinding(profile.id, supply?.providerCredentialConfigured);
  });
}

/**
 * Projects one standing `ProviderConfigV2` document into the single runtime `ProviderProfile`
 * representation shared by live application, startup hydration, handover, and Gateway routing.
 *
 * OpenKit-owned credential bindings (`extensions.openkit.subscriptionAccount` and
 * `extensions.openkit.localBackend`) are derived exclusively from `credentialSource`, never from
 * authored `extensions`, so unrelated extensions cannot grant access.
 */
export function projectProviderConfigV2ToProfile(document: ProviderConfigV2): ProviderProfile {
  const provider = ProviderConfigV2Schema.parse(document);
  const openkitExtensions =
    provider.credentialSource.kind === 'subscription'
      ? {
          subscriptionAccount: {
            accountSlotId: provider.credentialSource.accountSlotId,
          },
        }
      : provider.credentialSource.kind === 'local-backend'
        ? {
            localBackend: {
              backendId: provider.credentialSource.backendId,
            },
          }
        : undefined;
  return ProviderProfileSchema.parse({
    id: provider.id,
    kind: provider.kind,
    ...(provider.category !== undefined ? { category: provider.category } : {}),
    ...(provider.vendor !== undefined ? { vendor: provider.vendor } : {}),
    displayName: provider.displayName,
    ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
    ...(provider.defaultModel !== undefined ? { defaultModel: provider.defaultModel } : {}),
    models: provider.models,
    ...(provider.modelMetadata !== undefined ? { modelMetadata: provider.modelMetadata } : {}),
    ...(provider.credentialSource.kind === 'vault-key'
      ? { secretRef: provider.credentialSource.secretRef }
      : {}),
    ...(openkitExtensions !== undefined ? { extensions: { openkit: openkitExtensions } } : {}),
  });
}

/** Selects the authored binding identity used by current credential and subscription owners. */
function providerCredentialBinding(profile: ReturnType<ProviderRegistry['get']>) {
  if (!profile) return null;
  const accountSlotId = profile.extensions?.openkit?.subscriptionAccount?.accountSlotId;
  if (!profile.secretRef && !accountSlotId) return null;
  return {
    kind: profile.kind,
    secretRef: profile.secretRef ?? null,
    accountSlotId: accountSlotId ?? null,
    subscriptionProviderId: accountSlotId ? resolveProviderSubscriptionFamily(profile) : null,
  };
}

/**
 * Returns provider registry semantics with secret-bearing values fingerprinted.
 */
function providerSummary(snapshot: RuntimeConfigSnapshot): unknown {
  return snapshot.providerRegistry.list().map((profile) => redactSemanticSecrets(profile));
}

/**
 * Returns authored agent config semantics.
 */
function agentSummary(snapshot: RuntimeConfigSnapshot): unknown {
  return snapshot.agentManifests;
}

/**
 * Returns gateway fields that are safe to apply to future requests.
 */
/**
 * Creates a semantic snapshot summary for hashing.
 */
function snapshotSemanticSummary(snapshot: Omit<RuntimeConfigSnapshot, 'contentHash'>): unknown {
  return {
    openKitConfig: redactSemanticSecrets(snapshot.openKitConfig),
    providers: providerSummary(snapshot as RuntimeConfigSnapshot),
    modelCatalog: snapshot.modelCatalog,
    modelPresets: snapshot.modelPresets,
    agentManifests: snapshot.agentManifests,
    gatewayConfig: snapshot.gatewayConfig,
    internalRoleProfiles: snapshot.internalRoleProfiles,
    userConfigs: snapshot.userConfigs,
    workspaceConfigs: workspaceConfigSummary(snapshot as RuntimeConfigSnapshot),
    workspaceDataSourceCatalogs: workspaceDataSourceCatalogSummary(
      snapshot as RuntimeConfigSnapshot
    ),
    workspaceMcpServerCatalogs: workspaceMcpServerCatalogSummary(snapshot as RuntimeConfigSnapshot),
  };
}

/** Parses a pre-read Server-scoped JSONC file without touching the filesystem. */
function parseServerScopedConfigText<T>(
  entry: { readonly path: string; readonly content: string } | null,
  schema: z.ZodType<T>,
  empty: unknown,
  warningContext?: {
    diagnostics: RuntimeConfigDiagnostic[];
    dataRoot: string;
    kind: TolerantConfigKind;
  }
): T {
  if (!entry) {
    return schema.parse(empty);
  }
  const raw = parseJsoncObject(entry.content, entry.path);
  const result = schema.safeParse(raw);
  if (!result.success) {
    const label = warningContext
      ? `DATA_ROOT/${relative(warningContext.dataRoot, entry.path)}`
      : entry.path;
    const jsonPath = formatFirstZodIssueJsonPath(result.error);
    throw new Error(
      `Invalid runtime config ${label} at ${jsonPath}: ${z.prettifyError(result.error)}`
    );
  }
  if (warningContext)
    addUnknownConfigDiagnostics(
      warningContext.diagnostics,
      warningContext.kind,
      raw,
      result.data,
      warningContext.dataRoot,
      entry.path
    );
  return result.data;
}

/** Parses pre-read personal User preference configs without touching the filesystem. */
function parseUserConfigsFromTree(
  dataRoot: string,
  entries: ConfigFileTreeSnapshot['users'],
  diagnostics: RuntimeConfigDiagnostic[]
): LoadedUserConfig[] {
  const configs: LoadedUserConfig[] = [];
  for (const { userId, path, content } of entries) {
    const parsed = parseJsoncObject(content, path);
    const result = UserConfigSchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(`Invalid User config ${path}: ${z.prettifyError(result.error)}`);
    }
    addUnknownConfigDiagnostics(diagnostics, 'user', parsed, result.data, dataRoot, path);
    configs.push({ userId, path, config: result.data });
  }
  return configs;
}

/** Parses pre-read Workspace configs without touching the filesystem. */
function parseWorkspaceConfigsFromTree(
  dataRoot: string,
  entries: ConfigFileTreeSnapshot['workspaces'],
  diagnostics: RuntimeConfigDiagnostic[],
  quarantinedWorkspaceIds?: Set<string>
): LoadedWorkspaceConfig[] {
  const configs: LoadedWorkspaceConfig[] = [];
  for (const { workspaceId: id, workspaceConfig } of entries) {
    if (!workspaceConfig) continue;
    const configPath = workspaceConfig.path;
    if (quarantinedWorkspaceIds) {
      try {
        const parsed = parseJsoncObject(workspaceConfig.content, configPath);
        const result = readRetainedV1(parsed, (record) => WorkspaceConfigSchema.safeParse(record));
        if (!result.success) {
          quarantineMalformedWorkspaceConfig(dataRoot, id, quarantinedWorkspaceIds);
          continue;
        }
        addUnknownConfigDiagnostics(
          diagnostics,
          'workspace',
          parsed,
          result.data,
          dataRoot,
          configPath
        );
        configs.push({ workspaceId: id, path: configPath, config: result.data });
      } catch {
        // Keep the original bytes. One Workspace cannot refuse the server load.
        quarantineMalformedWorkspaceConfig(dataRoot, id, quarantinedWorkspaceIds);
      }
      continue;
    }

    const parsed = parseJsoncObject(workspaceConfig.content, configPath);
    let result: ReturnType<typeof WorkspaceConfigSchema.safeParse>;
    try {
      result = readRetainedV1(parsed, (record) => WorkspaceConfigSchema.safeParse(record));
    } catch (cause) {
      throw new Error(
        `Invalid workspace config ${configPath}: Unsupported retained record format.`,
        { cause }
      );
    }
    if (!result.success) {
      throw new Error(`Invalid workspace config ${configPath}: ${z.prettifyError(result.error)}`);
    }
    addUnknownConfigDiagnostics(
      diagnostics,
      'workspace',
      parsed,
      result.data,
      dataRoot,
      configPath
    );
    configs.push({ workspaceId: id, path: configPath, config: result.data });
  }
  return configs;
}

/** Parses pre-read Workspace data source catalogs without touching the filesystem. */
function parseWorkspaceDataSourceCatalogsFromTree(
  dataRoot: string,
  entries: ConfigFileTreeSnapshot['workspaces'],
  diagnostics: RuntimeConfigDiagnostic[],
  quarantinedWorkspaceIds?: ReadonlySet<string>
): LoadedWorkspaceDataSourceCatalog[] {
  const catalogs: LoadedWorkspaceDataSourceCatalog[] = [];
  for (const { workspaceId: id, dataSources } of entries) {
    if (quarantinedWorkspaceIds?.has(id) || !dataSources) continue;
    const parsed = parseJsoncObject(dataSources.content, dataSources.path);
    const catalog = parseWorkspaceDataSourceCatalog(parsed);
    addUnknownConfigDiagnostics(
      diagnostics,
      'data-source',
      parsed,
      catalog,
      dataRoot,
      dataSources.path
    );
    catalogs.push({ workspaceId: id, path: dataSources.path, catalog });
  }
  return catalogs;
}

/** Parses pre-read Workspace MCP server catalogs without touching the filesystem. */
function parseWorkspaceMcpServerCatalogsFromTree(
  entries: ConfigFileTreeSnapshot['workspaces'],
  quarantinedWorkspaceIds?: ReadonlySet<string>
): LoadedWorkspaceMcpServerCatalog[] {
  const catalogs: LoadedWorkspaceMcpServerCatalog[] = [];
  for (const { workspaceId: id, resourceCatalog } of entries) {
    if (quarantinedWorkspaceIds?.has(id) || !resourceCatalog) continue;
    const document = parseLoadedResourceCatalogText(resourceCatalog.content, {
      kind: 'workspace',
      workspaceId: id,
    });
    catalogs.push({
      workspaceId: id,
      path: resourceCatalog.path,
      catalog: projectEffectiveWorkspaceMcpCatalog(document),
      entryIdentities: projectWorkspaceMcpEntryIdentities(document),
    });
  }
  return catalogs;
}

/** Replaces the target entry without changing sibling values or their order. */
function replaceWorkspaceConfigEntries<T extends { workspaceId: string }>(
  previous: readonly T[],
  replacement: readonly T[],
  workspaceId: string
): T[] {
  let replaced = false;
  const result = previous.flatMap((entry) => {
    if (entry.workspaceId !== workspaceId) return [entry];
    replaced = true;
    return [...replacement];
  });
  return replaced ? result : [...result, ...replacement];
}

/** Records the existing scope quarantine and excludes this Workspace from the current load. */
function quarantineMalformedWorkspaceConfig(
  dataRoot: string,
  workspaceId: string,
  quarantinedWorkspaceIds: Set<string>
): void {
  quarantinedWorkspaceIds.add(workspaceId);
  refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'records' });
}

/** Identifies entries from the same catalog document used for the Gateway projection. */
function projectWorkspaceMcpEntryIdentities(catalog: ResourceCatalogDocument) {
  const bindings = new Map(
    catalog.mcp.bindings.map(({ entryId, revision }) => [entryId, revision])
  );
  return new Map(
    catalog.mcp.entries.map(({ id, availability, currentVersionDigest }) => [
      id,
      { availability, currentVersionDigest, bindingRevision: bindings.get(id) ?? null },
    ])
  );
}

/**
 * Returns stable workspace config semantics for diffing and hashing.
 */
function workspaceConfigSummary(snapshot: RuntimeConfigSnapshot): unknown {
  return snapshot.workspaceConfigs.map((entry) => ({
    workspaceId: entry.workspaceId,
    config: entry.config,
  }));
}

/**
 * Returns stable workspace data source catalog semantics for diffing and hashing.
 */
function workspaceDataSourceCatalogSummary(snapshot: RuntimeConfigSnapshot): unknown {
  return snapshot.workspaceDataSourceCatalogs.map((entry) => ({
    workspaceId: entry.workspaceId,
    catalog: entry.catalog,
  }));
}

/** Returns stable Workspace MCP catalog semantics for diffing and hashing. */
function workspaceMcpServerCatalogSummary(snapshot: RuntimeConfigSnapshot): unknown {
  return snapshot.workspaceMcpServerCatalogs.map((entry) => ({
    workspaceId: entry.workspaceId,
    catalog: entry.catalog,
  }));
}

/**
 * Compares two values after stable serialization.
 */
function equalSemantic(left: unknown, right: unknown): boolean {
  // Missing optional config is an absence comparison, outside the structured-value encoder.
  if (left === undefined || right === undefined) return left === right;
  return canonicalJsonText(left) === canonicalJsonText(right);
}

/**
 * Redacts or fingerprints secret-bearing semantic values.
 */
function redactSemanticSecrets(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactSemanticSecrets(item));
  }

  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        redactSemanticSecrets(entryValue, entryKey),
      ])
    );
  }

  if (isSecretKey(key)) {
    return value === undefined || value === null
      ? value
      : `secret:${sha256CanonicalJson(value).slice(0, 12)}`;
  }

  return value;
}

/**
 * Checks whether a key commonly carries secrets.
 */
function isSecretKey(key: string): boolean {
  return /apiKey|token|secret|clientSecret|auth/i.test(key);
}

/** Single closed outcome when projecting a Turn's pinned config refs onto an isolated snapshot. */
export type PinnedTurnConfigSnapshotResult =
  | { readonly kind: 'snapshot'; readonly snapshot: RuntimeConfigSnapshot }
  | {
      readonly kind: 'blocked';
      readonly code: PinnedTurnConfigBlockCode;
      readonly message: string;
      readonly cause?: unknown;
    };

/**
 * Single authoritative projection from a `PinnedTurnConfigResolution` onto an isolated
 * `RuntimeConfigSnapshot`, shared by Worker queue claim (`begin`) and Worker placement/launch.
 * Never substitutes live settings for missing, blocked, or unreadable references on an S2 root,
 * and clears unpinned `workspace.data-sources` and `user.preferences` so later live edits cannot
 * leak into an already-admitted Turn.
 */
export function projectPinnedTurnConfigSnapshot(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly responsibleUserId: string | null | undefined;
  readonly liveSnapshot: RuntimeConfigSnapshot;
  readonly hasActiveS2Config: boolean;
  readonly resolution: PinnedTurnConfigResolution;
}): PinnedTurnConfigSnapshotResult {
  const { dataRoot, workspaceId, responsibleUserId, liveSnapshot, hasActiveS2Config, resolution } =
    input;
  if (resolution.kind === 'blocked') {
    return { kind: 'blocked', code: resolution.code, message: resolution.message };
  }
  if (resolution.kind === 'unpinned') {
    if (hasActiveS2Config) {
      return {
        kind: 'blocked',
        code: 'turn_config_ref_missing',
        message:
          'Turn has no stored configuration references on a current-format Data Root and cannot substitute live settings.',
      };
    }
    return { kind: 'snapshot', snapshot: liveSnapshot };
  }

  const overlayManager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: liveSnapshot,
    s2ConfigActive: true,
  });
  const hasPinnedModelCatalog = resolution.refs.some(
    (ref) =>
      ref.key.scopeKind === 'server' &&
      ref.key.ownerId === 'server' &&
      ref.key.kind === 'model-catalog' &&
      ref.key.instanceId === 'default'
  );
  const hasPinnedDataSources = resolution.refs.some(
    (ref) =>
      ref.key.scopeKind === 'workspace' &&
      ref.key.ownerId === workspaceId &&
      ref.key.kind === 'workspace.data-sources' &&
      ref.key.instanceId === 'default'
  );
  const hasPinnedUserPreferences =
    typeof responsibleUserId === 'string' &&
    responsibleUserId.length > 0 &&
    resolution.refs.some(
      (ref) =>
        ref.key.scopeKind === 'user' &&
        ref.key.ownerId === responsibleUserId &&
        ref.key.kind === 'user.preferences' &&
        ref.key.instanceId === 'default'
    );
  try {
    // A pinned Turn with no stored model-catalog reference had no matching deployment catalog
    // entry at admission; clear the overlay catalog so entries added later in live B cannot leak
    // into pinned Provider metadata when resolution.applyTo replays the pinned Provider.
    if (!hasPinnedModelCatalog) {
      overlayManager.publishCommittedConfigRevision(
        {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'model-catalog',
          instanceId: 'default',
        },
        null,
        true
      );
    }
    // A pinned Turn with no stored workspace.data-sources reference had no data sources at
    // admission; clear the overlay catalog so a repository added later in live B cannot leak.
    if (!hasPinnedDataSources) {
      overlayManager.publishCommittedConfigRevision(
        {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.data-sources',
          instanceId: 'default',
        },
        null,
        true
      );
    }
    // A pinned Turn with no stored user.preferences reference for its responsible User had no
    // saved preferences at admission; clear that User's entry in the isolated overlay so
    // preferences saved while the Turn waited cannot alter its model or profile.
    if (responsibleUserId && !hasPinnedUserPreferences) {
      overlayManager.publishCommittedConfigRevision(
        {
          scopeKind: 'user',
          ownerId: responsibleUserId,
          kind: 'user.preferences',
          instanceId: 'default',
        },
        null,
        true
      );
    }
    resolution.applyTo(overlayManager);
  } catch (cause) {
    return {
      kind: 'blocked',
      code: 'turn_config_ref_unreadable',
      message: 'Pinned configuration revisions could not be projected safely for this Turn.',
      cause,
    };
  }
  return { kind: 'snapshot', snapshot: overlayManager.current() };
}

/**
 * Redacts a source path for diagnostics.
 */
function redactSourcePath(path: string): string {
  const marker = 'config/';
  const index = path.lastIndexOf(marker);

  return index >= 0 ? path.slice(index) : (path.split('/').at(-1) ?? path);
}
