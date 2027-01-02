import { createRequire } from 'node:module';
import type {
  ProviderModelDiagnostic,
  RouteUnavailableReasonSchema,
} from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentLlmModelParameters,
  AgentEnvironmentLlmModelParametersSchema,
  type GatewayConfig,
  type GatewayLogicalModel,
  type GatewayPresetTierId,
  type GatewayRoutingStrategy,
  isGatewayConcreteRouteMember,
  isGatewayLogicalRouteMember,
  isGatewayPresetTierId,
  type ModelPresetsConfig,
  resolveProviderSubscriptionFamily,
} from '@openkit/config-schema';
import { REASONING_EFFORT_LEVELS, type ReasoningEffort } from '@openkit/protocol';
import type { ProviderProfile } from '../config/providers-loader.js';
import { type LocalBackendId, type LocalSupply, probeLocalSupply } from '../local-ai/supply.js';
import {
  gatewayCapabilitiesForProfile,
  isProviderProfileDispatchable,
  providerRequiresCredentials,
} from '../providers/profile-capabilities.js';
import type { ProviderCredentialConfigured, ProviderRegistry } from '../providers/registry.js';
import {
  modelOutputReserveTokens,
  UNSTATED_MODEL_OUTPUT_TOKENS,
} from './model-request-admission.js';
import {
  expandPresetTierRoutes,
  type PresetEntryDiagnostic,
  type PresetTierExpansion,
} from './preset-tier-expansion.js';
import type { classifyProviderSubscriptionAccountPair } from './provider-subscription-account-record.js';
import type { ProviderSubscriptionAccountManager } from './provider-subscription-accounts.js';

interface ModelsDevModel {
  readonly family?: string;
  readonly attachment?: boolean;
  readonly reasoning?: boolean;
  /** Pinned control shapes; budget controls do not contribute ordered effort levels. */
  readonly reasoning_options?: readonly (
    | { readonly type: 'toggle' }
    | { readonly type: 'effort'; readonly values: readonly string[] }
    | { readonly type: 'budget_tokens'; readonly min?: number; readonly max?: number }
  )[];
  readonly tool_call?: boolean;
  readonly temperature?: boolean;
  readonly modalities?: { readonly input?: readonly string[]; readonly output?: readonly string[] };
  readonly limit?: { readonly context?: number; readonly output?: number };
  readonly cost?: {
    readonly input?: number;
    readonly output?: number;
    readonly cache_read?: number;
    readonly cache_write?: number;
  };
}

