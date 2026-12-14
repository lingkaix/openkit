/**
 * Authenticated Host tenure tuple bound to every Host-authority command at session entry (W5, D1-W5).
 * Includes the actual transport connection identity so a stale round can never refresh a replacement session.
 */
export interface HostTenureBinding {
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
  readonly connectionId: string;
}

/**
 * Current Host Ready facts read through a fresh short query-only Native snapshot inside a synchronous
 * host-0 Core transaction (D1-W5: Core and NanoHost extension DB both cold-open on host 0).
 */
export interface CurrentHostReadyFacts {
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
  readonly physicalEpoch: string | null;
  readonly ready: boolean;
  readonly predecessorFenced: boolean;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string | null;
  readonly activeConnectionId: string | null;
}

/**
 * Closed set of Host-authority write families requiring an explicit tenure predicate with NO default (W5, D1-W5, D1-W11).
 */
export const HOST_AUTHORITY_WRITE_FAMILIES = [
  'host-desired-objects.apply-sync',
  'host-desired-objects.upsert',
  'host-desired-objects.advance-want',
  'host-desired-objects.admit-sandbox-allocation',
  'core-journal.image-intent',
  'core-journal.image-result',
  'core-journal.image-abandon',
  'core-journal.idle-intent',
  'core-journal.idle-settle',
  'core-journal.containment-intent',
  'core-journal.sandbox-release-refusal',
  'nanohost-runtime-target.transition',
  'nanohost-transport.session-write',
  'nanohost-epoch-kernel.transition',
  'nanohost-harness-lifecycle.mutation',
  'nanohost-worker-storage-binding.mutation',
  'nanohost-backend-session.mutation',
  'nanohost-worker-image.mutation',
  'nanohost-first-submission.admit',
  'nanohost-terminal-release.settle',
] as const;

export type HostAuthorityWriteFamily = (typeof HOST_AUTHORITY_WRITE_FAMILIES)[number];

/** Closed refusal reasons returned by an in-transaction tenure predicate. */
export type HostTenureFailureCode =
  | 'tenure_mismatch'
  | 'connection_revoked'
  | 'epoch_fenced'
  | 'target_not_ready'
  | 'receipt_store_mismatch';

/** Result of evaluating a family's mandatory in-transaction tenure predicate. */
export type HostTenureCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: HostTenureFailureCode; readonly reason: string };

/** Mandatory synchronous predicate evaluated inside the owning worker transaction against current Ready facts. */
export type HostTenurePredicate<
  Family extends HostAuthorityWriteFamily = HostAuthorityWriteFamily,
> = (input: {
  readonly family: Family;
  readonly expected: HostTenureBinding;
  readonly current: CurrentHostReadyFacts | null;
}) => HostTenureCheckResult;

/**
 * Exhaustive per-family tenure predicate registry with NO default fallback (W5, D1-W11).
 * Adding a new Host-authority write family fails compilation until its predicate is explicitly registered.
 */
export type HostTenurePredicateRegistry = {
  readonly [Family in HostAuthorityWriteFamily]: HostTenurePredicate<Family>;
};

/** Validates and freezes a complete `HostTenurePredicateRegistry`, refusing missing or non-function entries. */
export function defineHostTenurePredicateRegistry(
  registry: HostTenurePredicateRegistry
): HostTenurePredicateRegistry {
  for (const family of HOST_AUTHORITY_WRITE_FAMILIES) {
    if (typeof registry[family] !== 'function') {
      throw new Error(`Missing mandatory tenure predicate for Host-authority family: ${family}`);
    }
  }
  return Object.freeze({ ...registry });
}

/**
 * Cold-open writer-host placement contract (D1-W5):
 * `core.sqlite` and the NanoHost extension database both cold-open on host 0; no hot move of open handles.
 */
export interface CoreHostPlacementRule {
  readonly serverCoreHostIndex: 0;
  readonly nanoHostExtensionHostIndex: 0;
  readonly workspaceHostIndices: readonly [1, 2, 3, 4];
}

export const CORE_HOST_PLACEMENT_RULE: CoreHostPlacementRule = Object.freeze({
  serverCoreHostIndex: 0,
  nanoHostExtensionHostIndex: 0,
  workspaceHostIndices: Object.freeze([1, 2, 3, 4] as const),
});
