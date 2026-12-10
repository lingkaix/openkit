import type { ZodType } from 'zod';
import { canonicalIdentifierName, canonicalJsonText } from './common/canonical-json.js';
import {
  allocateEntityId,
  type DerivedEntityKind,
  deriveEntityId,
  type EntityId,
  type EntityKind,
  isEntityId,
} from './common/entity-id.js';
import type { EffectClass, PortHold, PortResult } from './common/port-contract.js';
import {
  type RETAINED_FORMAT_VERSION,
  readRetainedV1,
  writeRetainedV1,
} from './common/retained-format.js';
import { PROTOCOL_VERSION } from './common/version.js';

/** Closed refusal codes emitted by the Contracts (P01) port. */
export type ContractsRefusalCode =
  | 'unsupported_protocol_version'
  | 'invalid_contract_payload'
  | 'invalid_canonical_json'
  | 'invalid_entity_id'
  | 'unsupported_retained_format'
  | 'invalid_deadline';

/** Dispatch observation supplied to the pure C6 Failure Policy evaluator. */
export type FailurePolicyDispatchStatus =
  | 'not-dispatched'
  | 'dispatched-awaiting-ack'
  | 'unknown-after-post'
  | 'accepted-running'
  | 'settled';

/** Observed failure or condition evaluated by pure C6 Failure Policy (`docs/core/fault-tolerance.md`). */
export type FailurePolicyObservation =
  | 'transient-transport-error'
  | 'timeout-or-deadline-expired'
  | 'peer-version-mismatch'
  | 'host-unreachable'
  | 'quota-or-budget-exhausted'
  | 'unproved-stop'
  | 'definite-refusal'
  | 'definite-completion';

/** Pure inputs for C6 Failure Policy calculation; performs zero I/O and renews no authority. */
export interface FailurePolicyEvaluationInput {
  readonly effectClass: EffectClass;
  readonly dispatchStatus: FailurePolicyDispatchStatus;
  readonly nowMs: number;
  readonly deadlineMs: number;
  readonly attemptsSoFar: number;
  readonly maxAttempts: number;
  readonly observation: FailurePolicyObservation;
  readonly capabilities?: {
    readonly receiverEnforcesIdempotency?: boolean;
    readonly canRecycleIncarnationOnce?: boolean;
    readonly canReadBackOriginalKey?: boolean;
  };
}

/** Pure C6 Failure Policy action (`module-map-derived.md` §1 Failure policy, M2 §0 N1). */
export type FailurePolicyDecision =
  | { readonly action: 'finish' }
  | { readonly action: 'inspect'; readonly reason: string }
  | {
      readonly action: 'bounded-retry';
      readonly backoffMs: number;
      readonly remainingBudgetMs: number;
    }
  | { readonly action: 'interrupt'; readonly reason: string }
  | { readonly action: 'hold'; readonly hold: PortHold };

/**
 * P01 · Contracts public port (`packages/protocol/src/index.ts`).
 *
 * Runtime-neutral wire validation, canonical JSON/ID encoding, retained-format v1 framing,
 * and pure C6 Failure Policy evaluation. Performs zero I/O and grants zero authority.
 */
export interface ContractsPort {
  /** Verifies exact release-coupled or protocol wire version compatibility. */
  checkWireVersion(
    peerVersion: string
  ): PortResult<{ readonly protocolVersion: typeof PROTOCOL_VERSION }, ContractsRefusalCode>;

  /** Validates an input value against an owned Zod contract schema. */
  validatePayload<T>(schema: ZodType<T>, input: unknown): PortResult<T, ContractsRefusalCode>;

  /** Encodes structured JSON in deterministic UTF-16 member order without I/O. */
  encodeStructuredJson(
    value: unknown,
    options?: { readonly strictCompleteTuple?: boolean }
  ): PortResult<string, ContractsRefusalCode>;

  /** Validates a prefixed entity identifier at a boundary that names its kind. */
  validateId<Kind extends EntityKind>(
    kind: Kind,
    value: unknown
  ): PortResult<EntityId<Kind>, ContractsRefusalCode>;

