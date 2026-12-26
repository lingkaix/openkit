import { isDeepStrictEqual } from 'node:util';
import {
  type GatewayConfig,
  InternalRoleExecutionProfileSchema,
  type InternalRoleProfilesConfig,
  type UserConfig,
  type WorkspaceConfig,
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

/**
 * Canonical shipped built-in role profiles matching `data-templates/config/internal-role-profiles.jsonc`.
 * Mechanically verified against the template in `shipped-templates.test.ts` so fallback recognizes an
 * untouched shipped default by its exact content rather than guessing who did not author a choice.
 */
export const SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES: readonly InternalRoleProfile[] = Object.freeze(
  [
    InternalRoleExecutionProfileSchema.parse({
      id: 'assistant-default',
      roleId: 'assistant',
      preferredLogicalModelId: 'core',
      compatibleLogicalModelIds: ['pro', 'flash', 'lite'],
      requiredLogicalModelCapabilities: ['chat-completions'],
    }),
    InternalRoleExecutionProfileSchema.parse({
      id: 'knowledge-manager-default',
      roleId: 'knowledge-manager',
      preferredLogicalModelId: 'flash',
      compatibleLogicalModelIds: ['core'],
      requiredLogicalModelCapabilities: ['responses', 'tool-calling'],
      limits: {
        maxModelTurns: 8,
        maxToolCalls: 24,
        deadlineMs: 300_000,
      },
    }),
  ]
);

function isUntouchedShippedRoleDefault(profile: InternalRoleProfile | null): boolean {
  if (!profile) return false;
  return SHIPPED_DEFAULT_INTERNAL_ROLE_PROFILES.some((shipped) =>
    isDeepStrictEqual(profile, shipped)
  );
}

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

  const hasExplicitRoleSetting =
    input.requestedLogicalModelId !== undefined ||
    selectedProfileId !== undefined ||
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

  const declaredPreferred = input.gatewayConfig.logicalModels.find(
    (model) => model.id === configuredPreferredLogicalModelId
  );
  const catalogPreferred = catalog.find((model) => model.id === configuredPreferredLogicalModelId);
  const isEmptyShippedPreset =
    declaredPreferred?.routes === 'shipped' &&
    catalogPreferred !== undefined &&
    catalogPreferred.shipped !== undefined &&
    catalogPreferred.routes.length === 0;

  // Only an untouched shipped role default may fall back to `core` when its shipped preset has zero
  // computed routes and no User, Workspace, or call-level override is present. Server-authored profiles
  // (including edited built-in profiles), authored route lists (`routes: []`), missing capabilities,
  // and explicit choices stay untouched so a written preference never silently switches providers.
  if (
    !hasExplicitRoleSetting &&
    isUntouchedShippedRoleDefault(profile) &&
    isEmptyShippedPreset &&
    configuredPreferredLogicalModelId !== 'core'
  ) {
    const fallbackCore = logicalModels.find((model) => model.id === 'core');
    if (fallbackCore && hasSelectableAvailableLeaf(fallbackCore)) {
      return { logicalModel: fallbackCore, logicalModels, profile };
    }
  }

  return preferredModel ? { logicalModel: preferredModel, logicalModels, profile } : null;
}
