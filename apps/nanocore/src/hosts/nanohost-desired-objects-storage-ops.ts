import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  canonicalNativeEnvironment,
  type HostDesiredObject,
  NativeEnvironmentRecordSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';

type NativeEnvironmentRecord = z.output<typeof NativeEnvironmentRecordSchema>;

import { OperationError } from '../operation-error.js';
import {
  type WorkerImageSettlement,
  WorkerImageSettlementConflict,
  type WorkerImageSettlementIdentity,
  WorkerImageSettlementIdentitySchema,
  WorkerImageSettlementSchema,
} from '../runtime/execution-step-journal.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import {
  readConfiguredSlotCountOnHost,
  readOpenSandboxIdsOnHost,
  readReservedSandboxIdsForBudget,
} from '../storage/lifecycle-bindings-execution.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { coreTarget, nanohostTarget } from '../storage/workspace-target.js';
import type { DesiredAuthoritativeReadyContext } from './desired-object-decide.js';
import {
  type ControlNanoHostDesiredObjectsInput,
  ControlNanoHostDesiredObjectsInputSchema,
  type ControlNanoHostDesiredObjectsResult,
  ControlNanoHostDesiredObjectsResultSchema,
  NanoHostDesiredObjectsRefusal,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
} from './nanohost-desired-objects-codecs.js';
import {
  applyNanoHostDesiredObjectsMutation,
  computeNanoHostCapacityProjection,
  type DesiredObjectFacts,
  type HostDesiredSyncObligationHooks,
  type NanoHostCapacityProjection,
  readHostNativeHandoffOutboxRow,
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  readNanoHostLastSync,
  readNanoHostObjectBlob,
  reconcileNativeHandoffOutboxInTx,
} from './nanohost-desired-objects-native.js';

const PinnedReadySchema = z
  .strictObject({
    deploymentId: z.string().min(1),
    identityId: z.string().min(1),
    targetId: z.string().min(1),
    physicalEpoch: z.string().min(1),
    connectionGeneration: z.number().int().positive().safe(),
    connectionId: z.string().min(1),
    receiptStoreId: z.string().min(1),
  })
  .nullable();

const MutateDesiredObjectsPayloadSchema = z.strictObject({
  mutation: ControlNanoHostDesiredObjectsInputSchema,
  pinnedReady: PinnedReadySchema,
  observedAt: z.string().min(1).optional(),
});

const ReconcileOutboxPayloadSchema = z.strictObject({
  targetId: z.string().min(1),
  objectId: z.string().min(1),
  handoffKind: z.enum(['image-prepared', 'sandbox-runtime', 'storage-binding']),
  pinnedReady: PinnedReadySchema.optional(),
});

const WithdrawClosedSandboxesPayloadSchema = z.strictObject({
  targetId: z.string().min(1).optional(),
  observedAt: z.string().min(1).optional(),
});

const RecordImageSettlementPayloadSchema = z.strictObject({
  targetId: z.string().min(1),
  settlement: WorkerImageSettlementSchema,
  nativeEnvironmentJson: z.string().nullable().optional(),
});

const AdmitImageEnvironmentPayloadSchema = z.strictObject({
  candidate: WorkerImageSettlementIdentitySchema,
  environment: NativeEnvironmentRecordSchema,
});

const ReadImageEnvironmentPayloadSchema = z.strictObject({
  imageDigest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable(),
  inputDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  mode: z.enum(['defaults', 'audience']),
});

/** Resident Harness environment row returned by `hosts.image-settlement.read-environment`. */
export interface ResidentImageEnvironmentRow {
  readonly schemaVersion: unknown;
  readonly harnessSchemaVersion: unknown;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly participantState: string | null;
  readonly cleanupState: string;
  readonly harnessState: string;
  readonly sandboxState: string | null;
  readonly sandboxCleanupState: string | null;
  readonly targetReady: number | null;
  readonly physicalEpoch: string | null;
  readonly originEpoch: string | null;
  readonly environment: string;
  readonly applied: number;
}

/** Result returned by `hosts.image-settlement.read-environment`. */
export interface ReadWorkerImageEnvironmentResult {
  readonly defaults: NativeEnvironmentRecord | null;
  readonly rows: readonly ResidentImageEnvironmentRow[];
}

