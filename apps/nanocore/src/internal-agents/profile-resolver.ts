import type {
  GatewayConfig,
  InternalRoleExecutionProfileSchema,
  InternalRoleProfilesConfig,
  UserConfig,
  WorkspaceConfig,
} from '@openkit/config-schema';
import type { z } from 'zod';
import {
  hasSelectableAvailableLeaf,
  type ResolvedLogicalModel,
  resolveLogicalModelCatalog,
} from '../llm/logical-models.js';
import type { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import type { ProviderCredentialConfigured, ProviderRegistry } from '../providers/registry.js';

type InternalRoleProfile = z.infer<typeof InternalRoleExecutionProfileSchema>;

/** Fully resolved internal-role profile and logical-model contract. */
export interface ResolvedInternalRoleProfile {
  readonly profile: InternalRoleProfile | null;
  readonly logicalModel: ResolvedLogicalModel;
  readonly logicalModels: readonly ResolvedLogicalModel[];
}

/** Resolves one role using explicit, User, Workspace, Server-profile, then Gateway preferences. */
export function resolveInternalRoleProfile(input: {
  readonly roleId: string;
  /** Absent for a Server-owned role; User Workspace preferences do not apply. */
  readonly workspaceId?: string;
  readonly gatewayConfig: GatewayConfig;
  readonly profilesConfig: InternalRoleProfilesConfig;
  readonly providerRegistry: ProviderRegistry;
  /** Current network-free subscription supply for this role call. */
  readonly providerSubscriptionAccountManager?:
    | Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>
    | undefined;
  /** Current API-key presence without resolving Vault material. */
  readonly providerCredentialConfigured?: ProviderCredentialConfigured | undefined;
  readonly requestedLogicalModelId?: string;
  readonly userConfig?: UserConfig;
  readonly workspaceConfig?: WorkspaceConfig;
}): ResolvedInternalRoleProfile | null {
  const userRole = input.userConfig?.workspaces
    .find((workspace) => workspace.workspaceId === input.workspaceId)
    ?.internalRoles.find((role) => role.roleId === input.roleId);
  const workspaceRole = input.workspaceConfig?.workspace.internalRoles.find(
    (role) => role.roleId === input.roleId
  );
  const selectedProfileId = userRole?.profileId ?? workspaceRole?.profileId;
  const roleProfiles = input.profilesConfig.profiles.filter(
    (profile) => profile.roleId === input.roleId
  );
  const profile = selectedProfileId
    ? (input.profilesConfig.profiles.find(
        (candidate) => candidate.id === selectedProfileId && candidate.roleId === input.roleId
      ) ?? null)
    : roleProfiles.length === 1
      ? (roleProfiles[0] ?? null)
      : null;
  if (selectedProfileId && !profile) {
    return null;
  }

  const configuredPreferredLogicalModelId =
    userRole?.logicalModelId ??
    workspaceRole?.preferredLogicalModelId ??
    profile?.preferredLogicalModelId ??
    input.profilesConfig.defaultLogicalModelId ??
    input.gatewayConfig.defaultLogicalModelId;
  if (!configuredPreferredLogicalModelId) {
    return null;
  }

  const hasExplicitRoleModel =
    input.requestedLogicalModelId !== undefined ||
    userRole?.logicalModelId !== undefined ||
    workspaceRole?.preferredLogicalModelId !== undefined;
  const meetsRequiredCapabilities = (
    model: ResolvedLogicalModel | undefined
  ): model is ResolvedLogicalModel =>
    Boolean(model) &&
    (profile?.requiredLogicalModelCapabilities ?? []).every((capability) =>
      model?.capabilities.includes(capability)
    );
  const catalog = resolveLogicalModelCatalog(
    input.gatewayConfig,
    input.providerRegistry,
    input.providerSubscriptionAccountManager,
    input.providerCredentialConfigured
  );
  const admittedIds = [
    configuredPreferredLogicalModelId,
    ...(profile?.compatibleLogicalModelIds ?? []),
  ];
  const logicalModels = [...new Set(admittedIds)]
    .map((id) => catalog.find((model) => model.id === id))
    .filter(meetsRequiredCapabilities);

  if (input.requestedLogicalModelId !== undefined) {
    const requested = logicalModels.find((model) => model.id === input.requestedLogicalModelId);
    return requested ? { logicalModel: requested, logicalModels, profile } : null;
  }

  const preferredModel = logicalModels.find(
    (model) => model.id === configuredPreferredLogicalModelId
  );
  if (preferredModel && hasSelectableAvailableLeaf(preferredModel)) {
    return { logicalModel: preferredModel, logicalModels, profile };
  }

  // A role that nobody explicitly pinned takes `core` when its own preset has no available supply.
  if (!hasExplicitRoleModel && configuredPreferredLogicalModelId !== 'core') {
    const fallbackCore =
      logicalModels.find((model) => model.id === 'core') ??
      (profile === null
        ? catalog.find((model) => model.id === 'core' && meetsRequiredCapabilities(model))
        : undefined);
    if (fallbackCore && hasSelectableAvailableLeaf(fallbackCore)) {
      const modelsWithFallback = logicalModels.some((model) => model.id === fallbackCore.id)
        ? logicalModels
        : [...logicalModels, fallbackCore];
      return { logicalModel: fallbackCore, logicalModels: modelsWithFallback, profile };
    }
  }

  return preferredModel ? { logicalModel: preferredModel, logicalModels, profile } : null;
}
