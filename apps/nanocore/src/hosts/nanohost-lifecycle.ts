import { isEntityId, LifecycleGateError, NanoHostPhysicalEpochSchema } from '@openkit/protocol';
import { z } from 'zod';
import {
  hostLossExecutionEffectsInTx,
  quarantineHostExecutionChildrenInTx,
} from '../runtime/worker-storage-binding-storage-ops.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  hostReadinessSequenceKey,
  isKnownUnfencedPhysicalEpoch,
  maxHostReadinessSequence,
} from '../storage/lifecycle-bindings-hosts.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { nanohostTarget } from '../storage/workspace-target.js';

export type HostLifecycleState = 'Online' | 'Unreachable' | 'Fenced';

function hostVersionToken(state: HostLifecycleState, connectionGeneration: number): string {
  return `${state}:${connectionGeneration}`;
}

const id = z.string();
const observed = { observedAt: z.string() };
const configured = { targetId: id, identityId: id, deploymentId: id, ...observed };

/** Closed original RuntimeTarget tuples, not physical authority or credential mutation. */
export const ControlRuntimeTargetInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('allocate'), ...configured }).strict(),
  z
    .object({
      kind: z.literal('ready'),
      ...configured,
      connectionGeneration: z.number().int().nonnegative().safe(),
      predecessorFenced: z.boolean(),
      ready: z.boolean(),
      freshEmpty: z.boolean(),
      physicalEpoch: NanoHostPhysicalEpochSchema,
      receiptStoreId: z.string().regex(/^[0-9a-f]{64}$/),
      hostSequence: z.number().int().positive().safe(),
      slotCount: z.number().int().positive().safe(),
      liveSandboxes: z.array(id).optional(),
      liveMounts: z.array(id).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('close'),
      targetId: id,
      closedGeneration: z.number().int().nonnegative().safe(),
      authoritativeGeneration: z.number().int().nonnegative().safe().nullable(),
      ...observed,
    })
    .strict(),
  z.object({ kind: z.literal('restart'), ...observed }).strict(),
  z
    .object({
      kind: z.literal('lease-expired'),
      targetId: id,
      expectedPhysicalEpoch: NanoHostPhysicalEpochSchema,
      ...observed,
    })
    .strict(),
]);

/** Exact internal message for the current target owner. */
export type ControlRuntimeTargetInput = z.infer<typeof ControlRuntimeTargetInputSchema>;

/** Complete original current projection; an absent restart target stays absent. */
export const ControlRuntimeTargetResultSchema = z
  .object({
    targetId: id,
    identityId: id,
    deploymentId: id,
    connectionGeneration: z.number().int().nonnegative().safe(),
    predecessorFenced: z.boolean(),
    ready: z.boolean(),
    freshEmpty: z.boolean(),
    fenced: z.literal(true).optional(),
    physicalEpoch: NanoHostPhysicalEpochSchema.nullable(),
    receiptStoreId: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    observedAt: z.string(),
    slotCount: z.number().int().positive().safe(),
  })
  .nullable();

/** Original row after covering FULL acknowledgement. */
export type ControlRuntimeTargetResult = z.infer<typeof ControlRuntimeTargetResultSchema>;

/** Only known target refusals cross the trusted private error projection. */
export class RuntimeTargetRefusal extends Error {
  static readonly staleHostSequence = 'NanoHost readiness hostSequence is stale.';
}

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
  /** Current authenticated physical-incarnation witness; null before first observation or when offline/fenced, retained while non-ready during Online post-restart reattachment. */
  readonly physicalEpoch: string | null;
  /** Durable pin of the first authenticated Host receipt store. */
  readonly receiptStoreId: string | null;
  /** Timestamp of the current readiness observation. */
  readonly observedAt: string;
  /** Admitted Host Sandbox capacity reported at readiness. */
  readonly slotCount: number;
}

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
  /** Required Host-reported strictly monotonic readiness sequence per store and boot Epoch. */
  readonly hostSequence: number;
  /** Admitted Sandbox capacity reported with this readiness observation. */
  readonly slotCount: number;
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

/** Minimal fencing coordinates for one configured NanoHost identity. */
export interface NanoHostFencingTarget {
  readonly targetId: string;
  readonly connectionGeneration: number;
}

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

interface GetRuntimeTargetInput {
  readonly targetId?: string | undefined;
}

interface GetFencingTargetInput {
  readonly identityId: string;
}

interface GetPhysicalEpochInput {
  readonly deploymentId: string;
  readonly runtimeTargetId: string;
  readonly physicalEpoch: string;
}

interface PhysicalEpochRow {
  readonly deploymentId: string;
  readonly runtimeTargetId: string;
  readonly physicalEpoch: string;
  readonly closedUpToGeneration: number;
  readonly fencedByEpoch: string | null;
  readonly fenceProofRef: string | null;
}