function checkedNativeEnvironment(value: unknown): NativeEnvironmentRecord {
  const parsed = NativeEnvironmentRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
      owner: 'Hosts',
      check: 'hosts.image-settlement.environment-parse',
      stage: 'handler',
    });
  }
  const canonical = canonicalNativeEnvironment(parsed.data.values);
  const actualDigest = `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
  if (actualDigest !== parsed.data.defaultsDigest) {
    throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
      owner: 'Hosts',
      check: 'hosts.image-settlement.environment-digest',
      stage: 'handler',
    });
  }
  return {
    imageDigest: parsed.data.imageDigest,
    defaultsDigest: parsed.data.defaultsDigest,
    values: JSON.parse(canonical) as Record<string, string>,
  };
}

function readAdmittedImageEnvironmentInTx(
  readTx: StorageReadTx,
  imageDigest: string
): NativeEnvironmentRecord | null {
  const rows = readTx.all<{ readonly schemaVersion: unknown; readonly environment: string }>(
    `SELECT schema_version AS schemaVersion, native_environment_json AS environment
     FROM worker_image_settlements
     WHERE image_digest = ? AND outcome = 'success' AND native_environment_json IS NOT NULL`,
    imageDigest
  );
  if (rows.length === 0) return null;
  const records = rows.map((row) =>
    readRetainedV1(row, () => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(row.environment);
      } catch (error) {
        throw new StorageOperationRefusalError(
          'nanohost_image_settlement_conflict',
          {
            owner: 'Hosts',
            check: 'hosts.image-settlement.environment-json',
            stage: 'handler',
          },
          { cause: error }
        );
      }
      return checkedNativeEnvironment(parsedJson);
    })
  );
  const first = records[0]!;
  if (
    records.some(
      (record) => record.imageDigest !== imageDigest || !isDeepStrictEqual(record, first)
    )
  ) {
    throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
      owner: 'Hosts',
      check: 'hosts.image-settlement.environment-consistency',
      stage: 'handler',
    });
  }
  return first;
}

const EMPTY_DESIRED_FACTS: DesiredObjectFacts = {
  obligations: [],
  obligationJournal: new Map(),
  allocationOpen: false,
  admission: null,
  acquireStep: null,
};

const KNOWN_DESIRED_OBJECT_REFUSALS = new Set<ApprovedStorageRefusalCode>([
  'nanohost_object_protocol_fault',
  'nanohost_object_set_bound_exceeded',
  'nanohost_object_spec_conflict',
  'nanohost_object_sync_rejected',
  'nanohost_object_session_mismatch',
  'nanohost_object_payload_too_large',
]);

function mapDesiredObjectsRefusal(error: unknown, check: string): never {
  if (error instanceof StorageOperationRefusalError) throw error;
  if (error instanceof NanoHostDesiredObjectsRefusal) {
    const code: ApprovedStorageRefusalCode = KNOWN_DESIRED_OBJECT_REFUSALS.has(
      error.code as ApprovedStorageRefusalCode
    )
      ? (error.code as ApprovedStorageRefusalCode)
      : 'nanohost_object_protocol_fault';
    const refusalCheck =
      error.boundKind === 'single_object_too_large'
        ? 'single-object-too-large'
        : error.boundKind === 'snapshot_bytes'
          ? 'snapshot-bytes-full'
          : error.boundKind === 'object_count'
            ? 'object-budget-full'
            : check;
    throw new StorageOperationRefusalError(
      code,
      {
        owner: 'Hosts',
        check: refusalCheck,
        stage: 'handler',
      },
      { cause: error }
    );
  }
  throw error;
}

interface StoredWorkerImageSettlementRow {
  readonly requestId: string;
  readonly operation: 'image.acquire' | 'image.build';
  readonly authoredArtifactId: string;
  readonly authoredArtifactVersion: number;
  readonly authoredContentDigest: string;
  readonly inputDigest: string;
  readonly outcome: string;
  readonly imageDigest: string | null;
  readonly failureCode: string | null;
  readonly nativeEnvironmentJson: string | null;
}

function readImageSettlementInTx(
  readTx: StorageReadTx,
  requestId: string
): (WorkerImageSettlement & { readonly nativeEnvironmentJson: string | null }) | null {
  const row = readTx.get<StoredWorkerImageSettlementRow>(
    `SELECT
       request_id AS requestId,
       operation,
       authored_artifact_id AS authoredArtifactId,
       authored_artifact_version AS authoredArtifactVersion,
       authored_content_digest AS authoredContentDigest,
       input_digest AS inputDigest,
       outcome,
       image_digest AS imageDigest,
       failure_code AS failureCode,
       native_environment_json AS nativeEnvironmentJson
     FROM worker_image_settlements
     WHERE request_id = ?`,
    requestId
  );
  if (!row) return null;
  const parsed = WorkerImageSettlementSchema.parse({
    requestId: row.requestId,
    operation: row.operation,
    authoredArtifactId: row.authoredArtifactId,
    authoredArtifactVersion: row.authoredArtifactVersion,
    authoredContentDigest: row.authoredContentDigest,
    inputDigest: row.inputDigest,
    outcome:
      row.outcome === 'success'
        ? { kind: 'success', imageDigest: row.imageDigest }
        : { kind: 'failure', failureCode: row.failureCode },
  });
  return { ...parsed, nativeEnvironmentJson: row.nativeEnvironmentJson };
}

function readAuthoritativeReadyFromNanoHost(
  ownerTx: StorageReadTx | undefined,
  targetId: string,
  pinnedReady: DesiredAuthoritativeReadyContext | null
): DesiredAuthoritativeReadyContext | null {
  if (!ownerTx) return null;
  const row = ownerTx.get<{
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly connectionGeneration: number;
    readonly ready: number;
    readonly physicalEpoch: string | null;
    readonly receiptStoreId: string | null;
    readonly lifecycleState: string | null;
  }>(
    `SELECT
       target_id AS targetId,
       identity_id AS identityId,
       deployment_id AS deploymentId,
       connection_generation AS connectionGeneration,
       ready,
       physical_epoch AS physicalEpoch,
       receipt_store_id AS receiptStoreId,
       lifecycle_state AS lifecycleState
     FROM nanohost_runtime_targets
     WHERE target_id = ?`,
    targetId
  );
  if (
    !row ||
    row.lifecycleState !== 'Online' ||
    row.ready !== 1 ||
    !row.physicalEpoch ||
    !row.receiptStoreId ||
    row.connectionGeneration < 1
  ) {
    return null;
  }
  // connectionGeneration is monotonically allocated per physical H2 connection in nanohost.sqlite,
  // so matching generation binds the exact physical session; durable identity/epoch/store are checked below.
  const connectionId =
    pinnedReady &&
    pinnedReady.targetId === row.targetId &&
    pinnedReady.connectionGeneration === row.connectionGeneration
      ? pinnedReady.connectionId
      : `gen:${row.connectionGeneration}`;
  return {
    targetId: row.targetId,
    identityId: row.identityId,
    deploymentId: row.deploymentId,
    physicalEpoch: row.physicalEpoch,
    connectionGeneration: row.connectionGeneration,
    receiptStoreId: row.receiptStoreId,
    connectionId,
  };
}

function verifyEpochReplacementFenceInNanoHost(
  ownerTx: StorageReadTx | undefined,
  input: Parameters<HostDesiredSyncObligationHooks['verifyPhysicalEpochReplacementFence']>[0]
): boolean {
  if (!ownerTx) return false;
  const history = ownerTx.get<{
    readonly closedUpToGeneration: number;
    readonly fencedByEpoch: string | null;
    readonly fenceProofRef: string | null;
  }>(
    `SELECT
       closed_up_to_generation AS closedUpToGeneration,
       fenced_by_epoch AS fencedByEpoch,
       fence_proof_ref AS fenceProofRef
     FROM nanohost_physical_epochs
     WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`,
    input.deploymentId,
    input.targetId,
    input.originPhysicalEpoch
  );
  if ('fenceRef' in input) {
    return (
      history?.fencedByEpoch === input.observingPhysicalEpoch &&
      history.fenceProofRef === input.fenceRef
    );
  }
  if (
    !history?.fencedByEpoch ||
    !history.fenceProofRef ||
    history.closedUpToGeneration < 1 ||
    history.closedUpToGeneration >= input.observingGeneration
  ) {
    return false;
  }
  const coverage = ownerTx.get<{
    readonly recordJson: string;
    readonly schemaVersion: unknown;
  }>(
    `SELECT record_json AS recordJson, schema_version AS schemaVersion
     FROM worker_retirement_coverage
     WHERE retirement_ref = ? AND member_key = 'original' AND physical_key = ?`,
    `sbx-release:${input.incarnationId}`,
    input.incarnationId
  );
  if (!coverage) return false;
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = readRetainedV1(coverage, () => JSON.parse(coverage.recordJson) as unknown);
    parsed =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
  } catch {
    return false;
  }
  if (
    parsed?.sandboxRuntimeId !== input.incarnationId ||
    parsed.sandboxBindingRef !== input.sandboxBindingRef ||
    parsed.originPhysicalEpoch !== input.originPhysicalEpoch ||
    typeof parsed.observingPhysicalEpoch !== 'string' ||
    parsed.observingPhysicalEpoch.length === 0 ||
    (parsed.stopProofKind !== 'epoch-replacement' &&
      parsed.stopProofKind !== 'host-fenced' &&
      parsed.stopProofKind !== 'exact-stop' &&
      parsed.stopProofKind !== 'never-admitted')
  ) {
    return false;
  }
  const stop = ownerTx.get<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM lifecycle_original_commits
     WHERE owner_module = 'Execution'
       AND object_name = 'Sandbox'
       AND committed_state = 'Stopped'
       AND edge_id IN ('S12', 'S13')
       AND original_key IN (?, ?)
     LIMIT 1`,
    `sbx-s13:${input.incarnationId}:${parsed.observingPhysicalEpoch}`,
    `sbx-s12:${input.incarnationId}:${parsed.observingPhysicalEpoch}`
  );
  return stop?.present === 1;
}

