import type { ConfigEntityKey } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { OperationError } from '../operation-error-core.js';
import {
  type CoreStorageWriteOptions,
  getCoreStorageClient,
  type StorageDbTarget,
} from '../storage/core-write-entry.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import type { CommittedConfigRevisionRef } from './config-spine-contract.js';
import { configStorageOperations } from './config-storage-operations.js';

/** Effective Turn admission snapshot compared across consecutive Turns (ENG-SWITCH-GRANULARITY-1228, S2 §4.8). */
export interface EffectiveTurnSetup {
  readonly principalId: string;
  readonly audienceKey: string;
  readonly logicalModelId: string;
  readonly modelContractDigest: string;
  readonly agentId: string;
  readonly profileId: string | null;
  readonly mandatoryInstructionsDigest: string;
  readonly toolSchemasDigest: string;
  readonly toolOrder: readonly string[];
  /** Authorized additive facts (e.g., available Material IDs/digests, non-mandatory notices). */
  readonly authorizedAdditiveFacts: readonly {
    readonly factId: string;
    readonly sourceKind: 'material' | 'workspace-notice' | 'skill-hint';
    readonly digest: string;
    readonly summaryText: string;
  }[];
  /** IDs of previously carried facts/materials that are now inaccessible or revoked. */
  readonly revokedPriorFactIds?: readonly string[] | undefined;
  /** Whether a specific Task or session selection explicitly pins the current setup. */
  readonly pinnedSelectionActive?: boolean | undefined;
}

/** One structured tail update appended after prior exchanges without rewriting history or elevating trust. */
export interface TailContextUpdate {
  readonly factId: string;
  readonly sourceKind: 'material' | 'workspace-notice' | 'skill-hint';
  readonly role: 'system-observation';
  readonly trustBoundary: 'untrusted-material' | 'authorized-metadata';
  readonly digest: string;
  readonly text: string;
}

/** Closed continuity decision for consecutive Turns in one Thread (S2 §4.8). */
export type ConsecutiveTurnContinuityDecision =
  | {
      readonly outcome: 'reuse-prefix';
      readonly keepSession: true;
      readonly tailUpdates: readonly [];
      readonly reason: 'unchanged-effective-setup' | 'lower-priority-default-ignored-under-pin';
    }
  | {
      readonly outcome: 'append-tail';
      readonly keepSession: true;
      readonly tailUpdates: readonly TailContextUpdate[];
      readonly reason: 'additive-authorized-facts';
    }
  | {
      readonly outcome: 'fresh-context';
      readonly keepSession: false;
      readonly tailUpdates: readonly [];
      readonly reason:
        | 'principal-or-audience-changed'
        | 'model-contract-changed'
        | 'agent-or-profile-changed'
        | 'mandatory-instructions-changed'
        | 'tool-contract-or-order-changed'
        | 'prior-material-revoked';
    }
  | {
      readonly outcome: 'refuse';
      readonly keepSession: false;
      readonly tailUpdates: readonly [];
      readonly reason: 'unsafe-separation-unprovable';
    };

/**
 * Decides whether a consecutive Turn can keep its stable prompt prefix & native session, append
 * additive authorized updates at the tail, start a fresh safe context, or refuse (S2 §4.8).
 *
 * Guarantees:
 * - Never injects revision IDs or timestamps into the prefix on unchanged effective setup.
 * - Keeps valid more-specific Task/session choices stable when a lower-priority default changes.
 * - Appends additive facts at the tail without mutating past Turns or elevating untrusted material.
 * - Omits already-represented facts (idempotent tail updates).
 * - Immediately forces a fresh safe context (or refusal) on revocation, visibility loss, or
 *   incompatible instructions/model/Tool contracts; never postpones revocation for cache hits.
 * - Never bridges unrelated principals or audiences to improve a cache hit rate.
 */
