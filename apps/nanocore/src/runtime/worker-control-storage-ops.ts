import { timingSafeEqual } from 'node:crypto';
import { readRetainedV1, writeRetainedV1 } from '@openkit/protocol';
import {
  WorkerCanonicalTerminalEventDataReaderSchema,
  WorkerLineageSchema,
  WorkerSequenceSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageWriteContext,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { RECEIPT_PRUNE_BATCH_LIMIT } from '../storage/receipt-pruning.js';
import { CORE_CALLER, parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import { nanohostTarget } from '../storage/workspace-target.js';
import { WorkerRouteBindingV1Schema } from './worker-backend-session-storage-ops.js';

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Closed set of persisted Worker-Control sequence/record operation families in `nanohost.sqlite`. */
export const WorkerControlOperationSchema = z.enum([
  'heartbeat',
  'event_append',
  'final_status',
  'artifact_notice',
  'capability_summary',
  'supply_refresh_ack',
]);
export type WorkerControlOperation = z.output<typeof WorkerControlOperationSchema>;

const LookupByTokenInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  tokenHash: sha256HexSchema,
});
type LookupByTokenInput = z.output<typeof LookupByTokenInputSchema>;

/** Durable session identity resolved from `worker_backend_sessions.worker_route_binding_json`. */
export interface DurableWorkerControlSession {
  readonly attemptId: string;
  readonly sandboxBindingRef: string | null;
  readonly state: string;
  readonly lineage: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly requestId: string | null;
  };
}

const InspectSequenceInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  lineage: WorkerLineageSchema,
  operation: WorkerControlOperationSchema,
  sequence: WorkerSequenceSchema,
  fingerprint: z.string().min(1),
  replayOnly: z.boolean(),
});
type InspectSequenceInput = z.output<typeof InspectSequenceInputSchema>;

/** Durable sequence inspection result returned before side-effecting handlers like `input.consumed`. */
export type InspectWorkerControlSequenceResult =
  | { readonly status: 'fresh' }
  | {
      readonly status: 'replay';
      readonly nextExpectedSequence: number;
      /** The first answer said that the observation was not kept. */
      readonly isObservationOmitted: boolean;
    }
  | { readonly status: 'conflict'; readonly code: 'sequence_conflict' | 'final_status_conflict' }
  | { readonly status: 'stale'; readonly code: 'worker_control_sequence_stale' }
  | { readonly status: 'lease_not_live' };

const AcceptRecordInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  lineage: WorkerLineageSchema,
  operation: WorkerControlOperationSchema,
  sequence: WorkerSequenceSchema,
  fingerprint: z.string().min(1),
  recordKey: z.string().min(1),
  recordJson: z.string().min(2),
  acceptedAt: z.string().min(1),
  replayOnly: z.boolean(),
  reconnectKeyHash: z.string().min(1).optional(),
  terminalEvent: z
    .strictObject({
      fingerprint: z.string().min(1),
      recordJson: z.string().min(2),
    })
    .optional(),
});
type AcceptRecordInput = z.output<typeof AcceptRecordInputSchema>;

/** Durable Worker-Control record admission result. */
export type AcceptWorkerControlRecordResult =
  | {
      readonly answerKey: string;
      readonly status: 'accepted';
      readonly nextExpectedSequence: number;
      readonly acceptedAt?: string | undefined;
    }
  | {
      readonly answerKey: string;
      readonly status: 'replay';
      readonly nextExpectedSequence: number;
      readonly acceptedAt?: string | undefined;
      /** The first answer said that the observation was not kept. */
      readonly isObservationOmitted?: boolean | undefined;
    }
  | {
      readonly answerKey: string;
      readonly status: 'conflict';
      readonly code: 'sequence_conflict' | 'final_status_conflict';
    }
  | {
      readonly answerKey: string;
      readonly status: 'stale';
      readonly code: 'worker_control_sequence_stale';
    }
  | { readonly answerKey: string; readonly status: 'lease_not_live' }
  | { readonly answerKey: string; readonly status: 'reconnect_refused' };

const ReadLineageInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  lineage: WorkerLineageSchema,
});
type ReadLineageInput = z.output<typeof ReadLineageInputSchema>;

const ObservationReportInputSchema = ReadLineageInputSchema.extend({
  observationId: z.string().min(1),
  /** The number of the part, or null for the observation itself. */
  part: z.number().int().nonnegative().nullable(),
  sequence: z.number().int().nonnegative(),
});
type ObservationReportInput = z.output<typeof ObservationReportInputSchema>;