const SELECT_TARGET_COLUMNS = `
  target_id, identity_id, deployment_id, connection_generation,
  predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at,
  slot_count, receipt_store_id, lifecycle_state, reattach_pending
`;

function assertObjectRecord(value: unknown, check: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Hosts',
      check,
      stage: 'validate',
    });
  }
  return value as Record<string, unknown>;
}

function assertNonEmptyString(value: unknown, check: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Hosts',
      check,
      stage: 'validate',
    });
  }
  return value;
}

function selectTargetInTx(
  tx: StorageReadTx,
  targetId?: string
): NanoHostRuntimeTargetRow | undefined {
  if (targetId !== undefined) {
    return tx.get<NanoHostRuntimeTargetRow>(
      `SELECT ${SELECT_TARGET_COLUMNS} FROM nanohost_runtime_targets WHERE target_id = ?`,
      targetId
    );
  }
  return tx.get<NanoHostRuntimeTargetRow>(
    `SELECT ${SELECT_TARGET_COLUMNS} FROM nanohost_runtime_targets LIMIT 1`
  );
}

function refuseRuntimeTarget(
  check: string,
  code: 'runtime_target_refused' | 'nanohost_stale_host_sequence' = 'runtime_target_refused'
): never {
  throw new StorageOperationRefusalError(code, {
    owner: 'Hosts',
    check,
    stage: 'execute',
  });
}

interface StoredHostRow {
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
  readonly last_fresh_ready_at: string | null;
  readonly vault_epoch_fence_json: string | null;
  readonly lifecycle_state: HostLifecycleState;
  readonly reattach_pending: 0 | 1;
}

function selectTargetFullInTx(tx: StorageReadTx, targetId?: string): StoredHostRow | undefined {
  const cols = `
    target_id, identity_id, deployment_id, connection_generation,
    predecessor_fenced, ready, fresh_empty, physical_epoch, receipt_store_id,
    observed_at, slot_count, last_fresh_ready_at, vault_epoch_fence_json,
    lifecycle_state, reattach_pending
  `;
  if (targetId !== undefined) {
    return tx.get<StoredHostRow>(
      `SELECT ${cols} FROM nanohost_runtime_targets WHERE target_id = ?`,
      targetId
    );
  }
  return tx.get<StoredHostRow>(`SELECT ${cols} FROM nanohost_runtime_targets LIMIT 1`);
}

function hostMutationEffects(
  ctx: StorageReadContext,
  input: ControlRuntimeTargetInput
): LifecycleEffect[] {
  if (input.kind === 'restart') {
    const rows = ctx.tx.all<{
      readonly target_id: string;
      readonly lifecycle_state: HostLifecycleState;
      readonly connection_generation: number;
    }>(
      `SELECT target_id, lifecycle_state, connection_generation
       FROM nanohost_runtime_targets
       ORDER BY target_id`
    );
    return rows.map((row) =>
      row.lifecycle_state === 'Fenced'
        ? {
            object: 'Host' as const,
            subjectKey: { targetId: row.target_id },
            endsIn: ['Fenced' as const],
            optional: true,
          }
        : {
            object: 'Host' as const,
            subjectKey: { targetId: row.target_id },
            endsIn: [row.lifecycle_state],
            expectedVersion: hostVersionToken(row.lifecycle_state, row.connection_generation),
          }
    );
  }

  const existing = selectTargetFullInTx(ctx.tx, input.targetId);
  const subjectKey = { targetId: input.targetId };

  switch (input.kind) {
    case 'allocate':
      if (!existing) {
        return [{ object: 'Host', subjectKey, endsIn: ['Unreachable'] }];
      }
      if (existing.lifecycle_state === 'Fenced') return [];
      return [
        {
          object: 'Host',
          subjectKey,
          endsIn: [existing.lifecycle_state],
          expectedVersion: hostVersionToken(
            existing.lifecycle_state,
            existing.connection_generation
          ),
        },
      ];
    case 'ready': {
      if (!existing || existing.lifecycle_state === 'Fenced') return [];
      const bootChanged =
        existing.lifecycle_state === 'Online' &&
        existing.physical_epoch !== null &&
        existing.physical_epoch !== input.physicalEpoch;
      return [
        {
          object: 'Host',
          subjectKey,
          endsIn: ['Online'],
          expectedVersion: hostVersionToken(
            existing.lifecycle_state,
            existing.connection_generation
          ),
        },
        ...(bootChanged ? hostLossExecutionEffectsInTx(ctx.tx, input.targetId, 'host-loss') : []),
      ];
    }
    case 'close': {
      if (!existing || existing.lifecycle_state === 'Fenced') return [];
      // Ordinary disconnect revokes placement (ready=0, reattachPending=1) without inventing H1 Host loss.
      return [
        {
          object: 'Host',
          subjectKey,
          endsIn: [existing.lifecycle_state],
          expectedVersion: hostVersionToken(
            existing.lifecycle_state,
            existing.connection_generation
          ),
          optional: true,
        },
      ];
    }
    case 'lease-expired':
      if (
        !existing ||
        existing.lifecycle_state !== 'Online' ||
        existing.physical_epoch !== input.expectedPhysicalEpoch
      ) {
        return [];
      }
      return [
        {
          object: 'Host',
          subjectKey,
          endsIn: ['Unreachable'],
          expectedVersion: hostVersionToken('Online', existing.connection_generation),
        },
        ...hostLossExecutionEffectsInTx(ctx.tx, input.targetId, 'host-loss'),
      ];
  }
}