  /** Allocates a fresh independent RFC 9562 UUIDv7 entity identifier. */
  allocateId<Kind extends EntityKind>(
    kind: Kind,
    now?: Date
  ): PortResult<EntityId<Kind>, ContractsRefusalCode>;

  /** Derives a deterministic UUIDv5 entity identifier from an owner's complete JSON tuple. */
  deriveId<Kind extends DerivedEntityKind>(
    kind: Kind,
    name: unknown
  ): PortResult<EntityId<Kind>, ContractsRefusalCode>;

  /** Stamps or decodes an owned `schemaVersion: 1` retained record envelope. */
  decodeRetainedRecordV1<T>(
    input: unknown,
    decode: (record: unknown) => T
  ): PortResult<T, ContractsRefusalCode>;

  /** Stamps `schemaVersion: 1` onto a newly written retained record object. */
  stampRetainedRecordV1<T extends object>(
    value: T
  ): T & { schemaVersion: typeof RETAINED_FORMAT_VERSION };

  /** Evaluates bounded wait, retry, inspect, interrupt, or hold with exit for an effect (C6). */
  evaluateFailurePolicy(
    input: FailurePolicyEvaluationInput
  ): PortResult<FailurePolicyDecision, ContractsRefusalCode>;
}

function refusal(
  code: ContractsRefusalCode,
  message: string
): PortResult<never, ContractsRefusalCode> {
  return {
    ok: false,
    refusal: {
      code,
      message,
      owner: 'contracts',
    },
  };
}

/** Pure C6 Failure Policy calculation (`docs/core/fault-tolerance.md` §Unknown Has An Owner & §Exit Of Every Hold). */
export function evaluatePureFailurePolicy(
  input: FailurePolicyEvaluationInput
): PortResult<FailurePolicyDecision, ContractsRefusalCode> {
  if (
    !Number.isFinite(input.nowMs) ||
    !Number.isFinite(input.deadlineMs) ||
    !Number.isInteger(input.attemptsSoFar) ||
    input.attemptsSoFar < 0 ||
    !Number.isInteger(input.maxAttempts) ||
    input.maxAttempts < 1
  ) {
    return refusal('invalid_deadline', 'Failure policy bounds must be finite integers.');
  }

  if (input.observation === 'definite-completion' || input.dispatchStatus === 'settled') {
    return { ok: true, value: { action: 'finish' } };
  }

  if (input.observation === 'definite-refusal') {
    return { ok: true, value: { action: 'interrupt', reason: 'definite_owner_refusal' } };
  }

  if (input.observation === 'quota-or-budget-exhausted') {
    return {
      ok: true,
      value: {
        action: 'hold',
        hold: {
          owner: 'gateway',
          reason: 'quota_or_budget_exhausted',
          exit: 'human',
          exitAction: 'wait_for_reset_or_supply_authorized_route',
        },
      },
    };
  }

  if (input.observation === 'peer-version-mismatch') {
    const canRecycle =
      input.capabilities?.canRecycleIncarnationOnce === true && input.attemptsSoFar < 1;
    return {
      ok: true,
      value: canRecycle
        ? {
            action: 'bounded-retry',
            backoffMs: 0,
            remainingBudgetMs: Math.max(0, input.deadlineMs - input.nowMs),
          }
        : {
            action: 'hold',
            hold: {
              owner: 'hosts',
              reason: 'peer_version_mismatch',
              exit: 'human',
              exitAction: 'install_compatible_peer_release',
            },
          },
    };
  }

  if (input.observation === 'host-unreachable') {
    return {
      ok: true,
      value: {
        action: 'hold',
        hold: {
          owner: 'hosts',
          reason: 'host_unreachable',
          exit: 'human',
          exitAction: 'await_fresh_host_epoch_or_governed_abandonment',
        },
      },
    };
  }

  if (input.observation === 'unproved-stop') {
    return {
      ok: true,
      value: {
        action: 'hold',
        hold: {
          owner: 'execution',
          reason: 'exclusive_resource_stop_unproved',
          bound: new Date(input.deadlineMs).toISOString(),
          exit: 'automatic',
          exitAction: 'drain_and_prove_incarnation_or_epoch_absence',
        },
      },
    };
  }

  // Never replay an unknown post automatically; class (c) and unproved posts must inspect or hold.
  if (
    input.dispatchStatus === 'unknown-after-post' ||
    input.dispatchStatus === 'dispatched-awaiting-ack'
  ) {
    if (input.capabilities?.canReadBackOriginalKey) {
      return { ok: true, value: { action: 'inspect', reason: 'read_back_by_original_key' } };
    }
    return {
      ok: true,
      value: {
        action: 'hold',
        hold: {
          owner: 'execution',
          reason: 'outcome_unknown_after_post',
          exit: 'human',
          exitAction: 'inspect_or_governed_abandonment',
        },
      },
    };
  }

  const remainingBudgetMs = input.deadlineMs - input.nowMs;
  if (remainingBudgetMs <= 0 || input.observation === 'timeout-or-deadline-expired') {
    return { ok: true, value: { action: 'interrupt', reason: 'deadline_expired' } };
  }

  const eligibleForRetry =
    input.dispatchStatus === 'not-dispatched' &&
    input.attemptsSoFar < input.maxAttempts &&
    (input.effectClass !== 'a' || input.capabilities?.receiverEnforcesIdempotency !== false);

  if (eligibleForRetry) {
    const rawBackoffMs = Math.min(250 * 2 ** input.attemptsSoFar, 4000);
    const backoffMs = Math.min(rawBackoffMs, remainingBudgetMs);
    return {
      ok: true,
      value: {
        action: 'bounded-retry',
        backoffMs,
        remainingBudgetMs,
      },
    };
  }

  return { ok: true, value: { action: 'interrupt', reason: 'retry_budget_exhausted' } };
}

