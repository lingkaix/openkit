import { GatewayAttemptFailure } from '../operation-error.js';

export { GatewayAttemptFailure } from '../operation-error.js';

import {
  isResolvedLogicalModelConcreteRoute,
  type ResolvedLogicalModel,
  type ResolvedLogicalModelConcreteRoute,
  type ResolvedTranscriptionRoute,
} from './logical-models.js';
import type { PiAiFailure, PiAiFailureKind } from './pi-ai-failure.js';
import type { CachedSubscriptionQuotaSnapshot } from './provider-subscription-accounts.js';

/** Engineer-fixed same-member waits; one initial attempt plus these three retries. */
export const GATEWAY_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
/** Engineer-fixed maximum Provider-requested wait; longer delays are never shortened. */
export const GATEWAY_RETRY_AFTER_CEILING_MS = 10_000;
/** Maximum private lifecycle bytes before a live attempt commits. */
export const GATEWAY_PRECOMMIT_BUFFER_BYTES = 32 * 1024;
/**
 * Absolute pre-commit budget, never a transport timeout.
 * The pinned Codex runtime (see containers/worker-runtimes/versions.json) and the DeepSeek client's default stream idle limits are 300s; OpenCode's transport uses 30 minutes and pi-ai's SSE paths impose no shorter default idle fuse.
 * 120s leaves room for the fixed 1/2/4s waits and 10s Retry-After while committing before those idle limits.
 * The worker heartbeat introduced in 0d754628 keeps committed idle inference streams live; it must not expose private attempts to achieve that.
 */
export const GATEWAY_PRECOMMIT_DEADLINE_MS = 120_000;

/** Bounded in-memory LRU capacity for prompt-cache stickiness across trusted Threads. */
export const GATEWAY_STICKY_LRU_CAPACITY = 1024;
/** Minimum cross-Turn token threshold to retain prompt-cache stickiness. */
export const GATEWAY_STICKY_MIN_TOKENS = 1024;
/** Maximum duration a Provider Retry-After or quota reset may close one concrete route (15 minutes). */
export const GATEWAY_ROUTE_COOLDOWN_MAX_MS = 15 * 60 * 1000;
const GATEWAY_COOLDOWN_MAP_CAPACITY = 2048;