/** Retained accepted final-status receipt read back from `worker_control_records`. */
export interface RetainedWorkerFinalStatusReceipt {
  readonly sequence: number;
  readonly status:
    | 'blocked'
    | 'cancelled'
    | 'completed'
    | 'degraded'
    | 'failed'
    | 'interrupted'
    | 'lost';
  readonly stopReason: string;
  readonly evidenceManifestDigests: Readonly<Record<string, string>>;
  readonly diagnostics?: Readonly<Record<string, string>> | undefined;
  readonly rawBody: Readonly<Record<string, unknown>>;
  readonly acceptedAt: string;
}

function authorizeCoreOnly(
  _ctx: unknown,
  input: { readonly caller: StorageCaller }
): StorageAuthorityDecision<StorageCaller> {
  return input.caller.kind === 'core'
    ? { allowed: true, grant: CORE_CALLER }
    : { allowed: false, refusal: 'forbidden' };
}

function parseInput<T>(schema: z.ZodType<T>, payload: unknown, check: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new StorageOperationRefusalError('invalid_request', {
      owner: 'Execution',
      check,
      stage: 'validate',
    });
  }
  return parsed.data;
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function answerKeyFor(input: {
  readonly lineage: { readonly launchId: string; readonly packageSnapshotId: string };
  readonly operation: WorkerControlOperation;
  readonly sequence: number;
}): string {
  return `${input.lineage.launchId}:${input.lineage.packageSnapshotId}:${input.operation}:${input.sequence}`;
}

function nextExpectedForStream(
  readTx: {
    get<Row = unknown>(sql: string, ...params: readonly unknown[]): Row | undefined;
  },
  launchId: string,
  packageSnapshotId: string,
  streamOperation: WorkerControlOperation
): number {
  const row = readTx.get<{ readonly maxSeq: number | null }>(
    `SELECT MAX(sequence) AS maxSeq
     FROM worker_control_sequence_fingerprints
     WHERE launch_id = ? AND package_snapshot_id = ? AND operation = ?`,
    launchId,
    packageSnapshotId,
    streamOperation
  );
  return row?.maxSeq === null || row?.maxSeq === undefined ? 0 : row.maxSeq + 1;
}

function hasAcceptedFinalInTx(
  readTx: {
    get<Row = unknown>(sql: string, ...params: readonly unknown[]): Row | undefined;
  },
  launchId: string,
  packageSnapshotId: string
): boolean {
  return (
    readTx.get<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM worker_control_records
       WHERE launch_id = ? AND package_snapshot_id = ? AND operation = 'final_status'
       LIMIT 1`,
      launchId,
      packageSnapshotId
    ) !== undefined
  );
}

/**
 * Returns true when the owning session's physical epoch is already superseded and fenced in H,
 * preventing any late event from a closed epoch from becoming a fresh effect even after pruning
 * (S3 §4.5, §5.2).
 */
export function isLaunchEpochClosedAndFencedInTx(
  readTx: {
    get<Row = unknown>(sql: string, ...params: readonly unknown[]): Row | undefined;
  },
  launchId: string,
  packageSnapshotId: string
): boolean {
  return (
    readTx.get<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM worker_backend_sessions s
       JOIN nanohost_physical_epochs e
         ON e.deployment_id = s.deployment_id
        AND e.runtime_target_id = s.runtime_target_id
        AND e.physical_epoch = s.origin_physical_epoch
       WHERE s.launch_id = ?
         AND s.package_snapshot_id = ?
         AND e.fenced_by_epoch IS NOT NULL
         AND e.fence_proof_ref IS NOT NULL
       LIMIT 1`,
      launchId,
      packageSnapshotId
    ) !== undefined
  );
}

/** Result of one bounded H settled-control pruning pass (S3 §4.5). */
export interface SettledWorkerControlPruneResult {
  readonly prunedLaunches: readonly {
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }[];
  readonly prunedHarnessInstanceIds: readonly string[];
}

/**
 * Prunes terminal `worker_control_records`, `worker_control_sequence_fingerprints`, and disposed
 * `harness_instance_records` in H ONLY after ALL S3 §4.5 invariants hold:
 * - superseding epoch with retained fencing watermark (`fenced_by_epoch` + `fence_proof_ref`),
 * - completed release / cleaned physical session & stopped clean Sandbox,
 * - zero live `harness_handles` and zero non-disposed `sandbox_participants`,
 * - accepted `final_status` (no unsettled evidence or active replay dependency).
 *
 * Epoch closure alone is never sufficient.
 */