/** Known adapter USD rates after authored, catalog, and real stock inherit. */
export interface AdapterCostRates {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** Catalog plus authored operational metadata for one native model id. */
export interface EffectiveModelMetadata {
  readonly family?: string;
  readonly attachment?: boolean;
  readonly reasoning?: boolean;
  /** Effective replacement array of supported models.dev control shapes. */
  readonly reasoning_options?: readonly (
    | { readonly type: 'toggle' }
    | { readonly type: 'effort'; readonly values: readonly string[] }
  )[];
  readonly tool_call?: boolean;
  readonly temperature?: boolean;
  readonly modalities?: { readonly input?: readonly string[]; readonly output?: readonly string[] };
  readonly limit?: { readonly context?: number; readonly output?: number };
  readonly cost?: {
    readonly input?: number;
    readonly output?: number;
    readonly cache_read?: number;
    readonly cache_write?: number;
  };
}

interface ModelsDevProvider {
  readonly models?: Readonly<Record<string, ModelsDevModel>>;
}

const loadModelsDevCatalogJson = createRequire(import.meta.url);
let cachedCatalog: Readonly<Record<string, ModelsDevProvider>> | undefined;

/** The present catalog, and the last known facts of the models that it does not list any more. */
function getModelsDevCatalog(): Readonly<Record<string, ModelsDevProvider>> {
  if (cachedCatalog) return cachedCatalog;
  const [current, retired] = [
    '@openkit/models-dev-catalog/snapshots/2026-12-25/api.json',
    '@openkit/models-dev-catalog/snapshots/2026-12-25/retired.json',
  ].map((path) => loadModelsDevCatalogJson(path) as Record<string, ModelsDevProvider>);
  const catalog = { ...current };
  for (const [providerId, { models }] of Object.entries(retired!))
    catalog[providerId] = {
      ...catalog[providerId],
      models: { ...models, ...catalog[providerId]?.models },
    };
  cachedCatalog = catalog;
  return cachedCatalog;
}

/** Private concrete route metadata; Gateway supply eligibility never grants native Login authority. */
export interface ResolvedLogicalModelConcreteRoute {
  readonly id: string;
  readonly providerProfileId: string;
  readonly providerModel: string;
  /** Current supply eligibility, recomputed rather than retained as health state. */
  readonly available: boolean;
  /** Fixed supply reason when this member cannot be selected. */
  readonly unavailableReason: string | null;
}

/** Private nested Logical Model reference resolved within the same immutable configuration snapshot. */
export interface ResolvedLogicalModelNestedRoute {
  readonly id: string;
  readonly logicalModelId: string;
  /** Resolved child Logical Model from the same configuration snapshot. */
  readonly target: ResolvedLogicalModel;
  /** True when the target Logical Model currently has at least one selectable available concrete route. */
  readonly available: boolean;
  /** Fixed supply reason when the referenced Logical Model has no selectable available concrete route. */
  readonly unavailableReason: string | null;
}

/** One direct route member of a resolved Logical Model. */
export type ResolvedLogicalModelRoute =
  | ResolvedLogicalModelConcreteRoute
  | ResolvedLogicalModelNestedRoute;

/** Type guard distinguishing a concrete Provider route from a nested Logical Model reference. */
export function isResolvedLogicalModelConcreteRoute(
  route: ResolvedLogicalModelRoute
): route is ResolvedLogicalModelConcreteRoute {
  return typeof (route as { providerProfileId?: unknown }).providerProfileId === 'string';
}

/** Type guard distinguishing a nested Logical Model reference from a concrete Provider route. */
export function isResolvedLogicalModelNestedRoute(
  route: ResolvedLogicalModelRoute
): route is ResolvedLogicalModelNestedRoute {
  return typeof (route as { logicalModelId?: unknown }).logicalModelId === 'string';
}

/** Resolved per-layer chat routing configuration. */
export interface ResolvedLogicalModelRouting {
  readonly strategy: GatewayRoutingStrategy;
  readonly pick?: string | undefined;
}

/** Product-visible logical model with optional catalog-derived contract fields. */
export interface ResolvedLogicalModel {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: readonly string[];
  /** Required OpenKit-owned context policy admitted against every contributing reachable leaf route. */
  readonly contextManagement: {
    readonly type: 'compaction';
    readonly compactThreshold: number;
  };
  /** Shared non-null family across contributing reachable leaves; otherwise null. */
  readonly modelFamilyId: string | null;
  /** Complete minimum-limit and intersected-modality inputs when required values are known. */
  readonly modelParameters?: AgentEnvironmentLlmModelParameters;
  /** Per-layer routing strategy and optional manual direct member pick. */
  readonly routing: ResolvedLogicalModelRouting;
  /** Partial coherent metadata for deployment diagnostics, without requiring a complete adapter shape. */
  readonly contract?: {
    readonly context: number | null;
    readonly output: number | null;
    readonly inputModalities: readonly string[] | null;
    readonly reasoning: boolean | null;
  };
  /** Contributing reachable-leaf effort intersection in Core order; absent without reasoning, empty without declared levels. */
  readonly reasoningEffortLevels?: readonly ReasoningEffort[];
  /** Direct ordered route members of this layer (concrete targets or nested logical references). */
  readonly routes: readonly ResolvedLogicalModelRoute[];
  /** Present when this logical model uses `routes: "preset"`, holding read-time tier metadata. */
  readonly preset?: {
    readonly tierId: GatewayPresetTierId;
    readonly lookedForProviders: readonly string[];
    readonly presetEntries: readonly PresetEntryDiagnostic[];
    readonly missingPreset: boolean;
    readonly emptyReason?: string | undefined;
  };
}

/** Typed unavailability cause owned by the model route classification table. */
export type LogicalModelUnavailableCode =
  | 'model_away'
  | 'model_not_ready'
  | 'model_catalog_unreadable';

/** Safe model refusal produced by the single route-reason owner. */
export interface LogicalModelRefusal {
  readonly code: LogicalModelUnavailableCode;
  readonly missing?: true;
  readonly notAllowed?: true;
  readonly summary?: string;
  readonly message: string;
}

/** Whether any allowed reachable concrete route of a resolved model is only momentarily away. */
function hasTransientReachableLeaf(
  model: Pick<ResolvedLogicalModel, 'id' | 'routing' | 'routes' | 'preset'>,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean
): boolean {
  return walkReachableRouteMembers(model, { isLogicalModelAllowed }).contractLeaves.some(
    (route) => !route.available && unavailableReasonClass(route.unavailableReason) === 'transient'
  );
}

/**
 * Single owner classifying why a logical model cannot serve right now:
 * - `model_catalog_unreadable`: the model catalog could not be resolved.
 * - `model_away`: an allowed reachable route is configured and only momentarily away (wait).
 * - `model_not_ready`: no model chosen, missing, disallowed, or needs administrator setup.
 */
export function logicalModelRefusal(
  config: GatewayConfig,
  id: string | null | undefined,
  allowed: 'all' | readonly string[],
  usable: boolean,
  options?: {
    readonly catalogFailed?: boolean;
    readonly model?: Pick<ResolvedLogicalModel, 'id' | 'routing' | 'routes' | 'preset'> | undefined;
    readonly isLogicalModelAllowed?: ((logicalModelId: string) => boolean) | undefined;
  }
): LogicalModelRefusal | null {
  if (!id) {
    return options?.catalogFailed
      ? {
          code: 'model_catalog_unreadable',
          message:
            'The model catalog could not be read. Try again, or ask an administrator to check the model configuration.',
        }
      : { code: 'model_not_ready', message: 'No model is chosen.' };
  }
  if (!config.logicalModels.some((model) => model.id === id)) {
    return {
      code: 'model_not_ready',
      missing: true,
      notAllowed: true,
      message: `This server has no model named "${id}".`,
    };
  }
  if (allowed !== 'all' && !allowed.includes(id)) {
    return {
      code: 'model_not_ready',
      notAllowed: true,
      message: `Model "${id}" is not allowed for this Agent or role.`,
    };
  }
  if (options?.catalogFailed) {
    const summary = `The model catalog could not be read for "${id}".`;
    return {
      code: 'model_catalog_unreadable',
      summary,
      message: `${summary} Try again, or ask an administrator to check the model configuration.`,
    };
  }
  if (!usable) {
    if (
      options?.model !== undefined &&
      hasTransientReachableLeaf(options.model, options.isLogicalModelAllowed)
    ) {
      const summary = `Model "${id}" is temporarily unavailable.`;
      return {
        code: 'model_away',
        summary,
        message: `${summary} Wait a moment and try again.`,
      };
    }
    const summary = `Model "${id}" has no usable provider now.`;
    return {
      code: 'model_not_ready',
      summary,
      message: `${summary} An administrator can connect or check one in Models and providers.`,
    };
  }
  return null;
}

/** Closed route supply reason vocabulary derived directly from its schema owner. */
type RouteUnavailableReason = (typeof RouteUnavailableReasonSchema)['options'][number];

/** Closed concrete route supply reasons including native Codex harness login pending state. */
type ConcreteRouteUnavailableReason = RouteUnavailableReason | 'harness_login_authority_pending';

// Compile-time proof: every local-supply and subscription-record reason belongs to the closed union
// and must be classified in CONCRETE_ROUTE_UNAVAILABLE_CLASS before this file compiles.
const _exhaustiveConcreteRouteReasons: [
  Exclude<LocalSupply['reason'], null>,
  Exclude<ReturnType<typeof classifyProviderSubscriptionAccountPair>, null>,
][number] extends RouteUnavailableReason
  ? true
  : never = true;
void _exhaustiveConcreteRouteReasons;

/**
 * Exhaustive classification of every concrete route unavailable reason:
 * - `'transient'`: member is only away for the moment and can recover during a running Worker
 *   without settings changes (counts for limits, input kinds, and effort levels; not start-now).
 * - `'settings'`: member cannot serve without a configuration, download, or sign-in change
 *   (excluded from both contract properties and start-now).
 * - `'harness'`: Codex native login mode where Gateway credentials do not govern supply.
 */
const CONCRETE_ROUTE_UNAVAILABLE_CLASS: Readonly<
  Record<ConcreteRouteUnavailableReason, 'settings' | 'transient' | 'harness'>
> = {
  provider_profile_absent: 'settings',
  provider_model_delisted: 'settings',
  provider_not_dispatchable: 'settings',
  provider_api_key_missing: 'settings',
  provider_base_url_missing: 'settings',
  gateway_disabled: 'settings',
  subscription_account_absent: 'settings',
  subscription_account_logged_out: 'settings',
  subscription_account_integrity_unavailable: 'settings',
  local_backend_disabled: 'settings',
  local_model_not_downloaded: 'settings',
  local_backend_starting: 'transient',
  local_backend_unhealthy: 'transient',
  subscription_vault_unavailable: 'transient',
  harness_login_authority_pending: 'harness',
};

function unavailableReasonClass(
  reason: string | null
): 'settings' | 'transient' | 'harness' | null {
  if (reason === null) return null;
  return CONCRETE_ROUTE_UNAVAILABLE_CLASS[reason as ConcreteRouteUnavailableReason] ?? 'settings';
}

/** Selects the direct route members active under one layer's routing strategy. */
export function selectLayerRouteMembers<T extends { readonly id: string }>(layer: {
  readonly routing?:
    | { readonly strategy?: GatewayRoutingStrategy; readonly pick?: string | undefined }
    | undefined;
  readonly routes: readonly T[];
}): readonly T[] {
  if (layer.routing?.strategy !== 'manual') return layer.routes;
  const picked =
    layer.routing.pick !== undefined
      ? layer.routes.find((route) => route.id === layer.routing?.pick)
      : layer.routes[0];
  return picked ? [picked] : [];
}

/** Single recursive view of every node and concrete leaf reachable under strategy, pick, and allowlist. */
interface ReachableRouteMembers {
  readonly nodes: readonly Pick<ResolvedLogicalModel, 'id' | 'routing' | 'routes' | 'preset'>[];
  readonly contractLeaves: readonly ResolvedLogicalModelConcreteRoute[];
  readonly usableLeaves: readonly ResolvedLogicalModelConcreteRoute[];
}

function walkReachableRouteMembers(
  model: Pick<ResolvedLogicalModel, 'id' | 'routing' | 'routes' | 'preset'>,
  options?: {
    readonly isLogicalModelAllowed?: ((logicalModelId: string) => boolean) | undefined;
    readonly isConcreteReady?: ((route: ResolvedLogicalModelConcreteRoute) => boolean) | undefined;
  }
): ReachableRouteMembers {
  const nodes: Pick<ResolvedLogicalModel, 'id' | 'routing' | 'routes' | 'preset'>[] = [];
  const contractLeaves: ResolvedLogicalModelConcreteRoute[] = [];
  const usableLeaves: ResolvedLogicalModelConcreteRoute[] = [];
  const visited = new Set<string>();
  const visit = (
    current: Pick<ResolvedLogicalModel, 'id' | 'routing' | 'routes' | 'preset'>
  ): void => {
    if (visited.has(current.id)) return;
    if (options?.isLogicalModelAllowed && !options.isLogicalModelAllowed(current.id)) return;
    visited.add(current.id);
    nodes.push(current);
    for (const member of selectLayerRouteMembers(current)) {
      if (isResolvedLogicalModelConcreteRoute(member)) {
        const reasonClass = unavailableReasonClass(member.unavailableReason);
        if (member.available || reasonClass === 'transient' || reasonClass === 'harness') {
          contractLeaves.push(member);
        }
        if (member.available && (!options?.isConcreteReady || options.isConcreteReady(member))) {
          usableLeaves.push(member);
        }
      } else {
        visit(member.target);
      }
    }
  };
  visit(model);
  return { nodes, contractLeaves, usableLeaves };
}

/** Returns true when a resolved logical model has at least one selectable available concrete leaf. */
export function hasSelectableAvailableLeaf(
  model: ResolvedLogicalModel,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean,
  isConcreteReady?: (route: ResolvedLogicalModelConcreteRoute) => boolean
): boolean {
  return (
    walkReachableRouteMembers(model, { isLogicalModelAllowed, isConcreteReady }).usableLeaves
      .length > 0
  );
}

/**
 * Collects deduplicated human-readable empty preset-tier explanations reachable from one
 * resolved logical model (directly or transitively behind a nested logical model member).
 */
export function collectEmptyPresetReasons(
  model: ResolvedLogicalModel,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean
): string[] {
  return [
    ...new Set(
      walkReachableRouteMembers(model, { isLogicalModelAllowed })
        .nodes.map((node) => node.preset?.emptyReason)
        .filter((reason): reason is string => Boolean(reason))
    ),
  ];
}

/**
 * Checks whether a logical model's compaction threshold fits inside a leaf's context limits,
 * sharing the single output-reserve rule owned by `modelOutputReserveTokens`.
 */
function fitsContextManagement(
  limit: {
    readonly context?: number | null | undefined;
    readonly output?: number | null | undefined;
  },
  compactThreshold: number
): boolean {
  const contextLimit = limit.context ?? null;
  if (contextLimit === null) return true;
  const reserve = modelOutputReserveTokens(contextLimit, limit.output) ?? 0;
  return compactThreshold + reserve <= contextLimit;
}

/** Resolves retained logical IDs, contracts, ordered supply, and effort levels from one reachable-members walk. */
export function resolveLogicalModelCatalog(
  config: GatewayConfig,
  providers: ProviderRegistry,
  subscriptionAccounts?: Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>,
  providerCredentialConfigured?: ProviderCredentialConfigured,
  modelPresets: ModelPresetsConfig | null = null,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean
): ResolvedLogicalModel[] {
  return resolveLogicalModelCatalogForConnection(
    'gateway',
    config,
    providers,
    'all',
    subscriptionAccounts,
    providerCredentialConfigured,
    modelPresets,
    isLogicalModelAllowed
  );
}

/**
 * Resolves exact authored Codex native mappings without consulting Server Gateway credentials.
 * Explicit sets resolve only their IDs and fail closed when any requested ID lacks a unique Codex mapping.
 * `all` skips empty, mixed, non-Codex, or ambiguous groups and retains every recursively pure Codex group.
 * Returned routes remain unavailable to Gateway selection: current Login authority is a separate owner.
 */
export function resolveHarnessLogicalModelCatalog(
  config: GatewayConfig,
  providers: ProviderRegistry,
  logicalModelIds: 'all' | readonly string[],
  modelPresets: ModelPresetsConfig | null = null
): ResolvedLogicalModel[] {
  return resolveLogicalModelCatalogForConnection(
    'harness',
    config,
    providers,
    logicalModelIds,
    undefined,
    undefined,
    modelPresets
  );
}

interface LeafContract {
  readonly capabilities: readonly string[];
  readonly contextLimit: number | null;
  readonly modelFamilyId: string | null;
  readonly outputLimit: number | null;
  readonly inputModalities?: readonly string[];
  readonly reasoning: boolean | undefined;
  readonly reasoningEffortLevels: readonly ReasoningEffort[];
}

/** Shares contract derivation while keeping the two connection holders' supply criteria separate. */
function resolveLogicalModelCatalogForConnection(
  mode: 'gateway' | 'harness',
  config: GatewayConfig,
  providers: ProviderRegistry,
  logicalModelIds: 'all' | readonly string[],
  subscriptionAccounts?: Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>,
  providerCredentialConfigured?: ProviderCredentialConfigured,
  modelPresets: ModelPresetsConfig | null = null,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean
): ResolvedLogicalModel[] {
  if (mode === 'gateway' && !config.enabled) {
    return [];
  }

  const byId = new Map<string, GatewayLogicalModel>();
  for (const logicalModel of config.logicalModels) {
    byId.set(logicalModel.id, logicalModel);
  }

  const harnessRouteState = {
    available: false,
    unavailableReason: 'harness_login_authority_pending',
  } as const;

  const presetCache = new Map<string, PresetTierExpansion>();
  const expandPreset = (
    tierId: GatewayPresetTierId,
    compactThreshold: number | undefined
  ): PresetTierExpansion => {
    const cacheKey = `${tierId}:${compactThreshold ?? 'none'}`;
    const cached = presetCache.get(cacheKey);
    if (cached) return cached;
    const expanded = expandPresetTierRoutes({
      tierId,
      modelPresets,
      providers,
      requireSubscriptionAccountSlot: mode !== 'harness',
      inspectProfileSupply: (profile) => {
        if (mode === 'harness') {
          return profile.kind === 'oauth' && resolveSubscriptionFamily(profile) === 'openai-codex'
            ? { state: 'transient', unavailableReason: harnessRouteState.unavailableReason }
            : { state: 'unavailable' };
        }
        const reason = credentialUnavailableReason(
          profile,
          subscriptionAccounts,
          providerCredentialConfigured
        );
        if (reason === null) return { state: 'available' };
        if (unavailableReasonClass(reason) === 'transient') {
          return { state: 'transient', unavailableReason: reason };
        }
        return { state: 'unavailable' };
      },
      isModelDispatchable: (profile, providerModel) =>
        hasKnownContext(resolveEffectiveModelMetadata(profile, providerModel)),
      ...(compactThreshold === undefined
        ? {}
        : {
            doesModelFit: (profile, providerModel) =>
              fitsContextManagement(
                resolveEffectiveModelMetadata(profile, providerModel).limit ?? {},
                compactThreshold
              ),
          }),
    });
    presetCache.set(cacheKey, expanded);
    return expanded;
  };

  const resolvedCache = new Map<string, ResolvedLogicalModel>();

  const resolveOne = (
    logicalModel: GatewayLogicalModel,
    visiting: ReadonlySet<string> = new Set()
  ): ResolvedLogicalModel => {
    const cached = resolvedCache.get(logicalModel.id);
    if (cached) return cached;
    if (visiting.has(logicalModel.id)) {
      throw new Error(`Cyclic logical model reference: ${logicalModel.id}.`);
    }
    const nextVisiting = new Set(visiting);
    nextVisiting.add(logicalModel.id);

    const contextManagement = logicalModel.contextManagement?.[0];
    if (!contextManagement) {
      throw new Error(`Logical model context management is missing: ${logicalModel.id}.`);
    }
    const routing: ResolvedLogicalModelRouting = {
      strategy: logicalModel.routing?.strategy ?? 'order',
      ...(logicalModel.routing?.pick === undefined ? {} : { pick: logicalModel.routing.pick }),
    };

    let presetMeta: ResolvedLogicalModel['preset'];
    let routes: readonly ResolvedLogicalModelRoute[];
    if (logicalModel.routes === 'preset') {
      if (!isGatewayPresetTierId(logicalModel.id)) {
        throw new Error(`Preset routes are not permitted for logical model: ${logicalModel.id}.`);
      }
      const expanded = expandPreset(logicalModel.id, contextManagement.compactThreshold);
      presetMeta = {
        tierId: expanded.tierId,
        lookedForProviders: expanded.lookedForProviders,
        presetEntries: expanded.presetEntries,
        missingPreset: expanded.missingPreset,
        ...(expanded.emptyReason === undefined ? {} : { emptyReason: expanded.emptyReason }),
      };
      // Reuse the exact same observed availability from preset expansion for every member.
      routes = expanded.members;
    } else {
      const membersToResolve =
        mode === 'harness'
          ? selectLayerRouteMembers({ routing, routes: logicalModel.routes })
          : logicalModel.routes;
      routes = membersToResolve.map((member) => {
        if (isGatewayLogicalRouteMember(member)) {
          const child = byId.get(member.logicalModelId);
          if (!child) {
            throw new Error(
              `Logical model ${logicalModel.id} references missing logical model: ${member.logicalModelId}.`
            );
          }
          const target = resolveOne(child, nextVisiting);
          if (mode === 'harness') {
            return {
              id: member.id,
              logicalModelId: member.logicalModelId,
              target,
              ...harnessRouteState,
            };
          }
          const available = hasSelectableAvailableLeaf(target, isLogicalModelAllowed);
          return {
            id: member.id,
            logicalModelId: member.logicalModelId,
            target,
            available,
            unavailableReason: available ? null : 'logical_model_unavailable',
          };
        }

        if (mode === 'harness') {
          return {
            id: member.id,
            providerProfileId: member.providerProfileId,
            providerModel: member.providerModel,
            ...harnessRouteState,
          };
        }

        const profile = providers.get(member.providerProfileId);
        const unavailableReason =
          profile === null
            ? 'provider_profile_absent'
            : !profile.models.includes(member.providerModel)
              ? 'provider_model_delisted'
              : !isProviderProfileDispatchable(profile) ||
                  !hasKnownContext(resolveEffectiveModelMetadata(profile, member.providerModel))
                ? 'provider_not_dispatchable'
                : afterLocalSupply(localSupplyReason(profile, member.providerModel), () =>
                    credentialUnavailableReason(
                      profile,
                      subscriptionAccounts,
                      providerCredentialConfigured
                    )
                  );
        return {
          id: member.id,
          providerProfileId: member.providerProfileId,
          providerModel: member.providerModel,
          available: unavailableReason === null,
          unavailableReason,
        };
      });
    }

    const activeLeaves = walkReachableRouteMembers(
      {
        id: logicalModel.id,
        routing,
        routes,
        ...(presetMeta === undefined ? {} : { preset: presetMeta }),
      },
      { isLogicalModelAllowed }
    ).contractLeaves;

    if (mode === 'harness' && activeLeaves.length === 0) {
      throw new Error(
        logicalModel.routes === 'preset'
          ? modelPresets === null
            ? `Preset logical model ${logicalModel.id} cannot resolve because the Server has no model presets.`
            : `Preset logical model ${logicalModel.id} has no OpenAI Codex profile that matches its preset tier.`
          : `Logical model has no admitted Codex native mapping: ${logicalModel.id}.`
      );
    }

    const nativeIds = new Set<string>();
    const activeContracts: LeafContract[] = [];
    for (const leaf of activeLeaves) {
      const profile = providers.get(leaf.providerProfileId);
      if (mode === 'harness') {
        if (
          !profile ||
          profile.kind !== 'oauth' ||
          resolveSubscriptionFamily(profile) !== 'openai-codex' ||
          !profile.models.includes(leaf.providerModel)
        ) {
          throw new Error(
            `Logical model has no admitted Codex native mapping: ${logicalModel.id}.`
          );
        }
        nativeIds.add(leaf.providerModel);
      }
      if (!profile || !profile.models.includes(leaf.providerModel)) continue;
      if (!hasKnownContext(resolveEffectiveModelMetadata(profile, leaf.providerModel))) continue;
      const contract = modelContract(profile, leaf.providerModel);
      if (
        !fitsContextManagement(
          { context: contract.contextLimit, output: contract.outputLimit },
          contextManagement.compactThreshold
        )
      ) {
        throw new Error(
          `Logical model context management exceeds a route limit: ${logicalModel.id}.`
        );
      }
      activeContracts.push(contract);
    }
    if (mode === 'harness' && nativeIds.size !== 1) {
      throw new Error(`Logical model has an ambiguous Codex native mapping: ${logicalModel.id}.`);
    }

    const hasContracts = activeContracts.length > 0;
    const allReasoning = hasContracts && activeContracts.every((c) => c.reasoning === true);
    const families = activeContracts.map((contract) => contract.modelFamilyId);
    const declaredInputModalities =
      hasContracts && activeContracts.every((contract) => contract.inputModalities !== undefined)
        ? intersectCapabilities(activeContracts.map((contract) => contract.inputModalities!))
        : undefined;
    const workerInputModalities = hasContracts
      ? intersectCapabilities(
          activeContracts.map((contract) => contract.inputModalities ?? ['text'])
        )
      : undefined;
    const limits = combineMemberLimits(activeContracts, contextManagement.compactThreshold);
    const modelParameters = AgentEnvironmentLlmModelParametersSchema.safeParse({
      contextWindow: limits.context,
      maxOutputTokens: limits.output,
      inputModalities:
        workerInputModalities && workerInputModalities.length > 0
          ? workerInputModalities
          : undefined,
      reasoning: allReasoning,
    });
    if (mode === 'harness' && !modelParameters.success) {
      throw new Error(`Logical model has incomplete Codex native metadata: ${logicalModel.id}.`);
    }

    const reasoningEffortLevels = allReasoning
      ? REASONING_EFFORT_LEVELS.filter((level) =>
          activeContracts.every((contract) => contract.reasoningEffortLevels.includes(level))
        )
      : undefined;

    const resolved: ResolvedLogicalModel = {
      id: logicalModel.id,
      displayName: logicalModel.displayName,
      capabilities: intersectCapabilities(activeContracts.map((contract) => contract.capabilities)),
      contextManagement,
      contract: {
        context: limits.context ?? null,
        output: limits.output ?? null,
        inputModalities: declaredInputModalities ?? null,
        reasoning:
          hasContracts && activeContracts.every((contract) => contract.reasoning !== undefined)
            ? allReasoning
            : null,
      },
      modelFamilyId:
        families[0] != null && families.every((family) => family === families[0])
          ? families[0]!
          : null,
      ...(modelParameters.success ? { modelParameters: modelParameters.data } : {}),
      ...(reasoningEffortLevels !== undefined ? { reasoningEffortLevels } : {}),
      routing,
      routes,
      ...(presetMeta === undefined ? {} : { preset: presetMeta }),
    };
    resolvedCache.set(logicalModel.id, resolved);
    return resolved;
  };

  if (mode === 'harness' && logicalModelIds === 'all') {
    const valid: ResolvedLogicalModel[] = [];
    for (const logicalModel of config.logicalModels) {
      try {
        valid.push(resolveOne(logicalModel));
      } catch {
        // Native `all` skips empty, mixed, non-Codex, or ambiguous groups.
      }
    }
    return valid;
  }

  const selectedModels =
    logicalModelIds === 'all'
      ? config.logicalModels
      : logicalModelIds.map((id) => {
          const found = byId.get(id);
          if (!found) {
            throw new Error(`Logical model is not declared: ${id}.`);
          }
          return found;
        });

  return selectedModels.map((logicalModel) => resolveOne(logicalModel));
}

/** The logical route and all Provider profiles come from one installed snapshot. */
export interface LogicalModelSupply {
  readonly logicalModel: ResolvedLogicalModel;
  readonly registry: ProviderRegistry;
}

/** Summarizes whether Gateway logical models have live supply and explains empty preset tiers. */
export function summarizeGatewayModelSupply(
  snapshot: {
    gatewayConfig: GatewayConfig;
    providerRegistry: ProviderRegistry;
    modelPresets?: ModelPresetsConfig | null | undefined;
  },
  subscriptionAccounts?: Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>,
  providerCredentialConfigured?: ProviderCredentialConfigured
): { readonly available: boolean; readonly unavailableReason?: string | undefined } {
  try {
    const models = resolveLogicalModelCatalog(
      snapshot.gatewayConfig,
      snapshot.providerRegistry,
      subscriptionAccounts,
      providerCredentialConfigured,
      snapshot.modelPresets ?? null
    );
    const walks = models.map((model) =>
      walkReachableRouteMembers(model, {
        isConcreteReady: (route) =>
          snapshot.providerRegistry.get(route.providerProfileId)?.readiness?.status !== 'degraded',
      })
    );
    const available =
      snapshot.gatewayConfig.enabled && walks.some((walk) => walk.usableLeaves.length > 0);
    if (available || !snapshot.gatewayConfig.enabled) {
      return { available };
    }
    const emptyPresetReasons = [
      ...new Set(
        walks.flatMap((walk) =>
          walk.nodes
            .map((node) => node.preset?.emptyReason)
            .filter((reason): reason is string => Boolean(reason))
        )
      ),
    ];
    return {
      available: false,
      ...(emptyPresetReasons.length > 0
        ? {
            unavailableReason: `Gateway supply is unavailable: ${emptyPresetReasons.join(' ')}`,
          }
        : {}),
    };
  } catch {
    return { available: false };
  }
}

/** Resolves one logical model and retains the exact registry for every attempt. */
export function resolveLogicalModelSupply(
  snapshot: {
    gatewayConfig: GatewayConfig;
    providerRegistry: ProviderRegistry;
    modelPresets?: ModelPresetsConfig | null | undefined;
  },
  logicalModelId: string | undefined,
  subscriptions?: Parameters<typeof resolveLogicalModel>[3],
  credentialConfigured?: ProviderCredentialConfigured
): LogicalModelSupply | null {
  const logicalModel = resolveLogicalModel(
    snapshot.gatewayConfig,
    snapshot.providerRegistry,
    logicalModelId,
    subscriptions,
    credentialConfigured,
    snapshot.modelPresets ?? null
  );
  return logicalModel ? { logicalModel, registry: snapshot.providerRegistry } : null;
}

/** Finds one configured logical model, using the Gateway default only when no ID was supplied. */
export function resolveLogicalModel(
  config: GatewayConfig,
  providers: ProviderRegistry,
  logicalModelId?: string,
  subscriptionAccounts?: Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>,
  providerCredentialConfigured?: ProviderCredentialConfigured,
  modelPresets: ModelPresetsConfig | null = null
): ResolvedLogicalModel | null {
  const selectedId = logicalModelId ?? config.defaultLogicalModelId;
  if (!selectedId) {
    return null;
  }
  return (
    resolveLogicalModelCatalog(
      config,
      providers,
      subscriptionAccounts,
      providerCredentialConfigured,
      modelPresets
    ).find((model) => model.id === selectedId) ?? null
  );
}

/**
 * Derives one route contract from optional catalog metadata and the Provider endpoint matrix.
 *
 * @param profile Provider profile that lists the model.
 * @param modelId Configured provider-native model id.
 * @returns Endpoint capabilities, canonical effort levels and catalog flags, with null family when unknown.
 */
function modelContract(profile: ProviderProfile, modelId: string): LeafContract {
  const model = resolveEffectiveModelMetadata(profile, modelId);
  const capabilities = new Set<string>();
  for (const modality of model.modalities?.input ?? []) capabilities.add(`input:${modality}`);
  for (const modality of model.modalities?.output ?? []) capabilities.add(`output:${modality}`);
  if (model.attachment) capabilities.add('attachment');
  if (model.reasoning) capabilities.add('reasoning');
  if (model.tool_call) capabilities.add('tool-calling');
  if (model.temperature) capabilities.add('temperature');
  const endpoints = gatewayCapabilitiesForProfile(profile);
  if (endpoints.chatCompletions !== 'unsupported') capabilities.add('chat-completions');
  if (endpoints.responses !== 'unsupported') capabilities.add('responses');

  const family =
    typeof model.family === 'string' && model.family.trim().length > 0 ? model.family : null;
  return {
    capabilities: [...capabilities].sort(),
    contextLimit: model.limit?.context ?? null,
    modelFamilyId: family,
    outputLimit: model.limit?.output ?? null,
    ...(model.modalities?.input !== undefined ? { inputModalities: model.modalities.input } : {}),
    reasoning: model.reasoning,
    reasoningEffortLevels: REASONING_EFFORT_LEVELS.filter((level) =>
      model.reasoning_options?.some((option) =>
        option.type === 'toggle' ? level === 'none' : option.values.includes(level)
      )
    ),
  };
}

/**
 * Merges pinned snapshot metadata with loaded extension and profile leaves.
 *
 * @param profile Provider profile that lists the model.
 * @param nativeId Exact provider-native model id.
 * @returns Effective operational metadata; omitted optional leaves remain unknown.
 */
export function resolveEffectiveModelMetadata(
  profile: ProviderProfile,
  nativeId: string
): EffectiveModelMetadata {
  const catalogModel = lookupCatalogModel(profile, nativeId);
  const authored = profile.modelMetadata?.[nativeId];
  const effective: {
    family?: string;
    attachment?: boolean;
    reasoning?: boolean;
    reasoning_options?: NonNullable<EffectiveModelMetadata['reasoning_options']>;
    tool_call?: boolean;
    temperature?: boolean;
    modalities?: { input?: readonly string[]; output?: readonly string[] };
    limit?: { context?: number; output?: number };
    cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  } = {};
  assignLeaf(effective, 'family', pickLeaf(authored?.family, catalogModel?.family));
  assignLeaf(effective, 'attachment', pickLeaf(authored?.attachment, catalogModel?.attachment));
  assignLeaf(effective, 'reasoning', pickLeaf(authored?.reasoning, catalogModel?.reasoning));
  assignLeaf(
    effective,
    'reasoning_options',
    pickLeaf(
      authored?.reasoning_options,
      catalogModel?.reasoning_options?.filter((option) => option.type !== 'budget_tokens')
    )
  );
  assignLeaf(effective, 'tool_call', pickLeaf(authored?.tool_call, catalogModel?.tool_call));
  assignLeaf(effective, 'temperature', pickLeaf(authored?.temperature, catalogModel?.temperature));

  const modalities: { input?: readonly string[]; output?: readonly string[] } = {};
  assignLeaf(
    modalities,
    'input',
    pickLeaf(authored?.modalities?.input, catalogModel?.modalities?.input)
  );
  assignLeaf(
    modalities,
    'output',
    pickLeaf(authored?.modalities?.output, catalogModel?.modalities?.output)
  );
  if (modalities.input !== undefined || modalities.output !== undefined) {
    effective.modalities = modalities;
  }

  const limit: { context?: number; output?: number } = {};
  assignLeaf(limit, 'context', pickLeaf(authored?.limit?.context, catalogModel?.limit?.context));
  // The catalog writes 0 where it knows no output limit; authored limits are positive.
  assignLeaf(
    limit,
    'output',
    pickLeaf(authored?.limit?.output, catalogModel?.limit?.output || undefined)
  );
  if (limit.context !== undefined || limit.output !== undefined) {
    effective.limit = limit;
  }

  const cost: { input?: number; output?: number; cache_read?: number; cache_write?: number } = {};
  assignLeaf(cost, 'input', pickLeaf(authored?.cost?.input, catalogModel?.cost?.input));
  assignLeaf(cost, 'output', pickLeaf(authored?.cost?.output, catalogModel?.cost?.output));
  assignLeaf(
    cost,
    'cache_read',
    pickLeaf(authored?.cost?.cache_read, catalogModel?.cost?.cache_read)
  );
  assignLeaf(
    cost,
    'cache_write',
    pickLeaf(authored?.cost?.cache_write, catalogModel?.cost?.cache_write)
  );
  if (
    cost.input !== undefined ||
    cost.output !== undefined ||
    cost.cache_read !== undefined ||
    cost.cache_write !== undefined
  ) {
    effective.cost = cost;
  }

  return effective;
}

/** Projects effective native metadata using the same resolver as dispatch, with per-leaf provenance. */
export function resolveProviderModelDiagnostic(
  profile: ProviderProfile,
  nativeId: string
): ProviderModelDiagnostic {
  const effective = resolveEffectiveModelMetadata(profile, nativeId);
  const sources = profile.modelMetadataSources?.[nativeId];
  const leaf = <T>(path: string, value: T | undefined) => ({
    value: value ?? null,
    source:
      value === undefined
        ? null
        : (sources?.[path] ??
          (profile.modelMetadata &&
          !profile.modelMetadataSources &&
          readMetadataLeaf(profile.modelMetadata[nativeId], path) !== undefined
            ? ('profile-override' as const)
            : ('upstream-snapshot' as const))),
  });
  return {
    id: nativeId,
    context: leaf('limit.context', effective.limit?.context),
    output: leaf('limit.output', effective.limit?.output),
    inputModalities: leaf(
      'modalities.input',
      effective.modalities?.input ? [...effective.modalities.input] : undefined
    ),
    outputModalities: leaf(
      'modalities.output',
      effective.modalities?.output ? [...effective.modalities.output] : undefined
    ),
    reasoning: leaf('reasoning', effective.reasoning),
    reasoningEffortLevels: leaf(
      'reasoning_options',
      effective.reasoning_options === undefined
        ? undefined
        : effective.reasoning === false
          ? []
          : [...modelContract(profile, nativeId).reasoningEffortLevels]
    ),
    cost: {
      input: leaf('cost.input', effective.cost?.input),
      output: leaf('cost.output', effective.cost?.output),
      cache_read: leaf('cost.cache_read', effective.cost?.cache_read),
      cache_write: leaf('cost.cache_write', effective.cost?.cache_write),
    },
  };
}

/** Reads an already validated metadata leaf for profiles supplied directly rather than through the loader. */
function readMetadataLeaf(metadata: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) =>
        value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined,
      metadata
    );
}