/** What the end of a Host for good changes. A Host that is fenced already changes nothing. */
export function hostFenceEffects(tx: StorageReadTx, targetId: string): LifecycleEffect[] {
  const existing = selectTargetFullInTx(tx, targetId);
  if (!existing) return [];
  const subjectKey = { targetId };
  if (existing.lifecycle_state === 'Fenced')
    return [{ object: 'Host', subjectKey, endsIn: ['Fenced'], optional: true }];
  return [
    {
      object: 'Host',
      subjectKey,
      endsIn: ['Fenced'],
      expectedVersion: hostVersionToken(existing.lifecycle_state, existing.connection_generation),
    },
    ...hostLossExecutionEffectsInTx(tx, targetId, 'host-fence'),
  ];
}

/**
 * Ends a Host for good, with its Sandboxes and storages. The caller has the word of an administrator that
 * the machine cannot run again, and ends the credentials of the Host in the same commit.
 */
export function fenceHostInTx(
  { tx, readTx, now }: Pick<StorageWriteContext, 'tx' | 'readTx' | 'now'>,
  targetId: string
): void {
  const existing = selectTargetFullInTx(readTx, targetId);
  if (!existing) refuseRuntimeTarget('fence-target-missing');
  if (existing.lifecycle_state === 'Fenced') return;
  quarantineHostExecutionChildrenInTx(tx, readTx, {
    targetId,
    physicalEpoch: existing.physical_epoch,
    kind: 'host-fence',
    originalKeyPrefix: `host-fence:${targetId}:${existing.connection_generation}`,
    observedAt: now,
  });
  runLifecycleTransition(tx, {
    object: 'Host',
    ownerModule: 'Hosts',
    edgeId: existing.lifecycle_state === 'Online' ? 'H3' : 'H4',
    subjectKey: { targetId },
    expectedVersion: hostVersionToken(existing.lifecycle_state, existing.connection_generation),
    originalKey: `host-fence:${targetId}`,
    recordOriginalCommit: false,
    evidence: {
      kind: 'host-fence',
      physicalIsolationAttested: true,
      credentialRotationAttested: true,
    },
    decide: () => ({
      authorized: true,
      patch: {
        predecessorFenced: true,
        ready: false,
        freshEmpty: false,
        physicalEpoch: null,
        observedAt: now,
        reattachPending: false,
      },
    }),
  });
}

/**
 * Records that an authenticated successor physical Epoch fenced every older closed unfenced Epoch
 * on this target (A-FLT-22). The first successor and its readiness proof stay immutable across later
 * Epochs; calling this on `ready` and `lease-expired` also self-heals rows left unfenced by rc.6/rc.7.
 */
function fenceSupersededPhysicalEpochsInTx(
  tx: StorageWriteTx,
  input: {
    readonly deploymentId: string;
    readonly targetId: string;
    readonly successorEpoch: string;
    readonly fenceProofRef: string;
    readonly successorGeneration: number;
  }
): void {
  if (input.successorGeneration < 2) return;
  tx.run(
    `UPDATE nanohost_physical_epochs
     SET fenced_by_epoch = COALESCE(fenced_by_epoch, ?),
         fence_proof_ref = COALESCE(fence_proof_ref, ?)
     WHERE deployment_id = ?
       AND runtime_target_id = ?
       AND physical_epoch <> ?
       AND physical_epoch <> '__pre_epoch_closure__'
       AND closed_up_to_generation >= 1
       AND closed_up_to_generation < ?
       AND fenced_by_epoch IS NULL`,
    input.successorEpoch,
    input.fenceProofRef,
    input.deploymentId,
    input.targetId,
    input.successorEpoch,
    input.successorGeneration
  );
}

