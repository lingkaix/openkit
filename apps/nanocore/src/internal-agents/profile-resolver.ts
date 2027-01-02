import { isDeepStrictEqual } from 'node:util';
import {
  type GatewayConfig,
  InternalRoleExecutionProfileSchema,
  type InternalRoleProfilesConfig,
  type ModelPresetsConfig,
  type UserConfig,
  type WorkspaceConfig,
} from '@openkit/config-schema';
import type { z } from 'zod';
import {
  hasSelectableAvailableLeaf,
  logicalModelRefusal,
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

/** Shared inputs for internal-role model inspection and resolution. */
export interface InternalRoleModelInput {
  readonly roleId: string;
  /** Absent for a Server-owned role; User Workspace preferences do not apply. */
  readonly workspaceId?: string;
  readonly gatewayConfig: GatewayConfig;
  readonly modelPresets?: ModelPresetsConfig | null | undefined;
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
}

/** The configured choice stays visible even when the role cannot use it. */
export function inspectInternalRoleModel(input: InternalRoleModelInput) {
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

  const configuredPreferredLogicalModelId =
    userRole?.logicalModelId ??
    workspaceRole?.preferredLogicalModelId ??
    profile?.preferredLogicalModelId ??
    input.profilesConfig.defaultLogicalModelId ??
    input.gatewayConfig.defaultLogicalModelId;

  let catalog: ResolvedLogicalModel[] = [];
  let catalogFailed = false;
  try {
    catalog = resolveLogicalModelCatalog(
      input.gatewayConfig,
      input.providerRegistry,
      input.providerSubscriptionAccountManager,
      input.providerCredentialConfigured,
      input.modelPresets ?? null
    );
  } catch {
    catalogFailed = true;
  }
  const hasExplicitRoleSetting =
    input.requestedLogicalModelId !== undefined ||
    selectedProfileId !== undefined ||
    userRole?.logicalModelId !== undefined ||
    workspaceRole?.preferredLogicalModelId !== undefined;
  const requiredCapabilities = profile?.requiredLogicalModelCapabilities ?? [];
  const meetsRequiredCapabilities = (
    model: ResolvedLogicalModel | undefined
  ): model is ResolvedLogicalModel =>
    Boolean(model) &&
    requiredCapabilities.every((capability) => model?.capabilities.includes(capability));
  const admittedIds =
    configuredPreferredLogicalModelId && !(selectedProfileId && !profile)
      ? [
          ...new Set([
            configuredPreferredLogicalModelId,
            ...(profile?.compatibleLogicalModelIds ?? []),
          ]),
        ]
      : [];
  const logicalModels = admittedIds
    .map((id) => catalog.find((model) => model.id === id))
    .filter(meetsRequiredCapabilities);

  let chosenModelId = input.requestedLogicalModelId ?? configuredPreferredLogicalModelId ?? null;
  // Only an unset shipped role can use its shipped fallback. Keep its name even without supply.
  if (
    !hasExplicitRoleSetting &&
    isUntouchedShippedRoleDefault(profile) &&
    chosenModelId !== 'core'
  ) {
    const preferred = catalog.find((model) => model.id === chosenModelId);
    if (preferred?.preset && !preferred.preset.missingPreset && preferred.routes.length === 0) {
      chosenModelId = 'core';
    }
  }
  const logicalModel = logicalModels.find((model) => model.id === chosenModelId);
  const refusal = logicalModelRefusal(
    input.gatewayConfig,
    chosenModelId,
    admittedIds,
    !!logicalModel && hasSelectableAvailableLeaf(logicalModel),
    {
      catalogFailed,
      model: logicalModel,
    }
  );
  return {
    profile,
    logicalModels,
    chosenModelId,
    unavailableCode: refusal?.code ?? null,
    unavailableReason: refusal?.message ?? null,
    requestedModelNotAllowed: Boolean(input.requestedLogicalModelId && refusal?.notAllowed),
    selection: logicalModel ? { profile, logicalModel, logicalModels } : null,
  };
}

/** An admitted profile pins its contract even if its routes are temporarily offline. */
export function resolveInternalRoleProfile(
  input: InternalRoleModelInput
): ResolvedInternalRoleProfile | null {
  return inspectInternalRoleModel(input).selection;
}
