import {
  type NanoHostRuntimeTargetStatusResponse,
  NanoHostRuntimeTargetStatusResponseSchema,
} from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import type { CoreMode } from '../config/mode.js';
import type { NanoHostCoreReads } from '../storage/control-kernel-port.js';
import {
  type ControlRuntimeTargetInput,
  RuntimeTargetRefusal,
} from '../storage/runtime-target-codecs.js';

/** Expected cleanup exclusion while the original physical stop remains unproved. */
export class NanoHostCleanupFencePendingError extends Error {
  /** Stable reason for the governed older-Epoch hold, when the authenticated Host reports it. */
  public readonly reasonCode?: 'older-epoch-stop-unproved';

  /** Preserves the existing refusal; this diagnostic marker supplies no cleanup or release proof. */
  public constructor(origin?: string) {
    super(
      origin === 'pre-witness'
        ? 'NanoHost pre-witness cleanup remains held. For manual recovery, take a cold backup of the Data Root and contact the release maintainer with the held cleanup record.'
        : origin === 'older-epoch-stop-unproved'
          ? 'NanoHost older-Epoch stop remains unproved. Use the governed Archived to Deleted path (W8) after physical stops and writer closure are proved. Human FenceHost (H3/H4) can supply physical proof only under its existing rules.'
          : origin === 'physical-stop-pending'
            ? 'NanoHost Sandbox stop remains pending.'
            : 'NanoHost unknown cleanup fence has no different fresh physical Epoch proof.'
    );
    if (origin === 'older-epoch-stop-unproved') this.reasonCode = origin;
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
  /** Current authenticated physical-incarnation witness; null while non-ready. */
  readonly physicalEpoch: string | null;
  /** Durable pin of the first authenticated Host receipt store. */
  readonly receiptStoreId: string | null;
  /** Timestamp of the current readiness observation. */
  readonly observedAt: string;
  /** Fixed V1 slot count. */
  /** Positive retained count; rc2 allocation and admission still use one slot. */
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
}

/** Applies one original target transition inside its owner's admitted transaction. */
export function mutateNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  input: ControlRuntimeTargetInput
): NanoHostRuntimeTargetRecord | null {
  switch (input.kind) {
    case 'allocate':
      return allocateNanoHostRuntimeTargetConnectionGeneration(owner, input);
    case 'ready':
      return upsertNanoHostRuntimeTarget(owner, input);
    case 'close':
      return recordNanoHostRuntimeTargetConnectionClose(owner, input);
    case 'restart':
      return fenceNanoHostRuntimeTargetAfterRestart(owner, input.observedAt);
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
  const existing = selectNanoHostRuntimeTarget(owner, input.targetId);
  if (!existing) {
    const configuredTarget = owner.sqlite
      .prepare('SELECT target_id FROM nanohost_runtime_targets LIMIT 1')
      .get() as { readonly target_id: string } | undefined;
    if (configuredTarget) {
      throw new RuntimeTargetRefusal('A different NanoHost RuntimeTarget is already configured.');
    }
    owner.sqlite
      .prepare(
        `INSERT INTO nanohost_runtime_targets (
             target_id, identity_id, deployment_id, connection_generation,
             predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
             slot_count
           ) VALUES (?, ?, ?, 1, 0, 0, 0, NULL, ?, 1)`
      )
      .run(input.targetId, input.identityId, input.deploymentId, input.observedAt);
  } else {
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
    const nextGeneration = existing.connection_generation + 1;
    const updated = owner.sqlite
      .prepare(
        `UPDATE nanohost_runtime_targets
           SET connection_generation = ?, predecessor_fenced = 0, ready = 0,
               fresh_empty = 0, physical_epoch = NULL, observed_at = ?
           WHERE target_id = ? AND identity_id = ? AND deployment_id = ?
             AND connection_generation = ?`
      )
      .run(
        nextGeneration,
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

/**
 * Projects one native physical close without lowering the durable generation high-water.
 *
 * @param owner Admitted NanoHost database handle.
 * @param input Closed generation, remaining authority, and observation timestamp.
 * @returns Current durable target projection after the monotone close projection.
 * @throws Error when the target is absent or close generations exceed durable high-water.
 */
export function recordNanoHostRuntimeTargetConnectionClose(
  owner: NanoHostRuntimeTargetDb,
  input: RecordNanoHostRuntimeTargetConnectionCloseInput
): NanoHostRuntimeTargetRecord {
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
  const projected = owner.sqlite
    .prepare(
      `UPDATE nanohost_runtime_targets
       SET predecessor_fenced = CASE
             WHEN predecessor_fenced = 1 OR ? = 1 THEN 1
             ELSE 0
           END,
           ready = CASE WHEN ? = 1 THEN 0 ELSE ready END,
           fresh_empty = CASE WHEN ? = 1 THEN 0 ELSE fresh_empty END,
           physical_epoch = CASE WHEN ? = 1 THEN NULL ELSE physical_epoch END,
           observed_at = CASE WHEN ? = 1 THEN ? ELSE observed_at END
       WHERE target_id = ? AND connection_generation = ?`
    )
    .run(
      provesPredecessorFenced ? 1 : 0,
      closesCurrentGeneration ? 1 : 0,
      closesCurrentGeneration ? 1 : 0,
      closesCurrentGeneration ? 1 : 0,
      closesCurrentGeneration ? 1 : 0,
      input.observedAt,
      input.targetId,
      current.connection_generation
    );
  if (projected.changes !== 1) {
    throw new RuntimeTargetRefusal(
      'NanoHost RuntimeTarget generation changed before close projection.'
    );
  }
  return requireNanoHostRuntimeTarget(owner, input.targetId);
}

/** Fences the sole durable RuntimeTarget after process-local transport authority is lost. */
export function fenceNanoHostRuntimeTargetAfterRestart(
  owner: NanoHostRuntimeTargetDb,
  observedAt: string
): NanoHostRuntimeTargetRecord | null {
  const targets = owner.sqlite
    .prepare(
      `SELECT target_id AS targetId, connection_generation AS connectionGeneration
       FROM nanohost_runtime_targets`
    )
    .all() as Array<{ readonly connectionGeneration: number; readonly targetId: string }>;
  const target = targets[0];
  if (!target) return null;
  if (targets.length !== 1) {
    throw new RuntimeTargetRefusal('NanoHost restart found multiple configured RuntimeTargets.');
  }
  return recordNanoHostRuntimeTargetConnectionClose(owner, {
    authoritativeGeneration: null,
    closedGeneration: target.connectionGeneration,
    observedAt,
    targetId: target.targetId,
  });
}

/**
 * Records the configured NanoHost's current connection and readiness projection.
 *
 * Only the already-allocated exact current generation may become fresh-empty and
 * ready. This record is an admission gate; scheduler rows remain capacity authority.
 *
 * @param owner Admitted NanoHost database handle.
 * @param input Configured identity and readiness observation.
 * @returns Current durable target projection.
 * @throws Error when allocation, identity, deployment, generation, observation, or proof conflicts.
 */
export function upsertNanoHostRuntimeTarget(
  owner: NanoHostRuntimeTargetDb,
  input: UpsertNanoHostRuntimeTargetInput
): NanoHostRuntimeTargetRecord {
  const existing = selectNanoHostRuntimeTarget(owner, input.targetId);
  if (!existing) {
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget must be allocated before readiness.');
  }
  if (input.identityId !== existing.identity_id) {
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness identity does not match.');
  }
  if (input.deploymentId !== existing.deployment_id) {
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness deployment does not match.');
  }
  if (input.connectionGeneration !== existing.connection_generation) {
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness generation is not current.');
  }
  if (input.observedAt < existing.observed_at) {
    throw new RuntimeTargetRefusal('NanoHost RuntimeTarget readiness observation is stale.');
  }
  if (!isReadyObservation(input)) {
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

  const update = owner.sqlite
    .prepare(
      `UPDATE nanohost_runtime_targets
         SET predecessor_fenced = ?, ready = ?, fresh_empty = ?, physical_epoch = ?, observed_at = ?,
             last_fresh_ready_at = ?, receipt_store_id = ?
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

/** Returns whether one observation proves the configured readiness gate. */
function isReadyObservation(input: UpsertNanoHostRuntimeTargetInput): boolean {
  return input.predecessorFenced && input.ready && input.freshEmpty;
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
              slot_count, receipt_store_id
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
  if (
    (row.ready === 1 && (!row.physical_epoch || !isEntityId('hepoch', row.physical_epoch))) ||
    (row.ready === 0 && row.physical_epoch !== null) ||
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
        `UPDATE nanohost_runtime_targets SET ready=0,fresh_empty=0,physical_epoch=NULL,vault_epoch_fence_json=?
     WHERE target_id=? AND deployment_id=? AND identity_id=? AND connection_generation=? AND physical_epoch=?
       AND ready=1 AND fresh_empty=1 AND vault_epoch_fence_json IS ?`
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