export function pruneSettledWorkerControlStateInTx(
  tx: StorageWriteTx,
  limit: number = RECEIPT_PRUNE_BATCH_LIMIT
): SettledWorkerControlPruneResult {
  if (limit <= 0) return { prunedLaunches: [], prunedHarnessInstanceIds: [] };

  const eligibleLaunches = tx.all<{
    readonly launchId: string;
    readonly packageSnapshotId: string;
  }>(
    `SELECT DISTINCT w.launch_id AS launchId, w.package_snapshot_id AS packageSnapshotId
     FROM worker_control_records w
     JOIN worker_backend_sessions s
       ON s.launch_id = w.launch_id
      AND s.package_snapshot_id = w.package_snapshot_id
     JOIN nanohost_physical_epochs e
       ON e.deployment_id = s.deployment_id
      AND e.runtime_target_id = s.runtime_target_id
      AND e.physical_epoch = s.origin_physical_epoch
     WHERE w.operation = 'final_status'
       AND s.runtime_target_id IS NOT NULL
       AND s.physical_cleaned_at IS NOT NULL
       AND s.workspace_handoff_state IN ('completed', 'none', 'cleaned', 'not_required')
       AND e.fenced_by_epoch IS NOT NULL
       AND e.fence_proof_ref IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM harness_handles h
         WHERE h.launch_id = w.launch_id
           AND h.cleanup_state <> 'cleaned'
       )
       AND NOT EXISTS (
         SELECT 1 FROM sandbox_participants p
         WHERE p.original_launch_ref = w.launch_id
           AND p.state <> 'disposed'
       )
       AND NOT EXISTS (
         SELECT 1 FROM sandbox_runtime_records sr
         WHERE sr.sandbox_binding_ref = s.sandbox_binding_ref
           AND (sr.lifecycle_state <> 'stopped' OR sr.cleanup_state <> 'clean')
       )
     ORDER BY w.launch_id ASC, w.package_snapshot_id ASC
     LIMIT ?`,
    limit
  );

  for (const { launchId, packageSnapshotId } of eligibleLaunches) {
    tx.run(
      `DELETE FROM worker_control_records
       WHERE launch_id = ? AND package_snapshot_id = ?`,
      launchId,
      packageSnapshotId
    );
    tx.run(
      `DELETE FROM worker_control_sequence_fingerprints
       WHERE launch_id = ? AND package_snapshot_id = ?`,
      launchId,
      packageSnapshotId
    );
  }

  const eligibleHarnesses = tx.all<{ readonly harnessInstanceId: string }>(
    `SELECT hi.harness_instance_id AS harnessInstanceId
     FROM harness_instance_records hi
     JOIN sandbox_runtime_records sr
       ON sr.sandbox_runtime_id = hi.sandbox_runtime_id
     JOIN nanohost_physical_epochs e
       ON e.runtime_target_id = sr.runtime_target_id
      AND e.physical_epoch = sr.origin_physical_epoch
     WHERE hi.lifecycle_state IN ('disposed', 'stopped')
       AND hi.open_session_count = 0
       AND hi.active_turn_count = 0
       AND sr.lifecycle_state = 'stopped'
       AND sr.cleanup_state = 'clean'
       AND e.fenced_by_epoch IS NOT NULL
       AND e.fence_proof_ref IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM harness_handles h
         WHERE h.harness_instance_id = hi.harness_instance_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM sandbox_participants p
         WHERE p.harness_instance_id = hi.harness_instance_id
           AND p.state <> 'disposed'
       )
     ORDER BY hi.harness_instance_id ASC
     LIMIT ?`,
    limit
  );

  return {
    prunedLaunches: eligibleLaunches,
    prunedHarnessInstanceIds: eligibleHarnesses.map((row) => row.harnessInstanceId),
  };
}

function readExistingFingerprintInTx(
  readTx: {
    get<Row = unknown>(sql: string, ...params: readonly unknown[]): Row | undefined;
  },
  launchId: string,
  packageSnapshotId: string,
  operation: WorkerControlOperation,
  sequence: number
): string | null {
  const row = readTx.get<{ readonly fingerprint: string }>(
    `SELECT fingerprint
     FROM worker_control_sequence_fingerprints
     WHERE launch_id = ? AND package_snapshot_id = ? AND operation = ? AND sequence = ?`,
    launchId,
    packageSnapshotId,
    operation,
    sequence
  );
  return row?.fingerprint ?? null;
}