/**
 * Paired administrator and member-facing explanations when a logical model cannot start a Worker
 * because of its input kinds (docs/core/mediation.md keeps provider and native IDs admin-only).
 */
export interface WorkerModelInputRefusal {
  /** Administrator diagnostic naming every contributing concrete member and its input kinds. */
  readonly adminMessage: string;
  /** Member-facing product reason naming only the logical model and why it cannot take Worker text. */
  readonly memberMessage: string;
}

/**
 * Returns both administrator and member-facing refusal reasons when contributing concrete members
 * of a logical model share no common input kind or do not accept text input, reusing the single
 * reachable-members walk. Momentarily away members that still count for a running Worker are named
 * as such in the administrator diagnostic.
 */
export function workerModelInputRefusalDetail(
  model: ResolvedLogicalModel,
  providers: ProviderRegistry,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean
): WorkerModelInputRefusal | null {
  const seen = new Set<string>();
  const entries: {
    readonly label: string;
    readonly inputKinds: readonly string[];
    readonly transient: boolean;
  }[] = [];
  for (const route of walkReachableRouteMembers(model, { isLogicalModelAllowed }).contractLeaves) {
    const key = `${route.providerProfileId}\0${route.providerModel}`;
    if (seen.has(key)) continue;
    const profile = providers.get(route.providerProfileId);
    if (!profile || !profile.models.includes(route.providerModel)) continue;
    seen.add(key);
    const effective = resolveEffectiveModelMetadata(profile, route.providerModel);
    entries.push({
      label: `${route.providerProfileId}/${route.providerModel}`,
      inputKinds: effective.modalities?.input ?? ['text'],
      transient:
        !route.available && unavailableReasonClass(route.unavailableReason) === 'transient',
    });
  }
  if (entries.length === 0) return null;
  const commonInputKinds = intersectCapabilities(entries.map((entry) => entry.inputKinds));
  if (commonInputKinds.includes('text')) return null;
  const members = entries
    .map((entry) => {
      const kinds = entry.inputKinds.length > 0 ? entry.inputKinds.join(', ') : 'none';
      return `${entry.label} (${entry.transient ? `${kinds}, momentarily away` : kinds})`;
    })
    .join(', ');
  if (commonInputKinds.length === 0) {
    return entries.length > 1
      ? {
          adminMessage: `Model ${model.id} cannot start a Worker because its reachable members have no input kinds in common: ${members}.`,
          memberMessage: `Model "${model.id}" cannot start a Worker because its configured routes do not share text input. Choose another model or ask an administrator to check it in Models and providers.`,
        }
      : {
          adminMessage: `Model ${model.id} cannot start a Worker because its reachable member accepts no input kinds: ${members}.`,
          memberMessage: `Model "${model.id}" cannot start a Worker because it does not accept text input. Choose another model or ask an administrator to check it in Models and providers.`,
        };
  }
  return {
    adminMessage: `Model ${model.id} cannot start a Worker because its reachable members do not accept text input: ${members}.`,
    memberMessage: `Model "${model.id}" cannot start a Worker because it does not accept text input. Choose another model or ask an administrator to check it in Models and providers.`,
  };
}

