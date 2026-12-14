import {
  type NanoHostRuntimeTargetStatusResponse,
  NanoHostRuntimeTargetStatusResponseSchema,
} from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { isEntityId, verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import type { CoreMode } from '../config/mode.js';
import {
  assertControlProductWriter,
  type ControlReceiptWriters,
} from '../storage/control-product-writer.js';
import type { NanoHostCoreReads } from '../storage/core-write-ports.js';
import type { AsyncReadResult } from '../storage/core-write-reads.js';
import {
  readDurableOriginalCommitByKey,
  runSingleFileTransaction,
} from '../storage/lifecycle-commit-p03.js';
import {
  type ControlRuntimeTargetInput,
  RuntimeTargetRefusal,
} from '../storage/runtime-target-codecs.js';

export type HostLifecycleState = 'Online' | 'Unreachable' | 'Fenced';

/** Expected cleanup exclusion while the original physical stop remains unproved. */
export class NanoHostCleanupFencePendingError extends Error {
  /** Preserves the existing refusal; this diagnostic marker supplies no cleanup or release proof. */
  public constructor(origin?: string) {
    super(
      origin === 'pre-witness'
        ? 'NanoHost pre-witness cleanup remains held. For manual recovery, take a cold backup of the Data Root and contact the release maintainer with the held cleanup record.'
        : origin === 'physical-stop-pending'
          ? 'NanoHost Sandbox stop remains pending.'
          : 'NanoHost unknown cleanup fence has no different fresh physical Epoch proof.'
    );
  }
}

/**
 * Expected hold while no current physical Epoch authorizes a NanoHost effect, for example before the
 * original peer is readmitted after a Core restart. It is not a refusal and carries no terminal outcome.
 */
export class NanoHostPhysicalAuthorityUnavailableError extends Error {
  public constructor() {
    super('NanoHost current physical Epoch authority is unavailable.');
  }
}

/**
 * Expected hold when a queued NanoHost Harness operation outlives its result outage budget. A transport
 * timeout proves neither execution nor non-execution, so it carries no terminal outcome (K8b).
 */
export class NanoHostHarnessOutageError extends Error {}

/** Durable configured NanoHost target projection returned to scheduler consumers. */
export interface NanoHostRuntimeTargetRecord {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Configured NanoHost IntegrationIdentity id. */
  readonly identityId: string;
  /** Deployment binding for the configured NanoHost. */
  readonly deploymentId: string;
  /** Current authoritative connection generation. */
  readonly connectionGeneration: number;
  /** Whether the prior connection has been fenced. */
  readonly predecessorFenced: boolean;
  /** Whether the current generation reports ready admission. */
  readonly ready: boolean;
  /** Whether the current generation proved a fresh empty Runtime Epoch. */
  readonly freshEmpty: boolean;
  /** Terminal Host fence, not a temporary lack of readiness. */
  readonly fenced?: true | undefined;
  /** Current authenticated physical-incarnation witness; null while non-ready. */
  readonly physicalEpoch: string | null;
  /** Durable pin of the first authenticated Host receipt store. */
  readonly receiptStoreId: string | null;
  /** Timestamp of the current readiness observation. */
  readonly observedAt: string;
  /** Admitted Host capacity; an older readiness announcement grants one slot. */
  readonly slotCount: number;
}

/** Fail-closed configured NanoHost RuntimeTarget observation shared by App API and administration. */
export type NanoHostRuntimeTargetStatusObservation =
  | { readonly ok: true; readonly status: NanoHostRuntimeTargetStatusResponse }
  | {
      readonly ok: false;
      readonly code:
        | 'nanohost_transport_admin_server_mode_required'
        | 'nanohost_transport_storage_unavailable'
        | 'nanohost_transport_config_unavailable'
        | 'nanohost_runtime_target_not_found';
      readonly message: string;
      readonly httpStatus: 404 | 503;
    };

/** Input for recording current configured NanoHost readiness. */
export interface UpsertNanoHostRuntimeTargetInput {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Configured NanoHost IntegrationIdentity id. */
  readonly identityId: string;
  /** Deployment binding for the configured NanoHost. */
  readonly deploymentId: string;
  /** Authoritative connection generation. */
  readonly connectionGeneration: number;
  /** Whether the prior connection is fenced. */
  readonly predecessorFenced: boolean;
  /** Whether the current generation reports ready capacity. */
  readonly ready: boolean;
  /** Whether the current generation proved a fresh empty Runtime Epoch. */
  readonly freshEmpty: boolean;
  /** Authenticated physical-incarnation witness established by the coordinator. */
  readonly physicalEpoch: string;
  /** Authenticated receipt store on this connection. */
  readonly receiptStoreId: string;
  /** Observation timestamp. */
  readonly observedAt: string;
  /** Optional Host-reported monotonic readiness sequence. */
  readonly hostSequence?: number | undefined;
  /** Optional capacity carried with this readiness observation. */
  readonly slotCount?: 1 | 2 | undefined;
  /** Optional Host-reported live Sandbox locators for reattach reconciliation. */
  readonly liveSandboxes?: readonly string[] | undefined;
  /** Optional Host-reported live mount volume refs for reattach reconciliation. */
  readonly liveMounts?: readonly string[] | undefined;
}

/** Input for allocating the next durable NanoHost connection generation. */
export interface AllocateNanoHostRuntimeTargetConnectionGenerationInput {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Configured NanoHost IntegrationIdentity id. */
  readonly identityId: string;
  /** Deployment binding for the configured NanoHost. */
  readonly deploymentId: string;
  /** Allocation observation timestamp. */
  readonly observedAt: string;
}

/** Input for projecting one server-observed physical connection close. */
export interface RecordNanoHostRuntimeTargetConnectionCloseInput {
  /** Scheduler target id. */
  readonly targetId: string;
  /** Generation carried by the physical connection that closed. */
  readonly closedGeneration: number;
  /** Remaining process-local authoritative generation after the close. */
  readonly authoritativeGeneration: number | null;
  /** Close observation timestamp. */
  readonly observedAt: string;
}

/** Raw configured NanoHost target database row. */
type NanoHostRuntimeTargetDb = { readonly sqlite: Database.Database };

interface NanoHostRuntimeTargetRow {
  readonly target_id: string;
  readonly identity_id: string;
  readonly deployment_id: string;
  readonly connection_generation: number;
  readonly predecessor_fenced: 0 | 1;
  readonly ready: 0 | 1;
  readonly fresh_empty: 0 | 1;
  readonly physical_epoch: string | null;
  readonly receipt_store_id: string | null;
  readonly observed_at: string;
  readonly slot_count: number;
  readonly lifecycle_state?: HostLifecycleState;
  readonly reattach_pending?: 0 | 1;
}

export interface NanoHostLossEvent {
  readonly targetId: string;
  readonly lostPhysicalEpoch: string | null;
  readonly observedAt: string;
  readonly survivingIncarnations?: readonly string[] | undefined;
}

/** Applies one original target transition inside its owner's admitted transaction. */
export function mutateNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  input: ControlRuntimeTargetInput,
  receiptWriters: Pick<ControlReceiptWriters, 'commitInSingleFileTransaction'>,
  onHostLoss?: (loss: NanoHostLossEvent) => void
): NanoHostRuntimeTargetRecord | null {
  switch (input.kind) {
    case 'allocate':
      return allocateNanoHostRuntimeTargetConnectionGeneration(owner, input);
    case 'ready':
      return upsertNanoHostRuntimeTarget(owner, input, receiptWriters, onHostLoss);
    case 'close':
      return recordNanoHostRuntimeTargetConnectionClose(owner, input, onHostLoss);
    case 'restart':
      return fenceNanoHostRuntimeTargetAfterRestart(owner, input.observedAt);
    case 'lease-expired':
      return expireNanoHostRuntimeTargetLease(owner, input, onHostLoss);
    case 'fence':
      return fenceNanoHostRuntimeTargetOperator(owner, input, onHostLoss);
  }
}

