import type { ConfigEntityKey } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';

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