function mutateHostRuntimeTargetInTx(
  ctx: StorageWriteContext,
  input: ControlRuntimeTargetInput
): void {
  const { tx, readTx } = ctx;

  if (input.kind === 'restart') {
    const rows = readTx.all<StoredHostRow>(
      `SELECT ${SELECT_TARGET_COLUMNS}, last_fresh_ready_at, vault_epoch_fence_json
       FROM nanohost_runtime_targets
       ORDER BY target_id`
    );
    for (const existing of rows) {
      if (existing.lifecycle_state === 'Fenced') continue;
      const wasOnline = existing.lifecycle_state === 'Online';
      runObjectFactWrite(tx, {
        kind: 'fact',
        object: 'Host',
        ownerModule: 'Hosts',
        subjectKey: { targetId: existing.target_id },
        expectedVersion: hostVersionToken(existing.lifecycle_state, existing.connection_generation),
        originalKey: `host-restart:${existing.target_id}:${input.observedAt}`,
        recordOriginalCommit: false,
        decide: () => ({
          authorized: true,
          patch: {
            predecessorFenced: true,
            ready: false,
            freshEmpty: false,
            physicalEpoch: wasOnline ? existing.physical_epoch : null,
            observedAt: input.observedAt,
            reattachPending: wasOnline,
          },
        }),
      });
    }
    return;
  }

  const subjectKey = { targetId: input.targetId };
  const existing = selectTargetFullInTx(readTx, input.targetId);

  if (input.kind === 'allocate') {
    if (!existing) {
      runObjectFactWrite(tx, {
        kind: 'create',
        object: 'Host',
        ownerModule: 'Hosts',
        subjectKey,
        initialState: 'Unreachable',
        originalKey: `host-create:${input.targetId}`,
        recordOriginalCommit: false,
        decide: () => ({
          authorized: true,
          data: {
            identityId: input.identityId,
            deploymentId: input.deploymentId,
            observedAt: input.observedAt,
            slotCount: 1,
          },
        }),
      });
      return;
    }
    if (existing.lifecycle_state === 'Fenced') {
      refuseRuntimeTarget('allocate-fenced');
    }
    if (
      existing.identity_id !== input.identityId ||
      existing.deployment_id !== input.deploymentId
    ) {
      refuseRuntimeTarget('allocate-identity-conflict');
    }
    const closedFloor =
      readTx.get<{ readonly closedUpToGeneration: number | null }>(
        `SELECT MAX(closed_up_to_generation) AS closedUpToGeneration
         FROM nanohost_physical_epochs
         WHERE deployment_id = ? AND runtime_target_id = ?`,
        existing.deployment_id,
        existing.target_id
      )?.closedUpToGeneration ?? 0;
    const baseGeneration = Math.max(existing.connection_generation, closedFloor);
    if (baseGeneration >= Number.MAX_SAFE_INTEGER) {
      refuseRuntimeTarget('allocate-generation-overflow');
    }
    const nextGeneration = baseGeneration + 1;
    const preserveReattachEpoch =
      existing.lifecycle_state === 'Online' && existing.physical_epoch !== null;
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Host',
      ownerModule: 'Hosts',
      subjectKey,
      expectedVersion: hostVersionToken(existing.lifecycle_state, existing.connection_generation),
      originalKey: `host-allocate:${input.targetId}:${nextGeneration}`,
      recordOriginalCommit: false,
      decide: () => ({
        authorized: true,
        patch: {
          connectionGeneration: nextGeneration,
          predecessorFenced: false,
          ready: false,
          freshEmpty: false,
          physicalEpoch: preserveReattachEpoch ? existing.physical_epoch : null,
          reattachPending: preserveReattachEpoch,
          observedAt: input.observedAt,
        },
      }),
    });
    return;
  }

  if (!existing) {
    refuseRuntimeTarget(`${input.kind}-target-missing`);
  }

  if (existing.lifecycle_state === 'Fenced') {
    refuseRuntimeTarget(`${input.kind}-fenced`);
  }

  if (input.kind === 'lease-expired') {
    if (
      existing.lifecycle_state !== 'Online' ||
      existing.physical_epoch !== input.expectedPhysicalEpoch
    ) {
      return;
    }
    if (existing.receipt_store_id !== null && existing.connection_generation > 1) {
      const prefix = `host-readiness-seq:${existing.target_id}:${existing.receipt_store_id}:${existing.physical_epoch}:`;
      const priorProof = readTx.get<{ readonly originalKey: string }>(
        `SELECT original_key AS originalKey
         FROM lifecycle_original_commits
         WHERE owner_module = 'Hosts'
           AND object_name = 'Host'
           AND original_key BETWEEN ? AND ?
         ORDER BY length(original_key) DESC, original_key DESC
         LIMIT 1`,
        `${prefix}1`,
        `${prefix}:`
      );
      if (priorProof) {
        fenceSupersededPhysicalEpochsInTx(tx, {
          deploymentId: existing.deployment_id,
          targetId: existing.target_id,
          successorEpoch: existing.physical_epoch,
          fenceProofRef: priorProof.originalKey,
          successorGeneration: existing.connection_generation,
        });
      }
    }
    const lossKeyPrefix = `host-lease-expired:${input.targetId}:${existing.connection_generation}:${input.observedAt}`;
    quarantineHostExecutionChildrenInTx(tx, readTx, {
      targetId: input.targetId,
      physicalEpoch: existing.physical_epoch,
      kind: 'host-loss',
      originalKeyPrefix: lossKeyPrefix,
      observedAt: input.observedAt,
    });
    runLifecycleTransition(tx, {
      object: 'Host',
      ownerModule: 'Hosts',
      edgeId: 'H1',
      subjectKey,
      expectedVersion: hostVersionToken('Online', existing.connection_generation),
      originalKey: lossKeyPrefix,
      recordOriginalCommit: false,
      evidence: {
        kind: 'host-loss',
        cause: 'lease-expired',
        expectedPhysicalEpoch: input.expectedPhysicalEpoch,
      },
      decide: () => ({
        authorized: true,
        patch: {
          predecessorFenced: existing.predecessor_fenced === 1,
          ready: false,
          freshEmpty: false,
          physicalEpoch: null,
          observedAt: input.observedAt,
          reattachPending: false,
        },
      }),
    });
    return;
  }

  if (input.kind === 'close') {
    if (
      input.closedGeneration > existing.connection_generation ||
      (input.authoritativeGeneration !== null &&
        input.authoritativeGeneration > existing.connection_generation)
    ) {
      refuseRuntimeTarget('close-generation-overflow');
    }
    if (input.closedGeneration > 0) {
      // Advance a physical Epoch's closure watermark only when this generation was actually Ready on it;
      // pre-Ready staged closes record the generation floor without fabricating Epoch closure for S13.
      const closureEpochKey =
        existing.ready === 1 && existing.physical_epoch !== null
          ? existing.physical_epoch
          : '__pre_epoch_closure__';
      tx.run(
        `INSERT INTO nanohost_physical_epochs (
           deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(deployment_id, runtime_target_id, physical_epoch)
         DO UPDATE SET closed_up_to_generation = MAX(closed_up_to_generation, excluded.closed_up_to_generation)`,
        existing.deployment_id,
        existing.target_id,
        closureEpochKey,
        input.closedGeneration
      );
    }
    const closesCurrent = input.closedGeneration === existing.connection_generation;
    const provesPredecessorFenced =
      input.authoritativeGeneration === existing.connection_generation ||
      (closesCurrent && input.authoritativeGeneration === null);
    if (!closesCurrent && !provesPredecessorFenced) return;
    // A connection that ends proves nothing about the Epoch, also when it was refused beside the one that
    // works. The Host can come back with it until its time ends (A-FLT-39).
    const keepEpochForReattach =
      closesCurrent && existing.lifecycle_state === 'Online' && existing.physical_epoch !== null;
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Host',
      ownerModule: 'Hosts',
      subjectKey,
      expectedVersion: hostVersionToken(existing.lifecycle_state, existing.connection_generation),
      originalKey: `host-close-fact:${input.targetId}:${input.closedGeneration}:${input.observedAt}`,
      recordOriginalCommit: false,
      decide: () => ({
        authorized: true,
        patch: {
          predecessorFenced: existing.predecessor_fenced === 1 || provesPredecessorFenced,
          ...(closesCurrent
            ? {
                ready: false,
                freshEmpty: false,
                physicalEpoch: keepEpochForReattach ? existing.physical_epoch : null,
                reattachPending: keepEpochForReattach,
              }
            : {}),
          observedAt: input.observedAt,
        },
      }),
    });
    return;
  }

  // input.kind === 'ready'
  if (!ctx.coreTx) throw new Error('Host readiness requires the Core restore history.');
  if (
    ctx.coreTx.get(
      'SELECT 1 FROM vault_unreturnable_epochs WHERE host_id=? AND physical_epoch=?',
      input.targetId,
      input.physicalEpoch
    )
  )
    refuseRuntimeTarget('ready-excluded-epoch');
  if (
    existing.identity_id !== input.identityId ||
    existing.deployment_id !== input.deploymentId ||
    existing.connection_generation !== input.connectionGeneration
  ) {
    refuseRuntimeTarget('ready-generation-mismatch');
  }
  if (existing.lifecycle_state !== 'Online' && existing.lifecycle_state !== 'Unreachable') {
    refuseRuntimeTarget('ready-host-not-admissible');
  }
  const closedGeneration = readTx.get<{ readonly closedUpToGeneration: number | null }>(
    `SELECT MAX(closed_up_to_generation) AS closedUpToGeneration
     FROM nanohost_physical_epochs
     WHERE deployment_id = ? AND runtime_target_id = ?`,
    existing.deployment_id,
    existing.target_id
  );
  if (
    closedGeneration?.closedUpToGeneration !== null &&
    closedGeneration?.closedUpToGeneration !== undefined &&
    input.connectionGeneration <= closedGeneration.closedUpToGeneration
  ) {
    refuseRuntimeTarget('ready-connection-generation-closed');
  }
  if (existing.receipt_store_id !== null && existing.receipt_store_id !== input.receiptStoreId) {
    refuseRuntimeTarget('ready-receipt-store-mismatch');
  }
  if (existing.ready === 1 && existing.physical_epoch !== input.physicalEpoch) {
    refuseRuntimeTarget('ready-epoch-changed-while-ready');
  }
  const sameEpoch =
    existing.physical_epoch === input.physicalEpoch ||
    (existing.lifecycle_state === 'Unreachable' &&
      isKnownUnfencedPhysicalEpoch(
        readTx,
        existing.deployment_id,
        existing.target_id,
        input.physicalEpoch
      ));
  if (!isNanoHostReadyObservation(input, sameEpoch)) {
    refuseRuntimeTarget('ready-observation-invalid');
  }
  const watermark = maxHostReadinessSequence(
    readTx,
    input.targetId,
    input.receiptStoreId,
    input.physicalEpoch
  );
  if (input.hostSequence <= watermark) {
    refuseRuntimeTarget('ready-stale-host-sequence', 'nanohost_stale_host_sequence');
  }

  const bootIdChangedOnReattach =
    existing.lifecycle_state === 'Online' &&
    existing.physical_epoch !== null &&
    existing.physical_epoch !== input.physicalEpoch;

  const liveSandboxes = input.liveSandboxes ?? [];
  const liveMounts = input.liveMounts ?? [];
  const readyEvidence = {
    kind: 'host-ready' as const,
    connectionGeneration: input.connectionGeneration,
    physicalEpoch: input.physicalEpoch,
    receiptStoreId: input.receiptStoreId,
    hostSequence: input.hostSequence,
    freshEmpty: input.freshEmpty,
    liveSandboxes,
    liveMounts,
  };
  const readyPatch = {
    predecessorFenced: input.predecessorFenced,
    ready: input.ready,
    freshEmpty: input.freshEmpty,
    physicalEpoch: input.physicalEpoch,
    receiptStoreId: input.receiptStoreId,
    hostSequence: input.hostSequence,
    observedAt: input.observedAt,
    slotCount: input.slotCount,
    lastFreshReadyAt: input.observedAt,
    reattachPending: false,
  };
  const sequenceCommit = {
    originalKey: hostReadinessSequenceKey(
      input.targetId,
      input.receiptStoreId,
      input.physicalEpoch,
      input.hostSequence
    ),
    requestId: `${input.targetId}:${input.receiptStoreId}:${input.physicalEpoch}:${input.hostSequence}`,
    recordOriginalCommit: true,
    committedAt: input.observedAt,
    intent: () => ({
      targetId: input.targetId,
      receiptStoreId: input.receiptStoreId,
      physicalEpoch: input.physicalEpoch,
      hostSequence: input.hostSequence,
      slotCount: input.slotCount,
      liveSandboxes,
      liveMounts,
    }),
  };

  if (bootIdChangedOnReattach) {
    const lossKeyPrefix = `host-reattach-loss:${input.targetId}:${input.connectionGeneration}:${existing.physical_epoch}:${input.observedAt}`;
    quarantineHostExecutionChildrenInTx(tx, readTx, {
      targetId: input.targetId,
      physicalEpoch: existing.physical_epoch,
      kind: 'host-loss',
      originalKeyPrefix: lossKeyPrefix,
      observedAt: input.observedAt,
    });
    runLifecycleTransition(tx, {
      object: 'Host',
      ownerModule: 'Hosts',
      edgeId: 'H1',
      subjectKey,
      expectedVersion: hostVersionToken('Online', existing.connection_generation),
      originalKey: lossKeyPrefix,
      recordOriginalCommit: false,
      evidence: {
        kind: 'host-loss',
        cause: 'boot-changed',
        expectedPhysicalEpoch: existing.physical_epoch!,
      },
      decide: () => ({
        authorized: true,
        patch: {
          predecessorFenced: existing.predecessor_fenced === 1,
          ready: false,
          freshEmpty: false,
          physicalEpoch: null,
          observedAt: input.observedAt,
          reattachPending: false,
        },
      }),
    });
    runLifecycleTransition(tx, {
      object: 'Host',
      ownerModule: 'Hosts',
      edgeId: 'H2',
      subjectKey,
      expectedVersion: hostVersionToken('Unreachable', existing.connection_generation),
      evidence: readyEvidence,
      ...sequenceCommit,
      decide: () => ({ authorized: true, patch: readyPatch }),
    });
  } else if (existing.lifecycle_state === 'Unreachable') {
    runLifecycleTransition(tx, {
      object: 'Host',
      ownerModule: 'Hosts',
      edgeId: 'H2',
      subjectKey,
      expectedVersion: hostVersionToken('Unreachable', existing.connection_generation),
      evidence: readyEvidence,
      ...sequenceCommit,
      decide: () => ({ authorized: true, patch: readyPatch }),
    });
  } else {
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Host',
      ownerModule: 'Hosts',
      subjectKey,
      expectedVersion: hostVersionToken('Online', existing.connection_generation),
      ...sequenceCommit,
      decide: () => ({ authorized: true, patch: readyPatch }),
    });
  }

  // Record admitted physical Epoch AFTER H2 / fact admission succeeds so a brand-new boot never passes
  // the same-boot check on its own first report.
  tx.run(
    `INSERT OR IGNORE INTO nanohost_physical_epochs (
       deployment_id, runtime_target_id, physical_epoch, closed_up_to_generation
     ) VALUES (?, ?, ?, 0)`,
    existing.deployment_id,
    existing.target_id,
    input.physicalEpoch
  );
  // This report says that nothing of an earlier process of the Host still runs, and it comes over a newer
  // connection than any that such a process had. So the connections of those processes are closed.
  tx.run(
    `UPDATE nanohost_physical_epochs
     SET closed_up_to_generation = MAX(closed_up_to_generation, ?)
     WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch <> ?`,
    input.connectionGeneration - 1,
    existing.deployment_id,
    existing.target_id,
    input.physicalEpoch
  );
  fenceSupersededPhysicalEpochsInTx(tx, {
    deploymentId: existing.deployment_id,
    targetId: existing.target_id,
    successorEpoch: input.physicalEpoch,
    fenceProofRef: sequenceCommit.originalKey,
    successorGeneration: input.connectionGeneration,
  });
}

