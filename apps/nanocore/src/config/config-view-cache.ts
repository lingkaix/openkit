import type { ConfigEntityKey, ConfigKindId, ConfigScopeKind } from '@openkit/config-schema';
import { OperationError } from '../operation-error-core.js';
import type {
  ConfigKindDescriptor,
  ConfigSqlHandle,
  ConfigStoredRevision,
} from './config-spine-contract.js';
import { readConfigHeadIdInTx, readConfigHeadInTx } from './config-spine-sql.js';

/** Stable composite cache key for one `(scope, owner, generation, kind, instance, revision)`. */
export function formatScopedCacheKey(parts: {
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly generation: string;
  readonly kind: ConfigKindId;
  readonly instanceId: string;
  readonly revisionId: string;
  readonly dependencyTuple?: string | undefined;
}): string {
  return [
    parts.scopeKind,
    parts.ownerId,
    parts.generation,
    parts.kind,
    parts.instanceId,
    parts.revisionId,
    parts.dependencyTuple ?? '',
  ].join('\0');
}

/**
 * Atomic in-memory compiled snapshot for Server-scoped kinds (`C`, S2 §3.1 & §4.8).
 *
 * Published strictly in commit order after SQLite acknowledges a commit; discarded on rollback
 * or lost acknowledgement so the next dependent read must re-verify committed heads from SQLite
 * and fail closed if unreadable.
 */
export class ServerConfigSnapshotCache<
  TCompiled = ReadonlyMap<string, ConfigStoredRevision<unknown>>,
> {
  private currentView: {
    readonly commitSeq: number;
    readonly revisionTuple: string;
    readonly value: TCompiled;
  } | null = null;
  private invalidated = false;

  /** Publishes a prepared immutable C view strictly in monotonic commit order. */
  public publishCommitted(args: {
    readonly commitSeq: number;
    readonly revisionTuple: string;
    readonly value: TCompiled;
  }): boolean {
    if (this.currentView && args.commitSeq <= this.currentView.commitSeq) {
      return false;
    }
    this.currentView = args;
    this.invalidated = false;
    return true;
  }

  /**
   * Discards the cached view on rollback, restore, or lost acknowledgement.
   * Subsequent reads cannot reuse the superseded view until a fresh verified read installs one.
   */
  public discardForReverify(): void {
    this.currentView = null;
    this.invalidated = true;
  }

  /** Returns the current compiled view only when verified and not invalidated. */
  public current(): TCompiled | null {
    if (this.invalidated || !this.currentView) return null;
    return this.currentView.value;
  }

  /** Returns the verified revision tuple of the installed C view, or null if absent/invalidated. */
  public currentRevisionTuple(): string | null {
    if (this.invalidated || !this.currentView) return null;
    return this.currentView.revisionTuple;
  }

  /**
   * Reads the cached view if valid; otherwise loads fresh from the authoritative SQLite heads
   * and fails closed if they cannot be verified.
   */
  public readVerified(
    loadAuthoritative: () => {
      readonly commitSeq: number;
      readonly revisionTuple: string;
      readonly value: TCompiled;
    }
  ): TCompiled {
    if (!this.invalidated && this.currentView) {
      return this.currentView.value;
    }
    try {
      const fresh = loadAuthoritative();
      this.currentView = fresh;
      this.invalidated = false;
      return fresh.value;
    } catch (cause) {
      this.currentView = null;
      this.invalidated = true;
      throw new OperationError(
        'recovery_required',
        'Failed to verify committed Server configuration heads after cache invalidation.',
        503,
        { cause }
      );
    }
  }
}

/**
 * Bounded LRU per-scope cache for Workspace (`W`) and User (`U`) configuration heads (S2 §3.1, §4.8).
 *
 * Eliminates `RuntimeConfigSnapshot`'s global $O(\text{Users} + \text{Workspaces})$ resident arrays:
 * cold or unauthorized owners stay completely unopened, and a restore or generation change never
 * hits a superseded generation's entry.
 */
export class ScopedConfigLruCache<TValue = ConfigStoredRevision<unknown>> {
  private readonly entries = new Map<string, TValue>();
  private readonly maxEntries: number;

