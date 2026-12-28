import type { PresetEntryUnusedReason } from '@openkit/app-api-schemas';
import {
  canonicalPresetModel,
  type GatewayPresetTierId,
  type ModelPresetsConfig,
  resolveProviderSubscriptionFamily,
  SUBSCRIPTION_PAID_VENDOR_PAIRS,
} from '@openkit/config-schema';
import { compareCodeUnits } from '@openkit/protocol';
import type { ProviderProfile } from '../config/providers-loader.js';
import {
  isProviderProfileDispatchable,
  readProviderAdapterId,
} from '../providers/profile-capabilities.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { matchesOfficialProviderBaseUrl } from './stock-providers.js';

/** Single observed supply state of one eligible official profile for preset expansion. */
export type PresetProfileSupply =
  | { readonly state: 'available' }
  | { readonly state: 'transient'; readonly unavailableReason: string }
  | { readonly state: 'unavailable' };

/** One concrete route member computed on read for `routes: "preset"`. */
export interface PresetExpandedMember {
  readonly id: string;
  readonly providerProfileId: string;
  readonly providerModel: string;
  readonly available: boolean;
  readonly unavailableReason: string | null;
}

/** Per-entry status computed in the exact same pass that builds active preset routes. */
export interface PresetEntryDiagnostic {
  readonly provider: string;
  readonly model: string;
  readonly status: 'active' | 'unused';
  readonly reason?: PresetEntryUnusedReason | undefined;
}

/** Computed read-time expansion of one `routes: "preset"` logical model. */
export interface PresetTierExpansion {
  readonly tierId: GatewayPresetTierId;
  readonly members: readonly PresetExpandedMember[];
  /** Deduplicated ordered list of provider keys looked for in the authored preset tier. */
  readonly lookedForProviders: readonly string[];
  /** Per-entry active/unused status from the same pass that builds `members`. */
  readonly presetEntries: readonly PresetEntryDiagnostic[];
  /** True when `DATA_ROOT/config/model-presets.jsonc` is absent. */
  readonly missingPreset: boolean;
  /** Human-readable explanation when `members` is empty. */
  readonly emptyReason?: string | undefined;
}

/** Classification of whether one Provider Profile may serve a preset tier (A-MED-41). */
export type PresetProfileEligibility =
  | {
      readonly eligible: true;
      readonly provider: string;
      readonly isSubscription: boolean;
    }
  | { readonly eligible: false };

const UNUSED_REASON_RANK: Readonly<Record<PresetEntryUnusedReason, number>> = {
  provider_not_connected: 1,
  provider_non_official_endpoint: 2,
  model_not_listed: 3,
  model_context_unknown: 4,
  model_context_too_small: 5,
  provider_temporarily_unavailable: 6,
};

function closerReason(
  current: PresetEntryUnusedReason,
  candidate: PresetEntryUnusedReason
): PresetEntryUnusedReason {
  return UNUSED_REASON_RANK[candidate] > UNUSED_REASON_RANK[current] ? candidate : current;
}

/**
 * Checks A-MED-41: only connected Provider Profiles at their official endpoint may serve a preset
 * tier selection. Custom, local, local-backend, and non-official endpoint profiles are always
 * excluded so prompts reach them only through authored route members.
 */