function verifyNativeHandoffReceiptInNanoHost(
  ownerTx: StorageReadTx | undefined,
  input: Parameters<HostDesiredSyncObligationHooks['verifyNativeHandoffReceipt']>[0]
): boolean {
  if (!ownerTx) return false;
  if (input.handoffKind === 'image-prepared') {
    const row = readImageSettlementInTx(ownerTx, input.originalKey);
    if (!row) return false;
    if (
      typeof input.meta.operation !== 'string' ||
      row.operation !== input.meta.operation ||
      typeof input.meta.authoredArtifactId !== 'string' ||
      row.authoredArtifactId !== input.meta.authoredArtifactId ||
      typeof input.meta.authoredArtifactVersion !== 'number' ||
      row.authoredArtifactVersion !== input.meta.authoredArtifactVersion ||
      typeof input.meta.authoredContentDigest !== 'string' ||
      row.authoredContentDigest !== input.meta.authoredContentDigest ||
      typeof input.meta.inputDigest !== 'string' ||
      row.inputDigest !== input.meta.inputDigest
    ) {
      return false;
    }
    if (input.resultDigest === 'failure:effect_failed') {
      return row.outcome.kind === 'failure';
    }
    return row.outcome.kind === 'success' && row.outcome.imageDigest === input.resultDigest;
  }
  if (input.handoffKind === 'sandbox-runtime') {
    const row = ownerTx.get<{
      readonly lifecycleState: string;
      readonly sandboxBindingRef: string | null;
      readonly stopRequestId: string | null;
    }>(
      `SELECT
         lifecycle_state AS lifecycleState,
         sandbox_binding_ref AS sandboxBindingRef,
         stop_request_id AS stopRequestId
       FROM sandbox_runtime_records
       WHERE sandbox_runtime_id = ?`,
      input.objectId
    );
    if (row?.lifecycleState !== 'stopped') return false;
    if (
      typeof input.meta.sandboxBindingRef !== 'string' ||
      input.meta.sandboxBindingRef.length === 0 ||
      typeof input.meta.deleteRequestId !== 'string' ||
      input.meta.deleteRequestId.length === 0
    ) {
      return false;
    }
    return (
      row.sandboxBindingRef === input.meta.sandboxBindingRef &&
      row.stopRequestId === input.meta.deleteRequestId
    );
  }
  return false;
}