/**
 * Allocates and persists the next NanoHost connection generation.
 *
 * Allocation is one checked SQLite transaction. A new target receives generation
 * one; an existing exact identity/deployment receives durable high-water plus one.
 * The committed generation starts non-ready and unfenced. Rejected identity,
 * deployment, target, concurrent, or overflow attempts do not advance it.
 *
 * @param owner Admitted NanoHost database handle.
 * @param input Configured target identity and allocation timestamp.
 * @returns Newly allocated durable target projection.
 * @throws Error when target ownership conflicts or generation would overflow.
 */
export function allocateNanoHostRuntimeTargetConnectionGeneration(
  owner: NanoHostRuntimeTargetDb,
  input: AllocateNanoHostRuntimeTargetConnectionGenerationInput
): NanoHostRuntimeTargetRecord {
  assertControlProductWriter(owner.sqlite);
  return runSingleFileTransaction<
    { readonly existing: NanoHostRuntimeTargetRow | undefined },
    NanoHostRuntimeTargetRecord
  >(
    owner.sqlite,
    () => {
      const existing = selectNanoHostRuntimeTarget(owner, input.targetId);
      if (!existing) {
        const configuredTarget = owner.sqlite
          .prepare('SELECT target_id FROM nanohost_runtime_targets LIMIT 1')
          .get() as { readonly target_id: string } | undefined;
        if (configuredTarget) {
          throw new RuntimeTargetRefusal(
            'A different NanoHost RuntimeTarget is already configured.'
          );
        }
        return { kind: 'proceed', evidence: { existing: undefined } };
      }
      if (existing.lifecycle_state === 'Fenced') {
        throw new RuntimeTargetRefusal(
          'Fenced NanoHost RuntimeTarget cannot allocate connections.'
        );
      }
      if (
        existing.identity_id !== input.identityId ||
        existing.deployment_id !== input.deploymentId
      ) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget identity or deployment conflicts with allocation.'
        );
      }
      if (existing.connection_generation >= Number.MAX_SAFE_INTEGER) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget connection generation overflow.');
      }
      return { kind: 'proceed', evidence: { existing } };
    },
    ({ existing }) => {
      verifyObjectFactGate({
        ownerModule: 'Hosts',
        object: 'Host',
        originalKey: input.targetId,
        versionEvidence: existing
          ? {
              kind: 'revision',
              expected: existing.connection_generation,
              actual: existing.connection_generation,
            }
          : { kind: 'initial', existingRowPresent: false },
        liveAuthority: true,
      });
    },
    (_, { existing }) => {
      if (!existing) {
        owner.sqlite
          .prepare(
            `INSERT INTO nanohost_runtime_targets (
                 target_id, identity_id, deployment_id, connection_generation,
                 predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
                 slot_count, lifecycle_state, reattach_pending
               ) VALUES (?, ?, ?, 1, 0, 0, 0, NULL, ?, 1, 'Unreachable', 0)`
          )
          .run(input.targetId, input.identityId, input.deploymentId, input.observedAt);
      } else {
        const nextGeneration = existing.connection_generation + 1;
        const preserveReattachEpoch =
          existing.lifecycle_state === 'Online' && existing.physical_epoch !== null;
        const updated = owner.sqlite
          .prepare(
            `UPDATE nanohost_runtime_targets
               SET connection_generation = ?, predecessor_fenced = 0, ready = 0,
                   fresh_empty = 0,
                   physical_epoch = CASE WHEN ? = 1 THEN physical_epoch ELSE NULL END,
                   reattach_pending = ?, observed_at = ?
               WHERE target_id = ? AND identity_id = ? AND deployment_id = ?
                 AND connection_generation = ?`
          )
          .run(
            nextGeneration,
            preserveReattachEpoch ? 1 : 0,
            preserveReattachEpoch ? 1 : 0,
            input.observedAt,
            input.targetId,
            input.identityId,
            input.deploymentId,
            existing.connection_generation
          );
        if (updated.changes !== 1) {
          throw new RuntimeTargetRefusal(
            'NanoHost RuntimeTarget connection generation changed before allocation.'
          );
        }
      }
      return requireNanoHostRuntimeTarget(owner, input.targetId);
    }
  );
}