/**
 * Sealed Hosts RuntimeTarget read and lifecycle-runner write operations registered in
 * `storage-operations/hosts.ts`.
 */
export const hostsRuntimeTargetStorageOperations = defineOwnerStorageOperations('Hosts', {
  get: {
    kind: 'read',
    op: 'hosts.runtime-target.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetRuntimeTargetInput => {
      const obj = assertObjectRecord(payload, 'hosts.runtime-target.get');
      const targetId =
        obj.targetId === undefined ? undefined : assertNonEmptyString(obj.targetId, 'targetId');
      return { targetId };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostRuntimeTargetRecord | null => {
      if (value === null) return null;
      return ControlRuntimeTargetResultSchema.parse(value);
    },
    handler: (ctx, input: GetRuntimeTargetInput): NanoHostRuntimeTargetRecord | null => {
      const row = selectTargetInTx(ctx.tx, input.targetId);
      return row ? mapNanoHostRuntimeTargetRow(row) : null;
    },
  },

  list: {
    kind: 'read',
    op: 'hosts.runtime-target.list',
    families: ['nanohost'],
    validateInput: (payload: unknown): Readonly<Record<string, never>> => {
      assertObjectRecord(payload, 'hosts.runtime-target.list');
      return {};
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): readonly NanoHostRuntimeTargetRecord[] =>
      z.array(ControlRuntimeTargetResultSchema.unwrap()).parse(value),
    handler: (ctx): readonly NanoHostRuntimeTargetRecord[] =>
      ctx.tx
        .all<NanoHostRuntimeTargetRow>(
          `SELECT ${SELECT_TARGET_COLUMNS} FROM nanohost_runtime_targets ORDER BY target_id`
        )
        .map(mapNanoHostRuntimeTargetRow),
  },

  fencingTarget: {
    kind: 'read',
    op: 'hosts.fencing-target.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetFencingTargetInput => {
      const obj = assertObjectRecord(payload, 'hosts.fencing-target.get');
      return { identityId: assertNonEmptyString(obj.identityId, 'identityId') };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): NanoHostFencingTarget | null =>
      value === null ? null : (value as NanoHostFencingTarget),
    handler: (ctx, input: GetFencingTargetInput): NanoHostFencingTarget | null => {
      const row = ctx.tx.get<{
        readonly targetId: string;
        readonly connectionGeneration: number;
      }>(
        `SELECT target_id AS targetId, connection_generation AS connectionGeneration
         FROM nanohost_runtime_targets
         WHERE identity_id = ?
         LIMIT 1`,
        input.identityId
      );
      return row ?? null;
    },
  },

  physicalEpoch: {
    kind: 'read',
    op: 'hosts.physical-epoch.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): GetPhysicalEpochInput => {
      const obj = assertObjectRecord(payload, 'hosts.physical-epoch.get');
      return {
        deploymentId: assertNonEmptyString(obj.deploymentId, 'deploymentId'),
        runtimeTargetId: assertNonEmptyString(obj.runtimeTargetId, 'runtimeTargetId'),
        physicalEpoch: assertNonEmptyString(obj.physicalEpoch, 'physicalEpoch'),
      };
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): PhysicalEpochRow | null =>
      value === null ? null : (value as PhysicalEpochRow),
    handler: (ctx, input: GetPhysicalEpochInput): PhysicalEpochRow | null => {
      const row = ctx.tx.get<PhysicalEpochRow>(
        `SELECT deployment_id AS deploymentId, runtime_target_id AS runtimeTargetId,
                physical_epoch AS physicalEpoch, closed_up_to_generation AS closedUpToGeneration,
                fenced_by_epoch AS fencedByEpoch, fence_proof_ref AS fenceProofRef
         FROM nanohost_physical_epochs
         WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`,
        input.deploymentId,
        input.runtimeTargetId,
        input.physicalEpoch
      );
      return row ?? null;
    },
  },

  mutate: {
    kind: 'write',
    op: 'hosts.runtime-target.mutate',
    readsCore: true,
    families: ['nanohost'],
    lifecycleObjects: ['Host', 'Sandbox', 'SandboxParticipant', 'Volume'],
    effects: hostMutationEffects,
    validateInput: (payload: unknown): ControlRuntimeTargetInput => {
      const parsed = ControlRuntimeTargetInputSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.runtime-target.mutate',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<true> => ({ allowed: true, grant: true }),
    validateOutput: (value: unknown): ControlRuntimeTargetResult =>
      ControlRuntimeTargetResultSchema.parse(value),
    answer: {
      requested: (ctx, input: ControlRuntimeTargetInput) =>
        input.kind === 'restart'
          ? (selectTargetInTx(ctx.tx)?.target_id ?? 'restart:none')
          : input.targetId,
      key: (result: ControlRuntimeTargetResult, input: ControlRuntimeTargetInput) =>
        result ? result.targetId : input.kind === 'restart' ? 'restart:none' : null,
      project: (tx, input: ControlRuntimeTargetInput): ControlRuntimeTargetResult => {
        const row = selectTargetInTx(tx, input.kind === 'restart' ? undefined : input.targetId);
        return row ? mapNanoHostRuntimeTargetRow(row) : null;
      },
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: ControlRuntimeTargetInput): void => {
      try {
        mutateHostRuntimeTargetInTx(ctx, input);
      } catch (error) {
        if (error instanceof StorageOperationRefusalError) throw error;
        if (error instanceof RuntimeTargetRefusal) {
          throw new StorageOperationRefusalError(
            error.message === RuntimeTargetRefusal.staleHostSequence
              ? 'nanohost_stale_host_sequence'
              : 'runtime_target_refused',
            { owner: 'Hosts', check: 'runtime-target-refusal', stage: 'execute' },
            { cause: error }
          );
        }
        if (error instanceof LifecycleGateError) {
          throw new StorageOperationRefusalError(
            'runtime_target_refused',
            {
              owner: 'Hosts',
              check: 'host-lifecycle-gate',
              stage: 'execute',
            },
            { cause: error }
          );
        }
        throw error;
      }
    },
  },
});