export function evaluateConsecutiveTurnContinuity(args: {
  readonly previous: EffectiveTurnSetup | null;
  readonly next: EffectiveTurnSetup;
  readonly safeSeparationProvable?: boolean | undefined;
}): ConsecutiveTurnContinuityDecision {
  if (args.safeSeparationProvable === false) {
    return {
      outcome: 'refuse',
      keepSession: false,
      tailUpdates: [],
      reason: 'unsafe-separation-unprovable',
    };
  }
  const prev = args.previous;
  if (!prev) {
    return {
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'mandatory-instructions-changed',
    };
  }

  // Never bridge unrelated principals or audiences.
  if (prev.principalId !== args.next.principalId || prev.audienceKey !== args.next.audienceKey) {
    return {
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'principal-or-audience-changed',
    };
  }

  // Immediate exclusion on any revoked/inaccessible prior material.
  if ((args.next.revokedPriorFactIds?.length ?? 0) > 0) {
    return {
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'prior-material-revoked',
    };
  }
  const nextFactIds = new Set(args.next.authorizedAdditiveFacts.map((f) => f.factId));
  for (const prevFact of prev.authorizedAdditiveFacts) {
    if (!nextFactIds.has(prevFact.factId)) {
      return {
        outcome: 'fresh-context',
        keepSession: false,
        tailUpdates: [],
        reason: 'prior-material-revoked',
      };
    }
  }

  // Incompatible mandatory instructions, model contract, Agent/profile, or Tool schema/order.
  if (
    prev.logicalModelId !== args.next.logicalModelId ||
    prev.modelContractDigest !== args.next.modelContractDigest
  ) {
    return {
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'model-contract-changed',
    };
  }
  if (prev.agentId !== args.next.agentId || prev.profileId !== args.next.profileId) {
    return {
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'agent-or-profile-changed',
    };
  }
  if (prev.mandatoryInstructionsDigest !== args.next.mandatoryInstructionsDigest) {
    return {
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'mandatory-instructions-changed',
    };
  }
  if (
    prev.toolSchemasDigest !== args.next.toolSchemasDigest ||
    canonicalJsonText(prev.toolOrder) !== canonicalJsonText(args.next.toolOrder)
  ) {
    return {
      outcome: 'fresh-context',
      keepSession: false,
      tailUpdates: [],
      reason: 'tool-contract-or-order-changed',
    };
  }

  // Compute additive facts not already represented at the same digest in `prev`.
  const prevByFactId = new Map(prev.authorizedAdditiveFacts.map((f) => [f.factId, f.digest]));
  const tailUpdates: TailContextUpdate[] = [];
  for (const fact of args.next.authorizedAdditiveFacts) {
    if (prevByFactId.get(fact.factId) === fact.digest) continue;
    tailUpdates.push({
      factId: fact.factId,
      sourceKind: fact.sourceKind,
      role: 'system-observation',
      trustBoundary: fact.sourceKind === 'material' ? 'untrusted-material' : 'authorized-metadata',
      digest: fact.digest,
      text: fact.summaryText,
    });
  }

  if (tailUpdates.length > 0) {
    return {
      outcome: 'append-tail',
      keepSession: true,
      tailUpdates,
      reason: 'additive-authorized-facts',
    };
  }

  return {
    outcome: 'reuse-prefix',
    keepSession: true,
    tailUpdates: [],
    reason: args.next.pinnedSelectionActive
      ? 'lower-priority-default-ignored-under-pin'
      : 'unchanged-effective-setup',
  };
}

/**
 * Extracts strictly metadata-only OTel span correlation attributes from pinned Turn config refs
 * (S2 §4.8: zero prompts, zero secrets, zero Tool bodies).
 */
export function buildTelemetryConfigCorrelationAttributes(args: {
  readonly turnConfigRefs: readonly {
    readonly key: ConfigEntityKey;
    readonly revisionId: string;
    readonly documentDigest: string;
  }[];
  readonly activePolicyRevisionId: string | null;
  readonly agentId: string;
  readonly logicalModelId: string;
}): Readonly<Record<string, string>> {
  const configTupleDigest = policyDigest(
    args.turnConfigRefs.map((ref) => [
      ref.key.scopeKind,
      ref.key.ownerId,
      ref.key.kind,
      ref.key.instanceId,
      ref.revisionId,
    ])
  );
  return {
    'openkit.config.revision': configTupleDigest,
    ...(args.activePolicyRevisionId
      ? { 'openkit.policy.revision': args.activePolicyRevisionId }
      : {}),
    'openkit.agent.id': args.agentId,
    'openkit.logical_model.id': args.logicalModelId,
  };
}