/**
 * Returns the administrator diagnostic string when contributing concrete members of a logical model
 * share no common input kind or do not accept text input.
 */
export function workerModelInputRefusal(
  model: ResolvedLogicalModel,
  providers: ProviderRegistry,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean
): string | null {
  return (
    workerModelInputRefusalDetail(model, providers, isLogicalModelAllowed)?.adminMessage ?? null
  );
}

/**
 * Returns the bounded output cap OpenKit uses for one model that omits `limit.output`,
 * keeping at least three quarters of its window (or the compaction threshold, bounded by
 * the shared-window answer headroom) available for input.
 */
export function defaultUnstatedOutputLimit(contextLimit: number, compactThreshold: number): number {
  const sharedReserve = modelOutputReserveTokens(contextLimit, contextLimit) ?? 0;
  const input = Math.min(
    contextLimit - sharedReserve,
    Math.max(compactThreshold, contextLimit - Math.floor(contextLimit / 4))
  );
  return Math.min(UNSTATED_MODEL_OUTPUT_TOKENS, contextLimit - input);
}

/**
 * Returns whether effective metadata includes a sourced positive context limit.
 *
 * @param effective Merged catalog and authored metadata.
 * @returns True when `limit.context` is a positive integer.
 */
export function hasKnownContext(effective: EffectiveModelMetadata): boolean {
  const context = effective.limit?.context;
  return typeof context === 'number' && Number.isInteger(context) && context > 0;
}