function createOffMainObligationHooks(
  coreTx: StorageReadTx,
  ownerTx: StorageReadTx | undefined,
  pinnedReady: DesiredAuthoritativeReadyContext | null
): HostDesiredSyncObligationHooks {
  return {
    readAuthoritativeReadyFacts: (targetId) =>
      readAuthoritativeReadyFromNanoHost(ownerTx, targetId, pinnedReady),
    readReservedSandboxIds: (targetId) =>
      ownerTx ? readReservedSandboxIdsForBudget(ownerTx, targetId) : [],
    verifyPhysicalEpochReplacementFence: (input) =>
      verifyEpochReplacementFenceInNanoHost(ownerTx, input),
    // There is no durable operator attestation owner; an asserted reference proves nothing.
    verifyOperatorFenceAttestation: () => false,
    verifyNativeHandoffReceipt: (input) => verifyNativeHandoffReceiptInNanoHost(ownerTx, input),
    resolveDesiredObjectFacts: (query) => {
      if (query.object.kind === 'sandbox' && query.meta.metaKind === 'sandbox') {
        const spec = query.object.spec;
        const executionId = `sandbox-allocation:${spec.createRequestId}`;
        const stepId = `admit:${spec.incarnationId}`;
        if (
          query.meta.originalExecutionRef !== null &&
          (query.meta.originalExecutionRef.executionId !== executionId ||
            query.meta.originalExecutionRef.stepId !== stepId)
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Sandbox ${query.object.id} originalExecutionRef disagrees with ${executionId}/${stepId}.`
          );
        }
        if (query.mode === 'admit' && query.object.want === 'run') {
          const attempt = coreTx.get<{
            readonly phase: string;
            readonly inputRef: string | null;
            readonly terminalCause: string | null;
          }>(
            `SELECT phase, input_ref AS inputRef, terminal_cause AS terminalCause
             FROM scheduler_execution_attempts
             WHERE attempt_id = ?`,
            spec.attemptId
          );
          if (
            !attempt ||
            attempt.inputRef !== spec.packageSnapshotId ||
            (!query.desiredRowExists &&
              (attempt.phase !== 'open' || attempt.terminalCause !== null))
          ) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              `Sandbox allocation authority for attempt ${spec.attemptId} is not open.`
            );
          }
          const sandbox = ownerTx?.get<{
            readonly runtimeTargetId: string;
            readonly originPhysicalEpoch: string;
            readonly createRequestId: string | null;
            readonly sandboxBindingRef: string;
            readonly lifecycleState: string;
            readonly stopRequestId: string | null;
            readonly wholeRetirementPinned: number;
          }>(
            `SELECT runtime_target_id AS runtimeTargetId,
                    origin_physical_epoch AS originPhysicalEpoch,
                    create_request_id AS createRequestId,
                    sandbox_binding_ref AS sandboxBindingRef,
                    lifecycle_state AS lifecycleState,
                    stop_request_id AS stopRequestId,
                    whole_retirement_pinned AS wholeRetirementPinned
             FROM sandbox_runtime_records
             WHERE sandbox_runtime_id = ?`,
            spec.incarnationId
          );
          if (
            !sandbox ||
            sandbox.runtimeTargetId !== query.targetId ||
            sandbox.originPhysicalEpoch !== spec.originPhysicalEpoch ||
            sandbox.createRequestId !== spec.createRequestId ||
            sandbox.sandboxBindingRef !== spec.sandboxBindingRef ||
            (!query.desiredRowExists &&
              (sandbox.lifecycleState !== 'allocating' ||
                sandbox.stopRequestId !== null ||
                sandbox.wholeRetirementPinned !== 0))
          ) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              `Sandbox allocation ${spec.incarnationId} does not match its open reserved NanoHost Sandbox record.`
            );
          }
          return {
            obligations: [],
            obligationJournal: new Map(),
            allocationOpen: false,
            admission: {
              executionId,
              stepId,
              intentWrite: null,
            },
            acquireStep: null,
          };
        }
        return EMPTY_DESIRED_FACTS;
      }
      if (query.meta.metaKind === 'image-prepared' && query.meta.originalExecutionRef !== null) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Desired object ${query.object.id} references an unsupported Core execution journal step.`
        );
      }
      return EMPTY_DESIRED_FACTS;
    },
    locateSandboxAllocation: (createRequestId) => {
      const row = ownerTx?.get<{
        readonly targetId: string;
        readonly incarnationId: string;
      }>(
        `SELECT runtime_target_id AS targetId, sandbox_runtime_id AS incarnationId
         FROM sandbox_runtime_records
         WHERE create_request_id = ?
         LIMIT 1`,
        createRequestId
      );
      return row ?? null;
    },
    prepareReportJournal: () => ({
      acquisitionDecisionDigest: null,
      imageResult: null,
      retirementResult: null,
      retirementRefusedReason: null,
    }),
    prepareIdleDeleteReceipt: () => ({ kind: 'none' }),
    writeJournal: (write) => {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Unsupported Core journal write kind ${write.kind}.`
      );
    },
  };
}

function verifyCommittedCoreImageHandoffInTx(
  coreTx: StorageReadTx | undefined,
  targetId: string,
  settlement: WorkerImageSettlement
): boolean {
  if (!coreTx) return false;
  const expectedDigest =
    settlement.outcome.kind === 'success'
      ? settlement.outcome.imageDigest
      : 'failure:effect_failed';
  const outbox = readHostNativeHandoffOutboxRow(
    coreTx,
    targetId,
    settlement.requestId,
    'image-prepared'
  );
  if (!outbox || outbox.state !== 'pending') return false;
  const desired = readNanoHostDesiredObject(coreTx, targetId, settlement.requestId);
  if (desired?.kind !== 'image' || !desired.settlementMeta) return false;
  const meta = desired.settlementMeta;
  if (
    meta.operation !== settlement.operation ||
    meta.authoredArtifactId !== settlement.authoredArtifactId ||
    meta.authoredArtifactVersion !== settlement.authoredArtifactVersion ||
    meta.authoredContentDigest !== settlement.authoredContentDigest ||
    meta.inputDigest !== settlement.inputDigest ||
    !isDeepStrictEqual(
      meta.originalExecutionRef ?? null,
      outbox.projection.originalExecutionRef ?? null
    )
  ) {
    return false;
  }
  if (outbox.originalKey !== settlement.requestId || outbox.resultDigest !== expectedDigest) {
    return false;
  }
  const proj = outbox.projection;
  return (
    proj.requestId === settlement.requestId &&
    proj.resultDigest === expectedDigest &&
    proj.operation === settlement.operation &&
    proj.authoredArtifactId === settlement.authoredArtifactId &&
    proj.authoredArtifactVersion === settlement.authoredArtifactVersion &&
    proj.authoredContentDigest === settlement.authoredContentDigest &&
    proj.inputDigest === settlement.inputDigest &&
    proj.originalExecutionRef === null &&
    proj.acquisitionDecisionDigest === null
  );
}

function withdrawClosedSandboxesInCoreTx(
  tx: StorageWriteTx,
  readTx: StorageReadTx,
  ownerTx: StorageReadTx | undefined,
  hooks: HostDesiredSyncObligationHooks,
  targetId: string | undefined,
  observedAt: string
): readonly { readonly targetId: string; readonly objectId: string; readonly revision: number }[] {
  const candidates = targetId
    ? readTx.all<{ readonly targetId: string; readonly objectId: string }>(
        `SELECT target_id AS targetId, object_id AS objectId
         FROM host_desired_objects
         WHERE target_id = ? AND kind = 'sandbox' AND want = 'run'
         ORDER BY target_id ASC, object_id ASC`,
        targetId
      )
    : readTx.all<{ readonly targetId: string; readonly objectId: string }>(
        `SELECT target_id AS targetId, object_id AS objectId
         FROM host_desired_objects
         WHERE kind = 'sandbox' AND want = 'run'
         ORDER BY target_id ASC, object_id ASC`
      );
  if (candidates.length === 0) return [];
  if (!ownerTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Hosts',
      check: 'hosts.desired-objects.withdraw-closed-sandboxes-nanohost-unavailable',
      stage: 'load',
    });
  }
  const withdrawn: {
    readonly targetId: string;
    readonly objectId: string;
    readonly revision: number;
  }[] = [];
  for (const row of candidates) {
    const sandbox = ownerTx.get<{
      readonly lifecycleState: string;
      readonly stopRequestId: string | null;
      readonly wholeRetirementPinned: number;
    }>(
      `SELECT lifecycle_state AS lifecycleState,
              stop_request_id AS stopRequestId,
              whole_retirement_pinned AS wholeRetirementPinned
       FROM sandbox_runtime_records
       WHERE sandbox_runtime_id = ?`,
      row.objectId
    );
    const shouldWithdraw =
      sandbox !== undefined &&
      (sandbox.lifecycleState === 'closing' ||
        sandbox.lifecycleState === 'lost' ||
        sandbox.lifecycleState === 'stopped' ||
        sandbox.stopRequestId !== null);
    if (!shouldWithdraw) continue;
    const reply = applyNanoHostDesiredObjectsMutation(
      tx,
      readTx,
      {
        kind: 'advance-want',
        targetId: row.targetId,
        objectId: row.objectId,
        want: 'absent',
        settlementMetaPatch: {
          stopMode: 'live',
          deleteObligationRegistered: true,
        },
        advanceRequestId: `withdraw-closed:${row.targetId}:${row.objectId}`,
      },
      hooks,
      null,
      observedAt
    );
    if (reply.kind === 'advance-want') {
      withdrawn.push({
        targetId: row.targetId,
        objectId: row.objectId,
        revision: reply.revision,
      });
    }
  }
  return withdrawn;
}

/** Sealed Hosts operations for `host_desired_*` on `core.sqlite` and `worker_image_settlements` on `nanohost.sqlite`. */
export const hostsDesiredObjectsStorageOperations = defineOwnerStorageOperations('Hosts', {
  getDesiredObject: {
    kind: 'read',
    op: 'hosts.desired-objects.get',
    families: ['core'],
    validateInput: (payload: unknown): { readonly targetId: string; readonly objectId: string } => {
      const parsed = z
        .strictObject({ targetId: z.string().min(1), objectId: z.string().min(1) })
        .safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.get',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) => value as StoredNanoHostDesiredObject | null,
    handler: (ctx, input: { readonly targetId: string; readonly objectId: string }) => {
      try {
        return readNanoHostDesiredObject(ctx.tx, input.targetId, input.objectId);
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.get');
      }
    },
  },

  getDesiredSet: {
    kind: 'read',
    op: 'hosts.desired-objects.set',
    families: ['core'],
    validateInput: (payload: unknown): { readonly targetId: string } => {
      const parsed = z.strictObject({ targetId: z.string().min(1) }).safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.set',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) =>
      value as {
        readonly revision: number;
        readonly objects: readonly HostDesiredObject[];
        readonly records: readonly StoredNanoHostDesiredObject[];
        readonly lastSync: StoredHostDesiredSyncCoordinates | null;
      },
    handler: (ctx, input: { readonly targetId: string }) => {
      try {
        return readNanoHostDesiredSet(ctx.tx, input.targetId);
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.set');
      }
    },
  },

  readCapacityProjection: {
    kind: 'read',
    op: 'hosts.desired-objects.capacity-projection',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown): { readonly targetId: string } => {
      const parsed = z.strictObject({ targetId: z.string().min(1) }).safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.capacity-projection',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) => value as NanoHostCapacityProjection,
    handler: (ctx, input: { readonly targetId: string }) => {
      try {
        const slotCount = ctx.ownerTx
          ? readConfiguredSlotCountOnHost(ctx.ownerTx, input.targetId)
          : 1;
        const openSandboxIds = ctx.ownerTx
          ? readOpenSandboxIdsOnHost(ctx.ownerTx, input.targetId)
          : [];
        const reservedSandboxIds = ctx.ownerTx
          ? readReservedSandboxIdsForBudget(ctx.ownerTx, input.targetId)
          : [];
        return computeNanoHostCapacityProjection(ctx.tx, input.targetId, {
          slotCount,
          openSandboxIds,
          reservedSandboxIds,
        });
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.capacity-projection');
      }
    },
  },

  getLastSync: {
    kind: 'read',
    op: 'hosts.desired-objects.last-sync',
    families: ['core'],
    validateInput: (payload: unknown): { readonly targetId: string } => {
      const parsed = z.strictObject({ targetId: z.string().min(1) }).safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.last-sync',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) => value as StoredHostDesiredSyncCoordinates | null,
    handler: (ctx, input: { readonly targetId: string }) => {
      try {
        return readNanoHostLastSync(ctx.tx, input.targetId);
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.last-sync');
      }
    },
  },

  getBlob: {
    kind: 'read',
    op: 'hosts.desired-objects.blob',
    families: ['core'],
    validateInput: (payload: unknown): { readonly digest: string } => {
      const parsed = z.strictObject({ digest: z.string().min(1) }).safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.blob',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) =>
      value as {
        readonly digest: string;
        readonly byteLength: number;
        readonly contentBase64: string;
      } | null,
    handler: (ctx, input: { readonly digest: string }) => {
      try {
        const blob = readNanoHostObjectBlob(ctx.tx, input.digest);
        if (!blob) return null;
        return {
          digest: blob.digest,
          byteLength: blob.byteLength,
          contentBase64: blob.body.toString('base64'),
        };
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.blob');
      }
    },
  },

  mutate: {
    kind: 'write',
    op: 'hosts.desired-objects.mutate',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown) => {
      const parsed = MutateDesiredObjectsPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.mutate',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): ControlNanoHostDesiredObjectsResult =>
      ControlNanoHostDesiredObjectsResultSchema.parse(value),
    answer: {
      requested: (_ctx, input: z.infer<typeof MutateDesiredObjectsPayloadSchema>) =>
        input.mutation.targetId,
      key: (
        _value: ControlNanoHostDesiredObjectsResult,
        input: z.infer<typeof MutateDesiredObjectsPayloadSchema>
      ) => input.mutation.targetId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: z.infer<typeof MutateDesiredObjectsPayloadSchema>
    ): ControlNanoHostDesiredObjectsResult => {
      try {
        const hooks = createOffMainObligationHooks(ctx.readTx, ctx.ownerTx, input.pinnedReady);
        if (input.mutation.kind === 'apply-sync') {
          const { targetId, inventory } = input.mutation;
          const observedAt = input.observedAt ?? ctx.now;
          // CR-PLACE-RELEASE-1222: Derive outbound Host Sandbox instructions strictly from
          // durable Sandbox records before serving the first or any subsequent /objects/exchange.
          // If a cross-DB crash or fault left a closing/lost/stopped Sandbox at want='run',
          // advance it to want='absent' (or Mark-0 forget) atomically here so stale 'run' never leaves Core.
          withdrawClosedSandboxesInCoreTx(
            ctx.tx,
            ctx.readTx,
            ctx.ownerTx,
            hooks,
            targetId,
            observedAt
          );
          const lastSync = readNanoHostLastSync(ctx.readTx, targetId);
          const inventoryDigest = sha256CanonicalJson(inventory);
          if (
            lastSync &&
            lastSync.epoch === inventory.session.physicalEpoch &&
            lastSync.generation === inventory.session.connectionGeneration &&
            lastSync.seq === inventory.seq &&
            lastSync.digest === inventoryDigest
          ) {
            const authoritative = hooks.readAuthoritativeReadyFacts(targetId);
            if (
              !authoritative ||
              !input.pinnedReady ||
              authoritative.targetId !== input.pinnedReady.targetId ||
              authoritative.identityId !== input.pinnedReady.identityId ||
              authoritative.deploymentId !== input.pinnedReady.deploymentId ||
              authoritative.physicalEpoch !== input.pinnedReady.physicalEpoch ||
              authoritative.connectionGeneration !== input.pinnedReady.connectionGeneration ||
              authoritative.receiptStoreId !== input.pinnedReady.receiptStoreId
            ) {
              throw new NanoHostDesiredObjectsRefusal(
                'nanohost_object_sync_rejected',
                'Pinned Ready context does not match the current authoritative Ready session.'
              );
            }
            const currentSet = readNanoHostDesiredSet(ctx.readTx, targetId);
            const activeIds = new Set(currentSet.records.map((record) => record.objectId));
            const pendingRows = ctx.readTx.all<{
              readonly objectId: string;
              readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
              readonly originalKey: string;
              readonly resultDigest: string;
              readonly projectionJson: string;
            }>(
              `SELECT
                 object_id AS objectId,
                 handoff_kind AS handoffKind,
                 original_key AS originalKey,
                 result_digest AS resultDigest,
                 projection_json AS projectionJson
               FROM host_native_handoff_outbox
               WHERE target_id = ? AND state = 'pending'
               ORDER BY created_at ASC, handoff_id ASC`,
              targetId
            );
            const pendingNativeHandoffs = pendingRows.map((row) => {
              let acquisitionDecisionDigest: string | undefined;
              try {
                const proj = JSON.parse(row.projectionJson) as Record<string, unknown>;
                if (
                  typeof proj.acquisitionDecisionDigest === 'string' &&
                  proj.acquisitionDecisionDigest.length > 0
                ) {
                  acquisitionDecisionDigest = proj.acquisitionDecisionDigest;
                }
              } catch {
                // Unreadable projection stays omitted on replay.
              }
              return {
                objectId: row.objectId,
                handoffKind: row.handoffKind,
                originalKey: row.originalKey,
                resultDigest: row.resultDigest,
                ...(acquisitionDecisionDigest ? { acquisitionDecisionDigest } : {}),
              };
            });
            return {
              kind: 'apply-sync',
              revision: currentSet.revision,
              objects: [...currentSet.objects],
              records: [...currentSet.records],
              observedUpdates: [],
              untrackedObjects: inventory.objects.filter((obj) => !activeIds.has(obj.id)),
              lastSync: {
                epoch: lastSync.epoch,
                generation: lastSync.generation,
                seq: lastSync.seq,
                digest: lastSync.digest,
              },
              coreSettledObjectIds: [],
              exactCursorReplay: true,
              pendingNativeHandoffs,
            };
          }
        }
        return applyNanoHostDesiredObjectsMutation(
          ctx.tx,
          ctx.readTx,
          input.mutation,
          hooks,
          input.pinnedReady,
          input.observedAt ?? ctx.now
        );
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.mutate');
      }
    },
  },

  withdrawClosedSandboxes: {
    kind: 'write',
    op: 'hosts.desired-objects.withdraw-closed-sandboxes',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown) => {
      const parsed = WithdrawClosedSandboxesPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.withdraw-closed-sandboxes',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) =>
      value as readonly {
        readonly targetId: string;
        readonly objectId: string;
        readonly revision: number;
      }[],
    answer: {
      requested: (_ctx, input: z.infer<typeof WithdrawClosedSandboxesPayloadSchema>) =>
        input.targetId ?? 'all',
      key: (_value: unknown, input: z.infer<typeof WithdrawClosedSandboxesPayloadSchema>) =>
        input.targetId ?? 'all',
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: z.infer<typeof WithdrawClosedSandboxesPayloadSchema>) => {
      try {
        const hooks = createOffMainObligationHooks(ctx.readTx, ctx.ownerTx, null);
        return withdrawClosedSandboxesInCoreTx(
          ctx.tx,
          ctx.readTx,
          ctx.ownerTx,
          hooks,
          input.targetId,
          input.observedAt ?? ctx.now
        );
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.withdraw-closed-sandboxes');
      }
    },
  },

  reconcileOutbox: {
    kind: 'write',
    op: 'hosts.desired-objects.reconcile-outbox',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown) => {
      const parsed = ReconcileOutboxPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.desired-objects.reconcile-outbox',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'core',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) =>
      value as { readonly revision: number; readonly record: StoredNanoHostDesiredObject } | null,
    answer: {
      requested: (_ctx, input: z.infer<typeof ReconcileOutboxPayloadSchema>) => input.objectId,
      key: (
        value: { readonly revision: number; readonly record: StoredNanoHostDesiredObject } | null,
        input: z.infer<typeof ReconcileOutboxPayloadSchema>
      ) => value?.record.objectId ?? input.objectId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: z.infer<typeof ReconcileOutboxPayloadSchema>) => {
      try {
        const hooks = createOffMainObligationHooks(
          ctx.readTx,
          ctx.ownerTx,
          input.pinnedReady ?? null
        );
        return reconcileNativeHandoffOutboxInTx(
          ctx.tx,
          ctx.readTx,
          {
            targetId: input.targetId,
            objectId: input.objectId,
            handoffKind: input.handoffKind,
          },
          hooks,
          ctx.now
        );
      } catch (error) {
        mapDesiredObjectsRefusal(error, 'hosts.desired-objects.reconcile-outbox');
      }
    },
  },

  getImageSettlement: {
    kind: 'read',
    op: 'hosts.image-settlement.get',
    families: ['nanohost'],
    validateInput: (payload: unknown): { readonly requestId: string } => {
      const parsed = z.strictObject({ requestId: z.string().min(1) }).safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.get',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) =>
      value as (WorkerImageSettlement & { readonly nativeEnvironmentJson: string | null }) | null,
    handler: (ctx, input: { readonly requestId: string }) =>
      readImageSettlementInTx(ctx.tx, input.requestId),
  },

  recordImageSettlement: {
    kind: 'write',
    op: 'hosts.image-settlement.record',
    families: ['nanohost'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const parsed = RecordImageSettlementPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.record',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): WorkerImageSettlement =>
      WorkerImageSettlementSchema.parse(value),
    answer: {
      requested: (_ctx, input: z.infer<typeof RecordImageSettlementPayloadSchema>) =>
        input.settlement.requestId,
      key: (value: WorkerImageSettlement) => value.requestId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: z.infer<typeof RecordImageSettlementPayloadSchema>
    ): WorkerImageSettlement => {
      const { targetId, settlement } = input;
      const existing = readImageSettlementInTx(ctx.readTx, settlement.requestId);
      if (existing) {
        const { nativeEnvironmentJson: _env, ...existingSettlement } = existing;
        if (!isDeepStrictEqual(existingSettlement, settlement)) {
          throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
            owner: 'Hosts',
            check: 'hosts.image-settlement.record.replay',
            stage: 'handler',
          });
        }
        return existingSettlement;
      }
      if (!verifyCommittedCoreImageHandoffInTx(ctx.coreTx, targetId, settlement)) {
        throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.record.core-handoff',
          stage: 'handler',
        });
      }
      ctx.tx.run(
        `INSERT INTO worker_image_settlements (
           request_id, operation, authored_artifact_id, authored_artifact_version,
           authored_content_digest, input_digest, outcome, image_digest,
           failure_code, native_environment_json, created_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        settlement.requestId,
        settlement.operation,
        settlement.authoredArtifactId,
        settlement.authoredArtifactVersion,
        settlement.authoredContentDigest,
        settlement.inputDigest,
        settlement.outcome.kind,
        settlement.outcome.kind === 'success' ? settlement.outcome.imageDigest : null,
        settlement.outcome.kind === 'failure' ? settlement.outcome.failureCode : null,
        input.nativeEnvironmentJson ?? null,
        ctx.now
      );
      return settlement;
    },
  },

  admitImageEnvironment: {
    kind: 'write',
    op: 'hosts.image-settlement.admit-environment',
    families: ['nanohost'],
    validateInput: (payload: unknown) => {
      const parsed = AdmitImageEnvironmentPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.admit-environment',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown): NativeEnvironmentRecord =>
      NativeEnvironmentRecordSchema.parse(value),
    answer: {
      requested: (_ctx, input: z.infer<typeof AdmitImageEnvironmentPayloadSchema>) =>
        input.environment.imageDigest,
      key: (value: NativeEnvironmentRecord) => value.imageDigest,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: z.infer<typeof AdmitImageEnvironmentPayloadSchema>
    ): NativeEnvironmentRecord => {
      const environment = checkedNativeEnvironment(input.environment);
      const bytes = JSON.stringify(environment);
      const { candidate } = input;
      const rows = ctx.readTx.all<{
        readonly schemaVersion: unknown;
        readonly requestId: string;
        readonly nativeEnvironmentJson: string | null;
      }>(
        `SELECT schema_version AS schemaVersion, request_id AS requestId,
                native_environment_json AS nativeEnvironmentJson
         FROM worker_image_settlements
         WHERE authored_artifact_id = ?
           AND authored_artifact_version = ?
           AND authored_content_digest = ?
           AND input_digest = ?
           AND outcome = 'success'
           AND image_digest = ?
         LIMIT 2`,
        candidate.authoredArtifactId,
        candidate.authoredArtifactVersion,
        candidate.authoredContentDigest,
        candidate.inputDigest,
        environment.imageDigest
      );
      if (rows.length !== 1) {
        throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.admit-environment.match',
          stage: 'handler',
        });
      }
      const row = readRetainedV1(rows[0]!, () => rows[0]!);
      if (row.nativeEnvironmentJson !== null) {
        let existingParsed: unknown;
        try {
          existingParsed = JSON.parse(row.nativeEnvironmentJson);
        } catch (error) {
          throw new StorageOperationRefusalError(
            'nanohost_image_settlement_conflict',
            {
              owner: 'Hosts',
              check: 'hosts.image-settlement.admit-environment.existing-json',
              stage: 'handler',
            },
            { cause: error }
          );
        }
        const existing = checkedNativeEnvironment(existingParsed);
        if (!isDeepStrictEqual(existing, environment)) {
          throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
            owner: 'Hosts',
            check: 'hosts.image-settlement.admit-environment.replay',
            stage: 'handler',
          });
        }
        return existing;
      }
      const updated = ctx.tx.run(
        `UPDATE worker_image_settlements
         SET native_environment_json = ?
         WHERE request_id = ? AND native_environment_json IS NULL`,
        bytes,
        row.requestId
      );
      if (updated.changes !== 1) {
        throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.admit-environment.update',
          stage: 'handler',
        });
      }
      const admitted = readAdmittedImageEnvironmentInTx(ctx.readTx, environment.imageDigest);
      if (!admitted || !isDeepStrictEqual(admitted, environment)) {
        throw new StorageOperationRefusalError('nanohost_image_settlement_conflict', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.admit-environment.verify',
          stage: 'handler',
        });
      }
      return admitted;
    },
  },

  readImageEnvironment: {
    kind: 'read',
    op: 'hosts.image-settlement.read-environment',
    families: ['nanohost'],
    validateInput: (payload: unknown) => {
      const parsed = ReadImageEnvironmentPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        throw new StorageOperationRefusalError('invalid_request', {
          owner: 'Hosts',
          check: 'hosts.image-settlement.read-environment',
          stage: 'validate',
        });
      }
      return parsed.data;
    },
    bindSubject: () => 'nanohost',
    authorize: (): StorageAuthorityDecision<StorageCaller> => ({
      allowed: true,
      grant: CORE_CALLER,
    }),
    validateOutput: (value: unknown) => value as ReadWorkerImageEnvironmentResult,
    handler: (
      ctx,
      input: z.infer<typeof ReadImageEnvironmentPayloadSchema>
    ): ReadWorkerImageEnvironmentResult => {
      let digest = input.imageDigest;
      if (!digest) {
        const matches = ctx.tx.all<{ readonly imageDigest: string }>(
          `SELECT DISTINCT image_digest AS imageDigest
           FROM worker_image_settlements
           WHERE input_digest = ? AND outcome = 'success' AND native_environment_json IS NOT NULL
           LIMIT 2`,
          input.inputDigest
        );
        if (matches.length === 1) digest = matches[0]!.imageDigest;
      }
      const defaults = digest ? readAdmittedImageEnvironmentInTx(ctx.tx, digest) : null;
      const rows =
        !defaults || input.mode !== 'audience'
          ? []
          : ctx.tx.all<ResidentImageEnvironmentRow>(
              `SELECT
                 b.schema_version AS schemaVersion,
                 h.schema_version AS harnessSchemaVersion,
                 b.workspace_id AS workspaceId,
                 b.thread_id AS threadId,
                 b.participant_state AS participantState,
                 b.cleanup_state AS cleanupState,
                 h.lifecycle_state AS harnessState,
                 s.lifecycle_state AS sandboxState,
                 s.cleanup_state AS sandboxCleanupState,
                 t.ready AS targetReady,
                 t.physical_epoch AS physicalEpoch,
                 s.origin_physical_epoch AS originEpoch,
                 b.native_environment_json AS environment,
                 b.native_environment_applied AS applied
               FROM harness_residency b
               JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
               LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
               LEFT JOIN nanohost_runtime_targets t ON t.target_id = s.runtime_target_id
               WHERE b.native_environment_json IS NOT NULL`
            );
      return { defaults, rows };
    },
  },
});