/** Sealed operation tokens for Hosts RuntimeTarget storage. */
export const hostsRuntimeTargetStorageOps = hostsRuntimeTargetStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread async helpers routing 100% off-Main through CoreStorageClient
// ---------------------------------------------------------------------------

/** Reads one configured NanoHost RuntimeTarget off-Main. */
export async function readNanoHostRuntimeTargetOffMain(
  dataRoot: string,
  targetId?: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostRuntimeTargetRecord | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsRuntimeTargetStorageOps.get,
    targetId === undefined ? {} : { targetId },
    options
  );
}

/** Reads all configured NanoHost RuntimeTargets ordered by targetId off-Main. */
export async function listNanoHostRuntimeTargetsOffMain(
  dataRoot: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<readonly NanoHostRuntimeTargetRecord[]> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsRuntimeTargetStorageOps.list,
    {},
    options
  );
}

/** Reads fencing coordinates for one NanoHost identity off-Main. */
export async function readNanoHostFencingTargetOffMain(
  dataRoot: string,
  identityId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostFencingTarget | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsRuntimeTargetStorageOps.fencingTarget,
    { identityId },
    options
  );
}

/**
 * Executes one `Host` RuntimeTarget transition or fact update off-Main through the exclusive
 * lifecycle runner (`hosts.runtime-target.mutate`).
 */
export async function mutateNanoHostRuntimeTargetOffMain(
  dataRoot: string,
  input: ControlRuntimeTargetInput,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<ControlRuntimeTargetResult> {
  const parsed = ControlRuntimeTargetInputSchema.parse(input);
  const { value } = await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    hostsRuntimeTargetStorageOps.mutate,
    parsed,
    options
  );
  return value;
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
