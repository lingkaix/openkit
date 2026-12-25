import {
  type GatewayShippedTierId,
  resolveProviderSubscriptionFamily,
} from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import type { ProviderProfile } from '../config/providers-loader.js';
import {
  isProviderProfileDispatchable,
  readProviderAdapterId,
} from '../providers/profile-capabilities.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { matchesOfficialProviderBaseUrl } from './stock-providers.js';

/** One ordered shipped-tier candidate entry (`apps/nanocore/src/llm/shipped-model-tiers.ts` shape). */
export interface ShippedTierEntry {
  readonly provider: string;
  readonly model: string;
}

/** Complete ordered shipped-tier table keyed by the four closed shipped tier IDs. */
export type ShippedModelTierTable = Readonly<
  Record<GatewayShippedTierId, readonly ShippedTierEntry[]>
>;

/**
 * Fallback empty shipped-tier table used until `apps/nanocore/src/llm/shipped-model-tiers.ts`
 * (owned by first-run-defaults-1218) lands on dev.
 */
export const EMPTY_SHIPPED_MODEL_TIERS: ShippedModelTierTable = {
  pro: [],
  core: [],
  flash: [],
  lite: [],
};

/** One concrete route member computed on read for `routes: "shipped"`. */
export interface ShippedExpandedMember {
  readonly id: string;
  readonly providerProfileId: string;
  readonly providerModel: string;
}

/** Computed read-time expansion of one `routes: "shipped"` logical model. */
export interface ShippedTierExpansion {
  readonly tierId: GatewayShippedTierId;
  readonly members: readonly ShippedExpandedMember[];
  /** Deduplicated ordered list of provider keys looked for in the shipped tier table. */
  readonly lookedForProviders: readonly string[];
  /** Human-readable explanation when `members` is empty (Format Condition 3). */
  readonly emptyReason?: string | undefined;
}

/** Classification of whether one Provider Profile may serve a shipped tier (A-MED-41). */
export type ShippedProfileEligibility =
  | {
      readonly eligible: true;
      readonly provider: string;
      readonly isSubscription: boolean;
    }
  | { readonly eligible: false };

/**
 * Checks A-MED-41 and Format Condition 2: only connected Provider Profiles at their official
 * endpoint may serve a shipped tier selection. Custom, local, local-backend, and non-official
 * endpoint profiles are always excluded so prompts reach them only through authored route members.
 */
export function classifyShippedProfileEligibility(
  profile: ProviderProfile,
  options?: { readonly requireSubscriptionAccountSlot?: boolean }
): ShippedProfileEligibility {
  if (profile.kind === 'custom' || profile.kind === 'local') {
    return { eligible: false };
  }
  if (profile.extensions?.openkit?.localBackend !== undefined) {
    return { eligible: false };
  }
  if (!isProviderProfileDispatchable(profile)) {
    return { eligible: false };
  }

  let subscriptionFamily: ReturnType<typeof resolveProviderSubscriptionFamily> = null;
  try {
    subscriptionFamily = resolveProviderSubscriptionFamily(profile);
  } catch {
    subscriptionFamily = null;
  }
  const accountSlotId = profile.extensions?.openkit?.subscriptionAccount?.accountSlotId;
  const requireSlot = options?.requireSubscriptionAccountSlot ?? true;
  if (profile.kind === 'oauth') {
    if (
      subscriptionFamily !== null &&
      (!requireSlot || accountSlotId !== undefined) &&
      profile.secretRef === undefined &&
      profile.baseUrl === undefined
    ) {
      return { eligible: true, provider: subscriptionFamily, isSubscription: true };
    }
    return { eligible: false };
  }

  const adapterId = readProviderAdapterId(profile);
  if (!matchesOfficialProviderBaseUrl(adapterId, profile.baseUrl)) {
    return { eligible: false };
  }
  return { eligible: true, provider: adapterId, isSubscription: false };
}

/**
 * Matches one shipped tier entry model against a profile's explicit model list.
 * Matches exact string first (preserving maker prefixes such as OpenRouter `anthropic/...`),
 * then `<provider>/<entry.model>` (e.g. `openai-codex/gpt-5.4`). Unlisted models return null.
 */
export function matchShippedProfileModel(
  profile: ProviderProfile,
  provider: string,
  entryModel: string
): string | null {
  if (profile.models.includes(entryModel)) return entryModel;
  const prefixed = `${provider}/${entryModel}`;
  if (profile.models.includes(prefixed)) return prefixed;
  return null;
}