/** Narrow projection target compatible with `RuntimeConfigManager` without coupling to runtime internals. */
export interface PinnedConfigProjectionTarget {
  publishCommittedConfigRevision(
    key: ConfigEntityKey,
    document: unknown | null,
    removed: boolean,
    meta?: { readonly revisionId: string; readonly documentDigest: string } | undefined
  ): void;
}

/** One verified historical configuration revision read for a queued or resumed Turn (S2 §4.7). */
export interface ResolvedPinnedConfigRevision {
  readonly key: ConfigEntityKey;
  readonly revisionId: string;
  readonly documentDigest: string;
  readonly document: unknown;
  readonly currentRevisionId: string;
}

/** Closed block reasons when a pinned Turn reference cannot be safely materialized at launch. */
export type PinnedTurnConfigBlockCode =
  | 'turn_config_ref_missing'
  | 'turn_config_ref_removed'
  | 'turn_config_ref_withdrawn'
  | 'turn_config_ref_integrity_mismatch'
  | 'turn_config_ref_scope_mismatch'
  | 'turn_config_ref_unreadable';

/** Result of resolving stored `turn_config_refs` for a queued or resumed Turn (S2 §4.7). */
export type PinnedTurnConfigResolution =
  | {
      readonly kind: 'unpinned';
      readonly refs: readonly [];
    }
  | {
      readonly kind: 'resolved';
      readonly refs: readonly CommittedConfigRevisionRef[];
      readonly revisions: ReadonlyMap<string, ResolvedPinnedConfigRevision>;
      /** Projects every verified pinned revision onto an isolated overlay snapshot manager. */
      readonly applyTo: (target: PinnedConfigProjectionTarget) => void;
    }
  | {
      readonly kind: 'blocked';
      readonly code: PinnedTurnConfigBlockCode;
      readonly message: string;
      readonly ref: CommittedConfigRevisionRef;
    };

/** Narrow off-Main read port for resolving stored Turn configuration references. */
export interface PinnedTurnConfigReader {
  readTurnConfigRefs(
    workspaceId: string,
    turnId: string,
    signal?: AbortSignal
  ): Promise<readonly CommittedConfigRevisionRef[]>;
  readConfigRevision(
    key: ConfigEntityKey,
    revisionId?: string,
    signal?: AbortSignal
  ): Promise<{
    readonly currentRevisionId: string | null;
    readonly selected: {
      readonly revisionId: string;
      readonly documentDigest: string;
      readonly removed: boolean;
      readonly document: unknown | null;
    } | null;
  }>;
}

function pinnedRefMapKey(key: ConfigEntityKey): string {
  return `${key.scopeKind}:${key.ownerId}:${key.kind}:${key.instanceId}`;
}

/**
 * Matches `runtime/launch-permission.ts:121-131`: only a typed refusal below 500 is definitive.
 * Statusless `ControlStoreWorkerError` (`busy`, `unavailable`, `sql-failed`), `ControlStoreBusyError`,
 * aborts, and >=500 faults rethrow so the runner's bounded retry/cancellation policy governs them
 * without permanently killing a healthy Turn or launching on unverified state.
 */
function isDefinitiveStorageReadRefusal(error: unknown): boolean {
  return (
    (error instanceof StorageOperationRefusalError || error instanceof OperationError) &&
    error.status < 500
  );
}

/**
 * Resolves every stored `(key, revisionId, documentDigest)` reference for a queued or resumed
 * Turn (S2 §4.7 lines 227–232). Never substitutes current settings for a missing, removed,
 * withdrawn, or digest-mismatched required reference; only definitive typed <500 refusals block
 * directly, while transient/statusless faults and cancellations rethrow for bounded runner handling.
 */