/** Sealed operation tokens for Hosts desired objects and prepared-image settlements. */
export const hostsDesiredObjectsStorageOps = hostsDesiredObjectsStorageOperations.ops;

// ---------------------------------------------------------------------------
// Main-thread off-Main async helpers
// ---------------------------------------------------------------------------

/** Reads one durable desired object by exact primary key off-Main. */
export async function readNanoHostDesiredObjectOffMain(
  dataRoot: string,
  targetId: string,
  objectId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<StoredNanoHostDesiredObject | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    hostsDesiredObjectsStorageOps.getDesiredObject,
    { targetId, objectId },
    options
  );
}

export type { NanoHostCapacityProjection };

/** Reads a compact Host slot + desired-object budget projection off-Main. */
export async function readNanoHostCapacityProjectionOffMain(
  dataRoot: string,
  targetId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NanoHostCapacityProjection> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    hostsDesiredObjectsStorageOps.readCapacityProjection,
    { targetId },
    options
  );
}

/** Reads the durable active desired set for one Host target off-Main. */
export async function readNanoHostDesiredSetOffMain(
  dataRoot: string,
  targetId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<{
  readonly revision: number;
  readonly objects: readonly HostDesiredObject[];
  readonly records: readonly StoredNanoHostDesiredObject[];
  readonly lastSync: StoredHostDesiredSyncCoordinates | null;
}> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    hostsDesiredObjectsStorageOps.getDesiredSet,
    { targetId },
    options
  );
}