/**
 * Projects one native physical close without lowering the durable generation high-water.
 *
 * @param owner Admitted NanoHost database handle.
 * @param input Closed generation, remaining authority, and observation timestamp.
 * @returns Current durable target projection after the monotone close projection.
 * @throws Error when the target is absent or close generations exceed durable high-water.
 */
function projectNanoHostRuntimeTargetTransition(
  owner: NanoHostRuntimeTargetDb,
  params: {
    readonly targetId: string;
    readonly connectionGeneration: number;
    readonly provePredecessorFenced: boolean;
    readonly clearReadiness: boolean;
    readonly clearPhysicalEpoch: boolean;
    readonly updateObservedAt: boolean;
    readonly observedAt: string;
    readonly lifecycleState: HostLifecycleState;
    readonly reattachPending: 0 | 1 | null;
  }
): number {
  return owner.sqlite
    .prepare(
      `UPDATE nanohost_runtime_targets
       SET predecessor_fenced = CASE
             WHEN predecessor_fenced = 1 OR ? = 1 THEN 1
             ELSE 0
           END,
           ready = CASE WHEN ? = 1 THEN 0 ELSE ready END,
           fresh_empty = CASE WHEN ? = 1 THEN 0 ELSE fresh_empty END,
           physical_epoch = CASE WHEN ? = 1 THEN NULL ELSE physical_epoch END,
           observed_at = CASE WHEN ? = 1 THEN ? ELSE observed_at END,
           lifecycle_state = ?,
           reattach_pending = COALESCE(?, reattach_pending)
       WHERE target_id = ? AND connection_generation = ?`
    )
    .run(
      params.provePredecessorFenced ? 1 : 0,
      params.clearReadiness ? 1 : 0,
      params.clearReadiness ? 1 : 0,
      params.clearPhysicalEpoch ? 1 : 0,
      params.updateObservedAt ? 1 : 0,
      params.observedAt,
      params.lifecycleState,
      params.reattachPending,
      params.targetId,
      params.connectionGeneration
    ).changes;
}

export function recordNanoHostRuntimeTargetConnectionClose(
  owner: NanoHostRuntimeTargetDb,
  input: RecordNanoHostRuntimeTargetConnectionCloseInput,
  _onHostLoss?: (loss: NanoHostLossEvent) => void
): NanoHostRuntimeTargetRecord {
  assertControlProductWriter(owner.sqlite);
  return runSingleFileTransaction(
    owner.sqlite,
    () => {
      const current = selectNanoHostRuntimeTarget(owner, input.targetId);
      if (!current) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget is not configured.');
      }
      if (
        input.closedGeneration > current.connection_generation ||
        (input.authoritativeGeneration !== null &&
          input.authoritativeGeneration > current.connection_generation)
      ) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget close generation exceeds durable high-water.'
        );
      }
      const provesPredecessorFenced =
        input.authoritativeGeneration === current.connection_generation ||
        (input.closedGeneration === current.connection_generation &&
          input.authoritativeGeneration === null);
      const closesCurrentGeneration = input.closedGeneration === current.connection_generation;
      const currentState: HostLifecycleState = current.lifecycle_state ?? 'Unreachable';
      return {
        kind: 'proceed',
        evidence: {
          current,
          provesPredecessorFenced,
          closesCurrentGeneration,
          currentState,
        },
      };
    },
    ({ current }) => {
      // H1: A socket close is NOT Host loss; Host stays Online (reattach_pending = 1) until
      // monotonic lease_ttl expires or a successor Epoch replaces it (ENG-Q23-1212 / O2).
      verifyObjectFactGate({
        ownerModule: 'Hosts',
        object: 'Host',
        originalKey: input.targetId,
        versionEvidence: {
          kind: 'revision',
          expected: current.connection_generation,
          actual: current.connection_generation,
        },
        liveAuthority: true,
      });
    },
    (_, { current, provesPredecessorFenced, closesCurrentGeneration, currentState }) => {
      const keepOnlineForLease = closesCurrentGeneration && currentState === 'Online';
      const changes = projectNanoHostRuntimeTargetTransition(owner, {
        targetId: input.targetId,
        connectionGeneration: current.connection_generation,
        provePredecessorFenced: provesPredecessorFenced,
        clearReadiness: closesCurrentGeneration,
        clearPhysicalEpoch: closesCurrentGeneration && !keepOnlineForLease,
        updateObservedAt: closesCurrentGeneration && !keepOnlineForLease,
        observedAt: input.observedAt,
        lifecycleState: currentState,
        reattachPending: keepOnlineForLease ? 1 : closesCurrentGeneration ? 0 : null,
      });
      if (changes !== 1) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget generation changed before close projection.'
        );
      }
      return requireNanoHostRuntimeTarget(owner, input.targetId);
    }
  );
}