/**
 * Leaf-merges authored and catalog cost onto real stock or pair adapter rates.
 *
 * @param inherited Real stock, template, or pair rates. Synthetic custom zeros are not inherited.
 * @param effective Merged catalog and authored metadata.
 * @returns Known leaves after inherit, and whether all four adapter rates are present.
 */
export function mergeAdapterCostRates(
  inherited: AdapterCostRates | undefined,
  effective: EffectiveModelMetadata
): { complete: boolean; rates: AdapterCostRates } {
  const rates: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  } = {};
  assignLeaf(
    rates,
    'input',
    pickLeaf(knownRate(effective.cost?.input), knownRate(inherited?.input))
  );
  assignLeaf(
    rates,
    'output',
    pickLeaf(knownRate(effective.cost?.output), knownRate(inherited?.output))
  );
  assignLeaf(
    rates,
    'cacheRead',
    pickLeaf(knownRate(effective.cost?.cache_read), knownRate(inherited?.cacheRead))
  );
  assignLeaf(
    rates,
    'cacheWrite',
    pickLeaf(knownRate(effective.cost?.cache_write), knownRate(inherited?.cacheWrite))
  );
  return {
    complete: [rates.input, rates.output, rates.cacheRead, rates.cacheWrite].every(
      (value) => value !== undefined
    ),
    rates,
  };
}