/** Reads and verifies one durable content-addressed build-input blob off-Main. */
export async function readNanoHostObjectBlobOffMain(
  dataRoot: string,
  digest: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<{ readonly digest: string; readonly byteLength: number; readonly body: Buffer } | null> {
  const stored = await getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    hostsDesiredObjectsStorageOps.getBlob,
    { digest },
    options
  );
  if (!stored) return null;
  return {
    digest: stored.digest,
    byteLength: stored.byteLength,
    body: Buffer.from(stored.contentBase64, 'base64'),
  };
}

/** Executes one atomic desired-object mutation off-Main with read-only NanoHost verification. */
export async function mutateNanoHostDesiredObjectsOffMain(
  dataRoot: string,
  input: {
    readonly mutation: ControlNanoHostDesiredObjectsInput;
    readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
    readonly observedAt?: string | undefined;
  },
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<ControlNanoHostDesiredObjectsResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    hostsDesiredObjectsStorageOps.mutate,
    {
      mutation: input.mutation,
      pinnedReady: input.pinnedReady,
      ...(input.observedAt ? { observedAt: input.observedAt } : {}),
    },
    options
  );
  return value;
}

/** Advances any durable Sandbox desired objects whose NanoHost Sandbox record is closing, lost, or stopped from `run` to `absent` (or Mark-0 `forget`). */
export async function withdrawClosedSandboxDesiredObjectsOffMain(
  dataRoot: string,
  targetId?: string,
  options?: {
    readonly observedAt?: string | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeoutMs?: number | undefined;
  }
): Promise<
  readonly {
    readonly targetId: string;
    readonly objectId: string;
    readonly revision: number;
  }[]
> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    hostsDesiredObjectsStorageOps.withdrawClosedSandboxes,
    {
      ...(targetId ? { targetId } : {}),
      ...(options?.observedAt ? { observedAt: options.observedAt } : {}),
    },
    options
  );
  return value;
}

/** Reconciles one pending Core-to-NanoHost handoff outbox row strictly from durable evidence off-Main. */
export async function reconcileNanoHostHandoffOutboxOffMain(
  dataRoot: string,
  input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly pinnedReady?: DesiredAuthoritativeReadyContext | null | undefined;
  },
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<{ readonly revision: number; readonly record: StoredNanoHostDesiredObject } | null> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    hostsDesiredObjectsStorageOps.reconcileOutbox,
    {
      targetId: input.targetId,
      objectId: input.objectId,
      handoffKind: input.handoffKind,
      ...(input.pinnedReady !== undefined ? { pinnedReady: input.pinnedReady } : {}),
    },
    options
  );
  return value;
}

/** Reads one durable prepared Worker image settlement from `nanohost.sqlite` off-Main. */
export async function readWorkerImageSettlementOffMain(
  dataRoot: string,
  requestId: string,
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<(WorkerImageSettlement & { readonly nativeEnvironmentJson: string | null }) | null> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsDesiredObjectsStorageOps.getImageSettlement,
    { requestId },
    options
  );
}