/**
 * Restarts the monotonic lease_ttl anchor and closes placement at Core boot without
 * triggering H1 Host loss or wiping an Online Host's physical Epoch (H1, P1, r02).
 */
export function fenceNanoHostRuntimeTargetAfterRestart(
  owner: NanoHostRuntimeTargetDb,
  observedAt: string
): NanoHostRuntimeTargetRecord | null {
  assertControlProductWriter(owner.sqlite);
  return runSingleFileTransaction(
    owner.sqlite,
    () => {
      const targets = owner.sqlite
        .prepare(
          `SELECT target_id AS targetId, connection_generation AS connectionGeneration,
                  lifecycle_state AS lifecycleState
           FROM nanohost_runtime_targets`
        )
        .all() as Array<{
        readonly connectionGeneration: number;
        readonly lifecycleState?: HostLifecycleState;
        readonly targetId: string;
      }>;
      const target = targets[0];
      if (!target) return { kind: 'idempotent', value: null };
      if (targets.length !== 1) {
        throw new RuntimeTargetRefusal(
          'NanoHost restart found multiple configured RuntimeTargets.'
        );
      }
      return { kind: 'proceed', evidence: target };
    },
    (target) => {
      verifyObjectFactGate({
        ownerModule: 'Hosts',
        object: 'Host',
        originalKey: target.targetId,
        versionEvidence: {
          kind: 'revision',
          expected: target.connectionGeneration,
          actual: target.connectionGeneration,
        },
        liveAuthority: true,
      });
    },
    (_, target) => {
      const currentState: HostLifecycleState = target.lifecycleState ?? 'Unreachable';
      const wasOnline = currentState === 'Online';
      projectNanoHostRuntimeTargetTransition(owner, {
        targetId: target.targetId,
        connectionGeneration: target.connectionGeneration,
        provePredecessorFenced: true,
        clearReadiness: true,
        clearPhysicalEpoch: !wasOnline,
        updateObservedAt: true,
        observedAt,
        lifecycleState: currentState,
        reattachPending: wasOnline ? 1 : 0,
      });
      return requireNanoHostRuntimeTarget(owner, target.targetId);
    }
  );
}

/** True when a newer heartbeat or an unelapsed monotonic lease supersedes this expiry. */
export function nanoHostLeaseStillHeld(
  latestObservedAt: string,
  input: {
    readonly observedAt: string;
    readonly expectedObservedAt?: string | undefined;
    readonly leaseTtlMs?: number | undefined;
  }
): boolean {
  if (input.expectedObservedAt !== undefined && latestObservedAt > input.expectedObservedAt) {
    return true;
  }
  if (input.leaseTtlMs !== undefined) {
    const lastMs = Date.parse(latestObservedAt);
    const nowMs = Date.parse(input.observedAt);
    if (Number.isFinite(lastMs) && Number.isFinite(nowMs) && nowMs - lastMs < input.leaseTtlMs) {
      return true;
    }
  }
  return false;
}

/** Transitions Host Online -> Unreachable (H1) on monotonic lease_ttl expiry after checking deadline & newer heartbeats. */
export function expireNanoHostRuntimeTargetLease(
  owner: NanoHostRuntimeTargetDb,
  input: {
    readonly targetId: string;
    readonly observedAt: string;
    readonly expectedObservedAt?: string | undefined;
    readonly leaseTtlMs?: number | undefined;
  },
  onHostLoss?: (loss: NanoHostLossEvent) => void
): NanoHostRuntimeTargetRecord {
  assertControlProductWriter(owner.sqlite);
  return runSingleFileTransaction(
    owner.sqlite,
    () => {
      const current = selectNanoHostRuntimeTarget(owner, input.targetId);
      if (!current) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget is not configured.');
      }
      const currentState: HostLifecycleState = current.lifecycle_state ?? 'Unreachable';
      if (currentState !== 'Online') {
        return { kind: 'idempotent', value: requireNanoHostRuntimeTarget(owner, input.targetId) };
      }
      // A newer heartbeat or an unelapsed lease supersedes this stale expiry timer.
      if (
        nanoHostLeaseStillHeld(current.observed_at, {
          observedAt: input.observedAt,
          expectedObservedAt: input.expectedObservedAt,
          leaseTtlMs: input.leaseTtlMs,
        })
      ) {
        return { kind: 'idempotent', value: requireNanoHostRuntimeTarget(owner, input.targetId) };
      }
      return { kind: 'proceed', evidence: current };
    },
    (current) => {
      verifyLifecycleGate({
        ownerModule: 'Hosts',
        object: 'Host',
        edgeId: 'H1',
        originalKey: input.targetId,
        currentState: 'Online',
        nextState: 'Unreachable',
        versionEvidence: {
          kind: 'revision',
          expected: current.connection_generation,
          actual: current.connection_generation,
        },
        liveAuthority: true,
      });
    },
    (_, current) => {
      projectNanoHostRuntimeTargetTransition(owner, {
        targetId: input.targetId,
        connectionGeneration: current.connection_generation,
        provePredecessorFenced: false,
        clearReadiness: true,
        clearPhysicalEpoch: true,
        updateObservedAt: true,
        observedAt: input.observedAt,
        lifecycleState: 'Unreachable',
        reattachPending: 0,
      });
      onHostLoss?.({
        targetId: input.targetId,
        lostPhysicalEpoch: current.physical_epoch,
        observedAt: input.observedAt,
      });
      return requireNanoHostRuntimeTarget(owner, input.targetId);
    }
  );
}