/** Injectable request clock; production uses the same absolute wall clock for Retry-After dates. */
export interface GatewayClock {
  now(): number;
  setTimer(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
}
/** Production clock has no routing or durable lifecycle. */
export const gatewayClock: GatewayClock = {
  now: () => Date.now(),
  setTimer: (callback, delay) => setTimeout(callback, delay),
  clearTimer: (timer) => clearTimeout(timer),
};

/** Trusted Thread-scoped key isolating process-local cache-window stickiness. */
export interface GatewayStickyKey {
  readonly ownerScope: string;
  readonly threadId: string;
  readonly rootLogicalModelId: string;
}

interface StickyRouteEntry {
  readonly providerProfileId: string;
  readonly providerModel: string;
  readonly bindingFingerprint: string;
  readonly turnId: string | null;
  readonly succeededAtMs: number;
  readonly cacheSignalTokens: number;
  readonly cacheWindowMs: number;
  readonly token?: symbol | undefined;
}

interface RouteCooldownEntry {
  readonly untilMs: number;
  readonly bindingFingerprint?: string | undefined;
}

/** Process-local in-memory rotate cursor per logical model id; cleared on restart. */
const rotateCursors = new Map<string, number>();
/** Process-local concrete route cooldown expiry epoch ms bound to profile credentials/endpoint; cleared on restart. */
const routeCooldowns = new Map<string, RouteCooldownEntry>();
/** Process-local bounded LRU for cache-window stickiness; never persisted. */
const stickyLru = new Map<string, StickyRouteEntry>();

function concreteRouteKey(providerProfileId: string, providerModel: string): string {
  return `${providerProfileId}\0${providerModel}`;
}

function stickyLruKey(key: GatewayStickyKey): string {
  return JSON.stringify([key.ownerScope, key.threadId, key.rootLogicalModelId]);
}

/** Encodes a route member path without collisions even when member IDs contain slashes. */
export function gatewayMemberPathKey(path: readonly string[]): string {
  return path.map(encodeURIComponent).join('/');
}

/** Records a concrete route cooldown capped at Core's maximum duration and bound to profile credentials/endpoint. */
export function recordGatewayRouteCooldown(
  providerProfileId: string,
  providerModel: string,
  untilMs: number,
  nowMs = Date.now(),
  bindingFingerprint?: string
): void {
  if (!Number.isFinite(untilMs)) return;
  const cappedUntilMs = Math.min(untilMs, nowMs + GATEWAY_ROUTE_COOLDOWN_MAX_MS);
  if (cappedUntilMs <= nowMs) return;
  const key = concreteRouteKey(providerProfileId, providerModel);
  const existing = routeCooldowns.get(key);
  if (
    existing !== undefined &&
    existing.bindingFingerprint === bindingFingerprint &&
    existing.untilMs >= cappedUntilMs
  ) {
    return;
  }
  routeCooldowns.delete(key);
  routeCooldowns.set(key, {
    untilMs: cappedUntilMs,
    ...(bindingFingerprint === undefined ? {} : { bindingFingerprint }),
  });
  if (routeCooldowns.size > GATEWAY_COOLDOWN_MAP_CAPACITY) {
    for (const [entryKey, entry] of routeCooldowns) {
      if (entry.untilMs <= nowMs || routeCooldowns.size > GATEWAY_COOLDOWN_MAP_CAPACITY) {
        routeCooldowns.delete(entryKey);
      } else {
        break;
      }
    }
  }
}

/** Clears cooldown state for one concrete route after a successful call. */
export function clearGatewayRouteCooldown(providerProfileId: string, providerModel: string): void {
  routeCooldowns.delete(concreteRouteKey(providerProfileId, providerModel));
}

function activeCooldownUntilMs(
  providerProfileId: string,
  providerModel: string,
  nowMs: number,
  currentBindingFingerprint?: string | null
): number | undefined {
  const key = concreteRouteKey(providerProfileId, providerModel);
  const entry = routeCooldowns.get(key);
  if (entry === undefined) return undefined;
  if (entry.untilMs <= nowMs) {
    routeCooldowns.delete(key);
    return undefined;
  }
  if (
    entry.bindingFingerprint !== undefined &&
    currentBindingFingerprint !== undefined &&
    currentBindingFingerprint !== null &&
    entry.bindingFingerprint !== currentBindingFingerprint
  ) {
    routeCooldowns.delete(key);
    return undefined;
  }
  return entry.untilMs;
}

/** Parses an upstream Retry-After delay (seconds or HTTP-date) into an absolute cooldown expiry. */
export function parseGatewayCooldownUntilMs(
  failure: PiAiFailure,
  nowMs: number
): number | undefined {
  if (failure.retryAfter === undefined) return undefined;
  const numeric = /^\s*\d+(?:\.\d+)?\s*$/.test(failure.retryAfter)
    ? Number(failure.retryAfter) * 1000
    : NaN;
  if (Number.isFinite(numeric) && numeric > 0) return nowMs + numeric;
  const date = Date.parse(failure.retryAfter);
  if (Number.isFinite(date) && date > nowMs) return date;
  return undefined;
}

/** Advances in-memory rotate cursors for the rotate layers actually dispatched to. */
export function advanceGatewayRotateCursors(logicalModelIds: readonly string[]): void {
  for (const id of new Set(logicalModelIds)) {
    rotateCursors.set(id, ((rotateCursors.get(id) ?? 0) + 1) >>> 0);
  }
}

/** Immediately evicts one trusted Thread's sticky route entry (B-R2-1). */
export function evictGatewayStickyRoute(key: GatewayStickyKey, expectedToken?: symbol): void {
  const mapKey = stickyLruKey(key);
  if (expectedToken !== undefined && stickyLru.get(mapKey)?.token !== expectedToken) return;
  stickyLru.delete(mapKey);
}

/** Records or refreshes one trusted Thread's cache-window sticky route inside the bounded LRU. */
export function recordGatewayStickySuccess(input: {
  readonly key: GatewayStickyKey;
  readonly turnId: string | null;
  readonly providerProfileId: string;
  readonly providerModel: string;
  readonly bindingFingerprint: string;
  readonly succeededAtMs: number;
  readonly cacheSignalTokens: number;
  readonly cacheWindowMs: number;
  readonly token?: symbol | undefined;
  /** False when a stream committed on first output before terminal usage arrived. */
  readonly usageObserved?: boolean | undefined;
}): void {
  const mapKey = stickyLruKey(input.key);
  const existing = stickyLru.get(mapKey);
  const preservedTokens =
    input.usageObserved === false &&
    existing &&
    existing.providerProfileId === input.providerProfileId &&
    existing.providerModel === input.providerModel &&
    existing.bindingFingerprint === input.bindingFingerprint
      ? existing.cacheSignalTokens
      : input.cacheSignalTokens;
  stickyLru.delete(mapKey);
  stickyLru.set(mapKey, {
    providerProfileId: input.providerProfileId,
    providerModel: input.providerModel,
    bindingFingerprint: input.bindingFingerprint,
    turnId: input.turnId,
    succeededAtMs: input.succeededAtMs,
    cacheSignalTokens: preservedTokens,
    cacheWindowMs: input.cacheWindowMs,
    ...(input.token === undefined ? {} : { token: input.token }),
  });
  while (stickyLru.size > GATEWAY_STICKY_LRU_CAPACITY) {
    const oldest = stickyLru.keys().next().value;
    if (oldest === undefined) break;
    stickyLru.delete(oldest);
  }
}

/** Updates one committed stream's sticky entry when terminal usage arrives after first output. */
export function updateGatewayStickyUsage(input: {
  readonly key: GatewayStickyKey;
  readonly token: symbol;
  readonly cacheSignalTokens: number;
  readonly nowMs: number;
}): void {
  const mapKey = stickyLruKey(input.key);
  const existing = stickyLru.get(mapKey);
  if (!existing || existing.token !== input.token) return;
  stickyLru.delete(mapKey);
  stickyLru.set(mapKey, {
    ...existing,
    cacheSignalTokens: input.cacheSignalTokens,
    succeededAtMs: input.nowMs,
  });
}

/** Request-local selection fact for the later private lineage consumer. */
export interface GatewaySelection {
  /** Concrete leaf route; `id` is the direct member id or slash-joined full member path. */
  readonly route: ResolvedLogicalModelConcreteRoute;
  /** Exact member id path from root to leaf. */
  readonly path: readonly string[];
  /** Logical model IDs traversed from root to this leaf. */
  readonly logicalModelIds: readonly string[];
  /** Rotate-strategy Logical Model IDs along this retained path that chose among ready members. */
  readonly rotateLogicalModelIds?: readonly string[] | undefined;
  /** True when any Logical Model along this retained path uses strategy `smart`. */
  readonly viaSmart: boolean;
  readonly selected: boolean;
  readonly reason: string;
  /** Cooldown expiry epoch ms when this candidate was cooling down at planning time. */
  readonly cooldownUntilMs?: number | undefined;
  /** True when promoted to front by cache-window stickiness. */
  readonly stickyHit?: boolean | undefined;
}

/** Planning options for layered logical model resolution. */
export interface GatewayPlanOptions {
  /** Optional nested Logical Model allowlist check (e.g. Agent allowedLogicalModelIds). */
  readonly isLogicalModelAllowed?: ((logicalModelId: string) => boolean) | undefined;
  /** Read-only cached quota lookup for smart ordering and sticky exhaustion checks. */
  readonly readQuota?: (
    route: ResolvedLogicalModelConcreteRoute
  ) => CachedSubscriptionQuotaSnapshot | null | Promise<CachedSubscriptionQuotaSnapshot | null>;
  /** Optional provider binding fingerprint for sticky rebinding invalidation. */
  readonly readBindingFingerprint?: (
    route: ResolvedLogicalModelConcreteRoute
  ) => string | null | Promise<string | null>;
  /** Trusted Thread sticky context; omitted when there is no trusted Thread. */
  readonly sticky?:
    | {
        readonly key: GatewayStickyKey;
        readonly turnId: string | null;
      }
    | undefined;
  readonly nowMs?: number | undefined;
}

interface SmartRank {
  /** 0 = <90%, 1 = unknown, 2 = 90..98%, 3 = >=98%. */
  readonly tier: 0 | 1 | 2 | 3;
  readonly longResetMs: number;
  readonly shortResetMs: number;
}

function smartRankOf(quota: CachedSubscriptionQuotaSnapshot | null | undefined): SmartRank {
  if (!quota || quota.windows.length === 0) {
    return { tier: 1, longResetMs: Infinity, shortResetMs: Infinity };
  }
  const maxUsed = Math.max(...quota.windows.map((w) => w.usedPercent));
  const tier: SmartRank['tier'] = maxUsed < 90 ? 0 : maxUsed < 98 ? 2 : 3;
  const sortedWindows = [...quota.windows].sort(
    (left, right) => (right.limitWindowSeconds ?? -1) - (left.limitWindowSeconds ?? -1)
  );
  const longResetMs = sortedWindows[0]?.resetsAtMs ?? Infinity;
  const shortResetMs = sortedWindows[1]?.resetsAtMs ?? Infinity;
  return { tier, longResetMs, shortResetMs };
}

function compareSmartRank(left: SmartRank, right: SmartRank): number {
  if (left.tier !== right.tier) return left.tier - right.tier;
  if (left.tier === 1) return 0; // Both unknown: preserve declaration order.
  const leftHasLong = Number.isFinite(left.longResetMs);
  const rightHasLong = Number.isFinite(right.longResetMs);
  if (leftHasLong !== rightHasLong) return leftHasLong ? -1 : 1;
  if (leftHasLong && rightHasLong) {
    const leftHour = Math.floor(left.longResetMs / 3_600_000);
    const rightHour = Math.floor(right.longResetMs / 3_600_000);
    if (leftHour !== rightHour) return left.longResetMs - right.longResetMs;
    const leftHasShort = Number.isFinite(left.shortResetMs);
    const rightHasShort = Number.isFinite(right.shortResetMs);
    if (leftHasShort !== rightHasShort) return leftHasShort ? -1 : 1;
    if (leftHasShort && rightHasShort && left.shortResetMs !== right.shortResetMs) {
      return left.shortResetMs - right.shortResetMs;
    }
    if (left.longResetMs !== right.longResetMs) return left.longResetMs - right.longResetMs;
  }
  return 0;
}

interface CandidateNode {
  readonly selection: GatewaySelection;
  readonly smartRank: SmartRank;
}

interface MemberExpansion {
  readonly ready: CandidateNode[];
  readonly cooling: CandidateNode[];
  readonly excluded: GatewaySelection[];
}

function makePathId(path: readonly string[]): string {
  return path.length === 1 ? path[0]! : path.join('/');
}

/**
 * Plans one transcription chain (independent of layered chat routing).
 */
export function planTranscriptionChain(
  chain: Extract<ResolvedTranscriptionRoute, { readonly configured: true }>
): readonly GatewaySelection[] {
  return chain.routes.map((route, index) => {
    const reason =
      !chain.autoFailover && index > 0
        ? 'failover_disabled'
        : !route.available
          ? (route.unavailableReason ?? 'provider_unavailable')
          : index === 0
            ? 'primary'
            : 'backup';
    return {
      route,
      path: [route.id],
      logicalModelIds: ['transcription'],
      viaSmart: false,
      selected: reason === 'primary' || reason === 'backup',
      reason,
    };
  });
}

/**
 * Single pure synchronous expansion shared by both `planLogicalModel` and `planLogicalModelAsync`.
 * Handles allowlist enforcement, `manual` pick, `order`/`rotate`/`smart` per-layer ordering,
 * availability, eligibility, cooldown separation, and rotate-layer tagging without mutating state.
 */
function expandLogicalModel(
  model: ResolvedLogicalModel,
  requiredCapabilities: readonly string[],
  eligible: (
    route: ResolvedLogicalModelConcreteRoute,
    required: readonly string[],
    path: readonly string[]
  ) => boolean,
  readQuota: (route: ResolvedLogicalModelConcreteRoute) => CachedSubscriptionQuotaSnapshot | null,
  nowMs: number,
  isLogicalModelAllowed?: (logicalModelId: string) => boolean,
  readBindingFingerprint?: (route: ResolvedLogicalModelConcreteRoute) => string | null
): MemberExpansion {
  const expandLayer = (
    node: ResolvedLogicalModel,
    logicalPath: readonly string[],
    memberPath: readonly string[],
    viaSmartSoFar: boolean
  ): MemberExpansion => {
    if (isLogicalModelAllowed && !isLogicalModelAllowed(node.id)) {
      return { ready: [], cooling: [], excluded: [] };
    }
    const nextLogicalPath = [...logicalPath, node.id];
    const viaSmart = viaSmartSoFar || node.routing.strategy === 'smart';
    const strategy = node.routing.strategy;
    const excluded: GatewaySelection[] = [];

    if (strategy === 'manual') {
      const targetMember =
        node.routing.pick !== undefined
          ? node.routes.find((route) => route.id === node.routing.pick)
          : node.routes[0];
      const ready: CandidateNode[] = [];
      const cooling: CandidateNode[] = [];
      for (const member of node.routes) {
        const nextPath = [...memberPath, member.id];
        if (member !== targetMember) {
          if (isResolvedLogicalModelConcreteRoute(member)) {
            excluded.push({
              route: { ...member, id: makePathId(nextPath) },
              path: nextPath,
              logicalModelIds: nextLogicalPath,
              viaSmart,
              selected: false,
              reason: 'manual_unselected',
            });
          }
          continue;
        }
        const expanded = expandMember(member, nextLogicalPath, nextPath, viaSmart);
        ready.push(...expanded.ready);
        cooling.push(...expanded.cooling);
        excluded.push(...expanded.excluded);
      }
      return { ready, cooling, excluded };
    }

    const memberExpansions = node.routes.map((member) =>
      expandMember(member, nextLogicalPath, [...memberPath, member.id], viaSmart)
    );
    return orderMemberExpansions(node.id, strategy, memberExpansions, excluded);
  };

  const expandMember = (
    member: ResolvedLogicalModel['routes'][number],
    logicalPath: readonly string[],
    nextPath: readonly string[],
    viaSmart: boolean
  ): MemberExpansion => {
    if (isResolvedLogicalModelConcreteRoute(member)) {
      const pathedRoute: ResolvedLogicalModelConcreteRoute = {
        ...member,
        id: makePathId(nextPath),
      };
      if (!member.available) {
        return {
          ready: [],
          cooling: [],
          excluded: [
            {
              route: pathedRoute,
              path: nextPath,
              logicalModelIds: logicalPath,
              viaSmart,
              selected: false,
              reason: member.unavailableReason ?? 'provider_unavailable',
            },
          ],
        };
      }
      if (!eligible(pathedRoute, requiredCapabilities, nextPath)) {
        return {
          ready: [],
          cooling: [],
          excluded: [
            {
              route: pathedRoute,
              path: nextPath,
              logicalModelIds: logicalPath,
              viaSmart,
              selected: false,
              reason: 'pinned_capability_unavailable',
            },
          ],
        };
      }
      const cooldownUntilMs = activeCooldownUntilMs(
        member.providerProfileId,
        member.providerModel,
        nowMs,
        readBindingFingerprint ? readBindingFingerprint(pathedRoute) : undefined
      );
      const quota = viaSmart ? readQuota(pathedRoute) : null;
      const smartRank = smartRankOf(quota);
      const node: CandidateNode = {
        selection: {
          route: pathedRoute,
          path: nextPath,
          logicalModelIds: logicalPath,
          viaSmart,
          selected: true,
          reason: cooldownUntilMs !== undefined ? 'cooldown_fallback' : 'selected',
          ...(cooldownUntilMs === undefined ? {} : { cooldownUntilMs }),
        },
        smartRank,
      };
      return cooldownUntilMs !== undefined
        ? { ready: [], cooling: [node], excluded: [] }
        : { ready: [node], cooling: [], excluded: [] };
    }

    if (isLogicalModelAllowed && !isLogicalModelAllowed(member.logicalModelId)) {
      return { ready: [], cooling: [], excluded: [] };
    }
    return expandLayer(member.target, logicalPath, nextPath, viaSmart);
  };

  return expandLayer(model, [], [], false);
}

/**
 * Plans authored layered members synchronously without Provider effects or rotate advancement.
 * Used for discovery, readiness, setup resolution, and validation.
 */
export function planLogicalModel(
  model: ResolvedLogicalModel,
  requiredCapabilities: readonly string[],
  eligible: (route: ResolvedLogicalModelConcreteRoute, required: readonly string[]) => boolean,
  options: Omit<GatewayPlanOptions, 'readQuota' | 'readBindingFingerprint'> & {
    readonly readQuota?: (
      route: ResolvedLogicalModelConcreteRoute
    ) => CachedSubscriptionQuotaSnapshot | null;
  } = {}
): readonly GatewaySelection[] {
  const nowMs = options.nowMs ?? Date.now();
  const root = expandLogicalModel(
    model,
    requiredCapabilities,
    (route, required) => eligible(route, required),
    (route) => (options.readQuota ? options.readQuota(route) : null),
    nowMs,
    options.isLogicalModelAllowed
  );
  return finalizeRootPlan(root, undefined).selections;
}

/**
 * Plans authored layered members asynchronously by collecting awaited leaf facts (eligibility and
 * read-only cached quota) once and running the same pure `expandLogicalModel` expansion.
 */
export async function planLogicalModelAsync(
  model: ResolvedLogicalModel,
  requiredCapabilities: readonly string[],
  eligible: (
    route: ResolvedLogicalModelConcreteRoute,
    required: readonly string[],
    selections: readonly GatewaySelection[],
    path: readonly string[]
  ) => Promise<boolean>,
  options: GatewayPlanOptions = {}
): Promise<readonly GatewaySelection[]> {
  const nowMs = options.nowMs ?? Date.now();
  const quotaMemo = new Map<string, CachedSubscriptionQuotaSnapshot | null>();
  const bindingMemo = new Map<string, string | null>();

  const readQuotaCached = async (
    route: ResolvedLogicalModelConcreteRoute
  ): Promise<CachedSubscriptionQuotaSnapshot | null> => {
    if (!options.readQuota) return null;
    const key = concreteRouteKey(route.providerProfileId, route.providerModel);
    if (quotaMemo.has(key)) return quotaMemo.get(key)!;
    const snapshot = await options.readQuota(route);
    quotaMemo.set(key, snapshot);
    return snapshot;
  };

  const readBindingFingerprintCached = async (
    route: ResolvedLogicalModelConcreteRoute
  ): Promise<string | null> => {
    if (!options.readBindingFingerprint) return null;
    const key = concreteRouteKey(route.providerProfileId, route.providerModel);
    if (bindingMemo.has(key)) return bindingMemo.get(key)!;
    const fingerprint = await options.readBindingFingerprint(route);
    bindingMemo.set(key, fingerprint);
    return fingerprint;
  };

  // Pass 1: discover all reachable available concrete leaves through the one shared expansion.
  const preliminary = expandLogicalModel(
    model,
    requiredCapabilities,
    () => true,
    () => null,
    nowMs,
    options.isLogicalModelAllowed
  );
  const eligibilityByPath = new Map<string, boolean>();
  const collectedSelections: GatewaySelection[] = [...preliminary.excluded];
  for (const candidate of [...preliminary.ready, ...preliminary.cooling]) {
    const pKey = gatewayMemberPathKey(candidate.selection.path);
    const isEligible = await eligible(
      candidate.selection.route,
      requiredCapabilities,
      collectedSelections,
      candidate.selection.path
    );
    eligibilityByPath.set(pKey, isEligible);
    if (isEligible) {
      collectedSelections.push(candidate.selection);
      if (candidate.selection.viaSmart) {
        await readQuotaCached(candidate.selection.route);
      }
      if (candidate.selection.cooldownUntilMs !== undefined && options.readBindingFingerprint) {
        await readBindingFingerprintCached(candidate.selection.route);
      }
    } else {
      collectedSelections.push({
        ...candidate.selection,
        selected: false,
        reason: 'pinned_capability_unavailable',
      });
    }
  }

  // Pass 2: run the exact same pure expansion with the collected synchronous leaf facts.
  const root = expandLogicalModel(
    model,
    requiredCapabilities,
    (_route, _required, path) => eligibilityByPath.get(gatewayMemberPathKey(path)) === true,
    (route) =>
      quotaMemo.get(concreteRouteKey(route.providerProfileId, route.providerModel)) ?? null,
    nowMs,
    options.isLogicalModelAllowed,
    options.readBindingFingerprint
      ? (route) =>
          bindingMemo.get(concreteRouteKey(route.providerProfileId, route.providerModel)) ?? null
      : undefined
  );

  // Resolve sticky hit eligibility asynchronously (checking quota exhaustion and binding fingerprint).
  let stickyMatch: { providerProfileId: string; providerModel: string } | undefined;
  if (options.sticky) {
    const mapKey = stickyLruKey(options.sticky.key);
    const entry = stickyLru.get(mapKey);
    if (entry) {
      const sameTurn = options.sticky.turnId !== null && entry.turnId === options.sticky.turnId;
      const age = nowMs - entry.succeededAtMs;
      const withinWindow =
        sameTurn ||
        (age >= 0 &&
          age < entry.cacheWindowMs &&
          entry.cacheSignalTokens >= GATEWAY_STICKY_MIN_TOKENS);
      if (withinWindow) {
        const deduped = deduplicateCandidates(root);
        const readyMatch = deduped.ready.find(
          (item) =>
            item.selection.route.providerProfileId === entry.providerProfileId &&
            item.selection.route.providerModel === entry.providerModel
        );
        if (readyMatch) {
          let bindingValid = true;
          if (options.readBindingFingerprint) {
            const currentBinding = await readBindingFingerprintCached(readyMatch.selection.route);
            if (currentBinding !== null && currentBinding !== entry.bindingFingerprint) {
              bindingValid = false;
              stickyLru.delete(mapKey);
            }
          }
          if (bindingValid) {
            const quota = await readQuotaCached(readyMatch.selection.route);
            const exhaustionLimit = readyMatch.selection.viaSmart ? 98 : 100;
            const exhausted =
              quota !== null &&
              quota.windows.length > 0 &&
              Math.max(...quota.windows.map((w) => w.usedPercent)) >= exhaustionLimit;
            if (!exhausted) {
              // Refresh LRU recency on hit.
              stickyLru.delete(mapKey);
              stickyLru.set(mapKey, entry);
              stickyMatch = {
                providerProfileId: entry.providerProfileId,
                providerModel: entry.providerModel,
              };
            }
          }
        }
      }
    }
  }

  return finalizeRootPlan(root, stickyMatch).selections;
}

function orderMemberExpansions(
  logicalModelId: string,
  strategy: 'order' | 'rotate' | 'smart',
  memberExpansions: readonly MemberExpansion[],
  excluded: GatewaySelection[]
): MemberExpansion {
  const allExcluded = [...excluded, ...memberExpansions.flatMap((m) => m.excluded)];

  if (strategy === 'order') {
    return {
      ready: memberExpansions.flatMap((m) => m.ready),
      cooling: memberExpansions.flatMap((m) => m.cooling),
      excluded: allExcluded,
    };
  }

  if (strategy === 'rotate') {
    const readyMembers = memberExpansions.filter((m) => m.ready.length > 0);
    const coolingMembers = memberExpansions.filter(
      (m) => m.ready.length === 0 && m.cooling.length > 0
    );
    let orderedReady = readyMembers;
    if (readyMembers.length > 0) {
      const cursor = (rotateCursors.get(logicalModelId) ?? 0) % readyMembers.length;
      orderedReady = [...readyMembers.slice(cursor), ...readyMembers.slice(0, cursor)];
    }
    const tagRotate = (candidate: CandidateNode): CandidateNode =>
      readyMembers.length > 0
        ? {
            ...candidate,
            selection: {
              ...candidate.selection,
              rotateLogicalModelIds: [
                logicalModelId,
                ...(candidate.selection.rotateLogicalModelIds ?? []),
              ],
            },
          }
        : candidate;
    return {
      ready: orderedReady.flatMap((m) => m.ready.map(tagRotate)),
      cooling: [
        ...orderedReady.flatMap((m) => m.cooling),
        ...coolingMembers.flatMap((m) => m.cooling),
      ],
      excluded: allExcluded,
    };
  }

  // strategy === 'smart'
  const readyMembers = memberExpansions.filter((m) => m.ready.length > 0);
  const coolingMembers = memberExpansions.filter(
    (m) => m.ready.length === 0 && m.cooling.length > 0
  );
  // Representative leaf of a ready group is its first ready leaf (design.md §2).
  const sortedReady = [...readyMembers].sort((left, right) =>
    compareSmartRank(left.ready[0]!.smartRank, right.ready[0]!.smartRank)
  );
  // Representative leaf of a cooling-only group is its earliest-recovering leaf.
  const earliestRecovery = (m: MemberExpansion): number =>
    Math.min(...m.cooling.map((c) => c.selection.cooldownUntilMs ?? Infinity));
  const sortedCooling = [...coolingMembers].sort(
    (left, right) => earliestRecovery(left) - earliestRecovery(right)
  );
  return {
    ready: sortedReady.flatMap((m) => m.ready),
    cooling: [...sortedReady.flatMap((m) => m.cooling), ...sortedCooling.flatMap((m) => m.cooling)],
    excluded: allExcluded,
  };
}

function deduplicateCandidates(root: MemberExpansion): {
  ready: CandidateNode[];
  cooling: CandidateNode[];
} {
  const seen = new Set<string>();
  const ready: CandidateNode[] = [];
  const cooling: CandidateNode[] = [];

  for (const node of root.ready) {
    const key = concreteRouteKey(
      node.selection.route.providerProfileId,
      node.selection.route.providerModel
    );
    if (seen.has(key)) continue;
    seen.add(key);
    ready.push(node);
  }
  for (const node of root.cooling) {
    const key = concreteRouteKey(
      node.selection.route.providerProfileId,
      node.selection.route.providerModel
    );
    if (seen.has(key)) continue;
    seen.add(key);
    cooling.push(node);
  }
  return { ready, cooling };
}

function finalizeRootPlan(
  root: MemberExpansion,
  stickyMatch: { providerProfileId: string; providerModel: string } | undefined
): { selections: GatewaySelection[]; stickyHit: boolean } {
  const deduped = deduplicateCandidates(root);
  let stickyHit = false;
  let orderedReady = deduped.ready.map((node) => node.selection);

  if (stickyMatch) {
    const idx = orderedReady.findIndex(
      (s) =>
        s.route.providerProfileId === stickyMatch.providerProfileId &&
        s.route.providerModel === stickyMatch.providerModel
    );
    if (idx >= 0) {
      stickyHit = true;
      const promoted: GatewaySelection = {
        ...orderedReady[idx]!,
        reason: 'sticky_cache',
        stickyHit: true,
      };
      orderedReady = [promoted, ...orderedReady.slice(0, idx), ...orderedReady.slice(idx + 1)];
    }
  }

  // Label primary vs backup on ready candidates without overwriting sticky_cache.
  const selectedReady = orderedReady.map((selection, index) =>
    selection.stickyHit ? selection : { ...selection, reason: index === 0 ? 'primary' : 'backup' }
  );

  // Global cooling rule: try ready targets first; if none remain (or none existed), try only the
  // single earliest-recovering eligible cooling target.
  const selectedCooling: GatewaySelection[] = [];
  if (deduped.cooling.length > 0) {
    let earliest = deduped.cooling[0]!;
    for (const candidate of deduped.cooling.slice(1)) {
      if (
        (candidate.selection.cooldownUntilMs ?? Infinity) <
        (earliest.selection.cooldownUntilMs ?? Infinity)
      ) {
        earliest = candidate;
      }
    }
    selectedCooling.push({ ...earliest.selection, reason: 'cooldown_fallback' });
  }

  const finalSelected =
    selectedReady.length > 0 ? [...selectedReady, ...selectedCooling] : selectedCooling;

  return {
    stickyHit,
    selections: [...root.excluded, ...finalSelected],
  };
}

/** Stable tier exhaustion with only the terminating closed kind as its optional cause. */
export class LogicalModelRoutesExhaustedError extends Error {
  public readonly code = 'gateway_logical_model_unavailable';
  public readonly status = 503;
  public readonly type = 'provider_error';
  declare readonly cause?: PiAiFailureKind;
  /** Selection without an attempt has no cause. */
  public constructor(cause?: PiAiFailureKind, logicalModelId?: string, detail?: string) {
    const base = logicalModelId
      ? `Logical model ${logicalModelId} is temporarily unavailable`
      : 'Logical model is temporarily unavailable';
    super(detail ? `${base}: ${detail}` : `${base}.`);
    this.name = 'LogicalModelRoutesExhaustedError';
    if (cause !== undefined) this.cause = cause;
  }
}

/** Sole projection from the accepted failure table to retry and advancement decisions. */
export function gatewayFailureDecision(
  { kind, status }: PiAiFailure,
  allowFailover: boolean
): {
  retry: boolean;
  advance: boolean;
} {
  return {
    retry: kind === 'rate_limited' || kind === 'provider_unavailable',
    advance:
      allowFailover &&
      ((kind === 'refused' && status === 404) ||
        ['auth_rejected', 'quota_exhausted', 'rate_limited', 'provider_unavailable'].includes(
          kind
        )),
  };
}

/** Private attempt facts and the one-way commit operation shared by every consumer. */
export interface GatewayAttemptContext {
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly attemptOrder: number;
  readonly retryIndex: number;
  readonly selectionReason: string;
  /** Records optional effort facts at stock-adapter handoff after OpenKit admission, independently of output or commit. */
  readonly onProviderHandoff?: () => void | Promise<void>;
  /** Revalidates selected credentials after awaited Workspace preparation. */
  readonly assertAuthority?: () => void | Promise<void>;
  /** True only after outward model content or a validated non-stream result is released. */
  readonly outputBegan: boolean;
  /** True once stream preparation succeeded; its terminal result arrives during consumption. */
  readonly streamPrepared: boolean;
  /** Releases a validated non-stream result. Deadline/cap commits do not imply output. */
  commit(): void;
  /** Reports adapter usage payload for process-local cache-window stickiness. */
  observeUsage(usage: unknown): void;
  /** Reads privately before releasing the public Response/heartbeat. */
  prepareStream(
    stream: ReadableStream<Uint8Array>,
    observe?: (state: GatewayStreamState, error?: unknown) => void | Promise<void>
  ): Promise<ReadableStream<Uint8Array>>;
  /** Associates existing retained measurements with this descriptive attempt. */
  addUsageRecordIds(ids: readonly string[]): void | Promise<void>;
}

/**
 * Executes one ephemeral plan under the closed failure table and a shared absolute deadline.
 * @param input Plan, caller cancellation, owned attempt callback and optional test clock.
 * @returns First validated successful result; no committed or uncertain effect is repeated.
 */
export async function executeGatewayPlan<T>(input: {
  selections:
    | readonly GatewaySelection[]
    | ((
        context: Pick<GatewayAttemptContext, 'signal' | 'deadline'>
      ) => Promise<readonly GatewaySelection[]>);
  /** Root logical model id named in 503 unavailability errors when exhausted or empty. */
  logicalModelId?: string | undefined;
  /** Optional safe supply explanation included on 503 when no attempt could run (e.g. empty shipped tier). */
  emptyUnavailableDetail?: string | undefined;
  /** Explicit failover override (used by transcription; chat derives failover from the plan's selected count). */
  allowFailover?: boolean | undefined;
  /** Advance in-memory rotate counters only for layers actually dispatched to on cold attempts. */
  advanceRotate?: boolean | undefined;
  /** Once attempted, return the observed failure before any replay or recovery. */
  singleAttempt?: true;
  signal: AbortSignal;
  attempt(selection: GatewaySelection, context: GatewayAttemptContext): Promise<T>;
  /** Called immediately when an attempt fails, before retry wait or failover advancement. */
  onAttemptFailure?(
    selection: GatewaySelection,
    failure: PiAiFailure,
    nowMs: number
  ): void | Promise<void>;
  /** Called when an attempt commits and succeeds, carrying any observed usage payload. */
  onAttemptSuccess?(
    selection: GatewaySelection,
    usage: unknown,
    nowMs: number,
    meta: { readonly attemptToken: symbol; readonly streamPrepared: boolean }
  ): void;
  /** Called when late usage arrives after a committed stream has already returned its Response. */
  onAttemptUsage?(
    selection: GatewaySelection,
    usage: unknown,
    nowMs: number,
    meta: { readonly attemptToken: symbol }
  ): void;
  /** Called immediately when a committed stream fails or truncates (never on caller cancellation). */
  onCommittedStreamFailure?(
    selection: GatewaySelection,
    failure: PiAiFailure | undefined,
    nowMs: number,
    meta: { readonly attemptToken: symbol }
  ): void | Promise<void>;
  /** Read-only eligibility prevents an unrecoverable member from discarding a recoverable failure. */
  quotaRecoveryEligible?(
    selection: GatewaySelection,
    context: Pick<GatewayAttemptContext, 'signal' | 'deadline'>
  ): Promise<boolean>;
  /** One confirmed account reset may recover a settled quota failure only after route exhaustion. */
  recoverSettledQuota?(
    selection: GatewaySelection,
    context: Pick<GatewayAttemptContext, 'signal' | 'deadline'>
  ): Promise<boolean>;
  clock?: GatewayClock;
}): Promise<T> {
  const clock = input.clock ?? gatewayClock;
  const deadline = clock.now() + GATEWAY_PRECOMMIT_DEADLINE_MS;
  let committed = false;
  let expired = false;
  let order = 0;
  let lastFailure: PiAiFailure | undefined;
  let lastError: unknown;
  let quotaSelection: GatewaySelection | undefined;
  let resetRetry = false;
  const timer = clock.setTimer(() => {
    expired = true;
    committed = active;
  }, GATEWAY_PRECOMMIT_DEADLINE_MS);
  let active = false;
  let attemptedRecovery = false;
  const advancedRotateLayers = new Set<string>();
  try {
    let selections = input.selections;
    if (typeof selections === 'function') {
      selections = await selections({ signal: input.signal, deadline });
      input.signal.throwIfAborted();
    }
    const selectedCount = selections.filter((s) => s.selected).length;
    const allowFailover = input.allowFailover ?? selectedCount > 1;

    for (let index = 0; ; index++) {
      let selection = !allowFailover && lastFailure ? undefined : selections[index];
      // Extend this same plan once; do not introduce an await before its first admitted attempt.
      if (!selection) {
        if (
          attemptedRecovery ||
          !quotaSelection ||
          !input.recoverSettledQuota ||
          committed ||
          expired ||
          input.signal.aborted ||
          clock.now() >= deadline
        )
          break;
        attemptedRecovery = true;
        const recovered = await input.recoverSettledQuota(quotaSelection, {
          signal: input.signal,
          deadline,
        });
        input.signal.throwIfAborted();
        if (!recovered || committed || expired || clock.now() >= deadline) break;
        clearGatewayRouteCooldown(
          quotaSelection.route.providerProfileId,
          quotaSelection.route.providerModel
        );
        resetRetry = true;
        selection = quotaSelection;
      }
      if (!selection.selected) continue;
      if (input.advanceRotate && !selection.stickyHit && selection.rotateLogicalModelIds?.length) {
        const toAdvance = selection.rotateLogicalModelIds.filter(
          (id) => !advancedRotateLayers.has(id)
        );
        if (toAdvance.length > 0) {
          for (const id of toAdvance) advancedRotateLayers.add(id);
          advanceGatewayRotateCursors(toAdvance);
        }
      }
      let preDispatchExhaustedKind: PiAiFailureKind | undefined;
      for (let retryIndex = 0; ; retryIndex++) {
        input.signal.throwIfAborted();
        if (expired || clock.now() >= deadline) break;
        const attemptToken = Symbol('gateway-attempt');
        let outputBegan = false;
        let streamPrepared = false;
        let attemptSucceeded = false;
        let streamFailed = false;
        let observedUsage: unknown;
        const context: GatewayAttemptContext = {
          get outputBegan() {
            return outputBegan;
          },
          get streamPrepared() {
            return streamPrepared;
          },
          addUsageRecordIds: () => {},
          observeUsage: (usage) => {
            if (usage === undefined) return;
            observedUsage = usage;
            if (attemptSucceeded && !streamFailed) {
              input.onAttemptUsage?.(selection, usage, clock.now(), { attemptToken });
            }
          },
          signal: input.signal,
          deadline,
          retryIndex,
          attemptOrder: order++,
          selectionReason: selection.reason,
          commit: () => {
            committed = true;
            if (!streamPrepared) outputBegan = true;
          },
          prepareStream: async (stream, observe) => {
            const prepared = await prepareGatewayStream(
              stream,
              input.signal,
              deadline,
              clock,
              async (state, error) => {
                if (state === 'output') outputBegan = true;
                const callerCancelled =
                  state === 'interrupted' ||
                  isGatewayCancellation(error, input.signal) ||
                  input.signal.aborted;
                if (
                  (state === 'failed' || state === 'unknown') &&
                  !callerCancelled &&
                  !streamFailed
                ) {
                  streamFailed = true;
                  const failure = (error as { failure?: PiAiFailure } | null)?.failure;
                  await input.onCommittedStreamFailure?.(selection, failure, clock.now(), {
                    attemptToken,
                  });
                }
                await observe?.(state, error);
              }
            );
            streamPrepared = true;
            committed = true;
            return prepared;
          },
        };
        active = true;
        try {
          // The adapter owns active-attempt cancellation. Await its observed outcome so a late
          // disconnect cannot replace an independently settled Provider failure.
          const result = await input.attempt(selection, context);
          context.commit();
          attemptSucceeded = true;
          if (!streamFailed) {
            input.onAttemptSuccess?.(selection, observedUsage, clock.now(), {
              attemptToken,
              streamPrepared,
            });
          }
          return result;
        } catch (error) {
          if (input.signal.aborted && error === input.signal.reason) throw error;
          const failure = (error as { failure?: PiAiFailure } | null)?.failure;
          if (!failure) throw error; // Authority, persistence and output validation retain their owning errors.
          lastFailure = failure;
          lastError = error;
          await input.onAttemptFailure?.(selection, failure, clock.now());
          const decision = gatewayFailureDecision(failure, allowFailover);
          if (
            input.singleAttempt &&
            error instanceof GatewayAttemptFailure &&
            error.beforeDispatch &&
            failure.settled &&
            decision.advance &&
            !input.signal.aborted
          ) {
            preDispatchExhaustedKind = failure.kind;
            break;
          }
          if (
            input.singleAttempt ||
            input.signal.aborted ||
            committed ||
            !failure.settled ||
            (!decision.retry && !decision.advance && failure.kind !== 'quota_exhausted')
          )
            throw new GatewayAttemptFailure(failure, error);
          if (expired || clock.now() >= deadline) throw new GatewayAttemptFailure(failure, error);
          if (
            failure.kind === 'quota_exhausted' &&
            input.recoverSettledQuota &&
            (!input.quotaRecoveryEligible ||
              (await input.quotaRecoveryEligible(selection, { signal: input.signal, deadline })))
          )
            quotaSelection = selection;
          if (
            !resetRetry &&
            decision.retry &&
            !(error instanceof GatewayAttemptFailure && error.beforeDispatch) &&
            retryIndex < GATEWAY_RETRY_DELAYS_MS.length
          ) {
            const delay = retryDelay(failure, retryIndex, clock.now());
            if (delay !== undefined && delay < deadline - clock.now()) {
              active = false;
              await waitGatewayDelay(delay, input.signal, clock);
              continue;
            }
          }
          if (!decision.advance && failure.kind !== 'quota_exhausted')
            throw new GatewayAttemptFailure(failure, error);
          break;
        } finally {
          active = false;
        }
      }
      if (preDispatchExhaustedKind !== undefined) {
        throw new LogicalModelRoutesExhaustedError(preDispatchExhaustedKind, input.logicalModelId);
      }
      if (expired || clock.now() >= deadline) break;
    }
    if (!allowFailover && lastFailure) throw new GatewayAttemptFailure(lastFailure, lastError);
    throw new LogicalModelRoutesExhaustedError(
      lastFailure?.kind,
      input.logicalModelId,
      lastFailure === undefined ? input.emptyUnavailableDetail : undefined
    );
  } catch (error) {
    if (input.signal.aborted && error === input.signal.reason)
      throw new GatewayAttemptFailure({ kind: 'cancelled', settled: false }, error);
    throw error;
  } finally {
    clock.clearTimer(timer);
  }
}

/** Provider delay overrides exponential backoff only when its full value is permitted. */
function retryDelay(failure: PiAiFailure, retryIndex: number, now: number): number | undefined {
  if (failure.retryAfter === undefined) return GATEWAY_RETRY_DELAYS_MS[retryIndex];
  const numeric = /^\s*\d+(?:\.\d+)?\s*$/.test(failure.retryAfter)
    ? Number(failure.retryAfter) * 1000
    : NaN;
  const date = Date.parse(failure.retryAfter);
  const delay = Number.isFinite(numeric)
    ? numeric
    : Number.isFinite(date)
      ? Math.max(0, date - now)
      : GATEWAY_RETRY_DELAYS_MS[retryIndex];
  return delay !== undefined && delay <= GATEWAY_RETRY_AFTER_CEILING_MS ? delay : undefined;
}

/** Waits abortably and always disposes the listener/timer. */
async function waitGatewayDelay(
  delay: number,
  signal: AbortSignal,
  clock: GatewayClock
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await withGatewayCancellation(
      () =>
        new Promise<void>((resolve) => {
          timer = clock.setTimer(resolve, delay);
        }),
      signal
    );
  } finally {
    if (timer !== undefined) clock.clearTimer(timer);
  }
}