export function classifyPresetProfileEligibility(
  profile: ProviderProfile,
  options?: { readonly requireSubscriptionAccountSlot?: boolean }
): PresetProfileEligibility {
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
 * Identifies which provider key a profile targets even when ineligible (non-official endpoint,
 * custom/local kind, or oauth with custom baseUrl) so unused diagnostics can report
 * `provider_non_official_endpoint` accurately.
 */
function profileTargetProviderKey(profile: ProviderProfile): string {
  if (profile.kind === 'oauth') {
    try {
      const family = resolveProviderSubscriptionFamily(profile);
      if (family !== null) return family;
    } catch {
      // Fall through to adapter id.
    }
  }
  return readProviderAdapterId(profile);
}

/**
 * Matches one preset entry model against a profile's explicit model list.
 * Matches exact string first (preserving maker prefixes such as OpenRouter `anthropic/...`),
 * then `<provider>/<canonical>` and bare `<canonical>`. Unlisted models return null.
 */
export function matchPresetProfileModel(
  profile: ProviderProfile,
  provider: string,
  entryModel: string
): string | null {
  if (profile.models.includes(entryModel)) return entryModel;
  const canonical = canonicalPresetModel(provider, entryModel);
  if (canonical !== entryModel && profile.models.includes(canonical)) return canonical;
  const prefixed = `${provider}/${canonical}`;
  if (profile.models.includes(prefixed)) return prefixed;
  return null;
}

/** Canonical vendor+model identity used for defense-in-depth subscription-before-paid ordering. */
function billingGroupKey(provider: string, entryModel: string): string {
  const paidVendor = Object.hasOwn(SUBSCRIPTION_PAID_VENDOR_PAIRS, provider)
    ? SUBSCRIPTION_PAID_VENDOR_PAIRS[provider]!
    : provider;
  const bare = canonicalPresetModel(provider, entryModel);
  return `${paidVendor}\0${bare}`;
}

/**
 * Computes the read-time ordered concrete routes and per-entry diagnostics for a `routes: "preset"`
 * logical model from the server's authored `model-presets.jsonc` without rewriting configuration
 * and without any fallback model list in code.
 */
export function expandPresetTierRoutes(input: {
  readonly tierId: GatewayPresetTierId;
  readonly modelPresets: ModelPresetsConfig | null;
  readonly providers: ProviderRegistry;
  readonly inspectProfileSupply: (profile: ProviderProfile) => PresetProfileSupply;
  readonly isModelDispatchable: (profile: ProviderProfile, providerModel: string) => boolean;
  readonly doesModelFit?:
    | ((profile: ProviderProfile, providerModel: string) => boolean)
    | undefined;
  readonly requireSubscriptionAccountSlot?: boolean | undefined;
}): PresetTierExpansion {
  if (input.modelPresets === null) {
    return {
      tierId: input.tierId,
      members: [],
      lookedForProviders: [],
      presetEntries: [],
      missingPreset: true,
      emptyReason: `Model preset file DATA_ROOT/config/model-presets.jsonc is missing for tier ${input.tierId}. Create DATA_ROOT/config/model-presets.jsonc or configure explicit routes in DATA_ROOT/config/gateway.jsonc.`,
    };
  }

  const entries = input.modelPresets.tiers[input.tierId];
  const lookedForProviders: string[] = [];
  const seenProviders = new Set<string>();
  for (const entry of entries) {
    if (!seenProviders.has(entry.provider)) {
      seenProviders.add(entry.provider);
      lookedForProviders.push(entry.provider);
    }
  }

  const allProfiles = input.providers.list();
  const eligibleProfiles: Array<{
    readonly profile: ProviderProfile;
    readonly provider: string;
    readonly isSubscription: boolean;
    readonly supply: Exclude<PresetProfileSupply, { readonly state: 'unavailable' }>;
  }> = [];
  const nonOfficialProviders = new Set<string>();

  for (const profile of allProfiles) {
    const eligibility = classifyPresetProfileEligibility(
      profile,
      input.requireSubscriptionAccountSlot === undefined
        ? undefined
        : { requireSubscriptionAccountSlot: input.requireSubscriptionAccountSlot }
    );
    if (!eligibility.eligible) {
      if (isProviderProfileDispatchable(profile)) {
        nonOfficialProviders.add(profileTargetProviderKey(profile));
      }
      continue;
    }
    const supply = input.inspectProfileSupply(profile);
    if (supply.state === 'unavailable') continue;
    eligibleProfiles.push({
      profile,
      provider: eligibility.provider,
      isSubscription: eligibility.isSubscription,
      supply,
    });
  }

  const rawMembers: Array<{
    readonly member: PresetExpandedMember;
    readonly isSubscription: boolean;
    readonly billingKey: string;
  }> = [];
  const presetEntries: PresetEntryDiagnostic[] = [];
  const seenTargets = new Set<string>();
  const skippedForContextLimits: string[] = [];
  const seenSkipped = new Set<string>();

  for (const entry of entries) {
    const matches: Array<{
      readonly profile: ProviderProfile;
      readonly providerModel: string;
      readonly isSubscription: boolean;
      readonly supply: Exclude<PresetProfileSupply, { readonly state: 'unavailable' }>;
    }> = [];
    let hasServingMatch = false;
    let bestUnusedReason: PresetEntryUnusedReason = nonOfficialProviders.has(entry.provider)
      ? 'provider_non_official_endpoint'
      : 'provider_not_connected';

    for (const candidate of eligibleProfiles) {
      if (candidate.provider !== entry.provider) continue;
      const matchedModel = matchPresetProfileModel(candidate.profile, entry.provider, entry.model);
      if (matchedModel === null) {
        bestUnusedReason = closerReason(bestUnusedReason, 'model_not_listed');
        continue;
      }
      if (!input.isModelDispatchable(candidate.profile, matchedModel)) {
        bestUnusedReason = closerReason(bestUnusedReason, 'model_context_unknown');
        continue;
      }
      if (input.doesModelFit && !input.doesModelFit(candidate.profile, matchedModel)) {
        bestUnusedReason = closerReason(bestUnusedReason, 'model_context_too_small');
        const skippedLabel = `${candidate.profile.id}/${matchedModel}`;
        if (!seenSkipped.has(skippedLabel)) {
          seenSkipped.add(skippedLabel);
          skippedForContextLimits.push(skippedLabel);
        }
        continue;
      }
      if (candidate.supply.state === 'available') {
        hasServingMatch = true;
      } else {
        bestUnusedReason = closerReason(bestUnusedReason, 'provider_temporarily_unavailable');
      }
      matches.push({
        profile: candidate.profile,
        providerModel: matchedModel,
        isSubscription: candidate.isSubscription,
        supply: candidate.supply,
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

    if (hasServingMatch) {
      presetEntries.push({
        provider: entry.provider,
        model: entry.model,
        status: 'active',
      });
    } else {
      presetEntries.push({
        provider: entry.provider,
        model: entry.model,
        status: 'unused',
        reason: bestUnusedReason,
      });
    }

    const groupKey = billingGroupKey(entry.provider, entry.model);
    for (const match of matches) {
      const targetKey = `${match.profile.id}\0${match.providerModel}`;
      if (seenTargets.has(targetKey)) continue;
      seenTargets.add(targetKey);
      rawMembers.push({
        member: {
          id: `preset:${match.profile.id}:${match.providerModel}`,
          providerProfileId: match.profile.id,
          providerModel: match.providerModel,
          available: match.supply.state === 'available',
          unavailableReason:
            match.supply.state === 'available' ? null : match.supply.unavailableReason,
        },
        isSubscription: match.isSubscription,
        billingKey: groupKey,
      });
    }
  }

  // Defense-in-depth: guarantee subscription members precede paid members for the same canonical
  // vendor+model even if an in-memory preset bypassed schema admission, preserving unrelated order.
  const ordered = rawMembers.slice();
  const earliestPaidByGroup = new Map<string, number>();
  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!;
    if (!item.isSubscription) {
      if (!earliestPaidByGroup.has(item.billingKey)) {
        earliestPaidByGroup.set(item.billingKey, i);
      }
      continue;
    }
    const paidIdx = earliestPaidByGroup.get(item.billingKey);
    if (paidIdx !== undefined && paidIdx < i) {
      ordered.splice(i, 1);
      ordered.splice(paidIdx, 0, item);
      for (const [key, idx] of earliestPaidByGroup.entries()) {
        if (idx >= paidIdx && idx < i) {
          earliestPaidByGroup.set(key, idx + 1);
        }
      }
    }
  }
  const members = ordered.map((item) => item.member);

  const emptyReason =
    members.length > 0
      ? undefined
      : skippedForContextLimits.length > 0
        ? `None of the connected models for ${input.tierId} has a large enough context: ${skippedForContextLimits.join(', ')}. Connect one of these providers: ${lookedForProviders.join(', ')}. Or lower the compaction threshold of ${input.tierId}.`
        : lookedForProviders.length > 0
          ? `No connected official provider among ${lookedForProviders.join(', ')} lists a preset ${input.tierId} model.`
          : `No preset tier entries are defined for ${input.tierId} in DATA_ROOT/config/model-presets.jsonc.`;

  return {
    tierId: input.tierId,
    members,
    lookedForProviders,
    presetEntries,
    missingPreset: false,
    ...(emptyReason === undefined ? {} : { emptyReason }),
  };
}