/** Transitions Host Online -> Fenced (H3) or Unreachable -> Fenced (H4) on operator attestation. */
export function fenceNanoHostRuntimeTargetOperator(
  owner: NanoHostRuntimeTargetDb,
  input: {
    readonly targetId: string;
    readonly physicalIsolationAttested: true;
    readonly credentialRotationAttested: true;
    readonly observedAt: string;
  },
  onHostLoss?: (loss: NanoHostLossEvent) => void
): NanoHostRuntimeTargetRecord {
  if (!input.physicalIsolationAttested || !input.credentialRotationAttested) {
    throw new RuntimeTargetRefusal('Operator FenceHost requires physical and credential proof.');
  }
  assertControlProductWriter(owner.sqlite);
  return runSingleFileTransaction(
    owner.sqlite,
    () => {
      const current = selectNanoHostRuntimeTarget(owner, input.targetId);
      if (!current) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget is not configured.');
      }
      const currentState: HostLifecycleState = current.lifecycle_state ?? 'Unreachable';
      if (currentState === 'Fenced') {
        return { kind: 'idempotent', value: requireNanoHostRuntimeTarget(owner, input.targetId) };
      }
      return { kind: 'proceed', evidence: { current, currentState } };
    },
    ({ current, currentState }) => {
      const edgeId = currentState === 'Online' ? 'H3' : 'H4';
      verifyLifecycleGate({
        ownerModule: 'Hosts',
        object: 'Host',
        edgeId,
        originalKey: input.targetId,
        currentState,
        nextState: 'Fenced',
        versionEvidence: {
          kind: 'revision',
          expected: current.connection_generation,
          actual: current.connection_generation,
        },
        liveAuthority: true,
      });
    },
    (_, { current }) => {
      projectNanoHostRuntimeTargetTransition(owner, {
        targetId: input.targetId,
        connectionGeneration: current.connection_generation,
        provePredecessorFenced: true,
        clearReadiness: true,
        clearPhysicalEpoch: true,
        updateObservedAt: true,
        observedAt: input.observedAt,
        lifecycleState: 'Fenced',
        reattachPending: 0,
      });
      onHostLoss?.({
        targetId: input.targetId,
        lostPhysicalEpoch: current.physical_epoch,
        observedAt: input.observedAt,
      });
      return requireNanoHostRuntimeTarget(owner, input.targetId);
    }
  );
}

/**
 * Records the configured NanoHost's current connection and readiness projection.
 *
 * Only the already-allocated exact current generation may publish readiness.
 * This record is an admission gate; scheduler rows remain capacity authority.
 *
 * @param owner Admitted NanoHost database handle.
 * @param input Configured identity and readiness observation.
 * @returns Current durable target projection.
 * @throws Error when allocation, identity, deployment, generation, observation, or proof conflicts.
 */