/** Cancellation wins pending work without claiming an uncertain effect never started. */
async function withGatewayCancellation<T>(
  operation: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([operation(), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * Checks whether a provider stream ended because request cancellation won.
 *
 * @param error Upstream stream failure.
 * @param signal Request cancellation signal.
 * @returns True when the failure represents cancellation.
 */
export function isGatewayCancellation(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(
    signal?.aborted &&
      (error === signal.reason ||
        (error instanceof GatewayAttemptFailure &&
          error.failure.kind === 'cancelled' &&
          error.cause === signal.reason))
  );
}

/** Released stream facts; unknown EOF is never successful terminal evidence. */
export type GatewayStreamState =
  | 'output'
  | 'failed'
  | 'completed'
  | 'incomplete'
  | 'interrupted'
  | 'unknown'
  | 'lifecycle';

/** Reads only event structure, never upstream text, to recognize released output or terminal failure. */
function streamEventState(frame: string): GatewayStreamState {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  if (data === '[DONE]') return 'completed';
  try {
    const event = JSON.parse(data);
    if (event.error || event.type === 'response.failed' || event.response?.status === 'failed')
      return 'failed';
    if (event.type === 'response.incomplete') return 'incomplete';
    if (event.type === 'response.completed') return 'completed';
    if (
      typeof event.type === 'string' &&
      /^response\.(?:output_text|reasoning(?:_text|_summary_text)?|function_call_arguments|custom_tool_call_input)\.(?:delta|done)$/.test(
        event.type
      ) &&
      (event.delta || event.text || event.arguments || event.input)
    )
      return 'output';
    if (
      (event.type === 'response.content_part.added' ||
        event.type === 'response.content_part.done') &&
      (event.part?.text || event.part?.refusal)
    )
      return 'output';
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      if (
        ['function_call', 'custom_tool_call'].includes(event.item?.type) &&
        (event.item.name || event.item.call_id)
      )
        return 'output';
      if (
        event.item?.type === 'reasoning' &&
        (event.item.encrypted_content ||
          event.item.summary?.some((part: { text?: string }) => part.text))
      )
        return 'output';
      if (
        event.item?.content?.some(
          (part: { type: string; text?: string; refusal?: string }) =>
            (part.type === 'output_text' && part.text) || part.refusal
        )
      )
        return 'output';
    }
    if (
      event.choices?.some(
        (choice: {
          delta?: { content?: string; reasoning_content?: string; tool_calls?: unknown[] };
          finish_reason?: string;
        }) =>
          choice.delta?.content ||
          choice.delta?.reasoning_content ||
          choice.delta?.tool_calls?.length
      )
    )
      return 'output';
  } catch {
    /* Fragmented/lifecycle bytes remain private until bounded commit or a completed frame. */
  }
  return 'lifecycle';
}

/**
 * Holds lifecycle events under a fixed byte cap and deadline; a known failure is never flushed.
 * @param stream Adapter SSE before terminal normalization or heartbeat insertion.
 * @param signal Caller cancellation; deadline expiry commits instead of killing a live Provider.
 * @param deadline Absolute request deadline shared across attempts and waits.
 * @param clock Optional injected clock.
 * @returns Stream replaying held bytes once, followed by the original locked reader.
 */
export async function prepareGatewayStream(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  deadline: number,
  clock: GatewayClock = gatewayClock,
  observe?: (state: GatewayStreamState, error?: unknown) => void | Promise<void>
): Promise<ReadableStream<Uint8Array>> {
  const reader = stream.getReader();
  const held: Uint8Array[] = [];
  let bytes = 0;
  let frames = '';
  const decoder = new TextDecoder();
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = clock.setTimer(() => resolve(null), Math.max(0, deadline - clock.now()));
  });
  try {
    while (true) {
      pending ??= reader.read();
      const result = await withGatewayCancellation(() => Promise.race([pending!, expired]), signal);
      if (result === null) break;
      pending = undefined;
      if (result.done) throw new GatewayAttemptFailure({ kind: 'unknown', settled: false });
      held.push(result.value);
      bytes += result.value.byteLength;
      frames += decoder.decode(result.value, { stream: true });
      let output = false;
      let boundary = /\r?\n\r?\n/.exec(frames);
      while (boundary?.index !== undefined) {
        const state = streamEventState(frames.slice(0, boundary.index));
        if (state === 'failed') throw new GatewayAttemptFailure({ kind: 'unknown', settled: true });
        output ||= state === 'output' || state === 'completed' || state === 'incomplete';
        frames = frames.slice(boundary.index + boundary[0].length);
        boundary = /\r?\n\r?\n/.exec(frames);
      }
      if (output || bytes >= GATEWAY_PRECOMMIT_BUFFER_BYTES) break;
    }
  } catch (error) {
    void reader
      .cancel(error)
      .catch(() => undefined)
      .finally(() => reader.releaseLock());
    throw error;
  } finally {
    if (timer !== undefined) clock.clearTimer(timer);
  }
  let releasedFrames = '';
  const releasedDecoder = new TextDecoder();
  let terminalObserved = false;
  let cancelled = false;
  const release = async (chunk: Uint8Array) => {
    releasedFrames += releasedDecoder.decode(chunk, { stream: true });
    let boundary = /\r?\n\r?\n/.exec(releasedFrames);
    while (boundary?.index !== undefined) {
      const state = streamEventState(releasedFrames.slice(0, boundary.index));
      if (['failed', 'completed', 'incomplete'].includes(state)) terminalObserved = true;
      await observe?.(state);
      releasedFrames = releasedFrames.slice(boundary.index + boundary[0].length);
      boundary = /\r?\n\r?\n/.exec(releasedFrames);
    }
  };
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (index < held.length) {
          const chunk = held[index++]!;
          await release(chunk);
          if (!cancelled) controller.enqueue(chunk);
          return;
        }
        try {
          const result = await (pending ?? reader.read());
          pending = undefined;
          if (cancelled) return;
          if (result.done) {
            reader.releaseLock();
            if (!terminalObserved) {
              await observe?.('unknown');
              controller.error(
                Object.assign(new Error('Provider stream ended without terminal evidence.'), {
                  code: 'provider_stream_truncated',
                })
              );
            } else controller.close();
          } else {
            await release(result.value);
            if (!cancelled) controller.enqueue(result.value);
          }
        } catch (error) {
          if (cancelled) return;
          if (!terminalObserved || !isGatewayCancellation(error, signal))
            await observe?.('failed', error);
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        // Cancelling the reader can settle its pending read while closeout is in progress.
        cancelled = true;
        try {
          if (!terminalObserved) await observe?.('interrupted');
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 }
  );
}