/**
 * Computes the read-time ordered concrete routes for a `routes: "shipped"` logical model
 * without rewriting authored configuration.
 */
export function expandShippedTierRoutes(
  input: {
    readonly tierId: GatewayShippedTierId;
    readonly providers: ProviderRegistry;
    readonly isProfileConnected: (profile: ProviderProfile) => boolean;
    readonly isModelDispatchable: (profile: ProviderProfile, providerModel: string) => boolean;
    readonly doesModelFit?:
      | ((profile: ProviderProfile, providerModel: string) => boolean)
      | undefined;
    readonly requireSubscriptionAccountSlot?: boolean | undefined;
  },
  table: ShippedModelTierTable = EMPTY_SHIPPED_MODEL_TIERS
): ShippedTierExpansion {
  const entries = table[input.tierId];
  const lookedForProviders: string[] = [];
  const seenProviders = new Set<string>();
  for (const entry of entries) {
    if (!seenProviders.has(entry.provider)) {
      seenProviders.add(entry.provider);
      lookedForProviders.push(entry.provider);
    }
  }

  const eligibleProfiles: Array<{
    readonly profile: ProviderProfile;
    readonly provider: string;
    readonly isSubscription: boolean;
  }> = [];
  for (const profile of input.providers.list()) {
    const eligibility = classifyShippedProfileEligibility(
      profile,
      input.requireSubscriptionAccountSlot === undefined
        ? undefined
        : { requireSubscriptionAccountSlot: input.requireSubscriptionAccountSlot }
    );
    if (!eligibility.eligible) continue;
    if (!input.isProfileConnected(profile)) continue;
    eligibleProfiles.push({
      profile,
      provider: eligibility.provider,
      isSubscription: eligibility.isSubscription,
    });
  }

  const members: ShippedExpandedMember[] = [];
  const seenTargets = new Set<string>();
  const skippedForContextLimits: string[] = [];
  const seenSkipped = new Set<string>();
  for (const entry of entries) {
    const matches: Array<{
      readonly profile: ProviderProfile;
      readonly providerModel: string;
      readonly isSubscription: boolean;
    }> = [];
    for (const candidate of eligibleProfiles) {
      if (candidate.provider !== entry.provider) continue;
      const matchedModel = matchShippedProfileModel(candidate.profile, entry.provider, entry.model);
      if (matchedModel === null) continue;
      if (!input.isModelDispatchable(candidate.profile, matchedModel)) continue;
      if (input.doesModelFit && !input.doesModelFit(candidate.profile, matchedModel)) {
        const skippedLabel = `${candidate.profile.id}/${matchedModel}`;
        if (!seenSkipped.has(skippedLabel)) {
          seenSkipped.add(skippedLabel);
          skippedForContextLimits.push(skippedLabel);
        }
        continue;
      }
      matches.push({
        profile: candidate.profile,
        providerModel: matchedModel,
        isSubscription: candidate.isSubscription,
      });
    }

    // Cost order: included subscription accounts come strictly before per-call API key profiles,
    // with deterministic profile-id order within each billing class.
    matches.sort((left, right) => {
      if (left.isSubscription !== right.isSubscription) {
        return left.isSubscription ? -1 : 1;
      }
      return compareCodeUnits(left.profile.id, right.profile.id);
    });

    for (const match of matches) {
      const targetKey = `${match.profile.id}\0${match.providerModel}`;
      if (seenTargets.has(targetKey)) continue;
      seenTargets.add(targetKey);
      members.push({
        id: `shipped:${match.profile.id}:${match.providerModel}`,
        providerProfileId: match.profile.id,
        providerModel: match.providerModel,
      });
    }
  }

  const emptyReason =
    members.length > 0
      ? undefined
      : skippedForContextLimits.length > 0
        ? `Connected official provider candidates (${skippedForContextLimits.join(', ')}) do not fit the context compaction threshold for shipped ${input.tierId}; no other connected official provider among ${lookedForProviders.join(', ')} lists a usable shipped ${input.tierId} model.`
        : lookedForProviders.length > 0
          ? `No connected official provider among ${lookedForProviders.join(', ')} lists a shipped ${input.tierId} model.`
          : `No shipped tier entries are defined for ${input.tierId}.`;

  return {
    tierId: input.tierId,
    members,
    lookedForProviders,
    ...(emptyReason === undefined ? {} : { emptyReason }),
  };
}