export function upsertNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  input: UpsertNanoHostRuntimeTargetInput,
  receiptWriters: Pick<ControlReceiptWriters, 'commitInSingleFileTransaction'>,
  onHostLoss?: (loss: NanoHostLossEvent) => void
): NanoHostRuntimeTargetRecord {
  const sequenceKey = `host-seq:${input.targetId}:${input.physicalEpoch}:`;
  return receiptWriters.commitInSingleFileTransaction(
    owner.sqlite,
    () => {
      const existing = selectNanoHostRuntimeTarget(owner, input.targetId);
      if (!existing) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget must be allocated before readiness.'
        );
      }
      if (existing.lifecycle_state === 'Fenced') {
        throw new RuntimeTargetRefusal('Fenced NanoHost RuntimeTarget cannot return Online.');
      }
      if (input.identityId !== existing.identity_id) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness identity does not match.');
      }
      if (input.deploymentId !== existing.deployment_id) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget readiness deployment does not match.'
        );
      }
      if (input.connectionGeneration !== existing.connection_generation) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget readiness generation is not current.'
        );
      }
      if (input.observedAt < existing.observed_at) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness observation is stale.');
      }
      const currentState: HostLifecycleState = existing.lifecycle_state ?? 'Unreachable';
      const sameEpochReattach =
        currentState === 'Online' && existing.physical_epoch === input.physicalEpoch;
      if (!isNanoHostReadyObservation(input, sameEpochReattach)) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness proof is incomplete.');
      }
      requireNanoHostPhysicalEpoch(input.physicalEpoch);
      if (
        !/^[0-9a-f]{64}$/.test(input.receiptStoreId) ||
        (existing.receipt_store_id !== null && existing.receipt_store_id !== input.receiptStoreId)
      ) {
        throw new RuntimeTargetRefusal('NanoHost RuntimeTarget receipt store does not match.');
      }
      if (existing.ready === 1 && existing.physical_epoch !== input.physicalEpoch) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget physical Epoch changed within one ready generation.'
        );
      }
      if (input.hostSequence !== undefined) {
        const last = readDurableOriginalCommitByKey(
          owner.sqlite,
          `${sequenceKey}1`,
          `${sequenceKey}:` // ':' sorts after all decimal digits.
        );
        const watermark = last ? Number(last.originalKey.slice(sequenceKey.length)) : 0;
        if (!Number.isSafeInteger(watermark) || input.hostSequence <= watermark)
          throw new RuntimeTargetRefusal(RuntimeTargetRefusal.staleHostSequence);
      }
      const bootIdChangedOnReattach =
        currentState === 'Online' &&
        existing.physical_epoch !== null &&
        existing.physical_epoch !== input.physicalEpoch;
      return { kind: 'proceed', evidence: { existing, currentState, bootIdChangedOnReattach } };
    },
    ({ existing, currentState, bootIdChangedOnReattach }) => {
      const versionEvidence = {
        kind: 'revision' as const,
        expected: existing.connection_generation,
        actual: input.connectionGeneration,
      };
      if (bootIdChangedOnReattach) {
        verifyLifecycleGate({
          ownerModule: 'Hosts',
          object: 'Host',
          edgeId: 'H1',
          originalKey: input.targetId,
          currentState: 'Online',
          nextState: 'Unreachable',
          versionEvidence,
          liveAuthority: true,
        });
      }
      if (currentState === 'Unreachable' || bootIdChangedOnReattach) {
        verifyLifecycleGate({
          ownerModule: 'Hosts',
          object: 'Host',
          edgeId: 'H2',
          originalKey: input.targetId,
          currentState: 'Unreachable',
          nextState: 'Online',
          versionEvidence,
          liveAuthority: true,
        });
      } else {
        verifyObjectFactGate({
          ownerModule: 'Hosts',
          object: 'Host',
          originalKey: input.targetId,
          versionEvidence,
          liveAuthority: true,
        });
      }
    },
    (_, { existing, bootIdChangedOnReattach }) => {
      if (bootIdChangedOnReattach) {
        onHostLoss?.({
          targetId: input.targetId,
          lostPhysicalEpoch: existing.physical_epoch,
          observedAt: input.observedAt,
        });
      } else if (
        existing.lifecycle_state === 'Online' &&
        existing.reattach_pending === 1 &&
        input.liveSandboxes !== undefined
      ) {
        onHostLoss?.({
          targetId: input.targetId,
          lostPhysicalEpoch: input.physicalEpoch,
          observedAt: input.observedAt,
          survivingIncarnations: input.liveSandboxes,
        });
      }
      const update = owner.sqlite
        .prepare(
          `UPDATE nanohost_runtime_targets
             SET predecessor_fenced = ?, ready = ?, fresh_empty = ?, physical_epoch = ?, observed_at = ?,
                 last_fresh_ready_at = ?, receipt_store_id = ?, lifecycle_state = 'Online',
                 reattach_pending = 0, slot_count = ?
             WHERE target_id = ? AND identity_id = ? AND deployment_id = ?
               AND connection_generation = ?`
        )
        .run(
          input.predecessorFenced ? 1 : 0,
          input.ready ? 1 : 0,
          input.freshEmpty ? 1 : 0,
          input.physicalEpoch,
          input.observedAt,
          input.observedAt,
          input.receiptStoreId,
          input.slotCount ?? 1,
          input.targetId,
          input.identityId,
          input.deploymentId,
          input.connectionGeneration
        );
      if (update.changes !== 1) {
        throw new RuntimeTargetRefusal(
          'NanoHost RuntimeTarget readiness target changed before projection.'
        );
      }
      return requireNanoHostRuntimeTarget(owner, input.targetId);
    },
    () =>
      input.hostSequence !== undefined
        ? {
            originalKey: `${sequenceKey}${input.hostSequence}`,
            ownerModule: 'Hosts' as const,
            objectName: 'Host',
            edgeId: 'H2',
            requestId: `${input.targetId}:${input.physicalEpoch}:${input.hostSequence}`,
            committedState: 'Online',
            intent: {
              targetId: input.targetId,
              physicalEpoch: input.physicalEpoch,
              hostSequence: input.hostSequence,
              slotCount: input.slotCount ?? 1,
              liveSandboxes: input.liveSandboxes ?? [],
              liveMounts: input.liveMounts ?? [],
            },
            committedAt: input.observedAt,
          }
        : null
  );
}

/**
 * Reads one configured NanoHost RuntimeTarget.
 *
 * @param owner Admitted NanoHost database handle.
 * @param targetId Scheduler target id.
 * @returns Durable target projection or null when absent.
 */
export function getNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  targetId: string
): NanoHostRuntimeTargetRecord | null {
  const row = selectNanoHostRuntimeTarget(owner, targetId);
  return row ? mapNanoHostRuntimeTargetRow(row) : null;
}

/**
 * Independent async off-Main status observation (W6): never waits on `TargetPublicationBarrier`
 * and never fabricates absence from `unavailable` or `failed-verification`.
 */
