import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { recordServerAuditEvent } from '../audit-events.js';
import type { CoreDb } from '../storage/db.js';

/** E1/R2 fixed failure window; limiter state is bounded and process-local. */
export const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;
/** Header supplied exclusively by the transport-aware auth facade. */
export const SIGN_IN_SOURCE_HEADER = 'x-openkit-auth-source';

/** Authentication operation bucket tracked by the process-local limiter. */
export type AuthAttemptKind = 'sign-in' | 'change-password';

/** Canonicalizes one literal peer without accepting a Host, port, list or arbitrary header text. */
function address(value: string | undefined): string | null {
  if (!value || value.includes('%') || !isIP(value)) return null;
  const mapped = value.replace(/^::ffff:/i, '');
  if (isIP(mapped) === 4) return mapped;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const hexadecimalMapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/i.exec(canonical);
  if (!hexadecimalMapped) return canonical;
  const high = Number.parseInt(hexadecimalMapped[1]!, 16);
  const low = Number.parseInt(hexadecimalMapped[2]!, 16);
  return [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
}

/** Selects the transport peer unless an administrator explicitly trusts the exact number of rightmost proxy hops. */
export function signInSource(
  request: Request,
  peer: string | undefined,
  trustedHops = 0
): string | null {
  const physical = address(peer);
  if (!physical || trustedHops === 0) return physical;
  const chain = request.headers
    .get('x-forwarded-for')
    ?.split(',')
    .map((part) => part.trim());
  if (!chain || chain.length < trustedHops) return physical;
  // Extra leftmost values are untrusted. A short or malformed trusted suffix never changes the peer.
  const trusted = chain.slice(-trustedHops).map((value) => address(value));
  return trusted.every((value) => value !== null) ? trusted[0]! : physical;
}

/** Why the last refused sign-in to an account was refused, in words that only an administrator reads. */
export type SignInRefusalReason =
  | 'credentials'
  | 'disabled'
  | 'too-many-tries'
  | 'server-fault'
  | 'other';

/** What the running process knows about recent sign-ins to one account. */
export interface RecentSignIns {
  /** Seconds until the account admits an attempt again; null while it admits one now. */
  readonly waitSeconds: number | null;
  readonly lastRefusal: { readonly reason: SignInRefusalReason; readonly at: string } | null;
}

/** Limiter state holds this hash in place of the address. */
function accountKey(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

type Bucket = { startedAt: number; attempts: number; failures: number; published: boolean };
type KindBuckets = { accounts: Map<string, Bucket>; sources: Map<string, Bucket> };
type RoutePoolName =
  | 'get-session'
  | 'sign-in'
  | 'change-password'
  | 'sign-up'
  | 'registration-complete'
  | 'other';
type RouteBucket = { startedAt: number; expiresAt: number; count: number; max: number };

/** Fixed-window route storage contract consumed by Better Auth's rate limiter. */
export interface AuthRouteRateLimitStorage {
  consume(
    key: string,
    rule: { readonly window: number; readonly max: number }
  ): Promise<{ allowed: boolean; retryAfter: number | null }>;
}

/** Optional limiter bounds for testing saturation and eviction behaviour. */
export interface SignInLimiterOptions {
  /** Maximum tracked source entries per route pool (defaults to 10,000). */
  readonly maxRouteEntries?: number | undefined;
}

/** The SDK key is `ip|path`. Lookup must use the completion path or it gets a second budget. */
function registrationBudgetKey(key: string): string {
  const sep = key.indexOf('|');
  if (sep < 0) return key;
  const path = key.slice(sep + 1);
  if (path === '/registration/lookup') return `${key.slice(0, sep)}|/registration/complete`;
  return key;
}

function routePoolForKey(key: string): RoutePoolName {
  const sep = key.indexOf('|');
  const path = sep >= 0 ? key.slice(sep + 1) : '';
  if (path === '/get-session') return 'get-session';
  if (path === '/change-password') return 'change-password';
  if (path === '/registration/complete' || path === '/registration/lookup')
    return 'registration-complete';
  if (path === '/sign-in' || path.startsWith('/sign-in/')) return 'sign-in';
  if (path === '/sign-up' || path.startsWith('/sign-up/')) return 'sign-up';
  return 'other';
}

/** Complements the SDK's source limiter with fixed-window route storage, per-account admission, and native threshold Audit. */
export function createSignInLimiter(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  options: SignInLimiterOptions = {}
) {
  const refusals = new Map<string, NonNullable<RecentSignIns['lastRefusal']>>();
  const maxRouteEntries = Math.max(1, Math.floor(options.maxRouteEntries ?? 10_000));
  const kinds: Record<AuthAttemptKind, KindBuckets> = {
    'sign-in': { accounts: new Map(), sources: new Map() },
    'change-password': { accounts: new Map(), sources: new Map() },
  };
  const routePools: Record<RoutePoolName, Map<string, RouteBucket>> = {
    'get-session': new Map(),
    'sign-in': new Map(),
    'change-password': new Map(),
    'sign-up': new Map(),
    'registration-complete': new Map(),
    other: new Map(),
  };
  const bucket = (entries: Map<string, Bucket>, key: string): Bucket | null => {
    const now = Date.now();
    const current = entries.get(key);
    if (current && now >= current.startedAt && now - current.startedAt < SIGN_IN_WINDOW_MS)
      return current;
    if (entries.size >= 10_000) {
      for (const [id, entry] of entries)
        if (now < entry.startedAt || now - entry.startedAt >= SIGN_IN_WINDOW_MS) entries.delete(id);
      // Saturation refuses new admission rather than evicting a live account's protection.
      if (entries.size >= 10_000 && !current) return null;
    }
    const next = { startedAt: now, attempts: 0, failures: 0, published: false };
    entries.set(key, next);
    return next;
  };
  const routeStorage: AuthRouteRateLimitStorage = {
    /** Fixed-window counter per route pool; never refuses a fresh source when full and keeps over-limit sources blocked across floods. */
    async consume(key, rule) {
      const storageKey = registrationBudgetKey(key);
      const now = Date.now();
      const windowSeconds = Math.max(1, Math.ceil(rule.window));
      const windowMs = windowSeconds * 1000;
      const pool = routePools[routePoolForKey(storageKey)];
      const current = pool.get(storageKey);
      if (current && now >= current.startedAt && now - current.startedAt < windowMs) {
        if (current.count >= rule.max) {
          return {
            allowed: false,
            retryAfter: Math.max(1, Math.ceil((current.startedAt + windowMs - now) / 1000)),
          };
        }
        current.count++;
        current.max = rule.max;
        current.expiresAt = Math.max(current.expiresAt, current.startedAt + windowMs);
        return { allowed: true, retryAfter: null };
      }
      if (current) pool.delete(storageKey);
      if (rule.max <= 0) {
        return { allowed: false, retryAfter: windowSeconds };
      }
      if (pool.size >= maxRouteEntries) {
        let firstLive: string | undefined;
        for (const [id, entry] of pool) {
          if (now < entry.startedAt || now >= entry.expiresAt) {
            pool.delete(id);
            if (pool.size < maxRouteEntries) break;
            continue;
          }
          if (firstLive === undefined) firstLive = id;
          if (entry.count < entry.max) {
            pool.delete(id);
            break;
          }
        }
        if (pool.size >= maxRouteEntries && firstLive !== undefined) {
          pool.delete(firstLive);
        }
      }
      pool.set(storageKey, { startedAt: now, expiresAt: now + windowMs, count: 1, max: rule.max });
      return { allowed: true, retryAfter: null };
    },
  };
  return {
    routeStorage,
    /** Does not keep account identifiers or passwords in limiter state. */
    async account(request: Request): Promise<string | null> {
      try {
        const copy = request.clone();
        const mediaType = copy.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        // Better Auth accepts form bodies and selects the last occurrence of a repeated field.
        const body: unknown =
          mediaType === 'application/x-www-form-urlencoded'
            ? Object.fromEntries(await copy.formData())
            : await copy.json();
        if (
          !body ||
          typeof body !== 'object' ||
          !('email' in body) ||
          typeof body.email !== 'string'
        )
          return null;
        return accountKey(body.email);
      } catch {
        return null;
      }
    },
    /** Hashes a verified canonical user id so limiter state keeps no raw account identifiers. */
    userKey(userId: string): string {
      return createHash('sha256').update(userId).digest('hex');
    },
    /** Reserves an attempt synchronously, so concurrent requests cannot exceed the account allowance. */
    admit(account: string | null, kind: AuthAttemptKind = 'sign-in'): number | null {
      if (!account) return null;
      const entry = bucket(kinds[kind].accounts, account);
      if (!entry) return SIGN_IN_WINDOW_MS / 1000;
      if (entry.attempts >= 10)
        return Math.max(1, Math.ceil((entry.startedAt + SIGN_IN_WINDOW_MS - Date.now()) / 1000));
      entry.attempts++;
      return null;
    },
    /** Remembers the last refusal of an account; only this history gives way when it is full. */
    refused(account: string | null, reason: SignInRefusalReason): void {
      if (!account) return;
      refusals.delete(account);
      if (refusals.size >= 10_000) refusals.delete(refusals.keys().next().value!);
      refusals.set(account, { reason, at: new Date().toISOString() });
    },
    /** Reads one account without an attempt: it neither starts a window nor counts in one. */
    recent(email: string): RecentSignIns {
      const key = accountKey(email);
      const entry = kinds['sign-in'].accounts.get(key);
      const left = entry ? entry.startedAt + SIGN_IN_WINDOW_MS - Date.now() : 0;
      const isWaiting = entry && entry.attempts >= 10 && left > 0 && left <= SIGN_IN_WINDOW_MS;
      return {
        waitSeconds: isWaiting ? Math.ceil(left / 1000) : null,
        lastRefusal: refusals.get(key) ?? null,
      };
    },
    /** Emits one original event at each account/source crossing, including concurrent failures. */
    async failure(
      account: string | null,
      source: string | null,
      kind: AuthAttemptKind = 'sign-in'
    ): Promise<void> {
      const store = kinds[kind];
      for (const [keyKind, entry, threshold] of [
        ['account', account ? bucket(store.accounts, account) : null, 10],
        ['source', bucket(store.sources, source ?? 'unknown'), 50],
      ] as const) {
        if (!entry) continue;
        entry.failures = Math.min(threshold, entry.failures + 1);
        if (entry.failures !== threshold || entry.published) continue;
        entry.published = true;
        try {
          await recordServerAuditEvent(coreDb.dataRoot, {
            action: 'auth.failure-threshold',
            actor: null,
            outcome: 'failed',
            severity: 'warning',
            summary: JSON.stringify({
              kind,
              keyKind,
              window: SIGN_IN_WINDOW_MS,
              count: threshold,
            }),
          });
        } catch {
          // Never turn refused credentials into admission or repost an uncertain Audit.
          console.error(
            kind === 'change-password'
              ? 'Password-change failure threshold Audit unavailable.'
              : 'Sign-in failure threshold Audit unavailable.'
          );
        }
      }
    },
  };
}

/** The one limiter of a running process, which sign-in writes and an administrator's read asks. */
export type SignInLimiter = ReturnType<typeof createSignInLimiter>;