/** Closed transcription supply reasons, shared with `RouteUnavailableReasonSchema`. */
export type TranscriptionUnavailableReason = RouteUnavailableReason;

/** Resolved transcription chain. Absent when the Gateway file does not declare one. */
export type ResolvedTranscriptionRoute =
  | { readonly configured: false }
  | {
      readonly configured: true;
      readonly autoFailover: boolean;
      readonly routes: readonly ResolvedLogicalModelConcreteRoute[];
    };

/**
 * Lists every configured native model that lacks catalog or authored context.
 *
 * A model used only by the transcription route is exempt. The same provider and
 * model still need a context limit when a logical chat route names them.
 */
export function findConfiguredModelsMissingKnownContext(
  providers: ProviderRegistry,
  gateway?: Pick<GatewayConfig, 'logicalModels' | 'transcription'>
): {
  readonly providerProfileId: string;
  readonly providerModel: string;
  readonly message: string;
}[] {
  const exempt = transcriptionOnlyModelKeys(gateway);
  const missing: {
    readonly providerProfileId: string;
    readonly providerModel: string;
    readonly message: string;
  }[] = [];
  for (const profile of providers.list()) {
    if (profile.extensions?.openkit?.localBackend?.backendId === 'sherpa-onnx-asr') continue;
    for (const modelId of profile.models) {
      if (exempt.has(`${profile.id}\0${modelId}`)) continue;
      if (!hasKnownContext(resolveEffectiveModelMetadata(profile, modelId))) {
        missing.push({
          providerProfileId: profile.id,
          providerModel: modelId,
          message: `Provider ${profile.id} model ${modelId} has no known positive context limit.`,
        });
      }
    }
  }
  return missing;
}

