/**
 * Authenticated Host tenure tuple bound to every Host-authority command at session entry (W5, D1-W5).
 * Includes the actual transport connection identity (`connectionId`) enforced via Main revocation (A1, A11)
 * since Native persisted rows store Ready/Epoch/generation/receiptStoreId without live connectionId.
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
 * Live `activeConnectionId` is verified on Main via synchronous session revocation (A1, A11).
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
}

/**
 * Check discipline per real Host-authority write operation (A11, A-P3):
 * - `'current-ready-and-connection'`: requires live authenticated `HostTenureBinding` (including `connectionId` and first empty Sync) checked against current Ready facts + Main connection liveness.
 * - `'worker-control'`: worker-shim writes authenticated by Worker lineage, admitted binding, tokenHash, lease, and sequence; never requires a Host connection binding (D12).
 * - `'original-connection-close'`: exact close of an original connection generation; carries original connection identity as evidence rather than a live-connection grant, so synchronous session revocation does not block it (D1).
 * - `'original-record-or-allocation'`: checked in-transaction against durable original record / allocation / Epoch fencing facts.
 */
export type HostTenureCheckDiscipline =
  | 'current-ready-and-connection'
  | 'worker-control'
  | 'original-connection-close'
  | 'original-record-or-allocation';

/**
 * Exhaustive map of real Host-authority storage write operations (`ControlCoreJournalInput['kind']`,
 * `NanoHostOwnerMutation['kind']`, `ControlWorkerCommand['operation']`) to their tenure check discipline (W5, D1-W5, A11, A-P3).
 * Distinguishes `core-journal.idle-delete-result` from `core-journal.idle-settle` and covers first empty Sync.
 */
export const HOST_AUTHORITY_OPERATION_DISCIPLINE = Object.freeze({
  'core-journal.host-desired-objects.apply-sync': 'current-ready-and-connection',
  'core-journal.host-desired-objects.upsert': 'current-ready-and-connection',
  'core-journal.host-desired-objects.advance-want': 'original-record-or-allocation',
  'core-journal.host-desired-objects.admit-sandbox-allocation': 'original-record-or-allocation',
  'core-journal.host-desired-objects.withdraw-core-sandbox-allocation':
    'original-record-or-allocation',
  'core-journal.host-desired-objects.complete-handoff': 'original-record-or-allocation',
  'core-journal.image-intent': 'current-ready-and-connection',
  'core-journal.image-result': 'original-record-or-allocation',
  'core-journal.image-abandon': 'original-record-or-allocation',
  'core-journal.idle-intent': 'original-record-or-allocation',
  'core-journal.idle-delete-scope': 'original-record-or-allocation',
  'core-journal.idle-delete-result': 'original-record-or-allocation',
  'core-journal.idle-settle': 'original-record-or-allocation',
  'core-journal.retirement-inspection-intent': 'original-record-or-allocation',
  'core-journal.retirement-inspection-scope': 'original-record-or-allocation',
  'core-journal.retirement-inspection-result': 'original-record-or-allocation',
  'core-journal.containment-intent': 'current-ready-and-connection',
  'core-journal.containment-stop-outcome': 'original-record-or-allocation',
  'core-journal.sandbox-release-refusal': 'current-ready-and-connection',
  'core-journal.sandbox-release-refusal-handoff': 'original-record-or-allocation',
  'nanohost-owner.runtime-target': 'original-record-or-allocation',
  'nanohost-owner.runtime-target.close': 'original-connection-close',
  'nanohost-owner.transport': 'original-record-or-allocation',
  'nanohost-owner.stage-invalidation': 'original-record-or-allocation',
  'nanohost-owner.settle-invalidation': 'original-record-or-allocation',
  'nanohost-owner.begin-retirement': 'original-record-or-allocation',
  'nanohost-owner.harness-lifecycle': 'original-record-or-allocation',
  'nanohost-owner.harness-turn-lifecycle': 'original-record-or-allocation',
  'nanohost-owner.harness-idle-sandbox': 'original-record-or-allocation',
  'nanohost-owner.worker-storage-binding': 'original-record-or-allocation',
  'nanohost-owner.worker-storage-purge': 'original-record-or-allocation',
  'nanohost-owner.backend-session': 'original-record-or-allocation',
  'nanohost-owner.backend-session-materialize': 'original-record-or-allocation',
  'nanohost-owner.worker-image': 'original-record-or-allocation',
  'nanohost-owner.prepared-image-result': 'original-record-or-allocation',
  'nanohost-owner.task-ingress-close': 'original-record-or-allocation',
  'nanohost-owner.recovery-classification': 'original-record-or-allocation',
  'nanohost-owner.cleanup-only-classification': 'original-record-or-allocation',
  'nanohost-owner.sandbox-release-refusal-drain': 'original-record-or-allocation',
  'nanohost-owner.sandbox-release-refusal-detach': 'original-record-or-allocation',
  'nanohost-owner.undelivered-refusal-successor': 'original-record-or-allocation',
  'nanohost-epoch-kernel.transition': 'original-record-or-allocation',
  'worker-control-heartbeat': 'worker-control',
  'worker-control-record': 'worker-control',
  'worker-control-final-status': 'worker-control',
} as const satisfies Record<string, HostTenureCheckDiscipline>);