export async function resolvePinnedTurnConfigRevisions(input: {
  readonly workspaceId: string;
  readonly turnId: string;
  readonly reader: PinnedTurnConfigReader;
  readonly signal?: AbortSignal | undefined;
}): Promise<PinnedTurnConfigResolution> {
  input.signal?.throwIfAborted();
  const storedRefs = await input.reader.readTurnConfigRefs(
    input.workspaceId,
    input.turnId,
    input.signal
  );
  if (storedRefs.length === 0) {
    return { kind: 'unpinned', refs: [] };
  }

  const dedupedRefs: CommittedConfigRevisionRef[] = [];
  const seenByKey = new Map<string, CommittedConfigRevisionRef>();
  for (const ref of storedRefs) {
    const mapKey = pinnedRefMapKey(ref.key);
    const prev = seenByKey.get(mapKey);
    if (prev) {
      if (prev.revisionId !== ref.revisionId || prev.documentDigest !== ref.documentDigest) {
        return {
          kind: 'blocked',
          code: 'turn_config_ref_integrity_mismatch',
          message: `Turn ${input.turnId} carries conflicting pinned configuration references for ${mapKey}.`,
          ref,
        };
      }
      continue;
    }
    if (ref.key.scopeKind === 'workspace' && ref.key.ownerId !== input.workspaceId) {
      return {
        kind: 'blocked',
        code: 'turn_config_ref_scope_mismatch',
        message: `Turn ${input.turnId} pinned Workspace configuration ${mapKey} outside Workspace ${input.workspaceId}.`,
        ref,
      };
    }
    seenByKey.set(mapKey, ref);
    dedupedRefs.push(ref);
  }

  const revisions = new Map<string, ResolvedPinnedConfigRevision>();
  for (const ref of dedupedRefs) {
    input.signal?.throwIfAborted();
    const mapKey = pinnedRefMapKey(ref.key);
    let read: Awaited<ReturnType<PinnedTurnConfigReader['readConfigRevision']>>;
    try {
      read = await input.reader.readConfigRevision(ref.key, ref.revisionId, input.signal);
    } catch (error) {
      if (!isDefinitiveStorageReadRefusal(error)) throw error;
      return {
        kind: 'blocked',
        code: 'turn_config_ref_unreadable',
        message: `Pinned configuration reference ${mapKey}@${ref.revisionId} could not be read.`,
        ref,
      };
    }
    if (!read.selected) {
      return {
        kind: 'blocked',
        code: 'turn_config_ref_missing',
        message: `Pinned configuration revision ${mapKey}@${ref.revisionId} is missing.`,
        ref,
      };
    }
    if (
      read.selected.revisionId !== ref.revisionId ||
      read.selected.documentDigest !== ref.documentDigest
    ) {
      return {
        kind: 'blocked',
        code: 'turn_config_ref_integrity_mismatch',
        message: `Pinned configuration revision ${mapKey}@${ref.revisionId} failed revision or digest verification.`,
        ref,
      };
    }
    if (read.selected.removed || read.selected.document === null) {
      return {
        kind: 'blocked',
        code: 'turn_config_ref_removed',
        message: `Pinned configuration revision ${mapKey}@${ref.revisionId} is removed and cannot launch.`,
        ref,
      };
    }
    if (read.currentRevisionId === null) {
      return {
        kind: 'blocked',
        code: 'turn_config_ref_withdrawn',
        message: `Configuration entity ${mapKey} has no active head and cannot launch Turn ${input.turnId}.`,
        ref,
      };
    }
    // Current safety/withdrawal check: if a pinned Agent or Provider has since been removed at
    // head, block launch explicitly rather than running a withdrawn entity.
    if (
      read.currentRevisionId !== ref.revisionId &&
      (ref.key.kind === 'agent' || ref.key.kind === 'provider')
    ) {
      input.signal?.throwIfAborted();
      let currentHead: Awaited<ReturnType<PinnedTurnConfigReader['readConfigRevision']>>;
      try {
        currentHead = await input.reader.readConfigRevision(ref.key, undefined, input.signal);
      } catch (error) {
        if (!isDefinitiveStorageReadRefusal(error)) throw error;
        return {
          kind: 'blocked',
          code: 'turn_config_ref_unreadable',
          message: `Current head for pinned ${mapKey} could not be verified before launch.`,
          ref,
        };
      }
      if (!currentHead.selected || currentHead.selected.removed) {
        return {
          kind: 'blocked',
          code: 'turn_config_ref_withdrawn',
          message: `Pinned ${ref.key.kind} "${ref.key.instanceId}" has been removed since Turn admission and cannot launch.`,
          ref,
        };
      }
    }

    revisions.set(mapKey, {
      key: ref.key,
      revisionId: read.selected.revisionId,
      documentDigest: read.selected.documentDigest,
      document: read.selected.document,
      currentRevisionId: read.currentRevisionId,
    });
  }

  return {
    kind: 'resolved',
    refs: dedupedRefs,
    revisions,
    applyTo: (target: PinnedConfigProjectionTarget) => {
      for (const entry of revisions.values()) {
        target.publishCommittedConfigRevision(entry.key, entry.document, false, {
          revisionId: entry.revisionId,
          documentDigest: entry.documentDigest,
        });
      }
    },
  };
}