/** Whether the receipt of an event says that its observation was not kept. */
function wasObservationOmittedInTx(
  readTx: {
    get<Row = unknown>(sql: string, ...params: readonly unknown[]): Row | undefined;
  },
  launchId: string,
  packageSnapshotId: string,
  sequence: number
): boolean {
  return (
    readTx.get(
      `SELECT 1 FROM worker_control_records
       WHERE launch_id = ? AND package_snapshot_id = ? AND operation = 'event_append'
         AND record_key = ? AND json_extract(record_json, '$.observationOmitted') = 1`,
      launchId,
      packageSnapshotId,
      String(sequence)
    ) !== undefined
  );
}

/** Sealed Execution operations for durable Worker-Control receipts and sequences on `nanohost.sqlite`. */
export const workerControlStorageOperations = defineOwnerStorageOperations('Execution', {
  lookupSessionByToken: {
    kind: 'read',
    op: 'execution.worker-control.lookup-session-by-token',
    families: ['nanohost'],
    readsCore: true,
    validateInput: (payload: unknown): LookupByTokenInput =>
      parseInput(
        LookupByTokenInputSchema,
        payload,
        'execution.worker-control.lookup-session-by-token'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as DurableWorkerControlSession | null,
    handler: (ctx, input: LookupByTokenInput): DurableWorkerControlSession | null => {
      const rows = ctx.tx.all<{
        readonly attemptId: string;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string;
        readonly packageSnapshotId: string;
        readonly sandboxBindingRef: string | null;
        readonly state: string;
        readonly workerRouteBindingJson: string;
      }>(
        `SELECT attempt_id AS attemptId,
                workspace_id AS workspaceId,
                thread_id AS threadId,
                turn_id AS turnId,
                launch_id AS launchId,
                package_snapshot_id AS packageSnapshotId,
                sandbox_binding_ref AS sandboxBindingRef,
                state,
                worker_route_binding_json AS workerRouteBindingJson
         FROM worker_backend_sessions
         WHERE worker_route_binding_json IS NOT NULL`
      );
      for (const row of rows) {
        let controlHash: unknown;
        try {
          const parsed = JSON.parse(row.workerRouteBindingJson) as { readonly control?: unknown };
          controlHash = parsed.control;
        } catch {
          continue;
        }
        if (typeof controlHash !== 'string' || !constantTimeEqual(controlHash, input.tokenHash)) {
          continue;
        }
        const requestRow = ctx.coreTx?.get<{ readonly requestId: string | null }>(
          `SELECT e.request_id AS requestId
           FROM scheduler_execution_attempts a
           JOIN scheduler_admission_entries e ON e.queue_entry_id = a.queue_entry_id
           WHERE a.attempt_id = ?`,
          row.attemptId
        );
        return {
          attemptId: row.attemptId,
          sandboxBindingRef: row.sandboxBindingRef,
          state: row.state,
          lineage: {
            workspaceId: row.workspaceId,
            threadId: row.threadId,
            turnId: row.turnId,
            launchId: row.launchId,
            packageSnapshotId: row.packageSnapshotId,
            requestId: requestRow?.requestId ?? null,
          },
        };
      }
      return null;
    },
  },

  inspectSequence: {
    kind: 'read',
    op: 'execution.worker-control.inspect-sequence',
    families: ['nanohost'],
    validateInput: (payload: unknown): InspectSequenceInput =>
      parseInput(InspectSequenceInputSchema, payload, 'execution.worker-control.inspect-sequence'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as InspectWorkerControlSequenceResult,
    handler: (ctx, input: InspectSequenceInput): InspectWorkerControlSequenceResult => {
      const { launchId, packageSnapshotId } = input.lineage;
      const streamOperation: WorkerControlOperation =
        input.operation === 'final_status' ? 'event_append' : input.operation;
      const existing = readExistingFingerprintInTx(
        ctx.tx,
        launchId,
        packageSnapshotId,
        input.operation,
        input.sequence
      );
      if (existing !== null) {
        if (existing !== input.fingerprint) {
          return { status: 'conflict', code: 'sequence_conflict' };
        }
        return {
          status: 'replay',
          nextExpectedSequence: nextExpectedForStream(
            ctx.tx,
            launchId,
            packageSnapshotId,
            streamOperation
          ),
          isObservationOmitted: wasObservationOmittedInTx(
            ctx.tx,
            launchId,
            packageSnapshotId,
            input.sequence
          ),
        };
      }
      const nextExpected = nextExpectedForStream(
        ctx.tx,
        launchId,
        packageSnapshotId,
        streamOperation
      );
      if (input.sequence < nextExpected) {
        return { status: 'stale', code: 'worker_control_sequence_stale' };
      }
      if (input.replayOnly) {
        return { status: 'lease_not_live' };
      }
      if (hasAcceptedFinalInTx(ctx.tx, launchId, packageSnapshotId)) {
        return input.operation === 'final_status'
          ? { status: 'conflict', code: 'final_status_conflict' }
          : { status: 'lease_not_live' };
      }
      return { status: 'fresh' };
    },
  },

  acceptRecord: {
    kind: 'write',
    op: 'execution.worker-control.accept-record',
    families: ['nanohost'],
    validateInput: (payload: unknown): AcceptRecordInput =>
      parseInput(AcceptRecordInputSchema, payload, 'execution.worker-control.accept-record'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as AcceptWorkerControlRecordResult,
    answer: {
      requested: (_ctx, input: AcceptRecordInput) => answerKeyFor(input),
      key: (value: AcceptWorkerControlRecordResult) => value.answerKey,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: AcceptRecordInput): AcceptWorkerControlRecordResult => {
      const key = answerKeyFor(input);
      const { lineage } = input;
      const { launchId, packageSnapshotId } = lineage;
      const streamOperation: WorkerControlOperation =
        input.operation === 'final_status' ? 'event_append' : input.operation;

      if (input.operation === 'final_status') {
        const terminalEvent = input.terminalEvent;
        if (!terminalEvent) {
          throw new StorageOperationRefusalError('invalid_request', {
            owner: 'Execution',
            check: 'final-status-terminal-event-required',
            stage: 'validate',
          });
        }
        const existingFinalFp = readExistingFingerprintInTx(
          ctx.readTx,
          launchId,
          packageSnapshotId,
          'final_status',
          input.sequence
        );
        const existingEventFp = readExistingFingerprintInTx(
          ctx.readTx,
          launchId,
          packageSnapshotId,
          'event_append',
          input.sequence
        );
        if (existingFinalFp !== null || existingEventFp !== null) {
          if (
            existingFinalFp === input.fingerprint &&
            existingEventFp === terminalEvent.fingerprint
          ) {
            const committedFinal = ctx.readTx.get<{ readonly acceptedAt: string }>(
              `SELECT accepted_at AS acceptedAt
               FROM worker_control_records
               WHERE launch_id = ? AND package_snapshot_id = ?
                 AND operation = 'final_status' AND record_key = 'final'`,
              launchId,
              packageSnapshotId
            );
            return {
              answerKey: key,
              status: 'replay',
              nextExpectedSequence: nextExpectedForStream(
                ctx.readTx,
                launchId,
                packageSnapshotId,
                'event_append'
              ),
              ...(committedFinal?.acceptedAt ? { acceptedAt: committedFinal.acceptedAt } : {}),
            };
          }
          return { answerKey: key, status: 'conflict', code: 'sequence_conflict' };
        }
        if (hasAcceptedFinalInTx(ctx.readTx, launchId, packageSnapshotId)) {
          return { answerKey: key, status: 'conflict', code: 'final_status_conflict' };
        }
        if (
          input.replayOnly ||
          isLaunchEpochClosedAndFencedInTx(ctx.readTx, launchId, packageSnapshotId)
        ) {
          return { answerKey: key, status: 'lease_not_live' };
        }
        const nextExpected = nextExpectedForStream(
          ctx.readTx,
          launchId,
          packageSnapshotId,
          'event_append'
        );
        if (input.sequence < nextExpected) {
          return { answerKey: key, status: 'stale', code: 'worker_control_sequence_stale' };
        }
        const finalEnv = writeRetainedV1(JSON.parse(input.recordJson));
        const eventEnv = writeRetainedV1(JSON.parse(terminalEvent.recordJson));
        ctx.tx.run(
          `INSERT INTO worker_control_sequence_fingerprints (
             workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
             request_id, operation, sequence, fingerprint, accepted_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'final_status', ?, ?, ?)`,
          lineage.workspaceId,
          lineage.threadId,
          lineage.turnId,
          launchId,
          packageSnapshotId,
          lineage.requestId ?? null,
          input.sequence,
          input.fingerprint,
          input.acceptedAt
        );
        ctx.tx.run(
          `INSERT INTO worker_control_sequence_fingerprints (
             workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
             request_id, operation, sequence, fingerprint, accepted_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'event_append', ?, ?, ?)`,
          lineage.workspaceId,
          lineage.threadId,
          lineage.turnId,
          launchId,
          packageSnapshotId,
          lineage.requestId ?? null,
          input.sequence,
          terminalEvent.fingerprint,
          input.acceptedAt
        );
        ctx.tx.run(
          `INSERT INTO worker_control_records (
             workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
             request_id, operation, record_key, sequence, record_json, accepted_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, ?, 'final_status', 'final', ?, ?, ?, ?)`,
          lineage.workspaceId,
          lineage.threadId,
          lineage.turnId,
          launchId,
          packageSnapshotId,
          lineage.requestId ?? null,
          input.sequence,
          input.recordJson,
          input.acceptedAt,
          finalEnv.schemaVersion
        );
        ctx.tx.run(
          `INSERT INTO worker_control_records (
             workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
             request_id, operation, record_key, sequence, record_json, accepted_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, ?, 'event_append', ?, ?, ?, ?, ?)`,
          lineage.workspaceId,
          lineage.threadId,
          lineage.turnId,
          launchId,
          packageSnapshotId,
          lineage.requestId ?? null,
          String(input.sequence),
          input.sequence,
          terminalEvent.recordJson,
          input.acceptedAt,
          eventEnv.schemaVersion
        );
        return {
          answerKey: key,
          status: 'accepted',
          nextExpectedSequence: nextExpectedForStream(
            ctx.readTx,
            launchId,
            packageSnapshotId,
            'event_append'
          ),
          acceptedAt: input.acceptedAt,
        };
      }

      if (input.operation === 'heartbeat' && input.reconnectKeyHash !== undefined) {
        const seq0Row = ctx.readTx.get<{ readonly recordJson: string }>(
          `SELECT record_json AS recordJson
           FROM worker_control_records
           WHERE launch_id = ? AND package_snapshot_id = ?
             AND operation = 'heartbeat' AND record_key = '0'`,
          launchId,
          packageSnapshotId
        );
        let initialProcessKeyHash: string | null = null;
        if (seq0Row) {
          try {
            const parsed = JSON.parse(seq0Row.recordJson) as {
              readonly body?: { readonly processKeyHash?: unknown };
            };
            if (typeof parsed.body?.processKeyHash === 'string') {
              initialProcessKeyHash = parsed.body.processKeyHash;
            }
          } catch {
            initialProcessKeyHash = null;
          }
        }
        if (
          !initialProcessKeyHash ||
          !constantTimeEqual(initialProcessKeyHash, input.reconnectKeyHash)
        ) {
          return { answerKey: key, status: 'reconnect_refused' };
        }
      }

      const existingFp = readExistingFingerprintInTx(
        ctx.readTx,
        launchId,
        packageSnapshotId,
        input.operation,
        input.sequence
      );
      if (existingFp !== null) {
        if (existingFp !== input.fingerprint) {
          return { answerKey: key, status: 'conflict', code: 'sequence_conflict' };
        }
        return {
          answerKey: key,
          status: 'replay',
          nextExpectedSequence: nextExpectedForStream(
            ctx.readTx,
            launchId,
            packageSnapshotId,
            streamOperation
          ),
          isObservationOmitted: wasObservationOmittedInTx(
            ctx.readTx,
            launchId,
            packageSnapshotId,
            input.sequence
          ),
        };
      }
      const nextExpected = nextExpectedForStream(
        ctx.readTx,
        launchId,
        packageSnapshotId,
        streamOperation
      );
      if (input.sequence < nextExpected) {
        return { answerKey: key, status: 'stale', code: 'worker_control_sequence_stale' };
      }
      if (
        input.replayOnly ||
        hasAcceptedFinalInTx(ctx.readTx, launchId, packageSnapshotId) ||
        isLaunchEpochClosedAndFencedInTx(ctx.readTx, launchId, packageSnapshotId)
      ) {
        return { answerKey: key, status: 'lease_not_live' };
      }
      const env = writeRetainedV1(JSON.parse(input.recordJson));
      ctx.tx.run(
        `INSERT INTO worker_control_sequence_fingerprints (
           workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
           request_id, operation, sequence, fingerprint, accepted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        lineage.workspaceId,
        lineage.threadId,
        lineage.turnId,
        launchId,
        packageSnapshotId,
        lineage.requestId ?? null,
        input.operation,
        input.sequence,
        input.fingerprint,
        input.acceptedAt
      );
      ctx.tx.run(
        `INSERT INTO worker_control_records (
           workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
           request_id, operation, record_key, sequence, record_json, accepted_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        lineage.workspaceId,
        lineage.threadId,
        lineage.turnId,
        launchId,
        packageSnapshotId,
        lineage.requestId ?? null,
        input.operation,
        input.recordKey,
        input.sequence,
        input.recordJson,
        input.acceptedAt,
        env.schemaVersion
      );
      return {
        answerKey: key,
        status: 'accepted',
        nextExpectedSequence: nextExpectedForStream(
          ctx.readTx,
          launchId,
          packageSnapshotId,
          streamOperation
        ),
      };
    },
  },

  readAcceptedFinal: {
    kind: 'read',
    op: 'execution.worker-control.read-accepted-final',
    families: ['nanohost'],
    validateInput: (payload: unknown): ReadLineageInput =>
      parseInput(ReadLineageInputSchema, payload, 'execution.worker-control.read-accepted-final'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as RetainedWorkerFinalStatusReceipt | null,
    handler: (ctx, input: ReadLineageInput): RetainedWorkerFinalStatusReceipt | null => {
      const { lineage } = input;
      const row = ctx.tx.get<{
        readonly sequence: number | null;
        readonly schemaVersion: unknown;
        readonly recordJson: string;
        readonly acceptedAt: string;
      }>(
        `SELECT sequence, schema_version AS schemaVersion,
                record_json AS recordJson, accepted_at AS acceptedAt
         FROM worker_control_records
         WHERE workspace_id = ?
           AND thread_id = ?
           AND turn_id = ?
           AND launch_id = ?
           AND package_snapshot_id = ?
           AND request_id IS ?
           AND operation = 'final_status'
         LIMIT 1`,
        lineage.workspaceId,
        lineage.threadId,
        lineage.turnId,
        lineage.launchId,
        lineage.packageSnapshotId,
        lineage.requestId ?? null
      );
      if (!row || typeof row.sequence !== 'number') return null;
      const raw = readRetainedV1(row, () => JSON.parse(row.recordJson)) as Record<string, unknown>;
      const parsed = WorkerCanonicalTerminalEventDataReaderSchema.parse({
        status: raw.status,
        stopReason: raw.stopReason,
        evidenceManifestDigests: raw.evidenceManifestDigests ?? {},
        ...(raw.diagnostics !== undefined ? { diagnostics: raw.diagnostics } : {}),
      });
      return {
        sequence: row.sequence,
        status: parsed.status,
        stopReason: parsed.stopReason,
        evidenceManifestDigests: parsed.evidenceManifestDigests,
        ...(parsed.diagnostics ? { diagnostics: parsed.diagnostics } : {}),
        rawBody: parsed,
        acceptedAt: row.acceptedAt,
      };
    },
  },

  /**
   * Whether another report of this Turn named the same observation, or the same part of its content.
   * A Worker reports each of them once, and a report that it repeats keeps its sequence.
   */
  wasObservationReported: {
    kind: 'read',
    op: 'execution.worker-control.was-observation-reported',
    families: ['nanohost'],
    validateInput: (payload: unknown): ObservationReportInput =>
      parseInput(
        ObservationReportInputSchema,
        payload,
        'execution.worker-control.was-observation-reported'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as boolean,
    handler: (ctx, { lineage, observationId, part, sequence }: ObservationReportInput): boolean =>
      ctx.tx.get(
        `SELECT 1 FROM worker_control_records
         WHERE workspace_id = ? AND turn_id = ? AND operation = 'event_append'
           AND NOT (launch_id = ? AND package_snapshot_id = ? AND sequence = ?)
           AND json_extract(record_json, '$.event.data.observationId') = ?
           AND json_extract(record_json, '$.event.data.chunkIndex') IS ?
         LIMIT 1`,
        lineage.workspaceId,
        lineage.turnId,
        lineage.launchId,
        lineage.packageSnapshotId,
        sequence,
        observationId,
        part
      ) !== undefined,
  },

  /** The digests of the credentials with which a Worker reached Core. Its row outlives the Worker. */
  readRouteCredentialDigests: {
    kind: 'read',
    op: 'execution.worker-control.read-route-credential-digests',
    families: ['nanohost'],
    validateInput: (payload: unknown): ReadLineageInput =>
      parseInput(
        ReadLineageInputSchema,
        payload,
        'execution.worker-control.read-route-credential-digests'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly string[],
    handler: (ctx, { lineage }: ReadLineageInput): readonly string[] => {
      const row = ctx.tx.get<{ readonly stored: string }>(
        `SELECT worker_route_binding_json AS stored FROM worker_backend_sessions
         WHERE launch_id = ? AND package_snapshot_id = ? AND worker_route_binding_json IS NOT NULL`,
        lineage.launchId,
        lineage.packageSnapshotId
      );
      const binding = WorkerRouteBindingV1Schema.safeParse(row && JSON.parse(row.stored));
      if (!binding.success)
        throw new StorageOperationRefusalError('recovery_required', {
          owner: 'Execution',
          check: 'worker-route-credentials',
          stage: 'load',
        });
      const { control, inference, capability } = binding.data;
      return [control, inference, capability];
    },
  },

  /** One line for each event of a Worker that Core took: its sequence, a space and the digest of its record. */
  readAcceptedEventDigests: {
    kind: 'read',
    op: 'execution.worker-control.read-accepted-event-digests',
    families: ['nanohost'],
    validateInput: (payload: unknown): ReadLineageInput =>
      parseInput(
        ReadLineageInputSchema,
        payload,
        'execution.worker-control.read-accepted-event-digests'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as string,
    handler: (ctx, { lineage }: ReadLineageInput): string =>
      ctx.tx
        .all<{ readonly line: string }>(
          `SELECT sequence || ' ' || fingerprint AS line
           FROM worker_control_sequence_fingerprints
           WHERE workspace_id = ? AND turn_id = ? AND launch_id = ? AND package_snapshot_id = ?
             AND operation = 'event_append'
           ORDER BY sequence`,
          lineage.workspaceId,
          lineage.turnId,
          lineage.launchId,
          lineage.packageSnapshotId
        )
        .map(({ line }) => line)
        .join('\n'),
  },

  pruneSettled: {
    kind: 'write',
    op: 'execution.worker-control.prune-settled',
    families: ['nanohost'],
    validateInput: (payload: unknown) => {
      const raw = (payload ?? {}) as { caller?: unknown; limit?: unknown };
      const limit =
        raw.limit === undefined
          ? RECEIPT_PRUNE_BATCH_LIMIT
          : z.number().int().positive().parse(raw.limit);
      return { caller: parseStorageCaller(raw.caller), limit };
    },
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateOutput: (value: unknown) => value as SettledWorkerControlPruneResult,
    handler: (
      ctx: StorageWriteContext,
      input: { readonly caller: StorageCaller; readonly limit: number }
    ): SettledWorkerControlPruneResult => pruneSettledWorkerControlStateInTx(ctx.tx, input.limit),
  },
});

const ops = workerControlStorageOperations.ops;

/** Resolves a durable Worker-Control session by its SHA-256 bearer token hash across Core restarts. */
export async function lookupWorkerControlSessionByTokenOffMain(
  dataRoot: string,
  tokenHash: string,
  signal?: AbortSignal
): Promise<DurableWorkerControlSession | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    ops.lookupSessionByToken,
    { caller: CORE_CALLER, tokenHash },
    { signal }
  );
}

/** Inspects durable Worker-Control sequence state before running side effects like `input.consumed`. */
export async function inspectWorkerControlSequenceOffMain(
  dataRoot: string,
  input: Omit<InspectSequenceInput, 'caller'>,
  signal?: AbortSignal
): Promise<InspectWorkerControlSequenceResult> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    ops.inspectSequence,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** Persists an accepted Worker-Control sequence and record in `nanohost.sqlite` before HTTP 200 ACK. */
export async function acceptWorkerControlRecordOffMain(
  dataRoot: string,
  input: Omit<AcceptRecordInput, 'caller'>,
  signal?: AbortSignal
): Promise<AcceptWorkerControlRecordResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    ops.acceptRecord,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

/** Reads back the retained accepted Worker `final_status` receipt across Core restart (A-FLT-47). */
export async function readAcceptedWorkerFinalStatusOffMain(
  dataRoot: string,
  lineage: z.output<typeof WorkerLineageSchema>,
  signal?: AbortSignal
): Promise<RetainedWorkerFinalStatusReceipt | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    ops.readAcceptedFinal,
    { caller: CORE_CALLER, lineage },
    { signal }
  );
}

export async function readRouteCredentialDigestsOffMain(
  dataRoot: string,
  lineage: z.output<typeof WorkerLineageSchema>,
  signal?: AbortSignal
): Promise<readonly string[]> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    ops.readRouteCredentialDigests,
    { caller: CORE_CALLER, lineage },
    { signal }
  );
}

export async function readAcceptedEventDigestsOffMain(
  dataRoot: string,
  lineage: z.output<typeof WorkerLineageSchema>,
  signal?: AbortSignal
): Promise<string> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    ops.readAcceptedEventDigests,
    { caller: CORE_CALLER, lineage },
    { signal }
  );
}

/** Whether a Worker reported this observation, or this part of its content, under another sequence. */
export async function wasObservationReportedOffMain(
  dataRoot: string,
  input: Omit<ObservationReportInput, 'caller'>,
  signal?: AbortSignal
): Promise<boolean> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    ops.wasObservationReported,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}