export type HostAuthorityWriteFamily = keyof typeof HOST_AUTHORITY_OPERATION_DISCIPLINE;

/** Closed list of all Host-authority write operations requiring an explicit predicate with NO default (W5, D1-W11, A11). */
export const HOST_AUTHORITY_WRITE_FAMILIES: readonly HostAuthorityWriteFamily[] = Object.freeze(
  Object.keys(HOST_AUTHORITY_OPERATION_DISCIPLINE) as HostAuthorityWriteFamily[]
);

/** Returns whether `family` requires a live authenticated `HostTenureBinding` (with `connectionId`) at command entry (A11). */
export function requiresCurrentReadyTenure(family: string): family is HostAuthorityWriteFamily {
  return (
    Object.hasOwn(HOST_AUTHORITY_OPERATION_DISCIPLINE, family) &&
    HOST_AUTHORITY_OPERATION_DISCIPLINE[family as HostAuthorityWriteFamily] ===
      'current-ready-and-connection'
  );
}

/** Returns whether `family` is a Host-authority write operation requiring a registered predicate. */
export function isHostAuthorityWriteFamily(family: string): family is HostAuthorityWriteFamily {
  return Object.hasOwn(HOST_AUTHORITY_OPERATION_DISCIPLINE, family);
}

/**
 * Uniquely derives the `HostAuthorityWriteFamily` predicate key from a real `ControlWorkerCommand` shape
 * (`operation` + inner `input`/`mutation` subkind) so C1, C2a, C2b, and C3 always agree on one canonical mapping (A11).
 * Returns `null` only for operations outside Host-authority write families.
 */