export async function readConfiguredNanoHostRuntimeTargetStatusAsync(input: {
  readonly readSnapshot: (
    targetId: string
  ) => Promise<AsyncReadResult<NanoHostRuntimeTargetRecord | null>>;
  readonly mode: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'>;
}): Promise<NanoHostRuntimeTargetStatusObservation> {
  if (input.mode !== 'server') {
    return {
      ok: false,
      code: 'nanohost_transport_admin_server_mode_required',
      httpStatus: 404,
      message: 'NanoHost transport administration is only available in server mode.',
    };
  }
  const unavailable = {
    ok: false,
    code: 'nanohost_transport_storage_unavailable',
    httpStatus: 503,
    message: 'NanoHost transport token storage is unavailable.',
  } as const;
  if (!input.nanoHostConfig) {
    return {
      ok: false,
      code: 'nanohost_transport_config_unavailable',
      httpStatus: 503,
      message: 'NanoHost deployment configuration is unavailable.',
    };
  }
  const observed = await input.readSnapshot(input.nanoHostConfig.identityId);
  switch (observed.state) {
    case 'unavailable':
    case 'failed-verification':
      return unavailable;
    case 'proved-absent':
      return {
        ok: false,
        code: 'nanohost_runtime_target_not_found',
        httpStatus: 404,
        message: 'Configured NanoHost RuntimeTarget is unavailable.',
      };
    case 'value': {
      const target = observed.value;
      if (
        !target ||
        target.identityId !== input.nanoHostConfig.identityId ||
        target.deploymentId !== input.nanoHostConfig.deploymentId
      ) {
        return {
          ok: false,
          code: 'nanohost_runtime_target_not_found',
          httpStatus: 404,
          message: 'Configured NanoHost RuntimeTarget is unavailable.',
        };
      }
      return {
        ok: true,
        status: NanoHostRuntimeTargetStatusResponseSchema.parse({
          connectionGeneration: target.connectionGeneration,
          deploymentId: target.deploymentId,
          freshEmpty: target.freshEmpty,
          identityId: target.identityId,
          observedAt: target.observedAt,
          physicalEpoch: target.physicalEpoch,
          predecessorFenced: target.predecessorFenced,
          ready: target.ready,
        }),
      };
    }
    default: {
      const exhaustive: never = observed;
      throw new Error(`Unhandled AsyncReadResult state: ${String(exhaustive)}`);
    }
  }
}

/**
 * Reads the startup-configured NanoHost RuntimeTarget as the redacted readiness observation shared by the canonical JSON operation and internal administration Tool.
 *
 * @param input Startup mode, configured identity, and selected NanoHost reader.
 * @returns Ready or unready status fields, or the configured observation's missing, configuration, storage or server-mode failure.
 */
export function readConfiguredNanoHostRuntimeTargetStatus(input: {
  readonly coreDb: NanoHostRuntimeTargetDb | undefined;
  readonly readNanoHostTarget?: NanoHostCoreReads['readTarget'];
  readonly mode: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'>;
}): NanoHostRuntimeTargetStatusObservation {
  if (input.mode !== 'server') {
    return {
      ok: false,
      code: 'nanohost_transport_admin_server_mode_required',
      httpStatus: 404,
      message: 'NanoHost transport administration is only available in server mode.',
    };
  }
  const unavailable = {
    ok: false,
    code: 'nanohost_transport_storage_unavailable',
    httpStatus: 503,
    message: 'NanoHost transport token storage is unavailable.',
  } as const;
  if (!input.readNanoHostTarget && !input.coreDb) return unavailable;
  if (!input.nanoHostConfig) {
    return {
      ok: false,
      code: 'nanohost_transport_config_unavailable',
      httpStatus: 503,
      message: 'NanoHost deployment configuration is unavailable.',
    };
  }

  const observation = input.readNanoHostTarget?.(input.nanoHostConfig.identityId);
  if (observation?.state === 'unavailable') return unavailable;
  const target = observation
    ? observation.value
    : getNanoHostRuntimeTarget(input.coreDb!, input.nanoHostConfig.identityId);
  if (
    !target ||
    target.identityId !== input.nanoHostConfig.identityId ||
    target.deploymentId !== input.nanoHostConfig.deploymentId
  ) {
    return {
      ok: false,
      code: 'nanohost_runtime_target_not_found',
      httpStatus: 404,
      message: 'Configured NanoHost RuntimeTarget is unavailable.',
    };
  }

  return {
    ok: true,
    status: NanoHostRuntimeTargetStatusResponseSchema.parse({
      connectionGeneration: target.connectionGeneration,
      deploymentId: target.deploymentId,
      freshEmpty: target.freshEmpty,
      identityId: target.identityId,
      observedAt: target.observedAt,
      physicalEpoch: target.physicalEpoch,
      predecessorFenced: target.predecessorFenced,
      ready: target.ready,
    }),
  };
}

/** A nonempty manifest can grant carriage only on the already admitted physical Epoch. */
export function isNanoHostReadyObservation(
  input: Pick<
    UpsertNanoHostRuntimeTargetInput,
    'predecessorFenced' | 'ready' | 'freshEmpty' | 'liveSandboxes' | 'liveMounts'
  >,
  sameEpoch: boolean
): boolean {
  if (!input.predecessorFenced || !input.ready) return false;
  const { liveSandboxes, liveMounts } = input;
  if (!liveSandboxes || !liveMounts) return input.freshEmpty && !liveSandboxes && !liveMounts;
  if (!liveSandboxes.every((id) => isEntityId('sbxi', id))) return false;
  const empty = liveSandboxes.length === 0 && liveMounts.length === 0;
  return input.freshEmpty === empty && (empty || sameEpoch);
}