/**
 * Rejects every configured native model that lacks catalog or authored context.
 *
 * A model used only by the transcription route is exempt. The same provider and
 * model still need a context limit when a logical chat route names them.
 *
 * @param providers Loaded provider registry.
 * @param gateway Gateway file used to recognize a transcription-only model.
 * @throws When any listed model has no known positive context limit.
 */
export function assertConfiguredModelsHaveKnownContext(
  providers: ProviderRegistry,
  gateway?: Pick<GatewayConfig, 'logicalModels' | 'transcription'>
): void {
  const first = findConfiguredModelsMissingKnownContext(providers, gateway)[0];
  if (first) {
    throw new Error(first.message);
  }
}

/**
 * Projects the one transcription route without contacting upstream.
 *
 * Credential presence is optional so a caller that has already been admitted can
 * resolve the secret later, through the existing provider resolver.
 *
 * @param config Authored Gateway file.
 * @param providers Loaded provider registry.
 * @param subscriptionAccounts Subscription supply checker, when the process has one.
 * @param providerCredentialConfigured Presence check that does not have to resolve Vault material.
 * @param checkCredentials When false, credential reasons are left for the later resolver.
 * @returns Configured flag plus availability. An omitted member is not configured.
 */
export function resolveTranscriptionRoute(
  config: Pick<GatewayConfig, 'enabled' | 'transcription'>,
  providers: ProviderRegistry,
  subscriptionAccounts?: Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>,
  providerCredentialConfigured?: ProviderCredentialConfigured,
  checkCredentials = true
): ResolvedTranscriptionRoute {
  const transcription = config.transcription;
  if (!transcription) return { configured: false };
  const autoFailover = transcription.routing?.autoFailover ?? true;
  const routes = transcription.routes.map((member) =>
    resolveTranscriptionMember(
      member,
      config.enabled,
      providers,
      subscriptionAccounts,
      providerCredentialConfigured,
      checkCredentials
    )
  );
  return { configured: true, autoFailover, routes };
}

/** Resolves one speech member. Local supply is checked before credentials and base URL. */
function resolveTranscriptionMember(
  member: { id: string; providerProfileId: string; providerModel: string },
  gatewayEnabled: boolean,
  providers: ProviderRegistry,
  subscriptionAccounts:
    | Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>
    | undefined,
  providerCredentialConfigured: ProviderCredentialConfigured | undefined,
  checkCredentials: boolean
): ResolvedLogicalModelConcreteRoute {
  if (!gatewayEnabled) {
    return { ...member, available: false, unavailableReason: 'gateway_disabled' };
  }
  const profile = providers.get(member.providerProfileId);
  const unavailableReason: TranscriptionUnavailableReason | null =
    profile === null
      ? 'provider_profile_absent'
      : !profile.models.includes(member.providerModel)
        ? 'provider_model_delisted'
        : !isProviderProfileDispatchable(profile)
          ? 'provider_not_dispatchable'
          : afterLocalSupply(localSupplyReason(profile, member.providerModel), () =>
              profile.baseUrl
                ? checkCredentials
                  ? credentialReason(profile, subscriptionAccounts, providerCredentialConfigured)
                  : null
                : 'provider_base_url_missing'
            );
  return { ...member, available: unavailableReason === null, unavailableReason };
}

/** Returns provider/model pairs that appear only on the transcription chain. */
function transcriptionOnlyModelKeys(
  gateway: Pick<GatewayConfig, 'logicalModels' | 'transcription'> | undefined
): Set<string> {
  const chat = new Set<string>();
  for (const model of gateway?.logicalModels ?? []) {
    if (!Array.isArray(model.routes)) continue;
    for (const route of model.routes) {
      if (!isGatewayConcreteRouteMember(route)) continue;
      chat.add(`${route.providerProfileId}\0${route.providerModel}`);
    }
  }
  const exempt = new Set<string>();
  for (const route of gateway?.transcription?.routes ?? []) {
    const key = `${route.providerProfileId}\0${route.providerModel}`;
    if (!chat.has(key)) exempt.add(key);
  }
  return exempt;
}