/**
 * Creates the off-Main Storage Worker reader for resolving pinned Turn configuration references
 * across Core, Workspace, and User SQLite databases.
 */
export function createOffMainPinnedTurnConfigReader(dataRoot: string): PinnedTurnConfigReader {
  const client = getCoreStorageClient(dataRoot);
  return {
    readTurnConfigRefs: async (workspaceId, turnId, signal) => {
      const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
        access: 'read',
        signal,
      });
      return client.read(
        wsTarget,
        configStorageOperations.ops.readTurnConfigRefs,
        { workspaceId, turnId },
        { signal }
      );
    },
    readConfigRevision: async (key, revisionId, signal) => {
      const target =
        key.scopeKind === 'server'
          ? coreTarget(dataRoot)
          : key.scopeKind === 'user'
            ? userTarget(dataRoot, key.ownerId)
            : await workspaceTarget(dataRoot, key.ownerId, { access: 'read', signal });
      const read = await client.read(
        target,
        configStorageOperations.ops.readHeadOrRevision,
        revisionId === undefined ? { key } : { key, revisionId },
        { signal }
      );
      return {
        currentRevisionId: read.currentRevisionId,
        selected: read.selected
          ? {
              revisionId: read.selected.revisionId,
              documentDigest: read.selected.documentDigest,
              removed: read.selected.removed,
              document: read.selected.document,
            }
          : null,
      };
    },
  };
}

/** Persists the pinned configuration revision references for an admitted Turn in Workspace storage. */
export async function recordTurnConfigRefs(
  dataRoot: string,
  target: StorageDbTarget<'workspace'>,
  input: {
    readonly workspaceId: string;
    readonly turnId: string;
    readonly refs: readonly CommittedConfigRevisionRef[];
  },
  options?: CoreStorageWriteOptions
): Promise<{ readonly replayed: boolean; readonly value: { readonly count: number } }> {
  return await getCoreStorageClient(dataRoot).write(
    target,
    configStorageOperations.ops.recordTurnConfigRefs,
    {
      workspaceId: input.workspaceId,
      turnId: input.turnId,
      refs: [...input.refs],
    },
    options
  );
}

/**
 * Off-Main S2 lookup interface for the shared runner (`worker-turn-runner.ts`) to resolve the
 * exact pinned configuration revisions of a queued or resumed Turn by stored `(key, revisionId,
 * documentDigest)` without silently substituting current settings (S2 §4.7).
 */
export async function readPinnedTurnConfigOffMain(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly turnId: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<PinnedTurnConfigResolution> {
  return resolvePinnedTurnConfigRevisions({
    workspaceId: input.workspaceId,
    turnId: input.turnId,
    reader: createOffMainPinnedTurnConfigReader(input.dataRoot),
    signal: input.signal,
  });
}