/** Binds the P01 Contracts port to the canonical `@openkit/protocol` codecs and validators. */
export function bindContractsPort(): ContractsPort {
  return {
    checkWireVersion(peerVersion) {
      if (peerVersion !== PROTOCOL_VERSION) {
        return refusal(
          'unsupported_protocol_version',
          `Unsupported protocol version; expected ${PROTOCOL_VERSION}.`
        );
      }
      return { ok: true, value: { protocolVersion: PROTOCOL_VERSION } };
    },
    validatePayload(schema, input) {
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        return refusal('invalid_contract_payload', 'Contract payload validation failed.');
      }
      return { ok: true, value: parsed.data };
    },
    encodeStructuredJson(value, options) {
      try {
        const text = options?.strictCompleteTuple
          ? canonicalIdentifierName(value)
          : canonicalJsonText(value);
        return { ok: true, value: text };
      } catch {
        return refusal('invalid_canonical_json', 'Value cannot be encoded as canonical JSON.');
      }
    },
    validateId(kind, value) {
      if (!isEntityId(kind, value)) {
        return refusal('invalid_entity_id', `Invalid canonical identifier for kind ${kind}.`);
      }
      return { ok: true, value };
    },
    allocateId(kind, now) {
      try {
        return { ok: true, value: allocateEntityId(kind, now) };
      } catch {
        return refusal('invalid_entity_id', `Unable to allocate canonical identifier for ${kind}.`);
      }
    },
    deriveId(kind, name) {
      try {
        return { ok: true, value: deriveEntityId(kind, name) };
      } catch {
        return refusal('invalid_entity_id', `Unable to derive canonical identifier for ${kind}.`);
      }
    },
    decodeRetainedRecordV1(input, decode) {
      try {
        return { ok: true, value: readRetainedV1(input, decode) };
      } catch {
        return refusal('unsupported_retained_format', 'Unsupported or invalid retained v1 format.');
      }
    },
    stampRetainedRecordV1(value) {
      return writeRetainedV1(value);
    },
    evaluateFailurePolicy(input) {
      return evaluatePureFailurePolicy(input);
    },
  };
}

/** Default stateless Contracts port instance. */
export const contractsPort: ContractsPort = bindContractsPort();