  public constructor(maxEntries = 256) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('ScopedConfigLruCache maxEntries must be a positive integer.');
    }
    this.maxEntries = maxEntries;
  }

  public get size(): number {
    return this.entries.size;
  }

  public get(cacheKey: string): TValue | undefined {
    if (!this.entries.has(cacheKey)) return undefined;
    const value = this.entries.get(cacheKey)!;
    // Refresh recency.
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, value);
    return value;
  }

  public set(cacheKey: string, value: TValue): void {
    if (this.entries.has(cacheKey)) {
      this.entries.delete(cacheKey);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(cacheKey, value);
  }

  /** Invalidates every cached entry belonging to one `(scopeKind, ownerId)` (e.g., on restore or close). */
  public invalidateOwner(scopeKind: ConfigScopeKind, ownerId: string): number {
    const prefix = `${scopeKind}\0${ownerId}\0`;
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  public clear(): void {
    this.entries.clear();
  }
}

/**
 * Reads the current head for `key` from an ordered SQLite view using `cache` only when the
 * committed `config_heads.revision_id` and `generation` match (S2 §5.3 `readView`).
 *
 * Never lets a stale cache entry hide a newly committed head or owner replacement.
 */
export function readCachedConfigHeadInTx<TDoc>(args: {
  readonly tx: ConfigSqlHandle;
  readonly descriptor: ConfigKindDescriptor<ConfigKindId, TDoc>;
  readonly key: ConfigEntityKey;
  readonly generation: string;
  readonly cache: ScopedConfigLruCache<ConfigStoredRevision<unknown>>;
  readonly dependencyTuple?: string | undefined;
}): ConfigStoredRevision<TDoc> | null {
  const headId = readConfigHeadIdInTx(args.tx, args.key);
  if (!headId) return null;
  const cacheKey = formatScopedCacheKey({
    scopeKind: args.key.scopeKind,
    ownerId: args.key.ownerId,
    generation: args.generation,
    kind: args.key.kind,
    instanceId: args.key.instanceId,
    revisionId: headId,
    dependencyTuple: args.dependencyTuple,
  });
  const cached = args.cache.get(cacheKey);
  if (cached) {
    return cached as ConfigStoredRevision<TDoc>;
  }
  const fresh = readConfigHeadInTx(args.tx, args.descriptor, args.key);
  if (fresh) {
    args.cache.set(cacheKey, fresh);
  }
  return fresh;
}

/**
 * Composes preference precedence (`Specific > General`: Explicit > Task/Goal > User > Workspace > Server)
 * independently from authority intersection (`Effective = Intersection of All Enclosing Scopes`, §1.2).
 */
export function resolveLayeredPreference<T>(layers: {
  readonly explicit?: T | undefined;
  readonly taskOrGoal?: T | undefined;
  readonly user?: T | undefined;
  readonly workspace?: T | undefined;
  readonly server?: T | undefined;
}): T | undefined {
  if (layers.explicit !== undefined) return layers.explicit;
  if (layers.taskOrGoal !== undefined) return layers.taskOrGoal;
  if (layers.user !== undefined) return layers.user;
  if (layers.workspace !== undefined) return layers.workspace;
  return layers.server;
}

/**
 * Intersects an admitted Turn pin with current pre-effect restrictions (S2 §4.8 `checkCurrent`).
 * Never expands an in-flight grant; always blocks when any current restriction revokes the effect.
 */
export function checkCurrentRestrictionAgainstPin(args: {
  readonly admittedAllowed: boolean;
  readonly currentProhibited: boolean;
  readonly currentMembershipActive: boolean;
  readonly currentCredentialUsable: boolean;
  readonly currentSupplyAvailable: boolean;
  readonly currentChannelRefused?: boolean | undefined;
}): { readonly allowed: boolean; readonly refusalReason: string | null } {
  if (!args.admittedAllowed) {
    return { allowed: false, refusalReason: 'not_admitted_in_turn_pin' };
  }
  if (args.currentProhibited) {
    return { allowed: false, refusalReason: 'prohibited_by_current_policy' };
  }
  if (!args.currentMembershipActive) {
    return { allowed: false, refusalReason: 'membership_or_authority_revoked' };
  }
  if (!args.currentCredentialUsable) {
    return { allowed: false, refusalReason: 'credential_revoked_or_stopped' };
  }
  if (!args.currentSupplyAvailable) {
    return { allowed: false, refusalReason: 'supply_disabled_or_removed' };
  }
  if (args.currentChannelRefused) {
    return { allowed: false, refusalReason: 'workspace_channels_refused' };
  }
  return { allowed: true, refusalReason: null };
}