/** Local backends answer before credential and base-URL checks. Undefined means this is not one. */
function localSupplyReason(
  profile: ProviderProfile,
  providerModel: string
): TranscriptionUnavailableReason | null | undefined {
  const backendId = profile.extensions?.openkit?.localBackend?.backendId;
  if (!backendId) return undefined;
  const supply = probeLocalSupply(backendId as LocalBackendId, providerModel);
  return supply.available ? null : supply.reason;
}

/** Keeps a local decision, including available, from falling through to credential and base-URL checks. */
function afterLocalSupply<Reason extends string>(
  local: Reason | null | undefined,
  otherwise: () => Reason | null
): Reason | null {
  return local === undefined ? otherwise() : local;
}

/** Maps the existing credential presence result onto the closed reason set. */
function credentialReason(
  profile: ProviderProfile,
  subscriptionAccounts:
    | Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>
    | undefined,
  providerCredentialConfigured: ProviderCredentialConfigured | undefined
): TranscriptionUnavailableReason | null {
  const reason = credentialUnavailableReason(
    profile,
    subscriptionAccounts,
    providerCredentialConfigured
  );
  if (
    reason === 'provider_api_key_missing' ||
    reason === 'subscription_vault_unavailable' ||
    reason === 'subscription_account_absent' ||
    reason === 'subscription_account_logged_out' ||
    reason === 'subscription_account_integrity_unavailable'
  ) {
    return reason;
  }
  return null;
}

function lookupCatalogModel(profile: ProviderProfile, modelId: string): ModelsDevModel | undefined {
  const modelNamespace = modelId.includes('/') ? modelId.slice(0, modelId.indexOf('/')) : null;
  const provider = providerCatalog(profile, modelNamespace);
  const subscriptionFamily = resolveSubscriptionFamily(profile);
  return [
    modelId,
    ...(modelNamespace ? [modelId.slice(modelNamespace.length + 1)] : []),
    ...(subscriptionFamily && modelId.startsWith(`${subscriptionFamily}/`)
      ? [modelId.slice(subscriptionFamily.length + 1)]
      : []),
  ]
    .map((candidate) => provider?.models?.[candidate])
    .find((candidate) => candidate !== undefined);
}

function providerCatalog(
  profile: ProviderProfile,
  modelNamespace: string | null
): ModelsDevProvider | undefined {
  const subscriptionFamily = resolveSubscriptionFamily(profile);
  const candidates = [
    subscriptionFamily === 'openai-codex' ? 'openai' : subscriptionFamily,
    profile.vendor,
    profile.id,
    modelNamespace,
  ];
  const catalog = getModelsDevCatalog();
  return candidates
    .flatMap((candidate) => (candidate ? [candidate, candidate.replaceAll('_', '-')] : []))
    .map((candidate) => catalog[candidate])
    .find((candidate) => candidate !== undefined);
}

/** Reads the closed subscription family without inventing one for ordinary catalog lookup. */
function resolveSubscriptionFamily(
  profile: ProviderProfile
): ReturnType<typeof resolveProviderSubscriptionFamily> {
  try {
    return resolveProviderSubscriptionFamily(profile);
  } catch {
    return null;
  }
}

function knownRate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function pickLeaf<T>(authored: T | undefined, inherited: T | undefined): T | undefined {
  return authored !== undefined ? authored : inherited;
}

function assignLeaf<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) {
    target[key] = value;
  }
}

/** Checks bound subscription supply or required API-key presence without resolving Vault material. */
function credentialUnavailableReason(
  profile: ProviderProfile,
  accounts?: Pick<ProviderSubscriptionAccountManager, 'gatewayUnavailableReason'>,
  providerCredentialConfigured?: ProviderCredentialConfigured
): string | null {
  const family = resolveSubscriptionFamily(profile);
  const slot = profile.extensions?.openkit?.subscriptionAccount?.accountSlotId;
  if (profile.kind !== 'oauth' || !family || !slot) {
    return providerCredentialConfigured &&
      providerRequiresCredentials(profile) &&
      !providerCredentialConfigured(profile.secretRef)
      ? 'provider_api_key_missing'
      : null;
  }
  return accounts
    ? accounts.gatewayUnavailableReason({ subscriptionProviderId: family, accountSlotId: slot })
    : null;
}

/**
 * Derives the one context and output contract that every member can serve.
 *
 * A single member with an explicit output limit keeps its own limits. Otherwise context is the
 * smallest one; a member whose output limit reaches its own context shares that window, and a
 * member that states no output limit uses at most `UNSTATED_MODEL_OUTPUT_TOKENS`, bounded by the
 * input room left after the compaction threshold and three quarters of the smallest window.
 */
function combineMemberLimits(
  members: readonly Pick<LeafContract, 'contextLimit' | 'outputLimit'>[],
  compactThreshold: number
): { readonly context: number | undefined; readonly output: number | undefined } {
  const context = minimumKnownLimit(members.map((member) => member.contextLimit));
  const output = minimumKnownLimit(members.map((member) => member.outputLimit));
  if (context === undefined || (members.length === 1 && output !== undefined)) {
    return { context, output };
  }
  const separate = members.filter(
    ({ contextLimit, outputLimit }) =>
      contextLimit === null || outputLimit === null || outputLimit < contextLimit
  );
  const sharedReserve = modelOutputReserveTokens(context, context) ?? 0;
  // A larger shared window can reserve more than a small one has; then the contract needs a number too.
  if (
    separate.length === 0 &&
    members.every(
      ({ contextLimit }) =>
        contextLimit === null ||
        modelOutputReserveTokens(contextLimit, contextLimit) === sharedReserve
    )
  )
    return { context, output: context };
  const separateOutput =
    minimumKnownLimit(
      separate.map(
        ({ contextLimit, outputLimit }) =>
          outputLimit ??
          (contextLimit !== null
            ? defaultUnstatedOutputLimit(contextLimit, compactThreshold)
            : UNSTATED_MODEL_OUTPUT_TOKENS)
      )
    ) ?? UNSTATED_MODEL_OUTPUT_TOKENS;
  const inputOfEachMember = members.flatMap(({ contextLimit, outputLimit }) =>
    contextLimit === null
      ? []
      : [contextLimit - (modelOutputReserveTokens(contextLimit, outputLimit) ?? 0)]
  );
  // Some output always remains, also when a member that states no output limit has a threshold as large as its window.
  const input = Math.min(
    ...inputOfEachMember,
    context - sharedReserve,
    Math.max(compactThreshold, context - Math.floor(context / 4))
  );
  return { context, output: Math.min(separateOutput, context - input) };
}

/** Returns the minimum sourced limit without inventing values for missing supply. */
function minimumKnownLimit(limits: readonly (number | null | undefined)[]): number | undefined {
  const known = limits.filter((limit): limit is number => limit !== null && limit !== undefined);
  return known.length > 0 ? Math.min(...known) : undefined;
}

function intersectCapabilities(capabilitySets: readonly (readonly string[])[]): string[] {
  const [first, ...rest] = capabilitySets;
  return [...new Set(first ?? [])].filter((capability) =>
    rest.every((capabilities) => capabilities.includes(capability))
  );
}