export function resolveHostAuthorityWriteFamily(command: {
  readonly operation: string;
  readonly input?: unknown;
  readonly mutation?: unknown;
}): HostAuthorityWriteFamily | null {
  const op = command.operation;
  if (op === 'worker-control-heartbeat') return 'worker-control-heartbeat';
  if (op === 'worker-control-record') return 'worker-control-record';
  if (op === 'worker-control-final-status') return 'worker-control-final-status';
  if (op === 'nanohost-epoch-kernel') return 'nanohost-epoch-kernel.transition';
  if (op === 'runtime-target') {
    const input =
      command.input !== null && typeof command.input === 'object'
        ? (command.input as Record<string, unknown>)
        : null;
    const inner =
      input?.input !== null && typeof input?.input === 'object'
        ? (input.input as Record<string, unknown>)
        : input;
    if (inner?.kind === 'close') return 'nanohost-owner.runtime-target.close';
    return 'nanohost-owner.runtime-target';
  }
  if (op === 'nanohost-transport') return 'nanohost-owner.transport';
  if (op === 'harness-lifecycle') return 'nanohost-owner.harness-lifecycle';
  if (op === 'worker-storage-binding') return 'nanohost-owner.worker-storage-binding';
  if (op === 'backend-session') return 'nanohost-owner.backend-session';
  if (op === 'worker-image') return 'nanohost-owner.worker-image';

  if (op === 'core-journal') {
    const input =
      command.input !== null && typeof command.input === 'object'
        ? (command.input as Record<string, unknown>)
        : null;
    const kind = typeof input?.kind === 'string' ? input.kind : null;
    if (kind === 'host-desired-objects') {
      const mutation =
        input?.mutation !== null && typeof input?.mutation === 'object'
          ? (input.mutation as Record<string, unknown>)
          : null;
      const mutKind = typeof mutation?.kind === 'string' ? mutation.kind : null;
      if (mutKind === 'apply-sync') return 'core-journal.host-desired-objects.apply-sync';
      if (mutKind === 'upsert') return 'core-journal.host-desired-objects.upsert';
      if (mutKind === 'advance-want') return 'core-journal.host-desired-objects.advance-want';
      if (mutKind === 'admit-sandbox-allocation')
        return 'core-journal.host-desired-objects.admit-sandbox-allocation';
      if (mutKind === 'withdraw-core-sandbox-allocation')
        return 'core-journal.host-desired-objects.withdraw-core-sandbox-allocation';
      if (mutKind === 'complete-handoff')
        return 'core-journal.host-desired-objects.complete-handoff';
      return null;
    }
    if (kind !== null) {
      const candidate = `core-journal.${kind}`;
      if (isHostAuthorityWriteFamily(candidate)) return candidate;
    }
    return null;
  }

  if (op === 'nanohost-owner') {
    const mutation =
      command.mutation !== null && typeof command.mutation === 'object'
        ? (command.mutation as Record<string, unknown>)
        : null;
    const kind = typeof mutation?.kind === 'string' ? mutation.kind : null;
    if (kind === 'runtime-target') {
      const mutInput =
        mutation?.input !== null && typeof mutation?.input === 'object'
          ? (mutation.input as Record<string, unknown>)
          : null;
      const inner =
        mutInput?.input !== null && typeof mutInput?.input === 'object'
          ? (mutInput.input as Record<string, unknown>)
          : mutInput;
      if (inner?.kind === 'close') return 'nanohost-owner.runtime-target.close';
      return 'nanohost-owner.runtime-target';
    }
    if (kind !== null) {
      const candidate = `nanohost-owner.${kind}`;
      if (isHostAuthorityWriteFamily(candidate)) return candidate;
    }
    return null;
  }

  return null;
}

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

/** Mandatory synchronous predicate evaluated inside the owning worker transaction against current Ready / durable facts. */
export type HostTenurePredicate<
  Family extends HostAuthorityWriteFamily = HostAuthorityWriteFamily,
> = (input: {
  readonly family: Family;
  readonly discipline: (typeof HOST_AUTHORITY_OPERATION_DISCIPLINE)[Family];
  readonly expected: HostTenureBinding | null;
  readonly current: CurrentHostReadyFacts | null;
}) => HostTenureCheckResult;

/**
 * Exhaustive per-operation tenure predicate registry with NO default fallback (W5, D1-W11, A11).
 * Adding a new Host-authority operation fails compilation until its predicate is explicitly registered.
 */
export type HostTenurePredicateRegistry = {
  readonly [Family in HostAuthorityWriteFamily]: HostTenurePredicate<Family>;
};

/**
 * Validates and freezes a complete `HostTenurePredicateRegistry`.
 * Inspects OWN enumerable properties on `registry` and validates the final frozen table (refusing prototype-inherited entries) (A11).
 */
export function defineHostTenurePredicateRegistry(
  registry: HostTenurePredicateRegistry
): HostTenurePredicateRegistry {
  if (registry === null || typeof registry !== 'object') {
    throw new TypeError('HostTenurePredicateRegistry must be a non-null object.');
  }
  const built = Object.create(null) as Record<HostAuthorityWriteFamily, HostTenurePredicate>;
  for (const family of HOST_AUTHORITY_WRITE_FAMILIES) {
    if (!Object.hasOwn(registry, family)) {
      throw new Error(
        `Missing own mandatory tenure predicate for Host-authority operation: ${family}`
      );
    }
    const predicate = registry[family];
    if (typeof predicate !== 'function') {
      throw new Error(
        `Invalid non-function tenure predicate for Host-authority operation: ${family}`
      );
    }
    built[family] = predicate as HostTenurePredicate;
  }
  const frozen = Object.freeze(built) as HostTenurePredicateRegistry;
  for (const family of HOST_AUTHORITY_WRITE_FAMILIES) {
    if (!Object.hasOwn(frozen, family) || typeof frozen[family] !== 'function') {
      throw new Error(`Final tenure registry failed own-property verification for: ${family}`);
    }
  }
  return frozen;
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