/** Records one prepared Worker image settlement in `nanohost.sqlite` after verifying Core handoff off-Main. */
export async function recordWorkerImageSettlementOffMain(
  dataRoot: string,
  input: {
    readonly targetId: string;
    readonly settlement: WorkerImageSettlement;
    readonly nativeEnvironmentJson?: string | null | undefined;
  },
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<WorkerImageSettlement> {
  try {
    const { value } = await getCoreStorageClient(dataRoot).write(
      nanohostTarget(dataRoot),
      hostsDesiredObjectsStorageOps.recordImageSettlement,
      {
        targetId: input.targetId,
        settlement: input.settlement,
        ...(input.nativeEnvironmentJson !== undefined
          ? { nativeEnvironmentJson: input.nativeEnvironmentJson }
          : {}),
      },
      options
    );
    return value;
  } catch (error) {
    if (
      (error instanceof OperationError || error instanceof StorageOperationRefusalError) &&
      error.code === 'nanohost_image_settlement_conflict'
    ) {
      throw new WorkerImageSettlementConflict(
        `Prepared image settlement ${input.settlement.requestId} conflicted with stored Core or NanoHost state.`,
        { cause: error }
      );
    }
    throw error;
  }
}

/** Admits human-confirmed non-secret image defaults on `worker_image_settlements` off-Main. */
export async function admitWorkerImageEnvironmentOffMain(
  dataRoot: string,
  input: {
    readonly candidate: WorkerImageSettlementIdentity;
    readonly environment: NativeEnvironmentRecord;
  },
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<NativeEnvironmentRecord> {
  try {
    const { value } = await getCoreStorageClient(dataRoot).write(
      nanohostTarget(dataRoot),
      hostsDesiredObjectsStorageOps.admitImageEnvironment,
      input,
      options
    );
    return value;
  } catch (error) {
    if (
      (error instanceof OperationError || error instanceof StorageOperationRefusalError) &&
      error.code === 'nanohost_image_settlement_conflict'
    ) {
      throw new WorkerImageSettlementConflict(
        `Confirmed image defaults for ${input.environment.imageDigest} conflicted with stored image settlement.`,
        { cause: error }
      );
    }
    throw error;
  }
}

/** Reads admitted image defaults (and optional resident environment rows) off-Main. */
export async function readWorkerImageEnvironmentOffMain(
  dataRoot: string,
  input: {
    readonly imageDigest: string | null;
    readonly inputDigest: string;
    readonly mode: 'defaults' | 'audience';
  },
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined }
): Promise<ReadWorkerImageEnvironmentResult> {
  return getCoreStorageClient(dataRoot).read(
    nanohostTarget(dataRoot),
    hostsDesiredObjectsStorageOps.readImageEnvironment,
    input,
    options
  );
}
