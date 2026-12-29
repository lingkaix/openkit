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
  /** Returns redacted runtime config status. */
  status(): SetupDiagnosticsResponse['runtimeConfig'];
}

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

/**
 * Creates a runtime config manager backed by one data root.
 *
 * @param options Manager construction input.
 * @returns Runtime config manager.
 */
export function createRuntimeConfigManager(
  options: RuntimeConfigManagerOptions
): RuntimeConfigManager {
  const s2ConfigActive = Boolean(options.s2ConfigActive);
  const authoredS2Providers = new Map<string, ProviderProfile>();
  const capturedBootLaunchView: BootLaunchView | null =
    options.bootLaunchView ?? current.bootLaunchView ?? null;
  let fenceNanoHostTransport: (() => Promise<void>) | undefined;
  let nanoHostTransportFenced = false;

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
