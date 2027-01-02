import type { ConversationTargetUnavailableCode } from '@openkit/app-api-schemas';
import type {
  AgentEnvironmentCredentialDeclaration,
  AgentEnvironmentCredentialRequirement,
  GatewayConfig,
  ModelPresetsConfig,
  UserConfig,
  WorkspaceConfig,
} from '@openkit/config-schema';
import { ReasoningEffortSchema } from '@openkit/protocol';
import {
  projectedWorkspaceSettings,
  type WorkspaceSettingsView,
} from '../config/workspace-config-lookup.js';
import {
  DEV_WORKER_IMAGE_REF,
  type ReleaseWorkerImageResolution,
} from '../diagnostics/release-identity.js';
import { planLogicalModel } from '../llm/gateway-execution.js';
import {
  hasSelectableAvailableLeaf,
  logicalModelRefusal,
  type ResolvedLogicalModel,
  resolveHarnessLogicalModelCatalog,
  resolveLogicalModelCatalog,
  workerModelInputRefusal,
  workerModelInputRefusalDetail,
} from '../llm/logical-models.js';
import type { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import type { ProviderCredentialConfigured, ProviderRegistry } from '../providers/registry.js';
import type { AgentManifest } from './manifest.js';

/** Blocking setup resolution diagnostic. */
export interface AgentSetupDiagnostic {
  code:
    | 'agent_setup.invalid_default_profile'
    | 'agent_setup.conflicting_skill_versions'
    | 'agent_setup.invalid_reasoning_effort'
    | 'agent_setup.duplicate_credential_requirement'
    | 'agent_setup.missing_credential_binding'
    | 'agent_setup.logical_model_not_allowed'
    | 'agent_setup.logical_model_not_found'
    | 'agent_setup.model_incompatible_inputs'
    | 'agent_setup.gateway_disabled'
    | 'agent_setup.missing_control_binary'
    | 'agent_setup.release_worker_image_missing'
    | 'agent_setup.unsupported_resources'
    | 'agent_setup.unsupported_required_feature';
  message: string;
  severity: 'error';
  agentId: string;
}

/** Exact logical model set recorded into one composed setup and later AEP. */
export interface ResolvedAgentLogicalModels {
  preferredLogicalModelId: string;
  allowed: ResolvedLogicalModel[];
}

/** Agent setup composed for one Workspace, User, profile, and Turn preference. */
export interface ResolvedAgentSetup {
  manifest: ResolvedAgentManifest;
  profileId: string | null;
  logicalModels: ResolvedAgentLogicalModels;
}

/** Composed Agent Manifest whose reusable credential requirements are fully bound. */
export type ResolvedAgentManifest = Omit<AgentManifest, 'sandbox'> & {
  sandbox?: {
    backend?: NonNullable<NonNullable<AgentManifest['sandbox']>['backend']>;
    credentialDeclarations: AgentEnvironmentCredentialDeclaration[];
    filesystem: NonNullable<AgentManifest['sandbox']>['filesystem'];
    network: NonNullable<AgentManifest['sandbox']>['network'];
  };
};

/** Setup resolution result. */
export interface AgentSetupResolveResult {
  diagnostics: AgentSetupDiagnostic[];
  /**
   * Member-facing refusal summary omitting provider profile and native model identifiers
   * (docs/core/mediation.md), or null when setup succeeded without blocking diagnostics.
   */
  productRefusal: string | null;
  /** Typed cause when setup is blocked solely by model availability or input compatibility. */
  unavailableCode: ConversationTargetUnavailableCode | null;
  /** True when an explicit requestedLogicalModelId is missing or outside this Agent's allowlist. */
  requestedModelNotAllowed: boolean;
  /** Effective profile identifier resolved for this Agent even when setup is blocked. */
  profileId: string | null;
  setup: ResolvedAgentSetup | null;
  preferredLogicalModelId: string;
}

/** Inputs required to compose an Agent Manifest without exposing private Gateway routes. */
export interface AgentSetupResolverDependencies {
  providerRegistry: ProviderRegistry;
  gatewayConfig: GatewayConfig;
  modelPresets?: ModelPresetsConfig | null | undefined;
  /** Current network-free subscription supply when its live owner is available. */
  subscriptionAccounts?:
    | Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>
    | undefined;
  /** Current API-key presence without resolving Vault material. */
  providerCredentialConfigured?: ProviderCredentialConfigured | undefined;
  workspaceConfig?: WorkspaceConfig;
  userConfig?: UserConfig;
  workspaceId?: string;
  selectedProfileId?: string | null;
  requestedLogicalModelId?: string | null;
  supportedRequiredFeatures?: readonly string[];
  /** Startup Worker image classification derived once from release-identity.json. */
  releaseWorkerImage: ReleaseWorkerImageResolution;
}

/**
 * Reports the setup owner's resource refusal.
 *
 * This check does not need Gateway supply. Diagnostics can apply it before a
 * catalog check has run.
 */
export function unsupportedAgentResourceDiagnostic(
  config: AgentManifest
): AgentSetupDiagnostic | null {
  if (!config.resources || Object.keys(config.resources).length === 0) return null;
  return {
    agentId: config.id,
    code: 'agent_setup.unsupported_resources',
    message: `Agent ${config.id} declares resource limits that the Worker cannot enforce; leave resources empty or absent.`,
    severity: 'error',
  };
}

/**
 * Resolves the authored logical-model allowlist declaration for an Agent, Profile, and Workspace
 * independently of whether each declared Logical Model currently has live supply.
 * Returns null (fail-closed) when a non-null profileId is no longer declared on the Agent.
 */
export function resolveAgentAllowedLogicalModelsDeclaration(
  config: AgentManifest,
  options?: {
    readonly profileId?: string | null | undefined;
    readonly workspaceConfig?: WorkspaceConfig | undefined;
  }
): 'all' | readonly string[] | null {
  const workspaceBinding = options?.workspaceConfig?.workspace.agents.find(
    (binding) => binding.agentId === config.id
  );
  let profile: NonNullable<AgentManifest['profiles']>[number] | undefined;
  if (options?.profileId) {
    profile = (config.profiles ?? []).find((candidate) => candidate.id === options.profileId);
    if (!profile) return null;
  }
  return (
    workspaceBinding?.allowedLogicalModelIds ??
    profile?.allowedLogicalModelIds ??
    config.models.allowedLogicalModelIds
  );
}

/** Resolves one immutable Agent setup from currently available Server supply plus Workspace and User composition. */
export function resolveAgentSetup(
  config: AgentManifest,
  dependencies: AgentSetupResolverDependencies
): AgentSetupResolveResult {
  const diagnostics: AgentSetupDiagnostic[] = [];
  const productMessages = new WeakMap<AgentSetupDiagnostic, string>();
  const productRefusalOf = (): string | null =>
    diagnostics.length > 0
      ? diagnostics.map((entry) => productMessages.get(entry) ?? entry.message).join(' ')
      : null;
  rejectUnsupportedRequiredFeatures(
    config.id,
    config.requiredFeatures ?? [],
    dependencies,
    diagnostics
  );

  // No Worker backend enforces these limits; match the AEP refusal before reporting readiness.
  const unsupportedResources = unsupportedAgentResourceDiagnostic(config);
  if (unsupportedResources) diagnostics.push(unsupportedResources);

  // On a tagged release, Agents still pointing at the development image cannot run on NanoHost
  // (whether the release omitted/corrupted workerImage.reference or a leftover :dev file survived
  // from an earlier broken start). Source builds and operator-pinned images stay usable.
  if (
    config.runtime.image?.kind === 'reference' &&
    config.runtime.image.ref === DEV_WORKER_IMAGE_REF
  ) {
    const { releaseWorkerImage } = dependencies;
    if (releaseWorkerImage.status === 'missing-in-release') {
      diagnostics.push({
        agentId: config.id,
        code: 'agent_setup.release_worker_image_missing',
        message: releaseWorkerImage.reason,
        severity: 'error',
      });
    } else if (releaseWorkerImage.status === 'pinned' && releaseWorkerImage.releaseTag !== null) {
      diagnostics.push({
        agentId: config.id,
        code: 'agent_setup.release_worker_image_missing',
        message: `Agent ${config.id} still references the development image ${DEV_WORKER_IMAGE_REF}, which cannot run on release ${releaseWorkerImage.releaseTag}. Set runtime.image.ref to ${releaseWorkerImage.reference} or another digest-pinned Worker image.`,
        severity: 'error',
      });
    }
  }

  // AEP construction requires both fixed control paths, regardless of the native adapter.
  for (const name of ['node', 'openkit-worker-shim'] as const) {
    if (!config.runtime.binaries.some((binary) => binary.path === `/usr/local/bin/${name}`)) {
      diagnostics.push({
        agentId: config.id,
        code: 'agent_setup.missing_control_binary',
        message: `Agent ${config.id} must declare the required Worker control binary: ${name}.`,
        severity: 'error',
      });
    }
  }

  const workspaceBinding = dependencies.workspaceConfig?.workspace.agents.find(
    (binding) => binding.agentId === config.id
  );
  const userPreference = dependencies.userConfig?.workspaces.find(
    (preference) => preference.workspaceId === dependencies.workspaceId
  );
  const profileId =
    dependencies.selectedProfileId ??
    userPreference?.profileId ??
    workspaceBinding?.profileId ??
    config.defaultProfileId ??
    null;
  const profile = profileId
    ? (config.profiles ?? []).find((candidate) => candidate.id === profileId)
    : undefined;

  if (profileId && !profile) {
    diagnostics.push({
      agentId: config.id,
      code: 'agent_setup.invalid_default_profile',
      message: `Agent ${config.id} profile ${profileId} is not declared in profiles.`,
      severity: 'error',
    });
  }

  // Typed callers normally arrive through authored-schema validation; raw setup inputs fail closed too.
  if (
    [
      config.models.reasoningEffort,
      ...(config.profiles ?? []).map((candidate) => candidate.reasoningEffort),
    ].some((effort) => effort !== undefined && !ReasoningEffortSchema.safeParse(effort).success)
  ) {
    diagnostics.push({
      agentId: config.id,
      code: 'agent_setup.invalid_reasoning_effort',
      message: `Agent ${config.id} declares an unknown reasoning effort.`,
      severity: 'error',
    });
  }

  const allowedDeclaration =
    workspaceBinding?.allowedLogicalModelIds ??
    profile?.allowedLogicalModelIds ??
    config.models.allowedLogicalModelIds;
  const harnessLoginDeclared =
    config.sandbox?.credentialDeclarations.some(
      (declaration) =>
        declaration.visibility === 'runtime-token' && declaration.consumer === 'codex-login'
    ) ?? false;
  const preferredLogicalModelId =
    dependencies.requestedLogicalModelId ??
    userPreference?.logicalModelId ??
    workspaceBinding?.preferredLogicalModelId ??
    profile?.preferredLogicalModelId ??
    config.models.preferredLogicalModelId;
  const { gatewayConfig } = dependencies;
  const isAllowed =
    allowedDeclaration === 'all' ? undefined : (id: string) => allowedDeclaration.includes(id);
  let resolvedCatalog: ResolvedLogicalModel[] = [];
  let catalog: ResolvedLogicalModel[] = [];
  let catalogFailed = false;
  try {
    if (harnessLoginDeclared) {
      if (config.runtime.adapter !== 'codex') {
        throw new Error('The codex-login consumer requires the Codex runtime adapter.');
      }
      resolvedCatalog = resolveHarnessLogicalModelCatalog(
        gatewayConfig,
        dependencies.providerRegistry,
        allowedDeclaration,
        dependencies.modelPresets ?? null
      );
      catalog = resolvedCatalog;
    } else {
      resolvedCatalog = resolveLogicalModelCatalog(
        gatewayConfig,
        dependencies.providerRegistry,
        dependencies.subscriptionAccounts,
        dependencies.providerCredentialConfigured,
        dependencies.modelPresets ?? null,
        isAllowed
      );
      catalog = resolvedCatalog.filter((model) => hasEligibleModelSupply(model, isAllowed));
    }
  } catch {
    catalogFailed = true;
  }

  const allowedCandidates =
    allowedDeclaration === 'all'
      ? catalog
      : allowedDeclaration.flatMap((id) => {
          const model = catalog.find((candidate) => candidate.id === id);
          if (
            !model &&
            id !== preferredLogicalModelId &&
            !gatewayConfig.logicalModels.some((entry) => entry.id === id)
          ) {
            diagnostics.push({
              agentId: config.id,
              code: 'agent_setup.logical_model_not_found',
              message: `Agent ${config.id} references missing logical model: ${id}.`,
              severity: 'error',
            });
          }
          return model ? [model] : [];
        });
  const preferredResolved = resolvedCatalog.find((model) => model.id === preferredLogicalModelId);
  const refusal = logicalModelRefusal(
    gatewayConfig,
    preferredLogicalModelId,
    allowedDeclaration,
    allowedCandidates.some((model) => model.id === preferredLogicalModelId),
    {
      catalogFailed,
      model: preferredResolved,
      isLogicalModelAllowed: isAllowed,
    }
  );
  let modelUnavailableCode: ConversationTargetUnavailableCode | null = null;
  if (refusal) {
    const awayInputRefusal =
      refusal.code === 'model_away' && preferredResolved
        ? workerModelInputRefusalDetail(preferredResolved, dependencies.providerRegistry, isAllowed)
        : null;
    if (awayInputRefusal !== null) {
      const diagnostic: AgentSetupDiagnostic = {
        agentId: config.id,
        code: 'agent_setup.model_incompatible_inputs',
        message: awayInputRefusal.adminMessage,
        severity: 'error',
      };
      diagnostics.push(diagnostic);
      productMessages.set(diagnostic, awayInputRefusal.memberMessage);
      modelUnavailableCode = 'model_no_text_input';
    } else {
      diagnostics.push({
        agentId: config.id,
        code:
          refusal.missing || catalogFailed
            ? 'agent_setup.logical_model_not_found'
            : !harnessLoginDeclared && !gatewayConfig.enabled
              ? 'agent_setup.gateway_disabled'
              : 'agent_setup.logical_model_not_allowed',
        message: refusal.message,
        severity: 'error',
      });
      modelUnavailableCode = refusal.code;
    }
  } else {
    const preferredModel = allowedCandidates.find((model) => model.id === preferredLogicalModelId);
    if (preferredModel) {
      const inputRefusal = workerModelInputRefusalDetail(
        preferredModel,
        dependencies.providerRegistry,
        isAllowed
      );
      if (inputRefusal !== null) {
        const diagnostic: AgentSetupDiagnostic = {
          agentId: config.id,
          code: 'agent_setup.model_incompatible_inputs',
          message: inputRefusal.adminMessage,
          severity: 'error',
        };
        diagnostics.push(diagnostic);
        productMessages.set(diagnostic, inputRefusal.memberMessage);
        modelUnavailableCode = 'model_no_text_input';
      }
    }
  }
  // Keep only Worker-compatible models in the admitted route set so Assistant-only or disjoint-input
  // models never appear in Worker pickers or fail Worker adapter route checks on a valid model.
  const allowed = allowedCandidates.filter(
    (model) =>
      model.modelParameters !== undefined &&
      workerModelInputRefusal(model, dependencies.providerRegistry, isAllowed) === null
  );

  const skillReferences = [
    ...(config.skills ?? []),
    ...(profile?.skills ?? []),
    ...(workspaceBinding?.skills ?? []),
  ];
  const exactSkillVersions = new Map<string, string>();
  for (const skill of skillReferences) {
    if (skill.digest === undefined) continue;
    const existing = exactSkillVersions.get(skill.id);
    if (existing !== undefined && existing !== skill.digest) {
      diagnostics.push({
        agentId: config.id,
        code: 'agent_setup.conflicting_skill_versions',
        message: `Agent ${config.id} has conflicting exact versions for Skill ${skill.id}.`,
        severity: 'error',
      });
    }
    exactSkillVersions.set(skill.id, skill.digest);
  }

  const credentialDeclarations = resolveCredentialDeclarations(
    config.id,
    mergeById(
      config.sandbox?.credentialDeclarations ?? [],
      workspaceBinding?.sandbox?.credentialDeclarations ?? []
    ),
    workspaceBinding?.credentialBindings ?? [],
    diagnostics
  );

  const unavailableCodeOf = (): ConversationTargetUnavailableCode | null => {
    if (diagnostics.length === 0) return null;
    const isModelDiagnostic = (code: AgentSetupDiagnostic['code']) =>
      code === 'agent_setup.logical_model_not_allowed' ||
      code === 'agent_setup.logical_model_not_found' ||
      code === 'agent_setup.model_incompatible_inputs' ||
      code === 'agent_setup.gateway_disabled';
    if (diagnostics.some((entry) => !isModelDiagnostic(entry.code))) return null;
    return modelUnavailableCode ?? 'model_not_ready';
  };
  const requestedModelNotAllowed = Boolean(
    dependencies.requestedLogicalModelId && refusal?.notAllowed && unavailableCodeOf() !== null
  );

  if (diagnostics.length > 0) {
    return {
      diagnostics,
      productRefusal: productRefusalOf(),
      unavailableCode: unavailableCodeOf(),
      requestedModelNotAllowed,
      profileId,
      setup: null,
      preferredLogicalModelId,
    };
  }

  const manifest = composeManifest(
    config,
    profileId,
    profile,
    workspaceBinding,
    preferredLogicalModelId,
    allowed,
    credentialDeclarations
  );
  // Composition can infer execution requirements from resolved credential declarations.
  rejectUnsupportedRequiredFeatures(
    config.id,
    manifest.requiredFeatures ?? [],
    dependencies,
    diagnostics
  );
  if (diagnostics.length > 0) {
    return {
      diagnostics,
      productRefusal: productRefusalOf(),
      unavailableCode: null,
      requestedModelNotAllowed: false,
      profileId,
      setup: null,
      preferredLogicalModelId,
    };
  }
  manifest.skills = (manifest.skills ?? []).map((skill) => {
    const digest = exactSkillVersions.get(skill.id);
    return digest === undefined ? skill : { ...skill, digest };
  });
  return {
    diagnostics: [],
    productRefusal: null,
    unavailableCode: null,
    requestedModelNotAllowed: false,
    profileId,
    setup: { manifest, profileId, logicalModels: { preferredLogicalModelId, allowed } },
    preferredLogicalModelId,
  };
}

function composeManifest(
  config: AgentManifest,
  profileId: string | null,
  profile: NonNullable<AgentManifest['profiles']>[number] | undefined,
  workspaceBinding: WorkspaceConfig['workspace']['agents'][number] | undefined,
  preferredLogicalModelId: string,
  allowed: ResolvedLogicalModel[],
  credentialDeclarations: AgentEnvironmentCredentialDeclaration[]
): ResolvedAgentManifest {
  const baseSandbox = config.sandbox;
  const workspaceSandbox = workspaceBinding?.sandbox;
  const backend = workspaceSandbox?.backend ?? baseSandbox?.backend;
  const { sandbox: _sandbox, ...base } = config;
  const reasoningEffort = profile?.reasoningEffort ?? config.models.reasoningEffort;
  const composed = {
    ...base,
    ...(credentialDeclarations.some(
      (declaration) =>
        declaration.visibility === 'runtime-token' && declaration.consumer === 'codex-login'
    )
      ? { requiredFeatures: [...new Set([...base.requiredFeatures, 'worker.harness-login.v1'])] }
      : {}),
    ...(profileId ? { defaultProfileId: profileId } : {}),
    mcp: joinToolServers(config, profile, workspaceBinding),
    models: {
      preferredLogicalModelId,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      allowedLogicalModelIds: allowed.map((model) => model.id),
    },
    skills: mergeById(config.skills ?? [], profile?.skills ?? [], workspaceBinding?.skills ?? []),
  };
  if (!baseSandbox && !workspaceSandbox) return composed;
  return {
    ...composed,
    sandbox: {
      ...(backend ? { backend } : {}),
      credentialDeclarations,
      filesystem: mergeById(baseSandbox?.filesystem ?? [], workspaceSandbox?.filesystem ?? []),
      network: resolveAgentSandboxNetwork(baseSandbox, workspaceSandbox),
    },
  };
}

type NamesToolServers = Pick<AgentManifest, 'id' | 'mcp' | 'profiles' | 'defaultProfileId'>;

function joinToolServers(
  agent: Pick<AgentManifest, 'mcp'>,
  profile: NonNullable<AgentManifest['profiles']>[number] | undefined,
  workspaceBinding: WorkspaceConfig['workspace']['agents'][number] | undefined
) {
  return mergeById(agent.mcp ?? [], profile?.mcp ?? [], workspaceBinding?.mcp ?? []);
}

/**
 * The tool servers that one Agent names in a Workspace, by its own file, one of its profiles and the
 * entry of the Workspace. A profile that the Agent does not have any more adds nothing.
 */
export function agentToolServers(
  agent: NamesToolServers,
  profileId: string | null,
  workspaceConfig: WorkspaceConfig | undefined
) {
  return joinToolServers(
    agent,
    agent.profiles?.find(({ id }) => id === profileId),
    workspaceConfig?.workspace.agents.find(({ agentId }) => agentId === agent.id)
  );
}

/**
 * Tells which Agents use a tool server by default in one Workspace, so with the profile that the
 * Workspace gives them. It is no answer about a person, whose own profile wins over the default.
 */
export function defaultToolServerUsers(
  snapshot: WorkspaceSettingsView & {
    readonly agentManifests: readonly (NamesToolServers & Pick<AgentManifest, 'displayName'>)[];
  },
  workspaceId: string
): (serverId: string) => { agentId: string; name: string }[] {
  const workspaceConfig = projectedWorkspaceSettings(snapshot, workspaceId)?.config;
  const agents = snapshot.agentManifests.map((agent) => {
    const entry = workspaceConfig?.workspace.agents.find(({ agentId }) => agentId === agent.id);
    const profileId = entry?.profileId ?? agent.defaultProfileId ?? null;
    const servers = agentToolServers(agent, profileId, workspaceConfig);
    return { agentId: agent.id, name: agent.displayName, servers };
  });
  return (serverId) =>
    agents
      .filter(({ servers }) => servers.some(({ id }) => id === serverId))
      .map(({ agentId, name }) => ({ agentId, name }));
}

/** Applies the same Workspace grant overrides for setup and Git-read preflight. */
export function resolveAgentSandboxNetwork(
  agentSandbox: AgentManifest['sandbox'],
  workspaceSandbox: WorkspaceConfig['workspace']['agents'][number]['sandbox']
) {
  return mergeById(agentSandbox?.network ?? [], workspaceSandbox?.network ?? []);
}

/** Product operations on the Workspace container that an Agent's setup uses under a Goal Plan. */
export type GoalPlanSetupRight = 'vault.use' | 'network.egress';

/**
 * Product operations on the Workspace container that one Agent's setup requires to start
 * (credentials or harness login). Without these in the Plan, the Worker cannot start.
 */
export function resolveAgentRequiredPlanRights(
  config: Pick<AgentManifest, 'id' | 'sandbox'>,
  workspaceBinding?: WorkspaceConfig['workspace']['agents'][number]
): readonly GoalPlanSetupRight[] {
  const declarations = mergeById(
    config.sandbox?.credentialDeclarations ?? [],
    workspaceBinding?.sandbox?.credentialDeclarations ?? []
  );
  const bindingsByRequirement = new Set(
    (workspaceBinding?.credentialBindings ?? []).map((binding) => binding.requirementId)
  );
  const needsVault = declarations.some((declaration) =>
    'vaultGrantId' in declaration
      ? true
      : declaration.required || bindingsByRequirement.has(declaration.requirementId)
  );
  return needsVault ? ['vault.use'] : [];
}

/**
 * Optional Workspace-container rights that one Agent's setup can use when granted by the Plan
 * (`network.egress` for Sandbox egress rules; omitted rules leave the Sandbox offline).
 */
export function resolveAgentOptionalPlanRights(
  config: Pick<AgentManifest, 'id' | 'sandbox'>,
  workspaceBinding?: WorkspaceConfig['workspace']['agents'][number]
): readonly GoalPlanSetupRight[] {
  const usesNetwork =
    resolveAgentSandboxNetwork(config.sandbox, workspaceBinding?.sandbox).length > 0;
  return usesNetwork ? ['network.egress'] : [];
}

type PlanRightSnapshot = WorkspaceSettingsView & {
  readonly agentManifests: readonly Pick<AgentManifest, 'id' | 'sandbox'>[];
};

function findAgentSetupInputs(snapshot: PlanRightSnapshot, workspaceId: string, agentId: string) {
  const manifest = snapshot.agentManifests.find((candidate) => candidate.id === agentId);
  if (!manifest) return null;
  const workspaceBinding = projectedWorkspaceSettings(
    snapshot,
    workspaceId
  )?.config.workspace.agents.find((binding) => binding.agentId === agentId);
  return { manifest, workspaceBinding };
}

/** Resolves `resolveAgentRequiredPlanRights` from a loaded runtime configuration snapshot. */
export function agentRequiredPlanRights(
  snapshot: PlanRightSnapshot,
  workspaceId: string,
  agentId: string
): readonly GoalPlanSetupRight[] {
  const found = findAgentSetupInputs(snapshot, workspaceId, agentId);
  return found ? resolveAgentRequiredPlanRights(found.manifest, found.workspaceBinding) : [];
}

/** Resolves `resolveAgentOptionalPlanRights` from a loaded runtime configuration snapshot. */
export function agentOptionalPlanRights(
  snapshot: PlanRightSnapshot,
  workspaceId: string,
  agentId: string
): readonly GoalPlanSetupRight[] {
  const found = findAgentSetupInputs(snapshot, workspaceId, agentId);
  return found ? resolveAgentOptionalPlanRights(found.manifest, found.workspaceBinding) : [];
}

function resolveCredentialDeclarations(
  agentId: string,
  declarations: readonly (
    | AgentEnvironmentCredentialDeclaration
    | AgentEnvironmentCredentialRequirement
  )[],
  bindings: readonly { requirementId: string; vaultGrantId: string }[],
  diagnostics: AgentSetupDiagnostic[]
): AgentEnvironmentCredentialDeclaration[] {
  const bindingsByRequirement = new Map(
    bindings.map((binding) => [binding.requirementId, binding.vaultGrantId])
  );
  const requirementIds = new Set<string>();
  return declarations.flatMap((declaration) => {
    if ('vaultGrantId' in declaration) return [declaration];

    if (requirementIds.has(declaration.requirementId)) {
      diagnostics.push({
        agentId,
        code: 'agent_setup.duplicate_credential_requirement',
        message: `Agent ${agentId} repeats credential requirement: ${declaration.requirementId}.`,
        severity: 'error',
      });
      return [];
    }
    requirementIds.add(declaration.requirementId);

    const vaultGrantId = bindingsByRequirement.get(declaration.requirementId);
    if (!vaultGrantId) {
      if (declaration.required) {
        diagnostics.push({
          agentId,
          code: 'agent_setup.missing_credential_binding',
          message: `Agent ${agentId} requires Workspace credential binding: ${declaration.requirementId}.`,
          severity: 'error',
        });
      }
      return [];
    }

    const { purpose: _purpose, required: _required, ...resolved } = declaration;
    return [{ ...resolved, vaultGrantId }];
  });
}

function mergeById<T extends { id: string }>(...lists: readonly (readonly T[])[]): T[] {
  const merged = new Map<string, T>();
  for (const list of lists) for (const value of list) merged.set(value.id, value);
  return [...merged.values()];
}

/** True when one resolved logical model has a route the Gateway planner can select. */
function hasEligibleModelSupply(
  model: ResolvedLogicalModel | undefined,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean
): boolean {
  if (!model) return false;
  if (isLogicalModelAllowed && !hasSelectableAvailableLeaf(model, isLogicalModelAllowed)) {
    return false;
  }
  return planLogicalModel(model, [], () => true, {
    ...(isLogicalModelAllowed ? { isLogicalModelAllowed } : {}),
  }).some((selection) => selection.selected);
}

function rejectUnsupportedRequiredFeatures(
  agentId: string,
  requiredFeatures: readonly string[],
  dependencies: AgentSetupResolverDependencies,
  diagnostics: AgentSetupDiagnostic[]
): void {
  const supported = new Set(dependencies.supportedRequiredFeatures ?? []);
  for (const feature of requiredFeatures) {
    if (!supported.has(feature)) {
      diagnostics.push({
        code: 'agent_setup.unsupported_required_feature',
        message: `Agent ${agentId} requires unsupported feature: ${feature}.`,
        severity: 'error',
        agentId,
      });
    }
  }
}