/** Selects one raw configured target row. */
function selectNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  targetId: string
): NanoHostRuntimeTargetRow | undefined {
  return owner.sqlite
    .prepare(
      `SELECT target_id, identity_id, deployment_id, connection_generation,
              predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
              slot_count, receipt_store_id, lifecycle_state, reattach_pending
       FROM nanohost_runtime_targets
       WHERE target_id = ?`
    )
    .get(targetId) as NanoHostRuntimeTargetRow | undefined;
}

/** Reads one configured target or throws. */
function requireNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  targetId: string
): NanoHostRuntimeTargetRecord {
  const target = getNanoHostRuntimeTarget(owner, targetId);
  if (!target) {
    throw new RuntimeTargetRefusal(`NanoHost RuntimeTarget not found: ${targetId}`);
  }
  return target;
}

/** Maps one raw configured-target row to its public runtime projection. */
function mapNanoHostRuntimeTargetRow(row: NanoHostRuntimeTargetRow): NanoHostRuntimeTargetRecord {
  if (!Number.isSafeInteger(row.slot_count) || row.slot_count < 1) {
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget slot count must be a positive integer.');
  }
  const reattachHoldingEpoch = row.lifecycle_state === 'Online' && row.reattach_pending === 1;
  if (
    (row.ready === 1 && (!row.physical_epoch || !isEntityId('hepoch', row.physical_epoch))) ||
    (row.ready === 0 && row.physical_epoch !== null && !reattachHoldingEpoch) ||
    (row.receipt_store_id !== null && !/^[0-9a-f]{64}$/.test(row.receipt_store_id))
  ) {
    throw new RuntimeTargetRefusal(
      'NanoHost RuntimeTarget readiness and physical Epoch are inconsistent.'
    );
  }
  return {
    targetId: row.target_id,
    identityId: row.identity_id,
    deploymentId: row.deployment_id,
    connectionGeneration: row.connection_generation,
    predecessorFenced: row.predecessor_fenced === 1,
    ready: row.ready === 1,
    freshEmpty: row.fresh_empty === 1,
    ...(row.lifecycle_state === 'Fenced' ? { fenced: true as const } : {}),
    physicalEpoch: row.physical_epoch,
    receiptStoreId: row.receipt_store_id,
    observedAt: row.observed_at,
    slotCount: row.slot_count,
  };
}

/** Validates one live physical Epoch witness and rejects the reserved cutover marker. */
export function requireNanoHostPhysicalEpoch(value: string): string {
  if (!isEntityId('hepoch', value)) {
    throw new RuntimeTargetRefusal('NanoHost physical Epoch witness is invalid.');
  }
  return value;
}

/** Validates one immutable live origin or the sole cold-cutover provenance marker. */
export function requireStoredNanoHostPhysicalEpoch(value: string): string {
  if (value === 'pre-witness') return value;
  return requireNanoHostPhysicalEpoch(value);
}

/** Closes only the originating ready Epoch and records its retained fence on the same Native transaction. */
export function retireNanoHostRuntimeTargetEpoch(
  owner: NanoHostRuntimeTargetDb,
  input: {
    targetId: string;
    deploymentId: string;
    identityId: string;
    generation: number;
    physicalEpoch: string;
    expected: string | null;
    next: string;
  }
): boolean {
  return (
    owner.sqlite
      .prepare(
        `UPDATE nanohost_runtime_targets SET ready=0,fresh_empty=0,physical_epoch=NULL,lifecycle_state='Unreachable',reattach_pending=0,vault_epoch_fence_json=?
     WHERE target_id=? AND deployment_id=? AND identity_id=? AND connection_generation=? AND physical_epoch=?
       AND (ready=1 OR reattach_pending=1) AND vault_epoch_fence_json IS ?`
      )
      .run(
        input.next,
        input.targetId,
        input.deploymentId,
        input.identityId,
        input.generation,
        input.physicalEpoch,
        input.expected
      ).changes === 1
  );
}

/** Updates only the selected RuntimeTarget generation's exact prior fence or transition record. */
export function writeNanoHostRuntimeTargetEpochState(
  owner: NanoHostRuntimeTargetDb,
  original: {
    readonly targetId: string;
    readonly deploymentId: string;
    readonly identityId: string;
    readonly generation: number;
    readonly physicalEpoch: string | null;
    readonly ready: 0 | 1;
    readonly freshEmpty: 0 | 1;
    readonly epochFence: string | null;
  },
  next: string
): boolean {
  return (
    owner.sqlite
      .prepare(
        `UPDATE nanohost_runtime_targets SET vault_epoch_fence_json=?
     WHERE target_id=? AND deployment_id=? AND identity_id=? AND connection_generation=?
       AND physical_epoch IS ? AND ready=? AND fresh_empty=? AND vault_epoch_fence_json IS ?`
      )
      .run(
        next,
        original.targetId,
        original.deploymentId,
        original.identityId,
        original.generation,
        original.physicalEpoch,
        original.ready,
        original.freshEmpty,
        original.epochFence
      ).changes === 1
  );
}
