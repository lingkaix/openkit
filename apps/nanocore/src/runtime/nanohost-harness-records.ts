import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  isEntityId,
  readRetainedV1,
  responsibleUserIdForActor,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  canonicalNativeEnvironment,
  HARNESS_DEFAULT_MAX_ACTIVE_TURNS,
  HarnessCommandBodySchemas,
  HarnessQueuedCommandBodySchemas,
  HarnessResultEnvelopeReaderSchema,
  NativeEnvironmentRecordSchema,
  parseHarnessResultBody,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { HarnessLoginReplacement } from '../operation-contract.js';
import { TurnStartValidationError } from '../operation-error.js';
import {
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
} from '../scheduler-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { readProduct } from '../storage/control-store-product-records.js';
import { type CoreDb, readWorkspaceLifecycle, type WorkspaceDb } from '../storage/db.js';
import { readDurableOriginalCommitByKey } from '../storage/lifecycle-commit-p03.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
import type { NanoHostWorkspaceCleanupProof } from '../storage/nanohost-recovery-codecs.js';
import {
  type bindIdleParticipantInTransaction,
  closeSandboxParticipantInTransaction,
  type JoinSandboxParticipantInput,
  withdrawOrContradictP3InspectionInTransaction,
} from '../storage/sandbox-participant-native.js';
import {
  beginSandboxStopInTransaction,
  completeSandboxStopAtomicInTransaction,
} from '../storage/sandbox-stop-atomic.js';
import {
  readIdleParticipantForRun,
  readOriginalSandboxTurnAdmission,
  readSandboxTurnAdmission,
  recordSandboxTurnAdmission,
  recordSandboxTurnSession,
} from '../storage/sandbox-turn-admission.js';
import type { SandboxTurnAdmission } from '../storage/sandbox-turn-admission-codecs.js';

/** Worker-injected SandboxParticipant & P3 slot owner callbacks (keeps P08 native writers Worker-only). */
export interface NanoHostParticipantOwner {
  readonly bindParticipant?: typeof bindIdleParticipantInTransaction;
  readonly joinParticipant: (
    sqlite: Database.Database,
    input: JoinSandboxParticipantInput
  ) => unknown;
  readonly closeParticipant: (
    ...args: Parameters<typeof closeSandboxParticipantInTransaction>
  ) => unknown;
  readonly withdrawP3Inspection: (
    sqlite: Database.Database,
    input: {
      readonly harnessInstanceId: string;
      readonly operationId: string;
      readonly sequence: number;
      readonly firstCarriage: boolean;
      readonly reason: string;
      readonly timestamp: string;
    }
  ) => unknown;
  readonly settleP3Operation: (
    sqlite: Database.Database,
    input: {
      readonly harnessInstanceId: string;
      readonly operationId: string;
      readonly sequence: number;
      readonly resultJson: string;
      readonly resultFingerprint: string;
      readonly timestamp: string;
    }
  ) => 'settled' | 'replayed';
}

import {
  applyNanoHostWorkerSubmission,
  type NanoHostRecoveryLease,
  type readNanoHostCleanupOnly,
} from '../storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import {
  AgentSessionRecordSchema,
  AgentSessionRetainedStorageSchema,
} from '../storage/workspace-file-records.js';
import { findNamedAgentEnvironmentPackageSnapshotAtDataRoot } from './aep-snapshot-ledger.js';
import {
  inspectCoreHarnessConsumption,
  isSandboxReleaseRefusalFenced,
  readCoreHarnessConsumption,
  recordCoreHarnessConsumption,
  sandboxReleaseRefusalExecutionId,
} from './core-journal-records.js';
import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from './execution-attempt-records.js';
import {
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import {
  assertCurrentSchedulerRetirementSelection,
  requireHarnessLoginBinding,
} from './harness-login-authority.js';

export { assertCurrentSchedulerRetirementSelection };

import type { HarnessLoginReplacementRead } from './harness-login-selection.js';
import { bindNanoHostAttemptRouteTokenHashes } from './nanohost-attempt-records.js';
import {
  nanoHostHarnessCompatibilityKey,
  nanoHostSandboxCompatibilityKey,
} from './nanohost-compatibility.js';
import {
  nanoHostBackendSessionId,
  nanoHostIncarnationIdFromBackendSessionId,
  nanoHostSandboxId,
} from './nanohost-effect-identity.js';
import {
  getNanoHostRuntimeTarget,
  type NanoHostRuntimeTargetRecord,
} from './nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  readNanoHostOriginalPlacementForSandbox,
  readNanoHostWorkerLease,
} from './worker-backend-session-records.js';
import { hashWorkerRouteToken } from './worker-control-gateway.js';
import {
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  resolveWorkerStorageWorkSlotRef,
} from './worker-storage-binding-records.js';

type NanoHostHarnessDb = { readonly sqlite: Database.Database };

/**
 * Verifies the original Login departure before successor delivery.
 * After canonical receipt validation, warm continuation requires the exact disposed member on the same writer.
 * A cold continuation still requires a later attachment and original physical absence.
 */
export function requireReleasedLoginPredecessor(
  db: CoreDb,
  replacement: HarnessLoginReplacement,
  prepared: HarnessLoginReplacementRead,
  successor: AgentEnvironmentPackage,
  now: string,
  owner?: NanoHostHarnessDb
): void {
  const refuse: () => never = () => {
    throw new TurnStartValidationError(
      'recovery_required',
      'The previous Login custody is not proved released.',
      409
    );
  };
  const context = replacement.context;
  requireHarnessLoginBinding(db, context, now, owner);
  const native = owner ?? db;
  const source = prepared.session;
  const retained = AgentSessionRetainedStorageSchema.safeParse(source.retainedStorage).data;
  const attached = AgentSessionRetainedStorageSchema.safeParse(
    prepared.successor.retainedStorage
  ).data;
  const predecessor = prepared.predecessor;
  const anchor = getWorkerBackendSession(native, predecessor.attemptId);
  const successorStorage = successor.extensions.openkit as
    | { workerStorage?: { workSlotRef?: string } }
    | undefined;
  if (
    !retained ||
    !attached ||
    !anchor ||
    retained.attachmentGeneration === undefined ||
    attached.attachmentGeneration === undefined ||
    attached.storageRef !== retained.storageRef ||
    attached.workSlotRef !== retained.workSlotRef ||
    successorStorage?.workerStorage?.workSlotRef !== attached.workSlotRef ||
    attached.attachmentGeneration < retained.attachmentGeneration ||
    !['closed', 'failed', 'interrupted'].includes(source.status) ||
    source.id !== predecessor.agentSessionId ||
    source.workspaceId !== context.workspaceId ||
    source.threadId !== context.threadId ||
    source.nativeHandleDigest !== replacement.nativeResume.digest ||
    source.id !== replacement.nativeResume.locator ||
    predecessor.receiptId !== replacement.previousReceiptId ||
    prepared.successor.id !== context.agentSessionId ||
    successor.scope.agentSessionId !== context.agentSessionId ||
    successor.scope.workspaceId !== context.workspaceId ||
    successor.scope.threadId !== context.threadId ||
    successor.scope.turnId !== context.turnId ||
    successor.snapshotId !== context.packageSnapshotId ||
    context.agentSessionId === source.id
  )
    refuse();
  const bindings = z.array(z.object({ bindingId: z.string(), sessionId: z.string() })).parse(
    native.sqlite
      .prepare(
        `SELECT agent_session_runtime_binding_id AS bindingId, agent_session_id AS sessionId
     FROM agent_session_runtime_bindings WHERE workspace_id=? AND thread_id=?`
      )
      .all(context.workspaceId, context.threadId)
  );
  if (
    bindings.length !== 1 ||
    bindings[0]!.bindingId !== context.agentSessionRuntimeBindingId ||
    bindings[0]!.sessionId !== context.agentSessionId ||
    native.sqlite
      .prepare('SELECT 1 FROM agent_session_runtime_bindings WHERE agent_session_id=? LIMIT 1')
      .get(source.id)
  )
    refuse();
  const warm = attached.attachmentGeneration === retained.attachmentGeneration;
  const original = prepared.packages.find(
    (value) => value.snapshotId === predecessor.packageSnapshotId
  );
  if (!original) refuse();
  // The retained snapshot, not its normalized projection, owns physical compatibility.
  const oldKey = nanoHostSandboxCompatibilityKey(original.retainedSnapshot);
  const oldHarnessKey = nanoHostHarnessCompatibilityKey(original.retainedSnapshot);
  const oldIncarnationId = nanoHostIncarnationIdFromBackendSessionId(anchor.backendSessionId);
  const placement = readNanoHostOriginalPlacementForSandbox(native, {
    workspaceId: context.workspaceId,
    runtimeTargetId: anchor.runtimeTargetId,
    originPhysicalEpoch: anchor.originPhysicalEpoch,
    incarnationId: oldIncarnationId,
  });
  const creator = placement && getWorkerBackendSession(native, placement.originalCreatorAttemptId);
  if (
    !placement ||
    !creator ||
    placement.attachment.kind !== 'attached' ||
    placement.attachment.storageRef !== retained.storageRef ||
    placement.attachment.attachmentGeneration !== retained.attachmentGeneration
  )
    refuse();
  if (
    warm &&
    readWorkspaceLifecycle(db.sqlite, context.workspaceId)?.generation !== placement.dbGeneration
  )
    refuse();
  const physical = z
    .object({
      predecessorDisposed: z.union([z.literal(0), z.literal(1)]),
      sandboxBindingRef: z.string(),
      sandboxRuntimeId: z.string(),
      sandboxKey: z.string(),
      harnessKey: z.string(),
      runtimeTargetId: z.string(),
      originPhysicalEpoch: z.string(),
    })
    .parse(
      native.sqlite
        .prepare(
          `SELECT s.sandbox_binding_ref AS sandboxBindingRef, s.sandbox_runtime_id AS sandboxRuntimeId,
      s.sandbox_compatibility_key AS sandboxKey,
      h.harness_compatibility_key AS harnessKey, s.runtime_target_id AS runtimeTargetId,
      s.origin_physical_epoch AS originPhysicalEpoch, EXISTS (
        SELECT 1 FROM sandbox_participants p WHERE p.sandbox_incarnation=s.sandbox_runtime_id
        AND p.db_generation=? AND p.workspace_id=b.workspace_id AND p.thread_id=b.thread_id
        AND p.agent_session_id=? AND p.original_placement_ref=? AND p.storage_ref=?
        AND p.attachment_generation=? AND p.work_slot_ref=? AND p.state='disposed'
        AND p.schema_version=1
      ) AS predecessorDisposed FROM agent_session_runtime_bindings b
      JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
      WHERE b.agent_session_runtime_binding_id=?`
        )
        .get(
          placement.dbGeneration,
          source.id,
          placement.originalPlacementRef,
          retained.storageRef,
          retained.attachmentGeneration,
          retained.workSlotRef,
          context.agentSessionRuntimeBindingId
        )
    );
  if (
    physical.sandboxKey !== nanoHostSandboxCompatibilityKey(successor) ||
    physical.harnessKey !== nanoHostHarnessCompatibilityKey(successor) ||
    physical.runtimeTargetId !== context.runtimeTargetId ||
    physical.originPhysicalEpoch !== context.physicalEpoch ||
    (warm
      ? physical.sandboxRuntimeId !== oldIncarnationId ||
        physical.sandboxBindingRef !== creator.sandboxBindingRef ||
        physical.originPhysicalEpoch !== placement.originalEpoch ||
        physical.predecessorDisposed !== 1
      : physical.sandboxRuntimeId === oldIncarnationId ||
        physical.sandboxBindingRef === creator.sandboxBindingRef)
  )
    refuse();
  const storage = getWorkerStorageBinding(native, { storageRef: retained.storageRef });
  const resident = getWorkerStorageBindingForSandbox(native, {
    sandboxBindingRef: physical.sandboxBindingRef,
  });
  const target = getNanoHostRuntimeTarget(native, physical.runtimeTargetId);
  if (
    !storage ||
    !isDeepStrictEqual(storage, resident) ||
    !target ||
    storage.state !== 'attached' ||
    storage.workspaceId !== context.workspaceId ||
    storage.currentSandboxBindingRef !== physical.sandboxBindingRef ||
    storage.runtimeTargetId !== physical.runtimeTargetId ||
    storage.deploymentId !== target.deploymentId ||
    storage.attachmentGeneration !== attached.attachmentGeneration ||
    storage.targets.filter((value) => value.active).length === 0 ||
    storage.targets.some(
      (value) =>
        value.active &&
        (!value.initialized ||
          !storage.layout.targets.some((entry) => entry.target === value.target))
    ) ||
    storage.layout.targets.some(
      (value) =>
        !storage.targets.some(
          (entry) => entry.active && entry.initialized && entry.target === value.target
        )
    ) ||
    !storage.contributors.some(
      (value) =>
        value.workspaceId === context.workspaceId &&
        value.threadId === context.threadId &&
        value.workSlotRef === retained.workSlotRef &&
        value.attachmentGeneration === retained.attachmentGeneration
    ) ||
    !storage.contributors.some(
      (value) =>
        value.workspaceId === context.workspaceId &&
        value.threadId === context.threadId &&
        value.workSlotRef === attached.workSlotRef &&
        value.attachmentGeneration === attached.attachmentGeneration
    )
  )
    refuse();
  const attempts = z
    .array(z.object({ attemptId: z.string() }))
    .parse(
      db.sqlite
        .prepare(
          'SELECT attempt_id AS attemptId FROM scheduler_execution_attempts WHERE agent_session_id=? ORDER BY attempt_id'
        )
        .all(source.id)
    );
  const domains: NonNullable<ReturnType<typeof getWorkerBackendSession>>[] = [];
  for (const { attemptId } of attempts) {
    const attempt = requireSchedulerExecutionAttempt(db, attemptId);
    if (
      attempt.phase !== 'closed' ||
      attempt.workspaceId !== context.workspaceId ||
      attempt.threadId !== context.threadId ||
      attempt.agentSessionId !== source.id
    )
      refuse();
    const domain = getWorkerBackendSession(native, attemptId);
    if (!domain) {
      if (attempt.disposition !== 'not_accepted') refuse();
      continue;
    }
    const record = prepared.packages.find((value) => value.snapshotId === domain.packageSnapshotId);
    const pkg = record?.retainedSnapshot;
    const admission = requireSchedulerExecutionAttemptAdmissionContext(db, attemptId);
    const openkit = pkg?.extensions.openkit as
      | { workerStorage?: { workSlotRef?: string } }
      | undefined;
    if (
      !pkg ||
      nanoHostSandboxCompatibilityKey(pkg) !== oldKey ||
      nanoHostHarnessCompatibilityKey(pkg) !== oldHarnessKey ||
      openkit?.workerStorage?.workSlotRef !== retained.workSlotRef ||
      domain.backendKind !== 'openshell' ||
      domain.transientProviderInstanceId !== null ||
      domain.workspaceId !== context.workspaceId ||
      domain.threadId !== context.threadId ||
      domain.agentSessionId !== source.id ||
      domain.turnId !== attempt.turnId ||
      domain.packageSnapshotId !== attempt.inputRef ||
      domain.sandboxBindingRef !== attempt.bindingRef ||
      pkg.scope.workspaceId !== domain.workspaceId ||
      pkg.scope.threadId !== domain.threadId ||
      pkg.scope.agentSessionId !== domain.agentSessionId ||
      pkg.scope.turnId !== domain.turnId ||
      pkg.scope.requestId !== admission.requestId ||
      !isDeepStrictEqual(pkg.scope.triggerActor, admission.triggerActor) ||
      domain.stagingDirectoryRef !== `server/runtime/worker-backend-sessions/${pkg.snapshotId}` ||
      domain.backendSessionId !== nanoHostBackendSessionId(oldIncarnationId, pkg.snapshotId)
    )
      refuse();
    const image = pkg.runtime.image;
    if (
      image.kind === 'reference'
        ? !('imageRef' in domain.backendLineage) || domain.backendLineage.imageRef !== image.ref
        : !('buildArgumentsDigest' in domain.backendLineage) ||
          domain.backendLineage.buildArgumentsDigest !== image.argumentsDigest ||
          domain.backendLineage.buildContextDigest !== image.contextDigest ||
          domain.backendLineage.buildInputDigest !== image.input.digest
    )
      refuse();
    const oldTarget = getNanoHostRuntimeTarget(native, domain.runtimeTargetId);
    if (
      !oldTarget ||
      oldTarget.deploymentId !== domain.deploymentId ||
      domain.deploymentId !== storage.deploymentId ||
      domain.runtimeTargetId !== storage.runtimeTargetId ||
      !oldTarget.ready ||
      (!warm && (!oldTarget.predecessorFenced || !oldTarget.freshEmpty)) ||
      !oldTarget.physicalEpoch ||
      !isEntityId('hepoch', oldTarget.physicalEpoch) ||
      !isEntityId('hepoch', domain.originPhysicalEpoch)
    )
      refuse();
    if (
      !warm &&
      native.sqlite
        .prepare(`SELECT 1 FROM sandbox_runtime_records WHERE runtime_target_id=?
      AND origin_physical_epoch=? AND lifecycle_state <> 'stopped'
      AND (sandbox_binding_ref=? OR sandbox_runtime_id=?) LIMIT 1`)
        .get(
          domain.runtimeTargetId,
          domain.originPhysicalEpoch,
          creator.sandboxBindingRef,
          oldIncarnationId
        )
    )
      refuse();
    if (!warm && oldTarget.physicalEpoch === domain.originPhysicalEpoch) {
      // Include other residents' materialized attempts in this SAME physical domain. Never
      // equate an attempt bindingRef with the resident's physical Sandbox bindingRef.
      const neighbours = z
        .array(z.object({ attemptId: z.string(), backendSessionId: z.string() }))
        .parse(
          native.sqlite
            .prepare(
              `SELECT attempt_id AS attemptId, backend_session_id AS backendSessionId FROM worker_backend_sessions
         WHERE runtime_target_id=? AND origin_physical_epoch=?`
            )
            .all(domain.runtimeTargetId, domain.originPhysicalEpoch)
        );
      if (
        neighbours.some(
          (value) =>
            nanoHostIncarnationIdFromBackendSessionId(value.backendSessionId) ===
              oldIncarnationId &&
            requireSchedulerExecutionAttempt(db, value.attemptId).phase !== 'closed'
        )
      )
        refuse();
    }
    domains.push(domain);
  }
  const anchored = z
    .array(z.object({ attemptId: z.string() }))
    .parse(
      native.sqlite
        .prepare(
          'SELECT attempt_id AS attemptId FROM worker_backend_sessions WHERE agent_session_id=? ORDER BY attempt_id'
        )
        .all(source.id)
    );
  if (
    domains.length === 0 ||
    !domains.some((value) => value.attemptId === predecessor.attemptId) ||
    anchored.length !== domains.length ||
    anchored.some((value) => !domains.some((domain) => domain.attemptId === value.attemptId))
  )
    refuse();
}

/** Exact enqueue-to-result outage budget for one private Harness operation. */
export const NANO_HOST_HARNESS_RESULT_BUDGET_MS = 300_000;

/** Exact private Harness operation vocabulary. */
export const NANO_HOST_HARNESS_OPERATIONS = [
  'session.open',
  'session.inspect',
  'turn.start',
  'turn.steer',
  'turn.interrupt',
  'session.close',
  'harness.drain',
] as const;

/** One exact private Harness operation. */
export type NanoHostHarnessOperation = (typeof NANO_HOST_HARNESS_OPERATIONS)[number];

/** One private Harness command returned only on the exact pull route. */
export interface NanoHostHarnessCommand {
  readonly harnessInstanceId: string;
  readonly schemaVersion: 2;
  readonly operationId: string;
  readonly sequence: number;
  readonly operation: NanoHostHarnessOperation;
  readonly body: Readonly<Record<string, unknown>>;
}

/** One exact private Harness operation result. */
export interface NanoHostHarnessResult {
  readonly harnessInstanceId: string;
  readonly schemaVersion: 2;
  readonly operationId: string;
  readonly sequence: number;
  readonly disposition: 'succeeded' | 'refused' | 'unknown';
  readonly body: Readonly<Record<string, unknown>>;
}

/** First Core settlement acknowledgement, or replay without a replacement completion clock. */
export type NanoHostHarnessResultSettlement =
  | { readonly disposition: 'settled'; readonly completedAt: string }
  | { readonly disposition: 'replayed' };

/** Input for adding one Harness Instance to a Sandbox runtime projection. */
export interface CreateNanoHostHarnessRuntimeInput {
  /** Authored operating bound for new Sandbox/Harness declarations; defaults to 20. */
  readonly maxActiveTurns?: number;
  /** Opaque adapter identity; the Harness's static registry decides whether it is supported. */
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly harnessBindingRef: string;
  readonly harnessCompatibilityKey: string;
  readonly harnessInstanceId: string;
  readonly imageDigest: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxRuntimeId: string;
  readonly runtimeTargetId: string;
  readonly timestamp: string;
}

/** Input for opening one Core AgentSession binding on the current Harness. */
export interface OpenNanoHostAgentSessionBindingInput {
  /** Existing binding's admitted package projection; application is acknowledged separately. */
  readonly nativeEnvironment?:
    | {
        readonly agentId: string;
        readonly imageDigest: string;
        readonly defaultsDigest: string;
        readonly values: Record<string, string>;
      }
    | undefined;
  readonly agentSessionCompatibilityKey: string;
  readonly agentSessionId: string;
  readonly agentSessionRuntimeBindingId: string;
  readonly effectiveSetupGeneration: number;
  readonly harnessInstanceId: string;
  readonly threadId: string;
  readonly timestamp: string;
  readonly workspaceId: string;
}

/** Exact durable command identity and its separately retained transient wire body. */
export interface PreparedNanoHostHarnessOperation {
  readonly command: NanoHostHarnessCommand;
  readonly wireBody: Readonly<Record<string, unknown>>;
}

/** Read-only preparation after the existing Harness slot wait, before native child admission. */
export interface PrepareNanoHostHarnessOperationInput {
  readonly body: Readonly<Record<string, unknown>>;
  readonly harnessInstanceId: string;
  readonly operation: NanoHostHarnessOperation;
  readonly timestamp: string;
  /** Test seam for the three turn.start route tokens. */
  readonly routeToken?: () => string;
  /** Test seam for the two session.open loopback credentials. */
  readonly loopbackCredential?: () => string;
}

/** Input for queueing one fixed Harness operation. */
export interface QueueNanoHostHarnessOperationInput {
  readonly runAdmission?:
    | {
        readonly phase: 'reserve' | 'publish';
        readonly original: SandboxTurnAdmission;
      }
    | undefined;
  readonly participantClaim?:
    | {
        readonly attemptId: string;
        readonly agentId: string;
        readonly packageSnapshotId: string;
        readonly exposureDigest: string;
        readonly task?:
          | {
              readonly taskId: string;
              readonly dbGeneration: number;
              readonly goalId: string | null;
            }
          | undefined;
      }
    | undefined;
  readonly prepared: PreparedNanoHostHarnessOperation;
  readonly body: Readonly<Record<string, unknown>>;
  readonly harnessInstanceId: string;
  readonly operation: NanoHostHarnessOperation;
  readonly timestamp: string;
}

/** Input for dispatching the next exact Harness operation. */
export interface DispatchNanoHostHarnessOperationInput {
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxBindingRef?: string;
  readonly now?: () => string;
}

/** Input for settling one exact Harness result. */
export interface SettleNanoHostHarnessOperationInput {
  readonly sandboxIntegrationBindingRef: string;
  readonly result: NanoHostHarnessResult;
  readonly timestamp: string;
}

/** Input for widening one dispatched operation to unknown cleanup. */
export interface MarkNanoHostHarnessOperationUnknownInput {
  readonly harnessBindingRef: string;
  readonly operationId: string;
  readonly timestamp: string;
}

/** Input for expiring one command that was never delivered. */
export interface ExpireNanoHostHarnessQueuedOperationInput {
  readonly harnessBindingRef: string;
  readonly timestamp: string;
  readonly expectedInspection?:
    | { readonly operationId: string; readonly sequence: number }
    | undefined;
}

/** Input for fencing one Sandbox after destructive cleanup becomes uncertain. */
export interface FenceNanoHostSandboxRuntimeInput {
  readonly harnessBindingRef?: string;
  readonly sandboxBindingRef?: string;
  readonly timestamp: string;
}

/** Exact current-owner inputs for one read-only AgentSession continuity inspection. */
export interface InspectNanoHostAgentSessionContinuityInput {
  readonly admissionAgentSessionId?: string;
  readonly admissionAttemptId?: string;
  /** No desired key means proof-only inspection cannot establish reuse. */
  readonly agentSessionCompatibilityKey?: string;
  readonly agentSessionId: string;
  readonly threadId: string;
  readonly workspaceId: string;
}

/** Durable private binding selected for reuse or exact local close. */
export interface NanoHostAgentSessionContinuityInspection {
  readonly agentSessionId: string;
  readonly agentSessionRuntimeBindingId: string;
  readonly harnessBindingRef: string;
  readonly harnessCompatibilityKey: string;
  readonly harnessInstanceId: string;
  /** Accepted ready proof is independent of current compatibility and reusability. */
  readonly nativeHandleDigest: string | null;
  readonly reusable: boolean;
}

/** Derives the private native-continuity key from the owning SessionCompatibilityKey. */
export function deriveNanoHostAgentSessionCompatibilityKey(input: {
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly harnessCompatibilityKey: string;
  readonly sessionCompatibilityKey: string;
  readonly threadId: string;
}): string {
  requireIdentity(input.adapterId, 'Adapter');
  requireIdentity(input.adapterVersion, 'Adapter version');
  requireSha256(input.harnessCompatibilityKey, 'Harness compatibility key');
  if (!/^sha256:[0-9a-f]{64}$/.test(input.sessionCompatibilityKey)) {
    throw new Error('NanoHost SessionCompatibilityKey is invalid.');
  }
  requireIdentity(input.threadId, 'Thread');
  return sha256CanonicalJson({
    nativeConversation: {
      adapterId: input.adapterId,
      adapterVersion: input.adapterVersion,
      harnessCompatibilityKey: input.harnessCompatibilityKey,
    },
    sessionCompatibilityKey: input.sessionCompatibilityKey,
    threadId: input.threadId,
  });
}

/** Raw durable Harness row used by checked transitions. */
interface HarnessRow {
  readonly schemaVersion: unknown;
  readonly sandbox_runtime_id: string;
  readonly adapter_id: string;
  readonly adapter_version: string;
  readonly harness_instance_id: string;
  readonly harness_binding_ref: string;
  readonly max_open_sessions: number;
  readonly max_active_turns: number;
  readonly open_session_count: number;
  readonly active_turn_count: number;
  readonly lifecycle_state: string;
  readonly drain_state: string;
  readonly next_sequence: number;
  readonly operation_state: string;
  readonly operation_id: string | null;
  readonly operation_sequence: number | null;
  readonly operation: NanoHostHarnessOperation | null;
  readonly command_body_json: string | null;
  readonly command_fingerprint: string | null;
  readonly result_json: string | null;
  readonly result_fingerprint: string | null;
  readonly updated_at: string;
}

/**
 * Creates the private Sandbox projection and resident Harness in the caller's owner transaction.
 */
export function createNanoHostHarnessRuntime(
  owner: NanoHostHarnessDb,
  input: CreateNanoHostHarnessRuntimeInput
): void {
  const capacity = input.maxActiveTurns ?? HARNESS_DEFAULT_MAX_ACTIVE_TURNS;
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    throw new Error('NanoHost active-Turn capacity is invalid.');
  requireIdentity(input.runtimeTargetId, 'RuntimeTarget');
  requireIdentity(input.sandboxRuntimeId, 'Sandbox runtime');
  requireIdentity(input.sandboxBindingRef, 'Sandbox binding');
  requireIdentity(input.harnessInstanceId, 'Harness');
  requireIdentity(input.harnessBindingRef, 'Harness binding');
  requireSha256(input.harnessCompatibilityKey, 'Harness compatibility key');
  requireIdentity(input.sandboxIntegrationBindingRef, 'Sandbox Integration binding');
  requireIdentity(input.adapterVersion, 'Adapter version');
  requireSha256(input.sandboxCompatibilityKey, 'Sandbox compatibility key');
  if (!/^sha256:[0-9a-f]{64}$/.test(input.imageDigest)) {
    throw new Error('NanoHost image digest is invalid.');
  }
  if (!isEntityId('hepoch', input.originPhysicalEpoch)) {
    throw new Error('NanoHost Sandbox physical Epoch origin is invalid.');
  }
  if (
    new Set([input.sandboxBindingRef, input.sandboxIntegrationBindingRef, input.harnessBindingRef])
      .size !== 3
  ) {
    throw new Error('Sandbox, Integration, and Harness bindings must be distinct.');
  }

  try {
    const sandbox = owner.sqlite
      .prepare('SELECT * FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?')
      .get(input.sandboxRuntimeId) as
      | {
          readonly image_digest: string;
          readonly max_harnesses: number;
          readonly origin_physical_epoch: string;
          readonly runtime_target_id: string;
          readonly sandbox_binding_ref: string;
          readonly sandbox_compatibility_key: string;
          readonly sandbox_integration_binding_ref: string;
          readonly lifecycle_state: string;
          readonly health_state: string;
          readonly drain_state: string;
          readonly cleanup_state: string;
        }
      | undefined;
    const target = owner.sqlite
      .prepare(
        `SELECT physical_epoch AS physicalEpoch, predecessor_fenced AS predecessorFenced,
                ready
         FROM nanohost_runtime_targets WHERE target_id = ?`
      )
      .get(input.runtimeTargetId) as
      | {
          readonly physicalEpoch: string | null;
          readonly predecessorFenced: 0 | 1;
          readonly ready: 0 | 1;
        }
      | undefined;
    if (
      !target ||
      target.predecessorFenced !== 1 ||
      target.ready !== 1 ||
      target.physicalEpoch !== input.originPhysicalEpoch
    ) {
      throw new Error('NanoHost Sandbox publication physical Epoch is not current.');
    }
    if (!sandbox) {
      throw new Error('NanoHost Harness creation requires an admitted Ready Sandbox record.');
    } else if (
      sandbox.runtime_target_id !== input.runtimeTargetId ||
      sandbox.origin_physical_epoch !== input.originPhysicalEpoch ||
      sandbox.sandbox_binding_ref !== input.sandboxBindingRef ||
      sandbox.sandbox_integration_binding_ref !== input.sandboxIntegrationBindingRef ||
      sandbox.sandbox_compatibility_key !== input.sandboxCompatibilityKey ||
      sandbox.image_digest !== input.imageDigest
    ) {
      throw new Error('NanoHost retained Sandbox is incompatible with the requested Harness.');
    } else {
      // A producer admitted before cleanup began must not create a fresh accepting Harness.
      if (
        sandbox.lifecycle_state !== 'open' ||
        sandbox.health_state !== 'ready' ||
        sandbox.drain_state !== 'accepting' ||
        sandbox.cleanup_state !== 'clean'
      )
        throw new Error('NanoHost retained Sandbox is not admitting a new Harness.');
      const count = owner.sqlite
        .prepare(
          'SELECT COUNT(*) AS count FROM harness_instance_records WHERE sandbox_runtime_id = ?'
        )
        .get(input.sandboxRuntimeId) as { readonly count: number };
      if (count.count >= sandbox.max_harnesses) {
        throw new Error('NanoHost retained Sandbox has no Harness capacity.');
      }
    }
    owner.sqlite
      .prepare(
        `INSERT INTO harness_instance_records (
           harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
           runtime_family, adapter_id, adapter_version, protocol_version,
           capabilities_json, max_open_sessions, max_active_turns,
           open_session_count, active_turn_count, lifecycle_state, drain_state,
           next_sequence, operation_state, created_at, updated_at, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, '[]', ?, ?, 0, 0, 'open', 'accepting', 0, 'idle', ?, ?, ?)`
      )
      .run(
        input.harnessInstanceId,
        input.sandboxRuntimeId,
        input.harnessBindingRef,
        input.harnessCompatibilityKey,
        input.adapterId,
        input.adapterId,
        input.adapterVersion,
        Math.max(8, capacity),
        capacity,
        input.timestamp,
        input.timestamp,
        writeRetainedV1({}).schemaVersion
      );
  } catch (error) {
    throw error;
  }
}

/** Host delete receipt and Workspace cleanup receipt already held by the caller. */
export interface NanoHostHeldSandboxRelease {
  readonly hostDeleteReceipt: {
    readonly requestId: string;
    readonly state: 'deleted';
    readonly proofKind: 'exact' | 'epoch-fenced';
    readonly incarnationId: string;
    readonly sandboxId: string;
    readonly originPhysicalEpoch: string;
    readonly observingPhysicalEpoch: string;
    readonly writerObservation?:
      | {
          readonly state: 'detached';
          readonly storageRef: string;
          readonly scopeDigest: string;
          readonly attachmentGeneration: number;
        }
      | undefined;
  };
  readonly workspaceCleanupReceipts: readonly {
    readonly attemptId: string;
    readonly receipt: NanoHostWorkspaceCleanupProof;
  }[];
  readonly storageInspectionRequestId?: string | undefined;
  readonly qualifiedFenceRef?: string | undefined;
}

type HeldReleaseReadback = (
  sandboxBindingRef: string,
  proof: NanoHostHeldSandboxRelease
) => false | { readonly storageOutcome?: 'available' | 'lost' | 'inspect_unreadable' };

/** Releases one original slot only after the worker reads both deciding journals. */
function releaseHeldSandbox(
  sqlite: Database.Database,
  row: { readonly sandboxRuntimeId?: string; readonly sandboxBindingRef: string },
  proof: NanoHostHeldSandboxRelease | undefined,
  readBack: HeldReleaseReadback | undefined
): 'released' | 'incomplete' {
  const host = proof?.hostDeleteReceipt;
  if (
    !proof ||
    !host ||
    !readBack ||
    host.state !== 'deleted' ||
    !isEntityId('sbxi', host.incarnationId) ||
    (row.sandboxRuntimeId !== undefined && host.incarnationId !== row.sandboxRuntimeId) ||
    host.sandboxId !== nanoHostSandboxId(host.incarnationId) ||
    !isEntityId('hepoch', host.originPhysicalEpoch) ||
    !isEntityId('hepoch', host.observingPhysicalEpoch) ||
    (host.proofKind === 'exact' && host.originPhysicalEpoch !== host.observingPhysicalEpoch)
  )
    return 'incomplete';
  const verified = readBack(row.sandboxBindingRef, proof);
  if (!verified) return 'incomplete';
  const binding = getWorkerStorageBindingForSandbox({ sqlite }, row);
  const outcome = verified.storageOutcome;
  if (
    binding &&
    (!outcome ||
      (host.writerObservation &&
        (host.writerObservation.storageRef !== binding.storageRef ||
          host.writerObservation.scopeDigest !== binding.scopeDigest ||
          host.writerObservation.attachmentGeneration !== binding.attachmentGeneration)))
  )
    return 'incomplete';
  const { requestId, ...stop } = host;
  try {
    completeSandboxStopAtomicInTransaction(sqlite, {
      sandboxBindingRef: row.sandboxBindingRef,
      ...(row.sandboxRuntimeId ? { sandboxRuntimeId: row.sandboxRuntimeId } : {}),
      originPhysicalEpoch: host.originPhysicalEpoch,
      workspaceCleanupReadbackVerified: true,
      proofKind: host.proofKind === 'exact' ? 'stopped_ack' : 'host_fence_or_watermark',
      ...(host.proofKind === 'exact'
        ? {
            stopRequestId: requestId,
            receiptDigest: commandInputHash(stop),
            workspaceStopJournalVerified: true,
          }
        : {}),
      ...(binding && outcome
        ? {
            storageSettlement: {
              storageRef: binding.storageRef,
              expectedRevision: binding.revision,
              attachmentGeneration: binding.attachmentGeneration,
              outcome,
              ...(outcome === 'available'
                ? {
                    initializedTargets: binding.targets
                      .filter(({ active }) => active)
                      .map((target) => ({ ...target, initialized: true })),
                  }
                : {}),
            },
          }
        : {}),
      heldIncarnationId: host.incarnationId,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'Sandbox release evidence is incomplete.' ||
        error.message === 'Stop completion conflicts with the original Stop.' ||
        error.message === 'Stop completion conflicts with the retained Host receipt.')
    )
      return 'incomplete';
    throw error;
  }
  return 'released';
}

/** Removes one fully deleted physical Sandbox projection and its cascading private bindings. */
export function removeNanoHostSandboxRuntimeForHarness(
  owner: NanoHostHarnessDb,
  harnessInstanceId: string,
  proof?: NanoHostHeldSandboxRelease,
  readBack?: HeldReleaseReadback,
  sandboxBindingRef?: string
): 'released' | 'incomplete' {
  requireIdentity(harnessInstanceId, 'Harness');
  if (!proof || !readBack || !sandboxBindingRef) return 'incomplete';
  const row = owner.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion, sandbox_runtime_id AS sandboxRuntimeId FROM harness_instance_records WHERE harness_instance_id = ?'
    )
    .get(harnessInstanceId) as
    | { readonly schemaVersion: unknown; readonly sandboxRuntimeId: string }
    | undefined;
  if (!row) return 'incomplete';
  readRetainedV1(row, () => row);
  return releaseHeldSandbox(
    owner.sqlite,
    { sandboxRuntimeId: row.sandboxRuntimeId, sandboxBindingRef },
    proof,
    readBack
  );
}

/** Retires one definitely deleted Sandbox projection into terminal Stopped (S12/S13), retaining its row. */
export function removeNanoHostSandboxRuntimeByBinding(
  owner: NanoHostHarnessDb,
  sandboxBindingRef: string,
  proof?: NanoHostHeldSandboxRelease,
  readBack?: HeldReleaseReadback
): 'released' | 'incomplete' {
  requireIdentity(sandboxBindingRef, 'Sandbox binding');
  return releaseHeldSandbox(owner.sqlite, { sandboxBindingRef }, proof, readBack);
}

/**
 * Stops Harness admission after `cleanup_required` without marking Sandbox cleanup unknown and
 * without releasing occupancy. Idempotent when the Harness is already failed and draining.
 * A crash after this commit and before the first wider effect is dispatched cannot be told from
 * a crash after that effect was sent, so a later process must not invent a fresh delete.
 *
 * @param owner Admitted NanoHost handle that owns the Harness row.
 * @param input Harness binding and the settlement timestamp.
 */
export function drainNanoHostHarnessAdmission(
  owner: NanoHostHarnessDb,
  input: { readonly harnessBindingRef: string; readonly timestamp: string }
): void {
  requireIdentity(input.harnessBindingRef, 'Harness binding');

  try {
    drainNanoHostHarnessAdmissionInTransaction(owner, input);
  } catch (error) {
    throw error;
  }
}

/** Applies one admission fence inside the caller's write transaction. */
function drainNanoHostHarnessAdmissionInTransaction(
  owner: NanoHostHarnessDb,
  input: { readonly harnessBindingRef: string; readonly timestamp: string }
): void {
  const harness = requireHarnessByBinding(owner, input.harnessBindingRef);
  if (harness.lifecycle_state === 'failed' && harness.drain_state === 'draining') {
    return;
  }
  const update = owner.sqlite
    .prepare(
      `UPDATE harness_instance_records
       SET lifecycle_state = 'failed', drain_state = 'draining', updated_at = ?
       WHERE harness_instance_id = ? AND lifecycle_state = ? AND drain_state = ?`
    )
    .run(
      input.timestamp,
      harness.harness_instance_id,
      harness.lifecycle_state,
      harness.drain_state
    );
  if (update.changes !== 1) {
    throw new Error('NanoHost Harness admission fence changed concurrently.');
  }
}

/** Reads only an open resident left unbound by a completed member retirement. */
export function readUnboundNanoHostRetiredResident(
  owner: NanoHostHarnessDb,
  sandboxBindingRef: string,
  workspaceId: string
): { readonly originPhysicalEpoch: string } | undefined {
  return owner.sqlite
    .prepare(`SELECT s.origin_physical_epoch AS originPhysicalEpoch FROM sandbox_runtime_records s
      WHERE s.sandbox_binding_ref=? AND s.lifecycle_state='open' AND s.drain_state='accepting'
      AND EXISTS (SELECT 1 FROM sandbox_participants p WHERE p.sandbox_incarnation=s.sandbox_runtime_id
        AND p.workspace_id=? AND p.state='disposed')
      AND NOT EXISTS (SELECT 1 FROM sandbox_participants p WHERE p.sandbox_incarnation=s.sandbox_runtime_id
        AND p.state IN ('claimed', 'closing'))
      AND NOT EXISTS (SELECT 1 FROM harness_instance_records h WHERE h.sandbox_runtime_id=s.sandbox_runtime_id
        AND (h.active_turn_count<>0 OR h.open_session_count<>0 OR EXISTS (
          SELECT 1 FROM agent_session_runtime_bindings b WHERE b.harness_instance_id=h.harness_instance_id)))`)
    .get(sandboxBindingRef, workspaceId) as { readonly originPhysicalEpoch: string } | undefined;
}

/**
 * Drains the exact resident and all its Harnesses without claiming unknown cleanup or changing occupancy.
 *
 * @param owner Existing runtime record owner.
 * @param input Exact original physical Sandbox and Epoch.
 */
export function drainNanoHostSandboxAdmission(
  owner: NanoHostHarnessDb,
  input: {
    readonly sandboxBindingRef: string;
    readonly originPhysicalEpoch: string;
    readonly retiredWorkspaceId?: string | undefined;
  }
): void {
  owner.sqlite
    .transaction(() => {
      if (
        input.retiredWorkspaceId &&
        readUnboundNanoHostRetiredResident(owner, input.sandboxBindingRef, input.retiredWorkspaceId)
          ?.originPhysicalEpoch !== input.originPhysicalEpoch
      )
        return;
      owner.sqlite
        .prepare(`UPDATE sandbox_runtime_records SET drain_state = 'draining'
      WHERE sandbox_binding_ref = ? AND origin_physical_epoch = ?`)
        .run(input.sandboxBindingRef, input.originPhysicalEpoch);
      owner.sqlite
        .prepare(`UPDATE harness_instance_records SET lifecycle_state = 'failed', drain_state = 'draining'
      WHERE sandbox_runtime_id IN (SELECT sandbox_runtime_id FROM sandbox_runtime_records
        WHERE sandbox_binding_ref = ? AND origin_physical_epoch = ?)`)
        .run(input.sandboxBindingRef, input.originPhysicalEpoch);
    })
    .immediate();
}

/** Fences one uncertain Sandbox and drains its Harness without changing scheduler capacity. */
export function fenceNanoHostSandboxRuntime(
  owner: NanoHostHarnessDb,
  input: FenceNanoHostSandboxRuntimeInput
): void {
  if ((input.harnessBindingRef ? 1 : 0) + (input.sandboxBindingRef ? 1 : 0) !== 1) {
    throw new Error('NanoHost Sandbox fence requires exactly one binding reference.');
  }
  if (input.harnessBindingRef) {
    requireIdentity(input.harnessBindingRef, 'Harness binding');
  }
  if (input.sandboxBindingRef) {
    requireIdentity(input.sandboxBindingRef, 'Sandbox binding');
  }

  try {
    fenceNanoHostSandboxRuntimeInTransaction(owner, input);
  } catch (error) {
    throw error;
  }
}

/**
 * Reads one exact durable AgentSession binding and proves whether it is reusable before a lease.
 *
 * A null result proves that neither a binding nor a conflicting live lease exists for the
 * AgentSession. Post-dispatch inspection may ignore only the exact newly acquired admission lease.
 */
export function inspectNanoHostAgentSessionContinuity(
  coreDb: CoreDb,
  input: InspectNanoHostAgentSessionContinuityInput,
  owner?: NanoHostHarnessDb
): NanoHostAgentSessionContinuityInspection | null {
  requireIdentity(input.agentSessionId, 'AgentSession');
  requireIdentity(input.threadId, 'Thread');
  requireIdentity(input.workspaceId, 'Workspace');
  const hasAdmissionLease = input.admissionAttemptId !== undefined;
  if (hasAdmissionLease !== (input.admissionAgentSessionId !== undefined)) {
    throw new Error('NanoHost AgentSession inspection requires complete admission lease lineage.');
  }
  if (input.admissionAttemptId && input.admissionAgentSessionId) {
    requireIdentity(input.admissionAttemptId, 'execution attempt');
    requireIdentity(input.admissionAgentSessionId, 'Admission AgentSession');
    const admissionLease = coreDb.sqlite
      .prepare(
        `SELECT workspace_id AS workspaceId, thread_id AS threadId,
                agent_session_id AS agentSessionId
         FROM scheduler_execution_attempts
         WHERE attempt_id = ?
           AND phase <> 'closed'`
      )
      .get(input.admissionAttemptId) as
      | {
          readonly agentSessionId: string;
          readonly threadId: string;
          readonly workspaceId: string;
        }
      | undefined;
    if (
      !admissionLease ||
      admissionLease.workspaceId !== input.workspaceId ||
      admissionLease.threadId !== input.threadId ||
      admissionLease.agentSessionId !== input.admissionAgentSessionId
    ) {
      throw new Error('NanoHost AgentSession admission lease lineage changed concurrently.');
    }
  }
  const hasActiveLease = Boolean(
    coreDb.sqlite
      .prepare(
        `SELECT 1 FROM scheduler_execution_attempts
         WHERE agent_session_id = ?
           AND phase <> 'closed'
           AND (? IS NULL OR attempt_id <> ?)
         LIMIT 1`
      )
      .get(input.agentSessionId, input.admissionAttemptId ?? null, input.admissionAttemptId ?? null)
  );
  const read = (sqlite: NanoHostHarnessDb['sqlite']) =>
    sqlite
      .prepare(
        `SELECT b.schema_version AS schemaVersion, h.schema_version AS harnessSchemaVersion,
              b.agent_session_runtime_binding_id AS agentSessionRuntimeBindingId,
              b.workspace_id AS workspaceId, b.thread_id AS threadId,
              b.agent_session_compatibility_key AS agentSessionCompatibilityKey,
              b.native_handle_state AS nativeHandleState,
              b.native_handle_digest AS nativeHandleDigest,
              b.lifecycle_state AS bindingLifecycleState,
              b.current_turn_id AS currentTurnId, b.current_attempt_id AS currentAttemptId,
              b.cleanup_state AS bindingCleanupState,
              h.harness_instance_id AS harnessInstanceId,
              h.harness_binding_ref AS harnessBindingRef,
              h.harness_compatibility_key AS harnessCompatibilityKey,
              h.adapter_id AS adapterId,
              h.adapter_version AS adapterVersion,
              h.lifecycle_state AS harnessLifecycleState,
              h.drain_state AS harnessDrainState,
              h.operation_state AS operationState,
              s.lifecycle_state AS sandboxLifecycleState,
              s.health_state AS sandboxHealthState,
              s.drain_state AS sandboxDrainState,
              s.cleanup_state AS sandboxCleanupState
       FROM agent_session_runtime_bindings b
       JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
       WHERE b.agent_session_id = ?`
      )
      .get(input.agentSessionId) as
      | {
          readonly schemaVersion: unknown;
          readonly harnessSchemaVersion: unknown;
          readonly adapterId: string;
          readonly adapterVersion: string;
          readonly agentSessionCompatibilityKey: string;
          readonly agentSessionRuntimeBindingId: string;
          readonly bindingCleanupState: string;
          readonly bindingLifecycleState: string;
          readonly currentAttemptId: string | null;
          readonly currentTurnId: string | null;
          readonly harnessBindingRef: string;
          readonly harnessCompatibilityKey: string;
          readonly harnessDrainState: string;
          readonly harnessInstanceId: string;
          readonly harnessLifecycleState: string;
          readonly nativeHandleDigest: string | null;
          readonly nativeHandleState: string;
          readonly operationState: string;
          readonly sandboxCleanupState: string;
          readonly sandboxDrainState: string;
          readonly sandboxHealthState: string;
          readonly sandboxLifecycleState: string;
          readonly threadId: string;
          readonly workspaceId: string;
        }
      | undefined;
  const row = owner ? read(owner.sqlite) : requireNanoHostObservation(coreDb, read);
  if (!row) {
    if (hasActiveLease) {
      throw new Error('NanoHost AgentSession has a live lease without its durable binding.');
    }
    return null;
  }
  readRetainedV1(row, () => row);
  readRetainedV1({ schemaVersion: row.harnessSchemaVersion }, () => row);
  const expectedRuntimeCompatibilityKey =
    input.agentSessionCompatibilityKey === undefined
      ? null
      : deriveNanoHostAgentSessionCompatibilityKey({
          adapterId: row.adapterId,
          adapterVersion: row.adapterVersion,
          harnessCompatibilityKey: row.harnessCompatibilityKey,
          sessionCompatibilityKey: input.agentSessionCompatibilityKey,
          threadId: input.threadId,
        });
  if (hasActiveLease) {
    throw new Error('NanoHost AgentSession still owns a live execution attempt.');
  }
  if (
    row.workspaceId !== input.workspaceId ||
    row.threadId !== input.threadId ||
    row.harnessLifecycleState !== 'open' ||
    row.harnessDrainState !== 'accepting' ||
    row.currentTurnId !== null ||
    row.currentAttemptId !== null ||
    !['idle', 'settled'].includes(row.operationState) ||
    row.sandboxLifecycleState !== 'open' ||
    row.sandboxHealthState !== 'ready' ||
    row.sandboxDrainState !== 'accepting' ||
    row.sandboxCleanupState !== 'clean' ||
    row.bindingCleanupState === 'unknown' ||
    !['open', 'opening', 'closing'].includes(row.bindingLifecycleState)
  ) {
    throw new Error('NanoHost AgentSession durable binding is not safe for reuse or local close.');
  }
  const nativeHandleReady =
    row.nativeHandleState === 'ready' &&
    typeof row.nativeHandleDigest === 'string' &&
    /^[0-9a-f]{64}$/.test(row.nativeHandleDigest);
  return {
    agentSessionId: input.agentSessionId,
    agentSessionRuntimeBindingId: row.agentSessionRuntimeBindingId,
    harnessBindingRef: row.harnessBindingRef,
    harnessCompatibilityKey: row.harnessCompatibilityKey,
    harnessInstanceId: row.harnessInstanceId,
    nativeHandleDigest: nativeHandleReady ? row.nativeHandleDigest : null,
    reusable:
      row.agentSessionCompatibilityKey === expectedRuntimeCompatibilityKey &&
      row.bindingLifecycleState === 'open' &&
      row.bindingCleanupState === 'clean' &&
      row.currentTurnId === null &&
      row.currentAttemptId === null &&
      nativeHandleReady,
  };
}

/** Reads the sole native AgentSession occupying one Workspace Thread, if any. */
export function readNanoHostThreadAgentSessionBinding(
  owner: NanoHostHarnessDb,
  input: {
    readonly threadId: string;
    readonly workspaceId: string;
  }
): { readonly agentSessionId: string } | null {
  requireIdentity(input.workspaceId, 'Workspace');
  requireIdentity(input.threadId, 'Thread');
  const rows = owner.sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, agent_session_id AS agentSessionId
       FROM agent_session_runtime_bindings
       WHERE workspace_id = ? AND thread_id = ?`
    )
    .all(input.workspaceId, input.threadId) as Array<{
    readonly schemaVersion: unknown;
    readonly agentSessionId: string;
  }>;
  if (rows.length > 1) {
    throw new Error('NanoHost Harness already has a current AgentSession for this Thread.');
  }
  const row = rows[0];
  return row ? readRetainedV1(row, () => ({ agentSessionId: row.agentSessionId })) : null;
}

/**
 * Opens a pending native binding, copies its measured digest and consumes open-session capacity
 * in the caller's owner transaction.
 */
export function openNanoHostAgentSessionBinding(
  owner: NanoHostHarnessDb,
  input: OpenNanoHostAgentSessionBindingInput
): void {
  requireIdentity(input.agentSessionId, 'AgentSession');
  requireIdentity(input.agentSessionRuntimeBindingId, 'AgentSession runtime binding');
  requireIdentity(input.harnessInstanceId, 'Harness');
  requireIdentity(input.workspaceId, 'Workspace');
  requireIdentity(input.threadId, 'Thread');
  requireSha256(input.agentSessionCompatibilityKey, 'AgentSession compatibility key');
  if (!Number.isSafeInteger(input.effectiveSetupGeneration) || input.effectiveSetupGeneration < 1) {
    throw new Error('Effective setup generation is invalid.');
  }

  try {
    const harness = requireHarness(owner, input.harnessInstanceId);
    if (
      harness.lifecycle_state !== 'open' ||
      harness.drain_state !== 'accepting' ||
      harness.open_session_count >= harness.max_open_sessions
    ) {
      throw new Error('NanoHost Harness cannot admit another AgentSession.');
    }
    const measuredImageDigest = readSandboxMeasuredImageDigest(owner, input.harnessInstanceId);
    if (input.nativeEnvironment) {
      requireIdentity(input.nativeEnvironment.agentId, 'Agent');
      const record = NativeEnvironmentRecordSchema.parse(input.nativeEnvironment);
      if (record.imageDigest !== measuredImageDigest)
        throw new Error('Native environment image conflicts with the measured Sandbox.');
      input = {
        ...input,
        nativeEnvironment: { agentId: input.nativeEnvironment.agentId, ...record },
      };
    }
    const threadBinding = owner.sqlite
      .prepare(
        `SELECT 1 FROM agent_session_runtime_bindings
         WHERE workspace_id = ? AND thread_id = ? LIMIT 1`
      )
      .get(input.workspaceId, input.threadId);
    if (threadBinding) {
      throw new Error('NanoHost Harness already has a current AgentSession for this Thread.');
    }
    owner.sqlite
      .prepare(
        `INSERT INTO agent_session_runtime_bindings (
           agent_session_runtime_binding_id, harness_instance_id, agent_session_id,
           workspace_id, thread_id, agent_session_compatibility_key,
           effective_setup_generation, native_handle_state, native_handle_digest,
           lifecycle_state, current_turn_id, current_attempt_id, next_turn_sequence, cleanup_state,
           created_at, updated_at, image_digest, native_environment_json, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 'opening', NULL, NULL, 0, 'clean', ?, ?, ?, ?, ?)`
      )
      .run(
        input.agentSessionRuntimeBindingId,
        input.harnessInstanceId,
        input.agentSessionId,
        input.workspaceId,
        input.threadId,
        input.agentSessionCompatibilityKey,
        input.effectiveSetupGeneration,
        input.timestamp,
        input.timestamp,
        measuredImageDigest,
        input.nativeEnvironment ? JSON.stringify(input.nativeEnvironment) : null,
        writeRetainedV1({}).schemaVersion
      );
    persistCopiedMeasuredHarnessIdentity(
      owner,
      input.agentSessionRuntimeBindingId,
      measuredImageDigest,
      input.timestamp,
      'binding'
    );
    const updated = owner.sqlite
      .prepare(
        `UPDATE harness_instance_records
         SET open_session_count = open_session_count + 1, updated_at = ?
         WHERE harness_instance_id = ? AND open_session_count < max_open_sessions`
      )
      .run(input.timestamp, input.harnessInstanceId);
    if (updated.changes !== 1) {
      throw new Error('NanoHost Harness open-session capacity changed concurrently.');
    }
  } catch (error) {
    throw error;
  }
}

/**
 * Copies the measured digest onto an existing AgentSession binding in the caller’s transaction.
 *
 * @param owner Admitted NanoHost database.
 * @param input Binding identity, digest value, and timestamp.
 */
export function copyNanoHostMeasuredHarnessIdentity(
  owner: NanoHostHarnessDb,
  input: {
    readonly agentSessionRuntimeBindingId: string;
    readonly imageDigest: string;
    readonly timestamp: string;
  }
): void {
  requireIdentity(input.agentSessionRuntimeBindingId, 'AgentSession runtime binding');
  if (!/^sha256:[0-9a-f]{64}$/.test(input.imageDigest)) {
    throw new Error('NanoHost image digest is invalid.');
  }
  const row = owner.sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, image_digest AS imageDigest
       FROM agent_session_runtime_bindings
       WHERE agent_session_runtime_binding_id = ?`
    )
    .get(input.agentSessionRuntimeBindingId) as
    | { readonly schemaVersion: unknown; readonly imageDigest: string | null }
    | undefined;
  if (!row) {
    throw new Error('NanoHost AgentSession binding is missing.');
  }
  readRetainedV1(row, () => row);
  if (row.imageDigest && row.imageDigest !== input.imageDigest) {
    throw new Error('NanoHost measured harness identity conflicts with the live binding.');
  }
  if (!row.imageDigest) {
    const updated = owner.sqlite
      .prepare(
        `UPDATE agent_session_runtime_bindings
         SET image_digest = ?, updated_at = ?
         WHERE agent_session_runtime_binding_id = ?
           AND image_digest IS NULL`
      )
      .run(input.imageDigest, input.timestamp, input.agentSessionRuntimeBindingId);
    if (updated.changes !== 1) {
      throw new Error('NanoHost measured harness identity changed concurrently.');
    }
  }
  persistCopiedMeasuredHarnessIdentity(
    owner,
    input.agentSessionRuntimeBindingId,
    input.imageDigest,
    input.timestamp,
    'copy'
  );
}

/**
 * Reads the current measured image digest copied for one AgentSession binding.
 *
 * @param owner Admitted NanoHost database.
 * @param agentSessionRuntimeBindingId Exact binding identity.
 * @returns Live binding copy, else the latest surviving copy, or null when none exist.
 */
export function readNanoHostMeasuredHarnessIdentity(
  owner: NanoHostHarnessDb,
  agentSessionRuntimeBindingId: string
): string | null {
  requireIdentity(agentSessionRuntimeBindingId, 'AgentSession runtime binding');
  const row = owner.sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, image_digest AS imageDigest
       FROM agent_session_runtime_bindings
       WHERE agent_session_runtime_binding_id = ?`
    )
    .get(agentSessionRuntimeBindingId) as
    | { readonly schemaVersion: unknown; readonly imageDigest: string | null }
    | undefined;
  if (row) readRetainedV1(row, () => row);
  if (typeof row?.imageDigest === 'string' && /^sha256:[0-9a-f]{64}$/.test(row.imageDigest)) {
    return row.imageDigest;
  }
  const copied = owner.sqlite
    .prepare(
      `SELECT image_digest AS imageDigest
       FROM agent_session_runtime_binding_image_digests
       WHERE agent_session_runtime_binding_id = ?
       ORDER BY rowid DESC`
    )
    .get(agentSessionRuntimeBindingId) as { readonly imageDigest: string } | undefined;
  if (copied && /^sha256:[0-9a-f]{64}$/.test(copied.imageDigest)) {
    return copied.imageDigest;
  }
  return null;
}

/**
 * Lists every surviving measured image digest copied for one derived binding identity.
 *
 * @param owner Admitted NanoHost database.
 * @param agentSessionRuntimeBindingId Exact binding identity.
 * @returns Distinct copied digests in stable order so a new base image can false-split.
 */
export function listNanoHostMeasuredHarnessIdentities(
  owner: NanoHostHarnessDb,
  agentSessionRuntimeBindingId: string
): readonly string[] {
  requireIdentity(agentSessionRuntimeBindingId, 'AgentSession runtime binding');
  const rows = owner.sqlite
    .prepare(
      `SELECT image_digest AS imageDigest
       FROM agent_session_runtime_binding_image_digests
       WHERE agent_session_runtime_binding_id = ?
       ORDER BY image_digest`
    )
    .all(agentSessionRuntimeBindingId) as Array<{ readonly imageDigest: string }>;
  return rows
    .map((row) => row.imageDigest)
    .filter((digest) => /^sha256:[0-9a-f]{64}$/.test(digest));
}

/**
 * Prepares exact native identity after serialization and before native child admission.
 * This owner reads current lineage without SQL writes. Raw credentials stay transient.
 */
export function prepareNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: PrepareNanoHostHarnessOperationInput,
  owner?: NanoHostHarnessDb
): PreparedNanoHostHarnessOperation {
  const body = requireHarnessOperationBody(input.operation, input.body);
  const inspect = (sqlite: NanoHostHarnessDb['sqlite']) => {
    const native = { sqlite };
    const harness = requireHarness(native, input.harnessInstanceId);
    if (input.operation === 'turn.steer') {
      if (!['idle', 'settled'].includes(harness.operation_state))
        throw new Error('NanoHost Harness steer slot is busy.');
      requireConsumedHarnessResult(coreDb, harness);
    }
    requireOperationLineage(coreDb, harness, input.operation, body, native);
    return harness;
  };
  const harness = owner ? inspect(owner.sqlite) : requireNanoHostObservation(coreDb, inspect);
  let wireBody = body;
  if (input.operation === 'turn.start') {
    const token = input.routeToken ?? (() => randomBytes(32).toString('base64url'));
    const workerControlToken = requireRouteToken(token());
    let inferenceToken = requireRouteToken(token());
    while (inferenceToken === workerControlToken) inferenceToken = requireRouteToken(token());
    let capabilityToken = requireRouteToken(token());
    while (capabilityToken === workerControlToken || capabilityToken === inferenceToken)
      capabilityToken = requireRouteToken(token());
    wireBody = { ...body, capabilityToken, inferenceToken, workerControlToken };
  } else if (input.operation === 'session.open') {
    const credential = input.loopbackCredential ?? (() => randomBytes(32).toString('base64url'));
    const inferenceLoopbackCredential = requireRouteToken(credential());
    let capabilityLoopbackCredential = requireRouteToken(credential());
    while (capabilityLoopbackCredential === inferenceLoopbackCredential)
      capabilityLoopbackCredential = requireRouteToken(credential());
    wireBody = { ...body, capabilityLoopbackCredential, inferenceLoopbackCredential };
  }
  // Compare the same JSON representation that survives Core publication and reopen.
  const durableBody = readJsonObject(
    canonicalJson(redactHarnessWireBody(input.operation, wireBody))
  );
  return {
    command: {
      body: durableBody,
      harnessInstanceId: harness.harness_instance_id,
      operation: input.operation,
      operationId: harnessOperationId(harness, input.operation, harness.next_sequence, durableBody),
      schemaVersion: 2,
      sequence: harness.next_sequence,
    },
    wireBody,
  };
}

/** Queues the prepared identity without credentials or unconsumed receipt retirement. */
export function queueNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: QueueNanoHostHarnessOperationInput,
  owner: NanoHostHarnessDb = coreDb,
  participantOwner: NanoHostParticipantOwner
): number {
  if (!participantOwner)
    throw new Error('Harness P3 settlement requires the admitted SandboxParticipant owner.');
  const body = requireHarnessOperationBody(input.operation, input.body);

  try {
    const harness = requireHarness(owner, input.harnessInstanceId);
    const run = input.runAdmission;
    if (run?.phase === 'reserve') {
      const { original } = run;
      const { command } = input.prepared;
      const resume = command.body.resume as { readonly digest?: string } | null | undefined;
      if (
        !owner.sqlite.inTransaction ||
        original.operationId !== command.operationId ||
        original.sequence !== command.sequence ||
        original.harnessInstanceId !== harness.harness_instance_id ||
        original.incarnationId !== harness.sandbox_runtime_id ||
        original.harnessKind !== harness.adapter_id ||
        original.bindingId !== command.body.agentSessionRuntimeBindingId ||
        input.operation !== (original.kind === 'join' ? 'session.open' : 'session.inspect') ||
        (original.kind === 'join' &&
          original.requestedSession !== null &&
          (!resume?.digest || original.requestedSession !== `sha256:${resume.digest}`)) ||
        !input.participantClaim ||
        input.participantClaim.attemptId !== original.attemptId ||
        commandInputHash({ body: command.body, participantClaim: input.participantClaim }) !==
          original.claimDigest
      )
        throw new Error('Participant run reservation has a different claim specification.');
      if (readOriginalSandboxTurnAdmission(owner.sqlite, original)) return command.sequence;
    }
    if (
      isNanoHostHarnessIngressClosed(coreDb, owner, input.harnessInstanceId, {
        operation: input.operation,
        body,
      })
    )
      throw new Error('NanoHost Harness is not accepting new work.');
    if (!['idle', 'settled'].includes(harness.operation_state)) {
      throw new Error('NanoHost Harness already has an unsettled operation.');
    }
    if (input.operation === 'turn.steer') requireConsumedHarnessResult(coreDb, harness);
    // Queueing retains the predecessor receipt; only physical dispatch may retire it.
    if (
      (input.operation === 'session.open' || input.operation === 'turn.start') &&
      (harness.lifecycle_state !== 'open' || harness.drain_state !== 'accepting')
    ) {
      throw new Error('NanoHost Harness is not accepting new work.');
    }
    requireOperationLineage(coreDb, harness, input.operation, body, owner);
    const command = input.prepared.command;
    const durableBody = redactHarnessWireBody(input.operation, input.prepared.wireBody);
    const commandBodyJson = canonicalJson(durableBody);
    if (
      command.schemaVersion !== 2 ||
      command.harnessInstanceId !== harness.harness_instance_id ||
      command.operation !== input.operation ||
      command.sequence !== harness.next_sequence ||
      canonicalJson(command.body) !== commandBodyJson ||
      canonicalJson(requireDurableHarnessBody(input.operation, command.body)) !==
        canonicalJson(body) ||
      command.operationId !==
        harnessOperationId(harness, input.operation, command.sequence, durableBody)
    ) {
      throw new Error(
        'NanoHost Harness prepared identity conflicts with current binding or sequence.'
      );
    }
    if (run) {
      const { original } = run;
      if (
        !owner.sqlite.inTransaction ||
        original.operationId !== command.operationId ||
        original.sequence !== command.sequence ||
        original.harnessInstanceId !== harness.harness_instance_id ||
        original.incarnationId !== harness.sandbox_runtime_id ||
        original.bindingId !== command.body.agentSessionRuntimeBindingId ||
        input.operation !== (original.kind === 'join' ? 'session.open' : 'session.inspect')
      )
        throw new Error('Participant run does not match the prepared operation.');
      if (run.phase === 'reserve') {
        if (
          !input.participantClaim ||
          Date.parse(original.deadlineAt) <= Date.parse(input.timestamp)
        )
          throw new Error('Participant run reservation expired before admission.');
        const participantId = claimRc2SandboxParticipant(
          coreDb,
          owner,
          harness,
          command,
          input.participantClaim,
          input.timestamp,
          participantOwner,
          original
        );
        recordSandboxTurnAdmission(owner.sqlite, original, participantId, input.timestamp);
        if (!readSandboxTurnAdmission(owner.sqlite, original))
          throw new Error('Participant reservation does not own its unique live harness.');
        return command.sequence;
      }
      if (!readSandboxTurnAdmission(owner.sqlite, original) || input.participantClaim)
        throw new Error('Harness launch has no retained participant run reservation.');
    } else if (input.participantClaim) {
      if (input.operation !== 'session.open' || !owner.sqlite.inTransaction)
        throw new Error('Participant claim requires the original Native launch transaction.');
      claimRc2SandboxParticipant(
        coreDb,
        owner,
        harness,
        command,
        input.participantClaim,
        input.timestamp,
        participantOwner
      );
    }
    const update = owner.sqlite
      .prepare(
        `UPDATE harness_instance_records
         SET operation_state = 'queued', operation_id = ?,
             operation_sequence = next_sequence, operation = ?, command_body_json = ?,
             command_fingerprint = ?, updated_at = ?
         WHERE harness_instance_id = ? AND operation_state IN ('idle', 'settled')
           AND next_sequence = ?`
      )
      .run(
        command.operationId,
        input.operation,
        commandBodyJson,
        sha256Hex(commandBodyJson),
        input.timestamp,
        input.harnessInstanceId,
        command.sequence
      );
    if (update.changes !== 1) throw new Error('NanoHost Harness changed before enqueue.');

    return command.sequence;
  } catch (error) {
    throw error;
  }
}

/** Retains the sole rc2 launch subject before publishing its original shim command. */
function claimRc2SandboxParticipant(
  coreDb: CoreDb,
  owner: NanoHostHarnessDb,
  harness: HarnessRow,
  command: NanoHostHarnessCommand,
  claim: NonNullable<QueueNanoHostHarnessOperationInput['participantClaim']>,
  timestamp: string,
  participantOwner?: NanoHostParticipantOwner,
  run?: SandboxTurnAdmission
): string {
  const attempt = requireSchedulerExecutionAttempt(
    coreDb,
    claim.attemptId,
    run ? 'runtime.launch' : undefined
  );
  const backend = getWorkerBackendSession(owner, attempt.attemptId);
  const incarnationId = harness.sandbox_runtime_id;
  const workspace = readWorkspaceLifecycle(coreDb.sqlite, attempt.workspaceId);
  const bindingId = command.body.agentSessionRuntimeBindingId;
  if (
    !backend ||
    !isEntityId('sbxi', incarnationId) ||
    attempt.phase !== 'open' ||
    !attempt.agentSessionId ||
    attempt.agentSessionId !== command.body.agentSessionId ||
    attempt.inputRef !== claim.packageSnapshotId ||
    backend.packageSnapshotId !== claim.packageSnapshotId ||
    backend.agentSessionId !== attempt.agentSessionId ||
    backend.workspaceId !== attempt.workspaceId ||
    backend.threadId !== attempt.threadId ||
    backend.turnId !== attempt.turnId ||
    nanoHostIncarnationIdFromBackendSessionId(backend.backendSessionId) !== incarnationId ||
    workspace?.state !== 'active' ||
    workspace.generation === null ||
    (claim.task && claim.task.dbGeneration !== workspace.generation) ||
    (run &&
      (run.workspaceId !== attempt.workspaceId ||
        run.threadId !== attempt.threadId ||
        run.turnId !== attempt.turnId ||
        run.dbGeneration !== workspace.generation)) ||
    typeof bindingId !== 'string'
  )
    throw new Error('Participant claim has no exact live launch authority.');
  const joiningBinding = owner.sqlite
    .prepare(`SELECT b.agent_session_id AS agentSessionId
    FROM agent_session_runtime_bindings b JOIN harness_instance_records h
      ON h.harness_instance_id = b.harness_instance_id
    WHERE h.sandbox_runtime_id = ? AND b.agent_session_runtime_binding_id = ?`)
    .get(incarnationId, bindingId) as { agentSessionId: string } | undefined;
  if (!joiningBinding || joiningBinding.agentSessionId !== command.body.agentSessionId)
    throw new Error('Participant claim binding does not match the joining member.');
  const placement = readNanoHostOriginalPlacementForSandbox(owner, {
    workspaceId: attempt.workspaceId,
    runtimeTargetId: backend.runtimeTargetId,
    originPhysicalEpoch: backend.originPhysicalEpoch,
    incarnationId,
  });
  const storage = getWorkerStorageBindingForSandbox(owner, {
    sandboxBindingRef: backend.sandboxBindingRef,
  });
  const target = getNanoHostRuntimeTarget(owner, backend.runtimeTargetId);
  const sandbox = owner.sqlite
    .prepare(`SELECT sandbox_compatibility_key AS exposureKey
    FROM sandbox_runtime_records WHERE sandbox_runtime_id = ? AND sandbox_binding_ref = ?
    AND runtime_target_id = ? AND origin_physical_epoch = ?
    AND lifecycle_state = 'open' AND drain_state = 'accepting' AND cleanup_state = 'clean'`)
    .get(
      incarnationId,
      backend.sandboxBindingRef,
      backend.runtimeTargetId,
      backend.originPhysicalEpoch
    ) as { exposureKey: string } | undefined;
  if (
    !placement ||
    !target?.ready ||
    target.physicalEpoch !== placement.originalEpoch ||
    target.identityId !== placement.hostId ||
    target.receiptStoreId !== placement.hostStoreId ||
    !sandbox ||
    claim.exposureDigest !== `sha256:${sandbox.exposureKey}` ||
    placement.dbGeneration !== workspace.generation ||
    placement.attachment.kind !== 'attached' ||
    storage?.state !== 'attached' ||
    storage.storageRef !== placement.attachment.storageRef ||
    storage.attachmentGeneration !== placement.attachment.attachmentGeneration ||
    !storage.currentWorkSlotRef
  )
    throw new Error('Participant claim has no original attached placement.');

  const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, attempt.attemptId);
  const principalId = responsibleUserIdForActor(admission.triggerActor);
  if (!principalId) throw new Error('Participant claim requires a responsible user.');
  const choice = admission.workerStorageChoice;
  // The attachment names the creator even when a later member shares its Thread.
  const workSlotRef =
    placement.originalCreatorAttemptId === attempt.attemptId
      ? storage.currentWorkSlotRef
      : resolveWorkerStorageWorkSlotRef(storage, {
          threadId: attempt.threadId,
          responsibleUserId: principalId,
          ...(choice?.kind === 'selected' && choice.reuseWorkSlotRef
            ? { reuseWorkSlotRef: choice.reuseWorkSlotRef }
            : {}),
        });
  const pkg = findNamedAgentEnvironmentPackageSnapshotAtDataRoot(
    coreDb.dataRoot,
    attempt.workspaceId,
    attempt.agentSessionId,
    claim.packageSnapshotId
  )?.snapshot;
  const openkit = pkg?.extensions.openkit as
    | { workerStorage?: { workSlotRef?: string } }
    | undefined;
  if (
    openkit?.workerStorage?.workSlotRef !== workSlotRef ||
    pkg?.scope.threadId !== attempt.threadId ||
    pkg.scope.turnId !== attempt.turnId ||
    pkg.agent.agentId !== claim.agentId ||
    !isDeepStrictEqual(pkg.scope.triggerActor, admission.triggerActor) ||
    !storage.contributors.some(
      (contributor) =>
        contributor.threadId === attempt.threadId &&
        contributor.responsibleUserId === principalId &&
        contributor.attachmentGeneration === storage.attachmentGeneration &&
        contributor.workSlotRef === workSlotRef
    )
  )
    throw new Error('Participant claim has no matching admitted package work slot.');
  if (run?.kind === 'bind') {
    const idle = readIdleParticipantForRun(owner.sqlite, run);
    if (
      !participantOwner?.bindParticipant ||
      !idle ||
      requireSchedulerExecutionAttempt(coreDb, idle.attemptId).phase !== 'closed' ||
      getWorkerBackendSession(owner, idle.attemptId)?.state !== 'cleaned'
    )
      throw new Error('Participant BIND requires its exact idle predecessor.');
    participantOwner.bindParticipant(owner.sqlite, {
      workspaceId: run.workspaceId,
      dbGeneration: run.dbGeneration,
      sandboxRuntimeId: incarnationId,
      participantId: idle.participantId,
      turnId: run.turnId,
      runOccurrenceId: run.attemptId,
      attemptId: run.attemptId,
      harnessSequence: run.sequence,
      ...(claim.task ? { task: claim.task } : {}),
      timestamp,
    });
    return idle.participantId;
  }
  const participantId = allocateEntityId('sp');
  // Locator only. No process group or guest-supplied PID is accepted as an observation.
  const locator = `pg-${sha256CanonicalJson([placement.originalEpoch, incarnationId, participantId])}`;
  if (!participantOwner) {
    throw new Error('Participant JOIN requires the admitted SandboxParticipant owner.');
  }
  participantOwner.joinParticipant(owner.sqlite, {
    participantId,
    workspaceId: attempt.workspaceId,
    dbGeneration: workspace.generation,
    sandboxRuntimeId: incarnationId,
    agentSessionId: attempt.agentSessionId,
    agentId: claim.agentId,
    threadId: attempt.threadId,
    turnId: attempt.turnId,
    runOccurrenceId: attempt.attemptId,
    taskId: claim.task?.taskId ?? admission.workerStorageChoice?.taskId ?? null,
    goalId: claim.task ? claim.task.goalId : (admission.workerStorageChoice?.goalId ?? null),
    principalId,
    role: 'worker',
    sharingGroup: bindingId,
    exposureDigest: claim.exposureDigest,
    exposureVersion: backend.packageSnapshotId,
    physicalGroupId: locator,
    originalLaunchRef: command.operationId,
    launchSpecDigest: sha256CanonicalJson(command.body),
    originalPlacementRef: placement.originalPlacementRef,
    attemptId: attempt.attemptId,
    volumeId: placement.attachment.volumeId,
    volumeGeneration: placement.attachment.volumeGeneration,
    storageRef: placement.attachment.storageRef,
    attachmentGeneration: placement.attachment.attachmentGeneration,
    workSlotRef,
    agentSessionRuntimeBindingId: bindingId,
    harnessInstanceId: harness.harness_instance_id,
    harnessSequence: command.sequence,
    timestamp,
  });
  return participantId;
}

/** Reads the charged original for an exact rc2 launch or same-participant Turn. */
export function hasRc2SandboxParticipantClaim(
  owner: NanoHostHarnessDb,
  subject: {
    workspaceId: string;
    dbGeneration: number;
    incarnationId: string;
    agentSessionId: string;
    bindingId: string;
    harnessInstanceId: string;
    originalLaunchRef?: string;
  }
): boolean {
  const rows = owner.sqlite
    .prepare(`SELECT participant_id AS participantId, schema_version AS schemaVersion
        FROM sandbox_participants WHERE workspace_id = ? AND db_generation = ?
        AND sandbox_id = ? AND sandbox_incarnation = ? AND agent_session_id = ?
        AND agent_session_runtime_binding_id = ? AND harness_instance_id = ? AND state = 'claimed'
        AND (? IS NULL OR original_launch_ref = ?) LIMIT 2`)
    .all(
      subject.workspaceId,
      subject.dbGeneration,
      nanoHostSandboxId(subject.incarnationId),
      subject.incarnationId,
      subject.agentSessionId,
      subject.bindingId,
      subject.harnessInstanceId,
      subject.originalLaunchRef ?? null,
      subject.originalLaunchRef ?? null
    ) as { participantId: string; schemaVersion: unknown }[];
  const row = rows[0];
  return (
    rows.length === 1 && !!row && readRetainedV1(row, () => isEntityId('sp', row.participantId))
  );
}

/** Disposed history does not seal a warm resident. Whole retirement stays sealed. */
export function isRc2SandboxIngressSealed(
  owner: NanoHostHarnessDb,
  incarnationId: string
): boolean {
  return !!owner.sqlite
    .prepare(`SELECT 1 FROM sandbox_participants p
    WHERE p.sandbox_incarnation=? AND (p.state='closing' OR (p.state='disposed' AND NOT EXISTS (
      SELECT 1 FROM sandbox_participants peer WHERE peer.sandbox_incarnation=p.sandbox_incarnation
      AND peer.state='claimed'
    ) AND NOT EXISTS (
      SELECT 1 FROM sandbox_runtime_records s WHERE s.sandbox_runtime_id=p.sandbox_incarnation
      AND s.lifecycle_state='open' AND s.drain_state='accepting' AND s.cleanup_state='clean'
    ))) LIMIT 1`)
    .get(incarnationId);
}

/** Only the exact closing member can receive the final close in an accepting Sandbox. */
export function readWarmClosingParticipant(
  owner: NanoHostHarnessDb,
  harnessId: string,
  body: Readonly<Record<string, unknown>>
) {
  return owner.sqlite
    .prepare(`SELECT p.participant_id AS id, p.sandbox_incarnation AS incarnationId,
      s.sandbox_binding_ref AS sandboxBindingRef, s.origin_physical_epoch AS originPhysicalEpoch,
      h.operation_id AS operationId, h.operation_state AS operationState
    FROM sandbox_participants p JOIN harness_instance_records h ON h.harness_instance_id=p.harness_instance_id
    JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id AND s.sandbox_runtime_id=p.sandbox_incarnation
    WHERE h.harness_instance_id=? AND p.agent_session_id=? AND p.agent_session_runtime_binding_id=?
    AND p.state='closing' AND p.schema_version=1 AND h.drain_state='draining' AND h.active_turn_count=0
    AND s.lifecycle_state='open' AND s.drain_state='accepting' AND s.cleanup_state='clean'`)
    .get(harnessId, body.agentSessionId, body.agentSessionRuntimeBindingId) as
    | {
        id: string;
        incarnationId: string;
        sandboxBindingRef: string;
        originPhysicalEpoch: string;
        operationId: string | null;
        operationState: string;
      }
    | undefined;
}

/** Advances exactly the participant set admitted by the enclosing Native writer transaction. */
export function transitionNanoHostParticipantClaims(
  owner: NanoHostHarnessDb,
  incarnationId: string,
  ids: readonly string[],
  transition: 'seal' | 'dispose',
  timestamp: string
): void {
  if (!owner.sqlite.inTransaction)
    throw new Error('NanoHost participant transition requires its Native write transaction.');
  const phase = transition === 'seal' ? 'begin' : 'dispose';
  for (const participantId of ids) {
    closeSandboxParticipantInTransaction(owner.sqlite, {
      sandboxRuntimeId: incarnationId,
      participantId,
      phase,
      timestamp,
    });
  }
}

/** Seals the exact sole claim. The queued slot stays correlated until its Workspace acknowledgement. */
export function sealRc2SandboxHarnessIngress(
  owner: NanoHostHarnessDb,
  input: {
    incarnationId: string;
    workspaceId: string;
    dbGeneration: number;
    creatorAttemptId: string;
    agentSessionId: string;
    threadId: string;
    turnId: string;
    placementRef: string;
    storageRef: string;
    generation: number;
    workSlotRef: string;
    expectedClaim?: { participantId: string; originalLaunchRef: string };
    /** Exact charged claims selected by the writer from the verified frozen roster. */
    frozenClaimedIds?: readonly string[];
    timestamp: string;
  }
): void {
  if (!owner.sqlite.inTransaction)
    throw new Error('NanoHost ingress requires its Native write transaction.');
  const seal = (ids: readonly string[]) =>
    transitionNanoHostParticipantClaims(owner, input.incarnationId, ids, 'seal', input.timestamp);
  if (input.frozenClaimedIds) {
    seal(input.frozenClaimedIds);
    return;
  }
  const claims = owner.sqlite
    .prepare(`SELECT participant_id AS participantId, state, original_launch_ref AS originalLaunchRef,
    schema_version AS schemaVersion
    FROM sandbox_participants WHERE sandbox_incarnation=? AND state IN ('claimed','closing') LIMIT 2`)
    .all(input.incarnationId) as {
    participantId: string;
    originalLaunchRef: string;
    state: 'claimed' | 'closing';
    schemaVersion: unknown;
  }[];
  const claim = claims[0];
  if (
    claims.length !== 1 ||
    !claim ||
    !readRetainedV1(claim, () => isEntityId('sp', claim.participantId))
  )
    throw new Error('NanoHost ingress has no durable sole participant.');
  const match = owner.sqlite
    .prepare(`SELECT 1 FROM sandbox_participants WHERE participant_id=?
    AND workspace_id=? AND db_generation=? AND sandbox_id=? AND sandbox_incarnation=?
    AND attempt_id=? AND agent_session_id=? AND thread_id=? AND turn_id=?
    AND original_placement_ref=? AND storage_ref=? AND attachment_generation=?
    AND work_slot_ref=? AND role='worker'`)
    .get(
      claim.participantId,
      input.workspaceId,
      input.dbGeneration,
      nanoHostSandboxId(input.incarnationId),
      input.incarnationId,
      input.creatorAttemptId,
      input.agentSessionId,
      input.threadId,
      input.turnId,
      input.placementRef,
      input.storageRef,
      input.generation,
      input.workSlotRef
    );
  if (
    !match ||
    (input.expectedClaim &&
      (input.expectedClaim.participantId !== claim.participantId ||
        input.expectedClaim.originalLaunchRef !== claim.originalLaunchRef))
  )
    throw new Error('NanoHost ingress sole participant has foreign lineage.');
  if (claim.state === 'claimed') seal([claim.participantId]);
}

export interface NanoHostSealedInspectionSlot {
  readonly harnessInstanceId: string;
  readonly bindingRef: string;
  readonly operationId: string;
  readonly sequence: number;
  readonly commandFingerprint: string;
}

/** The sealed claim fixes the original slot and prevents further queueing or first dispatch. */
export function readNanoHostSealedInspectionSlot(
  owner: NanoHostHarnessDb,
  claim: {
    participantId: string;
    originalLaunchRef: string;
    sandboxIncarnation: string;
    dbGeneration: number;
  }
): NanoHostSealedInspectionSlot | null {
  const row = owner.sqlite
    .prepare(`SELECT h.harness_instance_id AS harnessInstanceId
    FROM sandbox_participants p JOIN harness_instance_records h ON h.harness_instance_id=p.harness_instance_id
      AND h.sandbox_runtime_id=p.sandbox_incarnation WHERE p.participant_id=? AND p.original_launch_ref=?
      AND p.sandbox_incarnation=? AND p.db_generation=? AND p.state='closing' AND p.schema_version=1`)
    .get(
      claim.participantId,
      claim.originalLaunchRef,
      claim.sandboxIncarnation,
      claim.dbGeneration
    ) as { harnessInstanceId: string } | undefined;
  if (!row) return null;
  const harness = requireHarness(owner, row.harnessInstanceId);
  if (
    harness.operation_state !== 'queued' ||
    harness.operation !== 'session.inspect' ||
    !harness.operation_id ||
    harness.operation_sequence !== harness.next_sequence ||
    !harness.command_fingerprint ||
    !harness.command_body_json ||
    sha256Hex(harness.command_body_json) !== harness.command_fingerprint
  )
    return null;
  return {
    harnessInstanceId: harness.harness_instance_id,
    bindingRef: harness.harness_binding_ref,
    operationId: harness.operation_id,
    sequence: harness.next_sequence,
    commandFingerprint: harness.command_fingerprint,
  };
}

/** The Native writer rechecks the slot after the Workspace owner records exact no-send. */
export function expireNanoHostSealedInspectionSlot(
  owner: NanoHostHarnessDb,
  claim: Parameters<typeof readNanoHostSealedInspectionSlot>[1],
  expected: NanoHostSealedInspectionSlot,
  timestamp: string
): void {
  if (
    !owner.sqlite.inTransaction ||
    !isDeepStrictEqual(readNanoHostSealedInspectionSlot(owner, claim), expected)
  )
    throw new Error('NanoHost sealed inspection no longer matches its original no-send proof.');
  withdrawOrContradictP3InspectionInTransaction(owner.sqlite, {
    harnessInstanceId: expected.harnessInstanceId,
    operationId: expected.operationId,
    sequence: expected.sequence,
    firstCarriage: true,
    reason: 'sealed_inspection_no_send',
    timestamp,
  });
}

/** Observes pending dispatch for one current Integration on the admitted Native reader. */
export function hasQueuedNanoHostHarnessOperation(
  owner: NanoHostHarnessDb,
  sandboxIntegrationBindingRef: string,
  sandboxBindingRef?: string
): boolean {
  return (
    selectNanoHostHarnessDispatch(owner, sandboxIntegrationBindingRef, sandboxBindingRef)
      ?.queuedHarnessId != null
  );
}

/** Selects the same queued slot for observation and deciding dispatch. */
function selectNanoHostHarnessDispatch(
  owner: NanoHostHarnessDb,
  sandboxIntegrationBindingRef: string,
  sandboxBindingRef?: string
):
  | {
      readonly targetId: string;
      readonly physicalEpoch: string;
      readonly bindingRef: string;
      readonly queuedHarnessId: string | null;
    }
  | undefined {
  requireIdentity(sandboxIntegrationBindingRef, 'Sandbox Integration binding');
  const selected = owner.sqlite
    .prepare(
      `SELECT s.runtime_target_id AS targetId, s.origin_physical_epoch AS physicalEpoch,
              s.sandbox_binding_ref AS bindingRef, s.sandbox_runtime_id AS incarnationId,
              (SELECT h.harness_instance_id FROM harness_instance_records h
               WHERE h.sandbox_runtime_id = s.sandbox_runtime_id AND h.operation_state = 'queued'
               ORDER BY h.updated_at, h.harness_instance_id LIMIT 1) AS queuedHarnessId
       FROM sandbox_runtime_records s WHERE s.sandbox_integration_binding_ref = ?
         AND (? IS NULL OR s.sandbox_binding_ref = ?)`
    )
    .get(sandboxIntegrationBindingRef, sandboxBindingRef ?? null, sandboxBindingRef ?? null) as
    | {
        readonly targetId: string;
        readonly physicalEpoch: string;
        readonly bindingRef: string;
        readonly incarnationId: string;
        readonly queuedHarnessId: string | null;
      }
    | undefined;
  if (!selected && sandboxBindingRef === undefined) {
    throw new Error('NanoHost Sandbox Integration binding is missing or stale.');
  }
  if (selected?.queuedHarnessId && isRc2SandboxIngressSealed(owner, selected.incarnationId)) {
    const harness = requireHarness(owner, selected.queuedHarnessId);
    if (
      harness.operation !== 'session.close' ||
      !readWarmClosingParticipant(
        owner,
        harness.harness_instance_id,
        readJsonObject(harness.command_body_json ?? '{}')
      )
    )
      return { ...selected, queuedHarnessId: null };
  }
  return selected;
}

/**
 * Dispatches stored identity after current lineage and retained consumer proof checks.
 * Raw credentials are supplied by the caller only after its native child acknowledgement.
 */
export function dispatchNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: DispatchNanoHostHarnessOperationInput,
  admitted: {
    readonly owner: NanoHostHarnessDb;
    readonly participantOwner: NanoHostParticipantOwner;
  }
): NanoHostHarnessCommand | null {
  if (!admitted?.participantOwner)
    throw new Error('Harness P3 settlement requires the admitted SandboxParticipant owner.');
  const owner = admitted?.owner ?? coreDb;
  try {
    const integration = selectNanoHostHarnessDispatch(
      owner,
      input.sandboxIntegrationBindingRef,
      input.sandboxBindingRef
    );
    if (
      !integration ||
      integration.queuedHarnessId === null ||
      isSandboxReleaseRefusalFenced(
        coreDb,
        sandboxReleaseRefusalExecutionId(
          integration.targetId,
          integration.physicalEpoch,
          integration.bindingRef
        )
      )
    ) {
      return null;
    }
    const harness = requireHarnessForIntegration(
      owner,
      input.sandboxIntegrationBindingRef,
      integration.queuedHarnessId
    );
    const receipt = readRetainedHarnessResult(harness);
    if (
      receipt &&
      !receipt.retained.preBindReceipt &&
      readCoreHarnessConsumption(coreDb, {
        harnessBindingRef: harness.harness_binding_ref,
        operationId: receipt.result.operationId,
        sequence: receipt.result.sequence,
        resultFingerprint: receipt.resultFingerprint,
      }) === null
    )
      return null;
    requireConsumedHarnessResult(coreDb, harness, undefined, owner);
    const now = input.now?.() ?? new Date().toISOString();
    if (Date.parse(now) >= Date.parse(harness.updated_at) + NANO_HOST_HARNESS_RESULT_BUDGET_MS) {
      if (
        harness.operation === 'session.inspect' &&
        harness.operation_id &&
        harness.operation_sequence !== null
      )
        withdrawUndispatchedInspection(
          owner,
          harness,
          harness.operation_id,
          harness.operation_sequence,
          now,
          admitted?.participantOwner
        );
      else setHarnessUnknown(owner, harness.harness_instance_id, now);
      return null;
    }
    if (
      harness.operation_sequence !== harness.next_sequence ||
      !harness.operation ||
      !harness.operation_id ||
      !harness.command_body_json ||
      sha256Hex(harness.command_body_json) !== harness.command_fingerprint
    ) {
      throw new Error('NanoHost Harness queued operation is incomplete or corrupt.');
    }
    const operation = harness.operation;
    const durableBody = readJsonObject(harness.command_body_json);
    const body = requireDurableHarnessBody(operation, durableBody);
    // The committed command tuple owns native correlation; a current encoder cannot rename it.
    requireSha256(harness.operation_id, 'recorded operation identity');
    // Steer's original queue admission is exact. The existing live producer rechecks current authority
    // before materializing user text; it must also observe a stale queued target and retain refusal.
    // Marking this reference dispatched grants no native contact without that authenticated producer.
    let sessionCompatibilityKey: string | undefined;
    try {
      sessionCompatibilityKey =
        operation === 'turn.steer'
          ? undefined
          : requireOperationLineage(coreDb, harness, operation, body, owner);
    } catch (error) {
      if (operation !== 'session.inspect' || !body.adoption) throw error;
      withdrawUndispatchedInspection(
        owner,
        harness,
        harness.operation_id,
        harness.operation_sequence,
        now,
        admitted.participantOwner
      );
      return null;
    }
    if (harness.operation === 'turn.start') {
      const attemptId = body.leaseId as string;
      if (admitted) {
        const original = readRetainedNanoHostSubmission(coreDb, attemptId);
        const target = getNanoHostRuntimeTarget(owner, integration.targetId);
        if (!original || !target || !sessionCompatibilityKey)
          throw new Error('NanoHost Harness requires the original admitted submission decision.');
        const { attempt } = original.lease;
        applyNanoHostWorkerSubmission(owner.sqlite, {
          lease: original.lease,
          placement: {
            runtimeTargetId: integration.targetId,
            physicalEpoch: integration.physicalEpoch,
            identityId: target.identityId,
            deploymentId: target.deploymentId,
            workspaceId: attempt.workspaceId,
            threadId: attempt.threadId,
            agentSessionId: attempt.agentSessionId,
          },
          sessionCompatibilityKey,
          command: {
            harnessInstanceId: harness.harness_instance_id,
            operationId: harness.operation_id,
            sequence: harness.operation_sequence,
          },
          observedAt: now,
        });
      } else {
        const lease = coreDb.sqlite
          .prepare(
            'SELECT binding_ref AS bindingRef FROM scheduler_execution_attempts WHERE attempt_id = ?'
          )
          .get(attemptId) as { readonly bindingRef: string } | undefined;
        if (!lease) throw new Error('NanoHost Harness Turn lease is missing.');
        bindNanoHostAttemptRouteTokenHashes(coreDb, {
          attemptId,
          ...(input.now ? { now: input.now } : {}),
          sandboxBindingRef: lease.bindingRef,
          workerCapabilityTokenHash: requireSha256(
            durableBody.capabilityTokenHash,
            'capability token hash'
          ),
          workerControlTokenHash: requireSha256(
            durableBody.workerControlTokenHash,
            'worker control token hash'
          ),
          workerInferenceTokenHash: requireSha256(
            durableBody.inferenceTokenHash,
            'inference token hash'
          ),
        });
      }
    }
    if (harness.operation === 'session.open') {
      const bound = owner.sqlite
        .prepare(
          `UPDATE agent_session_runtime_bindings
           SET inference_loopback_credential_digest = ?, capability_loopback_credential_digest = ?,
               updated_at = ?
           WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?
             AND agent_session_id = ? AND lifecycle_state = 'opening'
             AND inference_loopback_credential_digest IS NULL
             AND capability_loopback_credential_digest IS NULL`
        )
        .run(
          requireSha256(
            durableBody.inferenceLoopbackCredentialHash,
            'inference loopback credential hash'
          ),
          requireSha256(
            durableBody.capabilityLoopbackCredentialHash,
            'capability loopback credential hash'
          ),
          now,
          body.agentSessionRuntimeBindingId,
          harness.harness_instance_id,
          body.agentSessionId
        );
      if (bound.changes !== 1) {
        throw new Error('NanoHost AgentSession loopback credentials were already delivered.');
      }
    }
    const update = owner.sqlite
      .prepare(
        `UPDATE harness_instance_records
         SET operation_state = 'dispatched', result_json = NULL, result_fingerprint = NULL,
             updated_at = ?
         WHERE harness_instance_id = ? AND operation_state = 'queued'
           AND operation_id = ? AND operation_sequence = ? AND next_sequence = ?`
      )
      .run(
        now,
        harness.harness_instance_id,
        harness.operation_id,
        harness.next_sequence,
        harness.next_sequence
      );
    if (update.changes !== 1)
      throw new Error('NanoHost Harness operation changed before dispatch.');

    return {
      body: durableBody,
      harnessInstanceId: harness.harness_instance_id,
      operation: harness.operation,
      operationId: harness.operation_id,
      schemaVersion: 2,
      sequence: harness.next_sequence,
    };
  } catch (error) {
    throw error;
  }
}

/** Expires one exact queued command before it can be delivered. */
export function expireNanoHostHarnessQueuedOperation(
  owner: NanoHostHarnessDb,
  input: ExpireNanoHostHarnessQueuedOperationInput,
  participantOwner: NanoHostParticipantOwner
): void {
  if (!participantOwner)
    throw new Error('Harness P3 settlement requires the admitted SandboxParticipant owner.');
  try {
    const harness = requireHarnessByBinding(owner, input.harnessBindingRef);
    const expected = input.expectedInspection;
    const dispatchedPreBind =
      !!expected &&
      harness.operation_state === 'dispatched' &&
      harness.operation === 'session.inspect' &&
      !!readJsonObject(harness.command_body_json ?? '{}').adoption;
    if (harness.operation_state !== 'queued' && !dispatchedPreBind) {
      throw new Error('NanoHost Harness enqueue expiry does not match a queued operation.');
    }
    if (
      isRc2SandboxIngressSealed(owner, harness.sandbox_runtime_id) &&
      !(
        harness.operation === 'session.close' &&
        readWarmClosingParticipant(
          owner,
          harness.harness_instance_id,
          requireHarnessCloseCommand(harness)
        )
      )
    )
      throw new Error(
        'Sealed NanoHost Harness expiry requires the original Workspace no-send acknowledgement.'
      );
    if (expected) {
      withdrawUndispatchedInspection(
        owner,
        harness,
        expected.operationId,
        expected.sequence,
        input.timestamp,
        participantOwner
      );
      return;
    }
    setHarnessUnknown(owner, harness.harness_instance_id, input.timestamp);
  } catch (error) {
    throw error;
  }
}

/** Withdraws the original inspection before its first handoff through the P3 slot owner. */
function withdrawUndispatchedInspection(
  owner: NanoHostHarnessDb,
  harness: HarnessRow,
  operationId: string,
  sequence: number,
  timestamp: string,
  participantOwner?: NanoHostParticipantOwner
): void {
  if (!participantOwner) {
    throw new Error('Harness P3 settlement requires the admitted SandboxParticipant owner.');
  }
  participantOwner.withdrawP3Inspection(owner.sqlite, {
    harnessInstanceId: harness.harness_instance_id,
    operationId,
    sequence,
    firstCarriage: true,
    reason: 'undispatched_inspection_expiry',
    timestamp,
  });
}

/**
 * Settles one exact dispatched result, or acknowledges the identical prior result
 * while that receipt is still retained in settled or queued state.
 *
 * @returns `settled` on the first durable settlement, `replayed` when the exact
 *   prior result is acknowledged without mutation.
 */
export function settleNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: SettleNanoHostHarnessOperationInput,
  admittedOwner: NanoHostHarnessDb | undefined,
  participantOwner: NanoHostParticipantOwner
): 'settled' | 'replayed' {
  if (!participantOwner)
    throw new Error('Harness P3 settlement requires the admitted SandboxParticipant owner.');
  input = { ...input, result: HarnessResultEnvelopeReaderSchema.parse(input.result) };
  const owner = admittedOwner ?? coreDb;
  if (admittedOwner && !owner.sqlite.inTransaction)
    throw new Error('NanoHost Harness settlement requires the admitted writer transaction.');

  try {
    const harness = requireHarnessForIntegration(
      owner,
      input.sandboxIntegrationBindingRef,
      input.result.harnessInstanceId
    );
    // Verify the retained representation before parsing or comparing a descriptive view.
    if (harness.result_json && sha256Hex(harness.result_json) !== harness.result_fingerprint)
      throw new Error('NanoHost Harness retained result fingerprint conflicts.');
    const retained = harness.result_json ? readJsonObject(harness.result_json) : null;
    const isPriorReceipt =
      retained != null &&
      ['idle', 'settled', 'queued'].includes(harness.operation_state) &&
      retained.operationId === input.result.operationId &&
      retained.disposition !== 'unknown';
    if (isPriorReceipt && retained) {
      const receipt = HarnessResultEnvelopeReaderSchema.parse(retained);
      // A queued or withdrawn successor leaves the predecessor's receipt without operation provenance.
      // Every plausible reader must see an unchanged core.
      const candidates =
        harness.operation_state === 'queued' || harness.operation_state === 'idle'
          ? NANO_HOST_HARNESS_OPERATIONS.filter((candidate) => {
              try {
                requireHarnessResult(candidate, receipt, harness.max_active_turns);
                return true;
              } catch {
                return false;
              }
            })
          : harness.operation
            ? [harness.operation]
            : [];
      if (candidates.length === 0)
        throw new Error(
          'NanoHost Harness result replay conflicts with unmatched retained operation.'
        );
      for (const operation of candidates) {
        let identical = false;
        try {
          identical =
            canonicalJson(
              requireHarnessResult(
                operation,
                receipt,
                harness.max_active_turns
              ) as unknown as Record<string, unknown>
            ) ===
            canonicalJson(
              requireHarnessResult(
                operation,
                input.result,
                harness.max_active_turns
              ) as unknown as Record<string, unknown>
            );
        } catch {
          // Reader refusal is a replay conflict, just like a changed normalized core.
        }
        if (!identical)
          throw new Error('NanoHost Harness result replay conflicts with the settled result.');
      }

      return 'replayed';
    } else if (harness.operation) {
      input = {
        ...input,
        result: requireHarnessResult(harness.operation, input.result, harness.max_active_turns),
      };
    }
    if (harness.operation_state === 'settled') {
      throw new Error('NanoHost Harness result replay conflicts with the settled result.');
    }
    if (
      !['dispatched', 'unknown'].includes(harness.operation_state) ||
      harness.operation_id !== input.result.operationId ||
      harness.operation_sequence !== input.result.sequence ||
      !harness.operation
    ) {
      throw new Error('NanoHost Harness result does not match the dispatched operation.');
    }
    const closing = harness.operation === 'session.close';
    const command = closing ? requireHarnessCloseCommand(harness) : null;
    const consumerContext = command
      ? readHarnessConsumerContext(owner, harness, command)
      : undefined;
    if (command) {
      const key = idleHarnessConsumptionKey(harness, input.result);
      const consumer = idleHarnessConsumer(coreDb, owner, harness, command);
      if (admittedOwner) {
        if (readCoreHarnessConsumption(coreDb, key) !== consumer)
          throw new Error('NanoHost idle close requires its original Core deciding writer.');
      } else if (consumer !== null) {
        recordCoreHarnessConsumption(coreDb, key, consumer, input.timestamp);
      }
    }
    const commandBody = readJsonObject(harness.command_body_json ?? '{}');
    const preBindReceipt =
      harness.operation === 'session.inspect' ? commandBody.adoption : undefined;
    const resultJson = canonicalJson({
      ...input.result,
      ...(consumerContext ? { consumerContext } : {}),
      ...(preBindReceipt ? { preBindReceipt } : {}),
    });
    if (
      input.result.disposition === 'refused' &&
      input.result.body.reasonCode === 'cleanup_required'
    ) {
      // Admission stops here. Sandbox cleanup stays clean so the live owner can issue the first
      // wider delete; an unknown fence would skip that delete.
      drainNanoHostHarnessAdmissionInTransaction(owner, {
        harnessBindingRef: harness.harness_binding_ref,
        timestamp: input.timestamp,
      });
    }
    const settlementOwner = participantOwner;
    if (input.result.disposition === 'unknown' && harness.operation_state !== 'unknown') {
      setHarnessUnknown(owner, harness.harness_instance_id, input.timestamp);
      const unknownOutcome = settlementOwner.settleP3Operation(owner.sqlite, {
        harnessInstanceId: harness.harness_instance_id,
        operationId: input.result.operationId,
        sequence: input.result.sequence,
        resultJson,
        resultFingerprint: sha256Hex(resultJson),
        timestamp: input.timestamp,
      });
      if (unknownOutcome === 'replayed') return 'replayed';
    } else {
      const lateSuccess =
        input.result.disposition === 'succeeded' &&
        (harness.operation_state === 'dispatched' || harness.operation_state === 'unknown');
      const namedBinding = typeof commandBody.agentSessionRuntimeBindingId === 'string';
      const projectsWithoutBinding =
        harness.operation === 'turn.steer' || harness.operation === 'harness.drain';
      if (lateSuccess && !preBindReceipt && (namedBinding || projectsWithoutBinding)) {
        projectSuccessfulResult(
          owner,
          harness,
          input.result.body,
          sha256Hex(resultJson),
          input.timestamp,
          participantOwner
        );
      }
      const settledOutcome = settlementOwner.settleP3Operation(owner.sqlite, {
        harnessInstanceId: harness.harness_instance_id,
        operationId: input.result.operationId,
        sequence: input.result.sequence,
        resultJson,
        resultFingerprint: sha256Hex(resultJson),
        timestamp: input.timestamp,
      });
      if (settledOutcome === 'replayed') return 'replayed';
      const digest = input.result.body.nativeHandleDigest;
      if (
        lateSuccess &&
        !preBindReceipt &&
        (harness.operation === 'session.open' || harness.operation === 'session.inspect') &&
        typeof commandBody.agentSessionRuntimeBindingId === 'string' &&
        input.result.body.nativeHandleState === 'ready' &&
        typeof digest === 'string'
      )
        recordSandboxTurnSession(owner.sqlite, {
          harnessInstanceId: harness.harness_instance_id,
          bindingId: commandBody.agentSessionRuntimeBindingId,
          digest,
          resultFingerprint: sha256Hex(resultJson),
          timestamp: input.timestamp,
        });
    }
  } catch (error) {
    throw error;
  }
  return 'settled';
}

/** Marks one exact dispatched operation unknown and drains the Harness before capacity returns. */
export function markNanoHostHarnessOperationUnknown(
  owner: NanoHostHarnessDb,
  input: MarkNanoHostHarnessOperationUnknownInput
): void {
  requireSha256(input.operationId, 'Harness operation id');

  try {
    const harness = requireHarnessByBinding(owner, input.harnessBindingRef);
    if (harness.operation_state !== 'dispatched' || harness.operation_id !== input.operationId) {
      throw new Error('NanoHost Harness unknown result does not match a dispatched operation.');
    }
    setHarnessUnknown(owner, harness.harness_instance_id, input.timestamp);
  } catch (error) {
    throw error;
  }
}

/** Projects operation-specific success without giving a Harness result product terminal authority. */
function projectSuccessfulResult(
  owner: NanoHostHarnessDb,
  harness: HarnessRow,
  body: Readonly<Record<string, unknown>>,
  resultFingerprint: string,
  timestamp: string,
  participantOwner?: NanoHostParticipantOwner
): void {
  const command = readJsonObject(harness.command_body_json ?? '{}');
  if (harness.operation === 'turn.steer') {
    if (
      body.state !== 'accepted' ||
      body.turnId !== command.turnId ||
      body.inputItemId !== command.inputItemId ||
      body.inputDigest !== command.inputDigest
    )
      throw new Error('NanoHost steer acceptance conflicts with its exact original command.');
    // A late acknowledgement describes the original work. It changes no binding, Turn or terminal state.
    return;
  }
  const bindingId = command.agentSessionRuntimeBindingId;
  if (typeof bindingId !== 'string') {
    if (harness.operation === 'harness.drain') {
      owner.sqlite
        .prepare(
          "UPDATE harness_instance_records SET drain_state = 'draining' WHERE harness_instance_id = ?"
        )
        .run(harness.harness_instance_id);
      return;
    }
    throw new Error('NanoHost Harness operation has no AgentSession binding.');
  }
  const retainedBinding = owner.sqlite
    .prepare(`SELECT schema_version AS schemaVersion FROM agent_session_runtime_bindings
    WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`)
    .get(bindingId, harness.harness_instance_id);
  if (retainedBinding) readRetainedV1(retainedBinding, () => retainedBinding);
  if (harness.operation === 'session.close') {
    const warm = readWarmClosingParticipant(owner, harness.harness_instance_id, command);
    if (warm) {
      if (body.childState !== 'absent')
        throw new Error('Warm member close must prove the original child stopped.');
      if (!participantOwner) {
        throw new Error('Harness P3 settlement requires the admitted SandboxParticipant owner.');
      }
      participantOwner.closeParticipant(owner.sqlite, {
        sandboxRuntimeId: warm.incarnationId,
        participantId: warm.id,
        phase: 'dispose',
        cover: {
          kind: 'exact-member',
          originalKey: `p3-settle:${harness.harness_instance_id}:${harness.operation_id}`,
          sequence: harness.operation_sequence!,
          digest: `sha256:${resultFingerprint}`,
          outputDispositionRefs: [`participant-output:${warm.id}`],
        },
        timestamp,
      });
    }
    const removed = owner.sqlite
      .prepare(
        `DELETE FROM agent_session_runtime_bindings
         WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?
         RETURNING current_turn_id AS currentTurnId`
      )
      .get(bindingId, harness.harness_instance_id) as { currentTurnId: string | null } | undefined;
    if (!removed) {
      throw new Error('NanoHost AgentSession close binding is missing.');
    }
    // A failed Turn inspection can leave the binding holding its Turn slot until this close.
    const releasedTurns = removed.currentTurnId === null ? 0 : 1;
    const released = owner.sqlite
      .prepare(
        `UPDATE harness_instance_records
         SET open_session_count = open_session_count - 1, active_turn_count = active_turn_count - ?,
             drain_state = CASE WHEN ?=1 THEN 'accepting' ELSE drain_state END
         WHERE harness_instance_id = ? AND open_session_count > 0 AND active_turn_count >= ?`
      )
      .run(releasedTurns, Number(!!warm), harness.harness_instance_id, releasedTurns);
    if (released.changes !== 1) {
      throw new Error('NanoHost AgentSession close capacity changed concurrently.');
    }
    return;
  }
  // An interrupt proves cancellation only. The Turn keeps its occupancy and lineage until a
  // later terminal inspection proves the clean barrier, or `session.close` or wider cleanup
  // proves release.
  if (harness.operation === 'turn.interrupt') {
    return;
  }
  const nativeHandleState = body.nativeHandleState;
  const nativeHandleDigest = body.nativeHandleDigest;
  const bindingState = owner.sqlite
    .prepare(
      `SELECT lifecycle_state AS lifecycleState FROM agent_session_runtime_bindings
       WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`
    )
    .get(bindingId, harness.harness_instance_id) as { readonly lifecycleState: string } | undefined;
  if (!bindingState) {
    throw new Error('NanoHost Harness result binding is missing.');
  }
  if (harness.operation === 'turn.start') {
    const started = owner.sqlite
      .prepare(
        `UPDATE agent_session_runtime_bindings
         SET lifecycle_state = 'active', current_turn_id = ?, current_attempt_id = ?, native_environment_applied = 1,
             native_handle_state = ?, native_handle_digest = ?,
             next_turn_sequence = next_turn_sequence + 1, updated_at = ?
         WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?
           AND lifecycle_state IN ('open', 'opening') AND next_turn_sequence = ?`
      )
      .run(
        command.turnId,
        command.leaseId,
        nativeHandleState,
        nativeHandleDigest,
        timestamp,
        bindingId,
        harness.harness_instance_id,
        command.turnSequence
      );
    const occupied = owner.sqlite
      .prepare(
        'UPDATE harness_instance_records SET active_turn_count = active_turn_count + 1 WHERE harness_instance_id = ? AND active_turn_count < max_active_turns'
      )
      .run(harness.harness_instance_id);
    if (started.changes !== 1 || occupied.changes !== 1) {
      throw new Error('NanoHost Harness active-Turn capacity changed before start settlement.');
    }
    return;
  }
  // A resident host keeps running after its Turn, so the Turn barrier is the binding leaving
  // `active` with clean disposable state: settled `open`, or `failed` because the host ended.
  // A failed binding without clean state keeps its Turn slot until `session.close`.
  if (
    harness.operation === 'session.inspect' &&
    bindingState.lifecycleState === 'active' &&
    body.cleanupState === 'clean' &&
    (body.state === 'open' || body.state === 'failed')
  ) {
    const inspected = owner.sqlite
      .prepare(
        `UPDATE agent_session_runtime_bindings
         SET lifecycle_state = ?, current_turn_id = NULL, current_attempt_id = NULL,
             native_handle_state = ?, native_handle_digest = ?, cleanup_state = 'clean', updated_at = ?
         WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`
      )
      .run(
        body.state,
        nativeHandleState,
        nativeHandleDigest,
        timestamp,
        bindingId,
        harness.harness_instance_id
      );
    const released = owner.sqlite
      .prepare(
        'UPDATE harness_instance_records SET active_turn_count = active_turn_count - 1 WHERE harness_instance_id = ? AND active_turn_count > 0'
      )
      .run(harness.harness_instance_id);
    if (inspected.changes !== 1 || released.changes !== 1) {
      throw new Error('NanoHost Harness terminal inspection capacity changed concurrently.');
    }
    return;
  }
  owner.sqlite
    .prepare(
      `UPDATE agent_session_runtime_bindings
       SET lifecycle_state = ?, native_handle_state = ?, native_handle_digest = ?, updated_at = ?
       WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`
    )
    .run(
      harness.operation === 'session.open' ? 'open' : body.state,
      nativeHandleState,
      nativeHandleDigest,
      timestamp,
      bindingId,
      harness.harness_instance_id
    );
}

/** Validates operation lineage against the current binding and Turn lease owners. */
function requireOperationLineage(
  coreDb: CoreDb,
  harness: HarnessRow,
  operation: NanoHostHarnessOperation,
  body: Readonly<Record<string, unknown>>,
  owner: NanoHostHarnessDb
): string | undefined {
  if (operation === 'harness.drain') {
    return;
  }
  const preBind =
    operation === 'session.inspect' && body.adoption !== undefined
      ? HarnessCommandBodySchemas['session.inspect'].parse(body).adoption
      : undefined;
  const binding = owner.sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, agent_session_id AS agentSessionId, workspace_id AS workspaceId,
              thread_id AS threadId, lifecycle_state AS lifecycleState,
              current_turn_id AS currentTurnId, current_attempt_id AS currentAttemptId,
              next_turn_sequence AS nextTurnSequence, native_environment_json AS nativeEnvironment,
              agent_session_compatibility_key AS compatibilityKey,
              EXISTS(SELECT 1 FROM sandbox_participants p
                JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
                JOIN nanohost_runtime_targets t ON t.target_id=s.runtime_target_id
                WHERE p.participant_id=? AND p.harness_instance_id=b.harness_instance_id
                  AND p.agent_session_id=b.agent_session_id AND p.state='claimed'
                  AND p.agent_session_runtime_binding_id=b.agent_session_runtime_binding_id
                  AND p.workspace_id=b.workspace_id AND s.origin_physical_epoch=?
                  AND s.membership_revision=? AND s.whole_retirement_pinned=0
                  AND s.lifecycle_state='open' AND s.drain_state='accepting'
                  AND t.ready=1 AND t.predecessor_fenced=1
                  AND t.physical_epoch=s.origin_physical_epoch AND t.connection_generation=?
              ) AS eligiblePreBind
       FROM agent_session_runtime_bindings b
       WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`
    )
    .get(
      preBind?.participantId ?? null,
      preBind?.physicalEpoch ?? null,
      preBind?.membershipRevision ?? null,
      preBind?.connectionGeneration ?? null,
      body.agentSessionRuntimeBindingId,
      harness.harness_instance_id
    ) as
    | {
        readonly schemaVersion: unknown;
        readonly agentSessionId: string;
        readonly currentAttemptId: string | null;
        readonly currentTurnId: string | null;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly lifecycleState: string;
        readonly nextTurnSequence: number;
        readonly nativeEnvironment: string | null;
        readonly compatibilityKey: string;
        readonly eligiblePreBind: 0 | 1;
      }
    | undefined;
  if (binding) readRetainedV1(binding, () => binding);
  if (!binding || binding.agentSessionId !== body.agentSessionId) {
    throw new Error('NanoHost Harness AgentSession binding lineage conflicts.');
  }
  if (operation === 'session.open') {
    const expected =
      binding.nativeEnvironment === null
        ? null
        : NativeEnvironmentRecordSchema.parse(JSON.parse(binding.nativeEnvironment)).values;
    if (
      (expected === null) !== (body.nativeEnvironment === undefined) ||
      (expected !== null &&
        canonicalNativeEnvironment(expected) !==
          canonicalNativeEnvironment(body.nativeEnvironment as Record<string, string>))
    )
      throw new Error('NanoHost public native environment conflicts with the exact binding.');
  }
  if (operation === 'turn.interrupt' || operation === 'turn.steer') {
    if (
      harness.active_turn_count < 1 ||
      binding.lifecycleState !== 'active' ||
      binding.currentTurnId !== body.turnId ||
      binding.currentAttemptId !== body.leaseId
    ) {
      throw new Error('NanoHost Harness interrupt conflicts with the active Turn binding.');
    }
    const lease = coreDb.sqlite
      .prepare(
        `SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId,
                agent_session_id AS agentSessionId, input_ref AS inputRef,
                phase
         FROM scheduler_execution_attempts WHERE attempt_id = ?`
      )
      .get(body.leaseId) as
      | {
          readonly agentSessionId: string;
          readonly inputRef: string;
          readonly phase: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly workspaceId: string;
        }
      | undefined;
    const acceptedFinal = lease
      ? owner.sqlite
          .prepare(
            `SELECT 1 FROM worker_control_records
             WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
               AND agent_session_id = ? AND package_snapshot_id = ?
               AND operation = 'final_status' LIMIT 1`
          )
          .get(
            lease.workspaceId,
            lease.threadId,
            lease.turnId,
            lease.agentSessionId,
            lease.inputRef
          )
      : null;
    // The immutable backend session preserves the admitted AEP after a sibling replaces
    // the Harness command cell. Keep the same exact-package guard, not a last-command guess.
    const launch = owner.sqlite
      .prepare(`
      SELECT package_snapshot_id AS packageSnapshotId FROM worker_backend_sessions
      WHERE attempt_id = ? AND agent_session_id = ? AND workspace_id = ? AND thread_id = ? AND turn_id = ?
    `)
      .get(body.leaseId, body.agentSessionId, binding.workspaceId, binding.threadId, body.turnId) as
      | { packageSnapshotId: string }
      | undefined;
    if (
      !lease ||
      !(operation === 'turn.steer'
        ? lease.phase === 'open'
        : ['open', 'closing'].includes(lease.phase)) ||
      lease.workspaceId !== binding.workspaceId ||
      lease.threadId !== binding.threadId ||
      lease.turnId !== body.turnId ||
      lease.agentSessionId !== body.agentSessionId ||
      launch?.packageSnapshotId !== lease.inputRef ||
      acceptedFinal ||
      (operation === 'turn.steer' &&
        (body.workspaceId !== binding.workspaceId ||
          body.threadId !== binding.threadId ||
          body.packageSnapshotId !== lease.inputRef ||
          body.turnSequence !== binding.nextTurnSequence - 1))
    ) {
      throw new Error('NanoHost Harness interrupt conflicts with the live lease lineage.');
    }
    return;
  }
  if (preBind) {
    const admission = requireSchedulerAdmissionEntry(coreDb, preBind.admissionRef, {
      workspaceId: binding.workspaceId,
    });
    if (
      binding.eligiblePreBind !== 1 ||
      admission.backendId !== 'nanohost' ||
      !['queued', 'admitted'].includes(admission.status) ||
      binding.lifecycleState !== 'open' ||
      binding.currentAttemptId !== null ||
      binding.currentTurnId !== null
    )
      throw new Error('NanoHost pre-bind inspection no longer matches its original idle member.');
    return;
  }
  if (operation !== 'turn.start') {
    return;
  }
  // A queued/dispatched start reserves aggregate capacity before its native result arrives.
  // Other Harnesses have independent command cells but share this one Sandbox bound.
  const aggregate = owner.sqlite
    .prepare(`
    SELECT s.max_active_turns AS capacity,
           SUM(h.active_turn_count + CASE
             WHEN h.harness_instance_id <> ? AND h.operation = 'turn.start'
                  AND h.operation_state IN ('queued', 'dispatched') THEN 1 ELSE 0 END) AS occupied
    FROM sandbox_runtime_records s JOIN harness_instance_records h
      ON h.sandbox_runtime_id = s.sandbox_runtime_id
    WHERE s.sandbox_runtime_id = ? GROUP BY s.sandbox_runtime_id
  `)
    .get(harness.harness_instance_id, harness.sandbox_runtime_id) as {
    capacity: number;
    occupied: number;
  };
  if (aggregate.occupied >= aggregate.capacity) {
    throw Object.assign(new Error('NanoHost Sandbox active-Turn capacity is exhausted.'), {
      reasonCode: 'busy',
      exhaustedBound: 'sandbox.activeTurns',
    });
  }
  if (
    harness.active_turn_count >= harness.max_active_turns ||
    binding.workspaceId !== body.workspaceId ||
    binding.threadId !== body.threadId ||
    binding.nextTurnSequence !== body.turnSequence ||
    !['open', 'opening'].includes(binding.lifecycleState)
  ) {
    throw new Error('NanoHost Harness Turn admission conflicts with binding or capacity.');
  }
  const lease = coreDb.sqlite
    .prepare(
      `SELECT workspace_id AS workspaceId, thread_id AS threadId, turn_id AS turnId,
              agent_session_id AS agentSessionId, input_ref AS inputRef,
              phase
       FROM scheduler_execution_attempts WHERE attempt_id = ?`
    )
    .get(body.leaseId) as
    | {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly agentSessionId: string;
        readonly inputRef: string;
        readonly phase: string;
      }
    | undefined;
  if (
    !lease ||
    lease.phase !== 'open' ||
    lease.workspaceId !== body.workspaceId ||
    lease.threadId !== body.threadId ||
    lease.turnId !== body.turnId ||
    lease.agentSessionId !== body.agentSessionId ||
    lease.inputRef !== body.packageSnapshotId
  ) {
    throw new Error('NanoHost Harness Turn lease lineage conflicts.');
  }
  return binding.compatibilityKey;
}

/** Returns the queued instruction after checking its closed credential-digest extension. */
function requireDurableHarnessBody(
  operation: NanoHostHarnessOperation,
  durableBody: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const body = { ...durableBody };
  const digestNames =
    operation === 'turn.start'
      ? ['capabilityTokenHash', 'inferenceTokenHash', 'workerControlTokenHash']
      : operation === 'session.open'
        ? ['capabilityLoopbackCredentialHash', 'inferenceLoopbackCredentialHash']
        : [];
  const digests = digestNames.map((name) => {
    const digest = requireSha256(body[name], name);
    delete body[name];
    return digest;
  });
  if (new Set(digests).size !== digests.length)
    throw new Error('NanoHost Harness credential digests must be distinct.');
  return requireHarnessOperationBody(operation, body);
}

/** Redacts the exact wire schema before credentials can enter durable command bytes. */
function redactHarnessWireBody(
  operation: NanoHostHarnessOperation,
  value: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const parsed = (
    operation === 'turn.steer'
      ? HarnessQueuedCommandBodySchemas[operation]
      : HarnessCommandBodySchemas[operation]
  ).safeParse(value);
  if (!parsed.success) throw new Error(`NanoHost ${operation} prepared wire body is invalid.`);
  const body: Record<string, unknown> = { ...parsed.data };
  if (operation === 'turn.start') {
    body.capabilityTokenHash = hashWorkerRouteToken(
      requireRouteToken(body.capabilityToken as string)
    );
    body.inferenceTokenHash = hashWorkerRouteToken(
      requireRouteToken(body.inferenceToken as string)
    );
    body.workerControlTokenHash = hashWorkerRouteToken(
      requireRouteToken(body.workerControlToken as string)
    );
    delete body.capabilityToken;
    delete body.inferenceToken;
    delete body.workerControlToken;
  } else if (operation === 'session.open') {
    // Hash the encoded 43 UTF-8 bytes, exactly as the collection scanner compares its windows.
    body.capabilityLoopbackCredentialHash = sha256Hex(
      requireRouteToken(body.capabilityLoopbackCredential as string)
    );
    body.inferenceLoopbackCredentialHash = sha256Hex(
      requireRouteToken(body.inferenceLoopbackCredential as string)
    );
    delete body.capabilityLoopbackCredential;
    delete body.inferenceLoopbackCredential;
  }
  requireDurableHarnessBody(operation, body);
  return body;
}

/** Derives identity from current binding, exact sequence and redacted instruction. */
function harnessOperationId(
  harness: HarnessRow,
  operation: NanoHostHarnessOperation,
  sequence: number,
  body: Readonly<Record<string, unknown>>
): string {
  return sha256Hex(
    canonicalJson({ body, harnessBindingRef: harness.harness_binding_ref, operation, sequence })
  );
}

/** Reads immutable normalized result bytes; consumer progress belongs only to the Core journal. */
function readRetainedHarnessResult(harness: HarnessRow): {
  readonly retained: Record<string, unknown>;
  readonly result: NanoHostHarnessResult;
  readonly resultFingerprint: string;
} | null {
  if (harness.result_json === null) {
    if (harness.result_fingerprint !== null)
      throw new Error('NanoHost Harness result fingerprint has no receipt.');
    return null;
  }
  if (sha256Hex(harness.result_json) !== harness.result_fingerprint)
    throw new Error('NanoHost Harness retained result fingerprint conflicts.');
  const retained = readJsonObject(harness.result_json);
  const original = { ...retained };
  delete original.consumerContext;
  const result = HarnessResultEnvelopeReaderSchema.parse(original);
  if (result.harnessInstanceId !== harness.harness_instance_id)
    throw new Error('NanoHost Harness retained result owner conflicts.');
  return { retained, result, resultFingerprint: sha256Hex(canonicalJson(original)) };
}

/** The two existing consumer authorities; Core never invents a Workspace transaction. */
const harnessConsumerSchema = z.union([
  z
    .object({
      workspaceId: z.string().min(1).max(512),
      turnId: z.string().min(1).max(512),
      executionId: z.string().min(1).max(512),
      stepId: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      workspaceId: z.string().min(1).max(512),
      threadId: z.string().min(1).max(512),
      agentSessionId: z.string().min(1).max(512),
      agentSessionRuntimeBindingId: z.string().min(1).max(512),
    })
    .strict(),
]);

/**
 * Reads positive idle Core binding authority under AgentSession Core and DX receipt consumption.
 * Missing binding or any open/closing attempt supplies no idle authority. Historical Turns and
 * process-local callback presence cannot establish this Core lifecycle owner.
 */
export function readNanoHostIdleCloseAuthority(
  coreDb: CoreDb,
  input: {
    readonly harnessInstanceId: string;
    readonly harnessBindingRef: string;
    readonly agentSessionId: string;
    readonly agentSessionRuntimeBindingId: string;
  },
  owner: NanoHostHarnessDb = coreDb
): {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly agentSessionId: string;
  readonly agentSessionRuntimeBindingId: string;
} | null {
  const harness = requireHarnessByBinding(owner, input.harnessBindingRef);
  if (harness.harness_instance_id !== input.harnessInstanceId)
    throw new Error('NanoHost idle close Harness binding conflicts.');
  const binding = owner.sqlite
    .prepare(`SELECT schema_version AS schemaVersion, workspace_id AS workspaceId,
      thread_id AS threadId, agent_session_id AS agentSessionId, lifecycle_state AS lifecycleState,
      current_turn_id AS currentTurnId, current_attempt_id AS currentAttemptId
      FROM agent_session_runtime_bindings
      WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`)
    .get(input.agentSessionRuntimeBindingId, harness.harness_instance_id) as
    | {
        schemaVersion: unknown;
        workspaceId: string;
        threadId: string;
        agentSessionId: string;
        lifecycleState: string;
        currentTurnId: string | null;
        currentAttemptId: string | null;
      }
    | undefined;
  if (!binding) return null;
  readRetainedV1(binding, () => binding);
  if (binding.agentSessionId !== input.agentSessionId)
    throw new Error('NanoHost idle close AgentSession binding conflicts.');
  if (
    binding.currentTurnId !== null ||
    binding.currentAttemptId !== null ||
    !['opening', 'open', 'failed'].includes(binding.lifecycleState)
  )
    return null;
  const attempts = coreDb.sqlite
    .prepare(`SELECT schema_version AS schemaVersion, phase FROM scheduler_execution_attempts
      WHERE agent_session_id = ?`)
    .all(binding.agentSessionId) as { schemaVersion: unknown; phase: string }[];
  for (const attempt of attempts) {
    readRetainedV1(attempt, () => attempt);
    if (!['open', 'closing', 'closed'].includes(attempt.phase))
      throw new Error('NanoHost idle close attempt phase is invalid.');
    if (attempt.phase !== 'closed') return null;
  }
  return {
    workspaceId: requireIdentity(binding.workspaceId, 'idle Workspace'),
    threadId: requireIdentity(binding.threadId, 'idle Thread'),
    agentSessionId: binding.agentSessionId,
    agentSessionRuntimeBindingId: input.agentSessionRuntimeBindingId,
  };
}

/** Inspects the original dispatched idle close before the pinned Core writer acknowledges it. */
export function inspectNanoHostIdleCloseConsumption(
  coreDb: CoreDb,
  input: SettleNanoHostHarnessOperationInput,
  owner: NanoHostHarnessDb
) {
  const incoming = HarnessResultEnvelopeReaderSchema.parse(input.result);
  const harness = requireHarnessForIntegration(
    owner,
    input.sandboxIntegrationBindingRef,
    incoming.harnessInstanceId
  );
  if (
    harness.operation !== 'session.close' ||
    harness.operation_state !== 'dispatched' ||
    harness.operation_id !== incoming.operationId ||
    harness.operation_sequence !== incoming.sequence
  )
    return null;
  const command = requireHarnessCloseCommand(harness);
  const result = requireHarnessResult('session.close', incoming, harness.max_active_turns);
  const consumer = idleHarnessConsumer(coreDb, owner, harness, command);
  return consumer === null ? null : { key: idleHarnessConsumptionKey(harness, result), consumer };
}

/** Validates the close command retained by the same dispatch slot. */
function requireHarnessCloseCommand(harness: HarnessRow) {
  if (
    !harness.command_body_json ||
    sha256Hex(harness.command_body_json) !== harness.command_fingerprint
  )
    throw new Error('NanoHost close command fingerprint conflicts before Core consumption.');
  const command = requireDurableHarnessBody(
    'session.close',
    readJsonObject(harness.command_body_json)
  );
  requireSha256(harness.operation_id, 'recorded close operation identity');
  return command;
}

function idleHarnessConsumer(
  coreDb: CoreDb,
  owner: NanoHostHarnessDb,
  harness: HarnessRow,
  command: Readonly<Record<string, unknown>>
): string | null {
  const receipt = readNanoHostIdleCloseAuthority(
    coreDb,
    {
      harnessInstanceId: harness.harness_instance_id,
      harnessBindingRef: harness.harness_binding_ref,
      agentSessionId: requireIdentity(command.agentSessionId, 'close AgentSession'),
      agentSessionRuntimeBindingId: requireIdentity(
        command.agentSessionRuntimeBindingId,
        'close binding'
      ),
    },
    owner
  );
  return receipt === null ? null : canonicalJson(receipt);
}

function idleHarnessConsumptionKey(harness: HarnessRow, result: NanoHostHarnessResult) {
  return {
    harnessBindingRef: harness.harness_binding_ref,
    operationId: result.operationId,
    sequence: result.sequence,
    resultFingerprint: sha256Hex(canonicalJson(result as unknown as Record<string, unknown>)),
  };
}

/** Captures the existing exact Core receiver before its original close is queued. */
export function readNanoHostHarnessCloseReceiver(
  coreDb: CoreDb,
  input: {
    readonly harnessInstanceId: string;
    readonly harnessBindingRef: string;
    readonly agentSessionId: string;
    readonly agentSessionRuntimeBindingId: string;
  },
  owner?: NanoHostHarnessDb
): { readonly workspaceId: string; readonly threadId: string } {
  const command = requireDurableHarnessBody('session.close', {
    agentSessionId: input.agentSessionId,
    agentSessionRuntimeBindingId: input.agentSessionRuntimeBindingId,
  });
  const read = (owner: NanoHostHarnessDb) => {
    const harness = requireHarnessByBinding(owner, input.harnessBindingRef);
    if (harness.harness_instance_id !== input.harnessInstanceId)
      throw new Error('NanoHost close receiver Harness binding conflicts.');
    return readHarnessConsumerContext(owner, harness, command);
  };
  return owner ? read(owner) : requireNanoHostObservation(coreDb, (sqlite) => read({ sqlite }));
}

/** Reads exact Workspace/Thread context before session.close removes the binding. */
function readHarnessConsumerContext(
  owner: NanoHostHarnessDb,
  harness: HarnessRow,
  suppliedCommand?: Readonly<Record<string, unknown>>
): {
  readonly workspaceId: string;
  readonly threadId: string;
} {
  let command = suppliedCommand;
  if (command === undefined) {
    if (!harness.command_body_json)
      throw new Error('NanoHost Harness consumer command is missing.');
    command = readJsonObject(harness.command_body_json);
  }
  const binding = owner.sqlite
    .prepare(`SELECT schema_version AS schemaVersion, workspace_id AS workspaceId,
      thread_id AS threadId, agent_session_id AS agentSessionId
      FROM agent_session_runtime_bindings
      WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`)
    .get(command.agentSessionRuntimeBindingId, harness.harness_instance_id) as
    | {
        readonly schemaVersion: unknown;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly agentSessionId: string;
      }
    | undefined;
  if (!binding || binding.agentSessionId !== command.agentSessionId)
    throw new Error('NanoHost Harness consumer binding is missing or stale.');
  readRetainedV1(binding, () => binding);
  return { workspaceId: binding.workspaceId, threadId: binding.threadId };
}

/** Validates exact consumer progress before a successor may retire this result. */
function requireConsumedHarnessResult(
  coreDb: CoreDb,
  harness: HarnessRow,
  acknowledgedAt?: string,
  owner?: NanoHostHarnessDb
): string | null {
  const receipt = readRetainedHarnessResult(harness);
  if (!receipt) return null;
  if (
    owner &&
    acknowledgedAt === undefined &&
    receipt.retained.preBindReceipt &&
    receipt.result.disposition === 'succeeded'
  ) {
    const marker = readJsonObject(
      canonicalJson(receipt.retained.preBindReceipt as Record<string, unknown>)
    );
    const original =
      typeof marker.bootId === 'string' &&
      readDurableOriginalCommitByKey(
        owner.sqlite,
        `sandbox-adopt:${harness.sandbox_runtime_id}:${marker.bootId}`
      );
    if (original && original.committedState === 'Ready') {
      const adoption = readJsonObject(original.intentJson);
      if (
        Array.isArray(adoption.receipts) &&
        adoption.receipts.some(
          (key: { participantId?: unknown; operationId?: unknown; sequence?: unknown }) =>
            key.participantId === marker.participantId &&
            key.operationId === receipt.result.operationId &&
            key.sequence === receipt.result.sequence
        )
      )
        return original.intentJson;
    }
  }
  const progress = inspectCoreHarnessConsumption(coreDb, {
    harnessBindingRef: harness.harness_binding_ref,
    operationId: receipt.result.operationId,
    sequence: receipt.result.sequence,
    resultFingerprint: receipt.resultFingerprint,
  });
  if (!progress || (acknowledgedAt !== undefined && progress.acknowledgedAt !== acknowledgedAt))
    throw new Error('NanoHost Harness retained result has no exact consumer acknowledgement.');
  const { consumer: consumption } = progress;
  const consumer = harnessConsumerSchema.parse(readJsonObject(consumption));
  if (canonicalJson(consumer) !== consumption)
    throw new Error('NanoHost Harness retained consumer receipt is not canonical.');
  if ('agentSessionRuntimeBindingId' in consumer) {
    const context = receipt.retained.consumerContext;
    if (
      !context ||
      typeof context !== 'object' ||
      Array.isArray(context) ||
      Object.keys(context).sort().join(',') !== 'threadId,workspaceId' ||
      (context as Record<string, unknown>).workspaceId !== consumer.workspaceId ||
      (context as Record<string, unknown>).threadId !== consumer.threadId
    )
      throw new Error('NanoHost idle Core consumer namespace conflicts.');
  }
  return consumption;
}

/**
 * Reads the original Turn's close from its retained Harness slot and Workspace invocation.
 * A consumed local result covers only its binding. A later fenced observation covers the old Sandbox.
 */
export function readNanoHostRecoveredHarnessClose(
  coreDb: CoreDb,
  owner: NanoHostHarnessDb,
  workspace: WorkspaceDb,
  lease: NanoHostRecoveryLease,
  target: NanoHostRuntimeTargetRecord,
  cleanupUnknownAt?: string
) {
  const { attempt, grant } = lease;
  const original = readNanoHostWorkerLease(owner, grant, attempt);
  if (!original || !workspace.sqlite.readonly || workspace.workspaceId !== attempt.workspaceId)
    return null;
  const { session, binding } = original;
  const harness = requireHarness(owner, binding.harnessInstanceId);
  const operationId = harness.operation_id;
  const sequence = harness.operation_sequence;
  const sandbox = owner.sqlite
    .prepare(`SELECT 1 FROM sandbox_runtime_records
      WHERE sandbox_runtime_id=? AND sandbox_binding_ref=? AND runtime_target_id=?
        AND origin_physical_epoch=?`)
    .get(
      harness.sandbox_runtime_id,
      session.sandboxBindingRef,
      target.targetId,
      session.originPhysicalEpoch
    );
  if (
    attempt.phase !== 'closing' ||
    attempt.fenceRef !== null ||
    !['cleanup-pending', 'cleanup-failed'].includes(session.state) ||
    !sandbox ||
    harness.operation !== 'session.close' ||
    !operationId ||
    sequence === null ||
    sequence <= binding.harnessSequence ||
    target.targetId !== session.runtimeTargetId ||
    target.deploymentId !== session.deploymentId ||
    !target.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    !target.physicalEpoch ||
    !isEntityId('hepoch', target.physicalEpoch)
  )
    return null;
  const command = requireHarnessCloseCommand(harness);
  if (
    operationId !== harnessOperationId(harness, 'session.close', sequence, command) ||
    command.agentSessionId !== attempt.agentSessionId
  )
    return null;
  const steps = workspace.sqlite
    .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
    FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
    WHERE e.work_id=? AND e.definition_version=?
      AND json_extract(s.control_json,'$.kind')='inspect-cleanup'
      AND json_extract(s.control_json,'$.attemptId')=?
      AND json_extract(s.control_json,'$.operationId')=?
      AND json_extract(s.invocation_json,'$.carriage.operation')='session.close' LIMIT 2`)
    .all(
      attempt.turnId,
      WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
      attempt.attemptId,
      operationId
    ) as { executionId: string; stepId: string }[];
  if (steps.length !== 1) return null;
  const { executionId, stepId } = steps[0]!;
  const close = readExecutionJournalInvocation(workspace, {
    execution: { owner: { kind: 'workspace', workspaceId: workspace.workspaceId }, executionId },
    stepId,
  });
  if (
    close.carriage.requestId !== operationId ||
    close.carriage.sequence !== sequence ||
    close.carriage.bindingRef !== harness.harness_binding_ref
  )
    return null;
  const receipt = readRetainedHarnessResult(harness);
  if (
    receipt &&
    (receipt.result.operationId !== operationId || receipt.result.sequence !== sequence)
  )
    return null;

  if (harness.operation_state === 'settled') {
    if (
      close.state !== 'completed' ||
      !receipt ||
      target.connectionGeneration !== Number(grant.generation) ||
      target.physicalEpoch !== session.originPhysicalEpoch
    )
      return null;
    const result = requireHarnessResult('session.close', receipt.result, harness.max_active_turns);
    if (
      result.disposition !== 'succeeded' ||
      result.body.state !== 'closed' ||
      result.body.privateState !== 'absent' ||
      !isDeepStrictEqual(receipt.retained.consumerContext, {
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
      }) ||
      !isDeepStrictEqual(close.control.outputRefs, [receipt.resultFingerprint])
    )
      return null;
    const consumption = requireConsumedHarnessResult(coreDb, harness);
    if (!consumption) return null;
    const consumer = harnessConsumerSchema.parse(readJsonObject(consumption));
    if (
      !('turnId' in consumer) ||
      consumer.turnId !== attempt.turnId ||
      consumer.workspaceId !== attempt.workspaceId ||
      consumer.executionId !== executionId ||
      !readExecutionJournalLinkedInspections(workspace, close.ref).some(
        ({ inspection }) =>
          inspection.ref.execution.executionId === executionId &&
          inspection.ref.stepId === consumer.stepId &&
          inspection.state === 'completed' &&
          inspection.control.kind === 'consume-receipt' &&
          inspection.control.attemptId === attempt.attemptId &&
          inspection.control.operationId === operationId &&
          inspection.control.fingerprint ===
            commandInputHash({
              child: close.control.fingerprint,
              result: receipt.resultFingerprint,
            }) &&
          isDeepStrictEqual(inspection.control.inputRefs, [receipt.resultFingerprint]) &&
          isDeepStrictEqual(inspection.control.outputRefs, [receipt.resultFingerprint]) &&
          isDeepStrictEqual(
            readExecutionJournalInvocation(workspace, inspection.ref).carriage,
            close.carriage
          )
      )
    )
      return null;
    return { operationId, sequence, absence: false };
  }

  if (
    !(harness.operation_state === 'dispatched' && close.state === 'intent') &&
    !(harness.operation_state === 'unknown' && close.state === 'unknown')
  )
    return null;
  if (
    (receipt && receipt.result.disposition !== 'unknown') ||
    target.connectionGeneration <= Number(grant.generation) ||
    target.physicalEpoch === session.originPhysicalEpoch ||
    target.observedAt <= harness.updated_at ||
    target.observedAt <= session.updatedAt ||
    (cleanupUnknownAt !== undefined && target.observedAt <= cleanupUnknownAt)
  )
    return null;
  if (close.state === 'unknown') {
    const ended = readExecutionJournalEndedStep(workspace, close.ref);
    if (BigInt(Date.parse(target.observedAt)) * 1_000_000n <= ended.span.endTimeUnixNano)
      return null;
  }
  const receiver = readHarnessConsumerContext(owner, harness, command);
  if (receiver.workspaceId !== attempt.workspaceId || receiver.threadId !== attempt.threadId)
    return null;
  return { operationId, sequence, absence: true };
}

/**
 * Reads the original successful, consumed native removal effect for the private Thread owner.
 * Revocation is not a reason to retain an already removed native account; this is effect evidence,
 * never credential-use permission. A successor operation or an unknown receipt refuses.
 * The caller supplies the original close callback's Core ACK clock, never a later row-read clock.
 * A changed generic Harness updated_at refuses rather than extending the departure timestamp.
 * @returns That exact original Core close-ACK timestamp.
 */
export function requireNanoHostLoginRemoval(
  coreDb: CoreDb,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly agentSessionId: string;
    readonly agentSessionRuntimeBindingId: string;
    readonly harnessInstanceId: string;
    readonly runtimeTargetId: string;
    readonly physicalEpoch: string;
    readonly connectionGeneration: number;
    readonly deadline: string;
    readonly operationId: string;
    readonly sequence: number;
    readonly completedAt: string;
  },
  owner: NanoHostHarnessDb
): string {
  const now = new Date().toISOString();
  const harness = requireHarness(owner, input.harnessInstanceId);
  const target = getNanoHostRuntimeTarget(owner, input.runtimeTargetId);
  if (
    input.completedAt > now ||
    now >= input.deadline ||
    !target?.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    target.physicalEpoch !== input.physicalEpoch ||
    target.connectionGeneration !== input.connectionGeneration ||
    !owner.sqlite
      .prepare(`SELECT 1 FROM sandbox_runtime_records
      WHERE sandbox_runtime_id=? AND runtime_target_id=? AND origin_physical_epoch=?`)
      .get(harness.sandbox_runtime_id, input.runtimeTargetId, input.physicalEpoch)
  )
    throw new Error('Native Login removal placement is unavailable.');
  const receipt = readRetainedHarnessResult(harness);
  if (
    !receipt ||
    harness.operation !== 'session.close' ||
    harness.operation_state !== 'settled' ||
    harness.operation_id !== input.operationId ||
    harness.operation_sequence !== input.sequence ||
    receipt.result.operationId !== input.operationId ||
    receipt.result.sequence !== input.sequence ||
    harness.updated_at !== input.completedAt ||
    !harness.command_body_json ||
    sha256Hex(harness.command_body_json) !== harness.command_fingerprint
  )
    throw new Error('Native Login removal receipt is unavailable.');
  const result = requireHarnessResult('session.close', receipt.result, harness.max_active_turns);
  if (
    result.disposition !== 'succeeded' ||
    result.body.state !== 'closed' ||
    result.body.privateState !== 'absent'
  )
    throw new Error('Native Login removal is not confirmed.');
  const command = readJsonObject(harness.command_body_json);
  requireDurableHarnessBody('session.close', command);
  // Successful close deletes the binding. Its receiver-owned scope was captured before that deletion.
  const context = receipt.retained.consumerContext;
  if (
    command.agentSessionId !== input.agentSessionId ||
    command.agentSessionRuntimeBindingId !== input.agentSessionRuntimeBindingId ||
    !context ||
    typeof context !== 'object' ||
    Array.isArray(context) ||
    Object.keys(context).sort().join(',') !== 'threadId,workspaceId' ||
    Reflect.get(context, 'workspaceId') !== input.workspaceId ||
    Reflect.get(context, 'threadId') !== input.threadId ||
    !requireConsumedHarnessResult(coreDb, harness, input.completedAt)
  )
    throw new Error('Native Login removal owner conflicts.');
  // Reference equality alone cannot distinguish old A -> new A: a successor makes late removal ambiguous.
  if (
    owner.sqlite
      .prepare(
        'SELECT 1 FROM agent_session_runtime_bindings WHERE workspace_id=? AND thread_id=? LIMIT 1'
      )
      .get(input.workspaceId, input.threadId)
  )
    throw new Error('Native Login removal has a successor consumer.');
  return input.completedAt;
}

/**
 * Selects the original prepared binding after its ready proof was handed to the AgentSession.
 * Its cleanup claim retains the verified identity once physical deletion removes the Harness result.
 */
export function readNanoHostReadyBindingCleanup(
  core: CoreDb,
  sqlite: Database.Database,
  workspace: WorkspaceDb,
  pkg: AgentEnvironmentPackage,
  attempt: SchedulerExecutionAttemptRecord,
  original: NonNullable<ReturnType<typeof readNanoHostCleanupOnly>>,
  target: NanoHostRuntimeTargetRecord
): string | undefined {
  const { session, proof } = original;
  if (
    attempt.deadline !== null ||
    !attempt.operationId ||
    attempt.disposition !== 'accepted' ||
    session.workspaceHandoffState !== 'complete' ||
    (proof ? !proof.readyBindingProof : session.state !== 'materialized') ||
    core.sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get(attempt.attemptId) ||
    target.targetId !== session.runtimeTargetId ||
    target.deploymentId !== session.deploymentId ||
    !target.ready ||
    !target.freshEmpty ||
    !target.predecessorFenced ||
    (!proof && target.physicalEpoch !== session.originPhysicalEpoch) ||
    // A later Thread occupant does not invalidate the original committed receipt.
    (attempt.phase !== 'closed' &&
      core.sqlite
        .prepare(`SELECT 1 FROM scheduler_execution_attempts WHERE attempt_id<>?
        AND phase<>'closed' AND (turn_id=? OR agent_session_id=? OR binding_ref=?
          OR (workspace_id=? AND thread_id=?)) LIMIT 1`)
        .get(
          attempt.attemptId,
          attempt.turnId,
          attempt.agentSessionId,
          attempt.bindingRef,
          attempt.workspaceId,
          attempt.threadId
        )) ||
    sqlite
      .prepare(`SELECT 1 FROM harness_instance_records h
        JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
        WHERE s.sandbox_binding_ref=? AND
          (h.active_turn_count>0 OR h.operation_state IN ('queued','dispatched','unknown')) LIMIT 1`)
      .get(session.sandboxBindingRef) ||
    sqlite
      .prepare(`SELECT 1 FROM worker_backend_sessions WHERE attempt_id<>?
      AND state NOT IN ('physical-cleaned','cleaned')
      AND (sandbox_binding_ref=? OR agent_session_id=? OR backend_session_id=?) LIMIT 1`)
      .get(
        attempt.attemptId,
        session.sandboxBindingRef,
        session.agentSessionId,
        session.backendSessionId
      )
  )
    return;

  const occurrence = proof?.occurrence;
  const receipt = proof?.physicalCleanup;
  if (
    (occurrence &&
      (occurrence.targetId !== target.targetId ||
        occurrence.identityId !== target.identityId ||
        occurrence.deploymentId !== target.deploymentId ||
        occurrence.physicalEpoch !== session.originPhysicalEpoch ||
        occurrence.connectionGeneration > target.connectionGeneration)) ||
    (receipt &&
      (!occurrence ||
        occurrence.connectionGeneration > receipt.connectionGeneration ||
        receipt.connectionGeneration > target.connectionGeneration ||
        (occurrence.connectionGeneration === receipt.connectionGeneration &&
          occurrence.physicalEpoch !== receipt.physicalEpoch) ||
        (receipt.connectionGeneration === target.connectionGeneration &&
          receipt.physicalEpoch !== target.physicalEpoch)))
  )
    return;
  const owner = { kind: 'workspace' as const, workspaceId: session.workspaceId };
  const row = readProduct(workspace.sqlite, owner, 'agent-session', session.agentSessionId);
  const product = row && AgentSessionRecordSchema.parse(row.record);
  const retained = product && product.retainedStorage;
  const extension = pkg.extensions.openkit as
    | { workerStorage?: { workSlotRef?: string } }
    | undefined;
  if (
    !product?.nativeHandleDigest ||
    !retained?.attachmentGeneration ||
    product.environmentPackageSnapshotId !== pkg.snapshotId ||
    pkg.snapshotId !== session.packageSnapshotId ||
    product.workspaceId !== session.workspaceId ||
    product.threadId !== session.threadId ||
    product.agentId !== pkg.agent.agentId ||
    extension?.workerStorage?.workSlotRef !== retained.workSlotRef
  )
    return;
  const storage = getWorkerStorageBinding({ sqlite }, { storageRef: retained.storageRef });
  if (
    !storage ||
    storage.workspaceId !== session.workspaceId ||
    storage.runtimeTargetId !== session.runtimeTargetId ||
    storage.deploymentId !== session.deploymentId ||
    storage.attachmentGeneration !== retained.attachmentGeneration ||
    !storage.contributors.some(
      (entry) =>
        entry.workspaceId === session.workspaceId &&
        entry.threadId === session.threadId &&
        entry.workSlotRef === retained.workSlotRef
    )
  )
    return;

  const steps = workspace.sqlite
    .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
    FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
    WHERE e.work_id=? AND e.definition_version=? AND s.state='completed'
      AND json_extract(s.control_json,'$.kind')='open-session'
      AND json_extract(s.control_json,'$.attemptId')=?
      AND json_extract(s.invocation_json,'$.carriage.operation')='session.open' LIMIT 2`)
    .all(attempt.turnId, WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION, attempt.attemptId) as {
    readonly executionId: string;
    readonly stepId: string;
  }[];
  if (steps.length !== 1) return;
  const { executionId, stepId } = steps[0]!;
  const open = readExecutionJournalInvocation(workspace, {
    execution: { owner, executionId },
    stepId,
  });
  const { bindingRef, sequence } = open.carriage;
  const operationId = open.control.operationId;
  const [resultFingerprint] = open.control.outputRefs;
  if (
    !operationId ||
    !bindingRef ||
    sequence === null ||
    open.carriage.requestId !== operationId ||
    !resultFingerprint ||
    !/^[a-f0-9]{64}$/.test(resultFingerprint) ||
    open.control.outputRefs.length !== 1
  )
    return;
  const consumed = readExecutionJournalLinkedInspections(workspace, open.ref).filter(
    ({ inspection }) =>
      inspection.state === 'completed' &&
      inspection.control.kind === 'consume-receipt' &&
      inspection.control.attemptId === attempt.attemptId &&
      inspection.control.operationId === operationId &&
      inspection.control.fingerprint ===
        commandInputHash({
          child: open.control.fingerprint,
          result: resultFingerprint,
        }) &&
      isDeepStrictEqual(inspection.control.inputRefs, [resultFingerprint]) &&
      isDeepStrictEqual(inspection.control.outputRefs, [resultFingerprint]) &&
      isDeepStrictEqual(
        readExecutionJournalInvocation(workspace, inspection.ref).carriage,
        open.carriage
      )
  );
  if (consumed.length !== 1) return;

  const digest = commandInputHash({
    attemptId: attempt.attemptId,
    preparation: attempt.operationId,
    open: open.control.fingerprint,
    resultFingerprint,
    consume: consumed[0]!.inspection.ref.stepId,
    nativeHandleDigest: product.nativeHandleDigest,
    retained,
  });
  if (proof && proof.readyBindingProof !== digest) return;
  const bindings = sqlite
    .prepare(`SELECT b.agent_session_runtime_binding_id AS bindingId,
      b.agent_session_id AS agentSessionId, b.workspace_id AS workspaceId, b.thread_id AS threadId,
      b.native_handle_digest AS nativeHandleDigest, b.native_handle_state AS nativeHandleState,
      b.lifecycle_state AS lifecycle, b.cleanup_state AS cleanupState,
      b.current_turn_id AS currentTurn, b.current_attempt_id AS currentAttempt,
      h.harness_instance_id AS harnessId, h.harness_binding_ref AS harnessBindingRef,
      h.active_turn_count AS activeTurns, s.runtime_target_id AS targetId,
      s.sandbox_binding_ref AS sandboxBinding, s.origin_physical_epoch AS originEpoch
    FROM agent_session_runtime_bindings b
    JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
    JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
    WHERE s.sandbox_binding_ref=? OR b.agent_session_id=? LIMIT 2`)
    .all(session.sandboxBindingRef, session.agentSessionId) as Array<{
    bindingId: string;
    agentSessionId: string;
    workspaceId: string;
    threadId: string;
    nativeHandleDigest: string | null;
    nativeHandleState: string;
    lifecycle: string;
    cleanupState: string;
    currentTurn: string | null;
    currentAttempt: string | null;
    activeTurns: number;
    harnessId: string;
    harnessBindingRef: string;
    targetId: string;
    originEpoch: string;
    sandboxBinding: string;
  }>;
  if (bindings.length === 0) {
    return proof?.occurrence &&
      storage.state === 'idle' &&
      storage.currentSandboxBindingRef === null &&
      !sqlite
        .prepare(`SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=?
          AND lifecycle_state <> 'stopped'`)
        .get(session.sandboxBindingRef)
      ? digest
      : undefined;
  }
  const [binding] = bindings;
  if (
    receipt ||
    bindings.length !== 1 ||
    !binding ||
    binding.agentSessionId !== session.agentSessionId ||
    binding.workspaceId !== session.workspaceId ||
    binding.threadId !== session.threadId ||
    binding.nativeHandleState !== 'ready' ||
    binding.nativeHandleDigest !== product.nativeHandleDigest ||
    binding.lifecycle !== 'open' ||
    binding.cleanupState !== 'clean' ||
    binding.currentTurn !== null ||
    binding.currentAttempt !== null ||
    binding.activeTurns !== 0 ||
    binding.harnessBindingRef !== bindingRef ||
    binding.sandboxBinding !== session.sandboxBindingRef ||
    binding.targetId !== session.runtimeTargetId ||
    binding.originEpoch !== session.originPhysicalEpoch ||
    storage.state !== 'attached' ||
    storage.currentSandboxBindingRef !== session.sandboxBindingRef ||
    storage.currentAgentSessionId !== session.agentSessionId ||
    storage.currentThreadId !== session.threadId ||
    storage.currentWorkSlotRef !== retained.workSlotRef ||
    !readConsumedNanoHostSessionOpen(
      core,
      { sqlite },
      {
        harnessInstanceId: binding.harnessId,
        harnessBindingRef: bindingRef,
        agentSessionRuntimeBindingId: binding.bindingId,
        agentSessionId: session.agentSessionId,
        nativeHandleDigest: product.nativeHandleDigest,
        attemptId: attempt.attemptId,
        preparationId: attempt.operationId,
        operationId,
        sequence,
        resultFingerprint,
        consumer: {
          workspaceId: session.workspaceId,
          turnId: session.turnId,
          executionId,
          stepId: consumed[0]!.inspection.ref.stepId,
        },
      }
    )
  )
    return;
  return digest;
}

/** Proves the accepted open on the original Harness before its binding can retire. */
function readConsumedNanoHostSessionOpen(
  coreDb: CoreDb,
  owner: NanoHostHarnessDb,
  input: {
    readonly harnessInstanceId: string;
    readonly harnessBindingRef: string;
    readonly agentSessionRuntimeBindingId: string;
    readonly agentSessionId: string;
    readonly nativeHandleDigest: string;
    readonly attemptId: string;
    readonly preparationId: string;
    readonly operationId: string;
    readonly sequence: number;
    readonly resultFingerprint: string;
    readonly consumer: {
      readonly workspaceId: string;
      readonly turnId: string;
      readonly executionId: string;
      readonly stepId: string;
    };
  }
): boolean {
  const harness = requireHarness(owner, input.harnessInstanceId);
  if (
    harness.harness_binding_ref !== input.harnessBindingRef ||
    harness.operation !== 'session.open' ||
    harness.operation_state !== 'settled' ||
    harness.operation_id !== input.operationId ||
    harness.operation_sequence !== input.sequence ||
    !harness.command_body_json ||
    sha256Hex(harness.command_body_json) !== harness.command_fingerprint
  )
    return false;
  const body = requireDurableHarnessBody('session.open', readJsonObject(harness.command_body_json));
  if (
    body.agentSessionId !== input.agentSessionId ||
    body.agentSessionRuntimeBindingId !== input.agentSessionRuntimeBindingId ||
    commandInputHash({ attemptId: input.attemptId, operation: 'session.open', body }) !==
      input.preparationId
  )
    return false;
  const receipt = readRetainedHarnessResult(harness);
  if (
    !receipt ||
    receipt.result.operationId !== input.operationId ||
    receipt.result.sequence !== input.sequence ||
    receipt.resultFingerprint !== input.resultFingerprint
  )
    return false;
  const result = requireHarnessResult('session.open', receipt.result, harness.max_active_turns);
  return (
    result.disposition === 'succeeded' &&
    result.body.nativeHandleState === 'ready' &&
    result.body.nativeHandleDigest === input.nativeHandleDigest &&
    requireConsumedHarnessResult(coreDb, harness) === canonicalJson(input.consumer)
  );
}

/** Reads validated consumed replay provenance without reconstructing its original settlement clock. */
export function readConsumedNanoHostHarnessResult(
  coreDb: CoreDb,
  result: NanoHostHarnessResult,
  owner?: NanoHostHarnessDb
): {
  readonly operations: readonly NanoHostHarnessOperation[];
  readonly receiver: { readonly workspaceId: string; readonly threadId: string } | null;
  readonly close: {
    readonly agentSessionId: string;
    readonly agentSessionRuntimeBindingId: string;
  } | null;
} | null {
  const incoming = HarnessResultEnvelopeReaderSchema.parse(result);
  const harness = owner
    ? requireHarness(owner, incoming.harnessInstanceId)
    : requireNanoHostObservation(coreDb, (sqlite) =>
        requireHarness({ sqlite }, incoming.harnessInstanceId)
      );
  const receipt = readRetainedHarnessResult(harness);
  if (
    !receipt ||
    ((!owner || !receipt.retained.preBindReceipt) &&
      readCoreHarnessConsumption(coreDb, {
        harnessBindingRef: harness.harness_binding_ref,
        operationId: receipt.result.operationId,
        sequence: receipt.result.sequence,
        resultFingerprint: receipt.resultFingerprint,
      }) === null)
  )
    return null;
  if (
    incoming.operationId !== receipt.result.operationId ||
    incoming.sequence !== receipt.result.sequence
  )
    return null;
  requireConsumedHarnessResult(coreDb, harness, undefined, owner);
  const operations =
    harness.operation_id === incoming.operationId && harness.operation
      ? [harness.operation]
      : NANO_HOST_HARNESS_OPERATIONS.filter((operation) => {
          try {
            requireHarnessResult(operation, receipt.result, harness.max_active_turns);
            return true;
          } catch {
            return false;
          }
        });
  if (operations.length === 0)
    throw new Error('NanoHost Harness consumed result operation is invalid.');
  for (const operation of operations) {
    if (
      canonicalJson(
        requireHarnessResult(operation, incoming, harness.max_active_turns) as unknown as Record<
          string,
          unknown
        >
      ) !==
      canonicalJson(
        requireHarnessResult(
          operation,
          receipt.result,
          harness.max_active_turns
        ) as unknown as Record<string, unknown>
      )
    )
      throw new Error('NanoHost Harness consumed result replay conflicts.');
  }
  const context = receipt.retained.consumerContext;
  let receiver: { readonly workspaceId: string; readonly threadId: string } | null = null;
  if (context !== undefined) {
    if (
      !context ||
      typeof context !== 'object' ||
      Array.isArray(context) ||
      Object.keys(context).sort().join(',') !== 'threadId,workspaceId'
    )
      throw new Error('NanoHost Harness retained close receiver is invalid.');
    receiver = {
      workspaceId: requireIdentity(Reflect.get(context, 'workspaceId'), 'consumer Workspace'),
      threadId: requireIdentity(Reflect.get(context, 'threadId'), 'consumer Thread'),
    };
  }
  let close: {
    readonly agentSessionId: string;
    readonly agentSessionRuntimeBindingId: string;
  } | null = null;
  if (harness.operation_id === incoming.operationId && harness.operation === 'session.close') {
    if (
      !harness.command_body_json ||
      sha256Hex(harness.command_body_json) !== harness.command_fingerprint
    )
      throw new Error('NanoHost Harness retained close command conflicts.');
    const command = requireDurableHarnessBody(
      'session.close',
      readJsonObject(harness.command_body_json)
    );
    close = {
      agentSessionId: requireIdentity(command.agentSessionId, 'consumer AgentSession'),
      agentSessionRuntimeBindingId: requireIdentity(
        command.agentSessionRuntimeBindingId,
        'consumer binding'
      ),
    };
  }
  return { operations, receiver, close };
}

/**
 * Records exact native consumer ACK after its Workspace outcome and consume intent commit.
 * The trusted internal consumer supplies its existing receipt after Worker ACK. Core checks
 * the original keyed result, binding and namespace without claiming cross-database atomicity.
 * Consumption belongs to the Core journal; settled result bytes never change.
 */
export function acknowledgeNanoHostHarnessResult(
  coreDb: CoreDb,
  input: {
    readonly result: NanoHostHarnessResult;
    readonly harnessBindingRef: string;
    readonly consumerReceipt: string;
    readonly timestamp: string;
  },
  owner: NanoHostHarnessDb = coreDb
): void {
  const incoming = HarnessResultEnvelopeReaderSchema.parse(input.result);
  const consumer = harnessConsumerSchema.parse(
    readJsonObject(z.string().max(4096).parse(input.consumerReceipt))
  );
  const consumerReceipt = canonicalJson(consumer);

  try {
    const harness = requireHarnessByBinding(owner, input.harnessBindingRef);
    const receipt = readRetainedHarnessResult(harness);
    if (
      !receipt ||
      incoming.harnessInstanceId !== harness.harness_instance_id ||
      incoming.operationId !== receipt.result.operationId ||
      incoming.sequence !== receipt.result.sequence
    )
      throw new Error('NanoHost Harness consumer acknowledgement does not match retained result.');
    // The original command remains available until its first ACK; an identical later ACK can
    // arrive after a successor queues, so validate replay from the retained keyed proof itself.
    const candidates =
      harness.operation_id === incoming.operationId && harness.operation
        ? [harness.operation]
        : NANO_HOST_HARNESS_OPERATIONS.filter((operation) => {
            try {
              requireHarnessResult(operation, receipt.result, harness.max_active_turns);
              return true;
            } catch {
              return false;
            }
          });
    if (candidates.length === 0)
      throw new Error('NanoHost Harness consumer result operation is invalid.');
    for (const operation of candidates) {
      if (
        canonicalJson(
          requireHarnessResult(operation, incoming, harness.max_active_turns) as unknown as Record<
            string,
            unknown
          >
        ) !==
        canonicalJson(
          requireHarnessResult(
            operation,
            receipt.result,
            harness.max_active_turns
          ) as unknown as Record<string, unknown>
        )
      )
        throw new Error(
          'NanoHost Harness consumer result conflicts with retained normalized core.'
        );
    }
    const key = {
      harnessBindingRef: input.harnessBindingRef,
      operationId: incoming.operationId,
      sequence: incoming.sequence,
      resultFingerprint: receipt.resultFingerprint,
    };
    if (readCoreHarnessConsumption(coreDb, key) !== null) {
      if (requireConsumedHarnessResult(coreDb, harness) !== consumerReceipt)
        throw new Error('NanoHost Harness consumer acknowledgement replay conflicts.');
      return;
    }
    if (
      !['settled', 'unknown'].includes(harness.operation_state) ||
      harness.operation_id !== incoming.operationId ||
      harness.operation_sequence !== incoming.sequence ||
      !harness.operation ||
      !harness.command_body_json ||
      sha256Hex(harness.command_body_json) !== harness.command_fingerprint
    )
      throw new Error('NanoHost Harness consumer command binding is stale.');
    if (!('turnId' in consumer))
      throw new Error('NanoHost idle Core consumption must commit with its physical transition.');
    const command = requireDurableHarnessBody(
      harness.operation,
      readJsonObject(harness.command_body_json)
    );
    const context =
      receipt.retained.consumerContext === undefined
        ? readHarnessConsumerContext(owner, harness)
        : receipt.retained.consumerContext;
    if (!context || typeof context !== 'object' || Array.isArray(context))
      throw new Error('NanoHost Harness consumer namespace is missing.');
    const namespace = context as Record<string, unknown>;
    const workspaceId = requireIdentity(namespace.workspaceId, 'consumer Workspace');
    const threadId = requireIdentity(namespace.threadId, 'consumer Thread');
    if (
      Object.keys(namespace).sort().join(',') !== 'threadId,workspaceId' ||
      consumer.workspaceId !== workspaceId ||
      (command.workspaceId !== undefined && command.workspaceId !== consumer.workspaceId) ||
      (command.threadId !== undefined && command.threadId !== threadId) ||
      (command.turnId !== undefined && command.turnId !== consumer.turnId)
    )
      throw new Error('NanoHost Harness consumer namespace conflicts with exact command.');
    recordCoreHarnessConsumption(coreDb, key, consumerReceipt, input.timestamp);
  } catch (error) {
    throw error;
  }
}

/** Requires the exact queued effect instruction before identity or dispatch. */
function requireHarnessOperationBody(
  operation: NanoHostHarnessOperation,
  body: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const parsed = HarnessQueuedCommandBodySchemas[operation].safeParse(body);
  if (!parsed.success) throw new Error(`NanoHost ${operation} command body fields are invalid.`);
  return parsed.data;
}

/** Reads the result core and requires the exact admitted Harness capacity declaration. */
function requireHarnessResult(
  operation: NanoHostHarnessOperation,
  result: NanoHostHarnessResult,
  maxActiveTurns: number
): NanoHostHarnessResult {
  let body: Record<string, unknown>;
  try {
    body = parseHarnessResultBody(operation, result);
  } catch (error) {
    if (result.body.startupFailure !== undefined)
      throw new Error('NanoHost Harness startup failure is invalid.', { cause: error });
    throw new Error(`NanoHost Harness ${operation} result is invalid.`, { cause: error });
  }
  if (
    operation === 'session.open' &&
    result.disposition === 'succeeded' &&
    body.maxActiveTurns !== maxActiveTurns
  )
    throw new Error('NanoHost Harness session.open success is invalid.');
  return { ...result, body };
}

/** Widens uncertain execution to the existing Harness admission fence. */
function setHarnessUnknown(
  owner: NanoHostHarnessDb,
  harnessInstanceId: string,
  timestamp: string
): void {
  const harness = requireHarness(owner, harnessInstanceId);
  const warm =
    harness.operation === 'session.close'
      ? readWarmClosingParticipant(owner, harnessInstanceId, requireHarnessCloseCommand(harness))
      : undefined;
  if (!harness.operation_id || harness.operation_sequence == null) {
    throw new Error('NanoHost Harness unknown cleanup transition changed concurrently.');
  }
  withdrawOrContradictP3InspectionInTransaction(owner.sqlite, {
    harnessInstanceId,
    operationId: harness.operation_id,
    sequence: harness.operation_sequence,
    firstCarriage: false,
    reason: 'harness_unknown',
    timestamp,
  });
  // Read-only adoption effects prove no physical cleanup. The adoption writer owns S7.
  if (
    harness.operation === 'session.inspect' &&
    readJsonObject(harness.command_body_json ?? '{}').adoption
  )
    return;
  // An unknown member close stops admission, but no physical cleanup was sent by the close.
  if (warm) drainNanoHostSandboxAdmission(owner, warm);
  else
    fenceNanoHostSandboxRuntimeInTransaction(owner, {
      harnessBindingRef: harness.harness_binding_ref,
      timestamp,
    });
}

/** Applies one Sandbox/Harness fence inside the caller's write transaction. */
function fenceNanoHostSandboxRuntimeInTransaction(
  owner: NanoHostHarnessDb,
  input: FenceNanoHostSandboxRuntimeInput
): void {
  const sandbox = input.sandboxBindingRef
    ? (owner.sqlite
        .prepare(
          'SELECT sandbox_runtime_id AS sandboxRuntimeId, lifecycle_state AS lifecycleState FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
        )
        .get(input.sandboxBindingRef) as
        | { readonly sandboxRuntimeId: string; readonly lifecycleState: string }
        | undefined)
    : (owner.sqlite
        .prepare(
          `SELECT s.sandbox_runtime_id AS sandboxRuntimeId, s.lifecycle_state AS lifecycleState
           FROM sandbox_runtime_records s
           JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
           WHERE h.harness_binding_ref = ?`
        )
        .get(input.harnessBindingRef) as
        | { readonly sandboxRuntimeId: string; readonly lifecycleState: string }
        | undefined);
  if (
    !sandbox ||
    sandbox.lifecycleState === 'lost' ||
    sandbox.lifecycleState === 'stopped' ||
    sandbox.lifecycleState === 'cleaned'
  ) {
    return;
  }
  const harnesses = owner.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion FROM harness_instance_records WHERE sandbox_runtime_id = ?'
    )
    .all(sandbox.sandboxRuntimeId);
  for (const harness of harnesses) readRetainedV1(harness, () => harness);
  // Route Sandbox fence through single owner (S2/S6/S7 -> Stopping + J1), never writing illegal 'failed' (r04, r10).
  beginSandboxStopInTransaction(owner.sqlite, {
    sandboxRuntimeId: sandbox.sandboxRuntimeId,
    stopRequestId: `stop-fence:${sandbox.sandboxRuntimeId}`,
    timestamp: input.timestamp,
  });
  owner.sqlite
    .prepare(
      `UPDATE harness_instance_records
       SET lifecycle_state = 'failed', drain_state = 'draining', updated_at = ?
       WHERE sandbox_runtime_id = ?`
    )
    .run(input.timestamp, sandbox.sandboxRuntimeId);
}

/** Reads one Harness by durable identity. */
function requireHarness(owner: NanoHostHarnessDb, harnessInstanceId: string): HarnessRow {
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM harness_instance_records WHERE harness_instance_id = ?'
    )
    .get(harnessInstanceId) as HarnessRow | undefined;
  if (!row) {
    throw new Error('NanoHost Harness is missing.');
  }
  return readRetainedV1(row, () => row);
}

/** Reads one Harness by the current private bridge binding. */
function requireHarnessByBinding(owner: NanoHostHarnessDb, harnessBindingRef: string): HarnessRow {
  requireIdentity(harnessBindingRef, 'Harness binding');
  const row = owner.sqlite
    .prepare(
      'SELECT *, schema_version AS schemaVersion FROM harness_instance_records WHERE harness_binding_ref = ?'
    )
    .get(harnessBindingRef) as HarnessRow | undefined;
  if (!row) {
    throw new Error('NanoHost Harness binding is missing or stale.');
  }
  return readRetainedV1(row, () => row);
}

/** Reads one NanoCore-selected Harness through its owning Sandbox Integration. */
function requireHarnessForIntegration(
  owner: NanoHostHarnessDb,
  sandboxIntegrationBindingRef: string,
  harnessInstanceId: string
): HarnessRow {
  requireIdentity(sandboxIntegrationBindingRef, 'Sandbox Integration binding');
  requireIdentity(harnessInstanceId, 'Harness');
  const row = owner.sqlite
    .prepare(
      `SELECT h.*, h.schema_version AS schemaVersion FROM harness_instance_records h
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
       WHERE s.sandbox_integration_binding_ref = ? AND h.harness_instance_id = ?`
    )
    .get(sandboxIntegrationBindingRef, harnessInstanceId) as HarnessRow | undefined;
  if (!row) {
    throw new Error('NanoHost Harness is not owned by the current Sandbox Integration.');
  }
  return readRetainedV1(row, () => row);
}

/** Reads a canonical stored JSON object. */
function readJsonObject(value: string): Record<string, unknown> {
  const parsed = JSON.parse(value) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('NanoHost Harness stored body is invalid.');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Preserves the retained Harness envelope and consumption-proof ordering until the final #532 format correction.
 * Recorded native identities remain opaque; changing this ordering earlier would invalidate retained receipts.
 */
function canonicalJson(value: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compareCodeUnits(left, right))
        .map(([name, item]) => [
          name,
          item && typeof item === 'object' && !Array.isArray(item)
            ? JSON.parse(canonicalJson(item as Record<string, unknown>))
            : item,
        ])
    )
  );
}

/** Keeps distinct digest memberships in binding order without moving an exact copy on replay. */
function persistCopiedMeasuredHarnessIdentity(
  owner: NanoHostHarnessDb,
  agentSessionRuntimeBindingId: string,
  imageDigest: string,
  timestamp: string,
  source: 'binding' | 'copy'
): void {
  // Rebinding a digest inserts it at the end of the retained row order, even at the same clock.
  owner.sqlite
    .prepare(
      `INSERT INTO agent_session_runtime_binding_image_digests (
         agent_session_runtime_binding_id, image_digest, copied_at
       ) VALUES (?, ?, ?)
       ON CONFLICT (agent_session_runtime_binding_id, image_digest) DO UPDATE
       SET rowid = excluded.rowid, copied_at = excluded.copied_at
       WHERE ? = 1`
    )
    .run(agentSessionRuntimeBindingId, imageDigest, timestamp, source === 'binding' ? 1 : 0);
}

/** Reads the live Sandbox digest so the binding can copy it as a value. */
function readSandboxMeasuredImageDigest(
  owner: NanoHostHarnessDb,
  harnessInstanceId: string
): string {
  const sandbox = owner.sqlite
    .prepare(
      `SELECT s.image_digest AS imageDigest
       FROM harness_instance_records h
       JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
       WHERE h.harness_instance_id = ?`
    )
    .get(harnessInstanceId) as { readonly imageDigest: string } | undefined;
  if (!sandbox || !/^sha256:[0-9a-f]{64}$/.test(sandbox.imageDigest)) {
    throw new Error('NanoHost measured harness identity is missing at binding time.');
  }
  return sandbox.imageDigest;
}

/** Requires a non-empty bounded opaque identity. */
function requireIdentity(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new Error(`NanoHost ${label} is invalid.`);
  }
  return value;
}

/** Requires one lowercase SHA-256 projection. */
function requireSha256(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`NanoHost ${label} is invalid.`);
  }
  return value;
}

/** Requires one canonical 32-byte unpadded base64url route token. */
function requireRouteToken(value: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error('NanoHost Harness route token is invalid.');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.byteLength !== 32 || decoded.toString('base64url') !== value) {
    throw new Error('NanoHost Harness route token is invalid.');
  }
  return value;
}

/** Refuses new Harness ingress on an original Native seal or a retained Core release refusal. */
export function isNanoHostHarnessIngressClosed(
  core: CoreDb,
  owner: NanoHostHarnessDb,
  harnessInstanceId: string,
  command?: { operation: string | null; body: Readonly<Record<string, unknown>> }
): boolean {
  const row = owner.sqlite
    .prepare(`SELECT s.runtime_target_id AS targetId, s.sandbox_runtime_id AS incarnationId,
    s.origin_physical_epoch AS physicalEpoch, s.sandbox_binding_ref AS bindingRef
    FROM sandbox_runtime_records s JOIN harness_instance_records h
      ON h.sandbox_runtime_id=s.sandbox_runtime_id WHERE h.harness_instance_id=?`)
    .get(harnessInstanceId) as
    | { targetId: string; physicalEpoch: string; bindingRef: string; incarnationId: string }
    | undefined;
  return (
    row !== undefined &&
    ((isRc2SandboxIngressSealed(owner, row.incarnationId) &&
      !(
        command?.operation === 'session.close' &&
        readWarmClosingParticipant(owner, harnessInstanceId, command.body)
      )) ||
      isSandboxReleaseRefusalFenced(
        core,
        sandboxReleaseRefusalExecutionId(row.targetId, row.physicalEpoch, row.bindingRef)
      ))
  );
}

/** Restores the admitted Sandbox drain only while the original idle Harness conditions hold. */
export function restoreIdleSandboxDrainRecords(
  owner: { readonly sqlite: Database.Database },
  sandboxRuntimeId: string,
  requireIdleBindings: boolean
): void {
  const restored = owner.sqlite
    .prepare(`UPDATE sandbox_runtime_records SET drain_state = 'accepting'
    WHERE sandbox_runtime_id = ? AND lifecycle_state = 'open' AND health_state = 'ready'
      AND cleanup_state = 'clean' AND NOT EXISTS (
        SELECT 1 FROM harness_instance_records WHERE sandbox_runtime_id = ?
          AND (lifecycle_state <> 'open' OR operation_state IN ('queued', 'dispatched', 'unknown')
            OR (?=1 AND (active_turn_count<>0 OR drain_state<>'draining')))
      ) AND (?=0 OR NOT EXISTS (
        SELECT 1 FROM agent_session_runtime_bindings b
        JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
        WHERE h.sandbox_runtime_id=? AND (b.current_attempt_id IS NOT NULL OR b.current_turn_id IS NOT NULL)
      ))`)
    .run(
      sandboxRuntimeId,
      sandboxRuntimeId,
      Number(requireIdleBindings),
      Number(requireIdleBindings),
      sandboxRuntimeId
    );
  if (restored.changes === 1)
    owner.sqlite
      .prepare(`UPDATE harness_instance_records
    SET drain_state = 'accepting' WHERE sandbox_runtime_id = ? AND lifecycle_state = 'open'`)
      .run(sandboxRuntimeId);
}

/** Reads the retained row and its complete original roster, not a current-process cache. */
export function readNanoHostPreBindCensus(
  owner: NanoHostHarnessDb,
  selection: { readonly sandboxBindingRef: string } | { readonly sandboxCompatibilityKey: string }
) {
  const rows = owner.sqlite
    .prepare(`SELECT sandbox_runtime_id AS sandboxRuntimeId,
    sandbox_binding_ref AS sandboxBindingRef,
    sandbox_compatibility_key AS sandboxCompatibilityKey, origin_physical_epoch AS physicalEpoch,
    sandbox_integration_binding_ref AS sandboxIntegrationBindingRef, runtime_target_id AS runtimeTargetId,
    membership_revision AS membershipRevision, max_active_turns AS maxActiveTurns,
    lifecycle_state AS lifecycleState, drain_state AS drainState, health_state AS healthState,
    cleanup_state AS cleanupState, image_digest AS imageDigest, stop_request_id AS stopRequestId,
    (SELECT json_group_array(json_object(
      'participantId', p.participant_id, 'participantState', p.state,
      'harnessInstanceId', h.harness_instance_id, 'harnessBindingRef', h.harness_binding_ref,
      'harnessCompatibilityKey', h.harness_compatibility_key, 'adapterId', h.adapter_id,
      'adapterVersion', h.adapter_version, 'maxActiveTurns', h.max_active_turns,
      'activeTurnCount', h.active_turn_count, 'operationState', h.operation_state,
      'nextSequence', h.next_sequence, 'agentSessionId', b.agent_session_id,
      'agentSessionRuntimeBindingId', b.agent_session_runtime_binding_id,
      'agentSessionCompatibilityKey', b.agent_session_compatibility_key,
      'nativeHandleDigest', b.native_handle_digest, 'nextTurnSequence', b.next_turn_sequence,
      'lifecycleState', b.lifecycle_state, 'currentTurnId', b.current_turn_id,
      'nativeEnvironment', b.native_environment_json) ORDER BY p.participant_id)
      FROM sandbox_participants p
      LEFT JOIN harness_instance_records h ON h.harness_instance_id=p.harness_instance_id
        AND h.sandbox_runtime_id=p.sandbox_incarnation
      LEFT JOIN agent_session_runtime_bindings b ON b.agent_session_runtime_binding_id=p.agent_session_runtime_binding_id
        AND b.agent_session_id=p.agent_session_id AND b.harness_instance_id=p.harness_instance_id
      WHERE p.sandbox_incarnation=s.sandbox_runtime_id AND p.state IN ('claimed','closing')
    ) AS roster
    FROM sandbox_runtime_records s
    WHERE lifecycle_state<>'stopped' AND (sandbox_binding_ref=? OR sandbox_compatibility_key=?) LIMIT 2`)
    .all(
      'sandboxBindingRef' in selection ? selection.sandboxBindingRef : null,
      'sandboxCompatibilityKey' in selection ? selection.sandboxCompatibilityKey : null
    ) as Array<{
    sandboxRuntimeId: string;
    sandboxBindingRef: string;
    sandboxCompatibilityKey: string;
    physicalEpoch: string;
    sandboxIntegrationBindingRef: string;
    runtimeTargetId: string;
    membershipRevision: number;
    maxActiveTurns: number;
    lifecycleState: string;
    drainState: string;
    healthState: string;
    cleanupState: string;
    imageDigest: string;
    stopRequestId: string | null;
    roster: string;
  }>;
  if (!rows[0]) return null;
  if (rows.length !== 1)
    throw new Error('Multiple original Sandbox rows match the same selection.');
  const { roster, ...sandbox } = rows[0];
  const target = getNanoHostRuntimeTarget(owner, sandbox.runtimeTargetId);
  const binding = getWorkerStorageBindingForSandbox(owner, sandbox);
  return {
    sandbox,
    target,
    binding,
    rows: JSON.parse(roster) as Array<{
      participantId: string;
      participantState: string;
      harnessInstanceId: string | null;
      harnessBindingRef: string | null;
      harnessCompatibilityKey: string | null;
      adapterId: string;
      adapterVersion: string;
      maxActiveTurns: number;
      activeTurnCount: number;
      operationState: string;
      nextSequence: number;
      agentSessionId: string | null;
      agentSessionRuntimeBindingId: string | null;
      agentSessionCompatibilityKey: string;
      nativeHandleDigest: string | null;
      nextTurnSequence: number;
      lifecycleState: string;
      currentTurnId: string | null;
      nativeEnvironment: string | null;
    }>,
  };
}

/** Reads the existing idle cohort and the exact member close that can widen to physical cleanup. */
export function readIdleSandboxHarnesses(owner: NanoHostHarnessDb, sandboxRuntimeId: string) {
  const rows = owner.sqlite
    .prepare(`SELECT h.harness_instance_id AS harnessInstanceId,
      h.harness_binding_ref AS harnessBindingRef, h.harness_compatibility_key AS harnessCompatibilityKey,
      h.schema_version AS schemaVersion, h.lifecycle_state AS lifecycleState, h.drain_state AS drainState,
      h.active_turn_count AS activeTurnCount, h.operation_state AS operationState,
      h.max_active_turns AS maxActiveTurns, h.open_session_count AS openSessionCount,
      h.max_open_sessions AS maxOpenSessions, h.operation, h.operation_id AS operationId,
      json_extract(h.result_json, '$.disposition') AS disposition,
      json_extract(h.result_json, '$.body.reasonCode') AS reason,
      EXISTS(SELECT 1 FROM agent_session_runtime_bindings any_binding WHERE any_binding.harness_instance_id=h.harness_instance_id) AS hasBinding,
      EXISTS(SELECT 1 FROM agent_session_runtime_bindings b
        WHERE b.harness_instance_id=h.harness_instance_id
        AND b.agent_session_id=json_extract(h.command_body_json,'$.agentSessionId')
        AND b.agent_session_runtime_binding_id=json_extract(h.command_body_json,'$.agentSessionRuntimeBindingId')) AS bound,
      EXISTS(SELECT 1 FROM sandbox_participants p
        WHERE p.sandbox_incarnation=h.sandbox_runtime_id AND p.harness_instance_id=h.harness_instance_id
        AND p.agent_session_id=json_extract(h.command_body_json,'$.agentSessionId')
        AND p.agent_session_runtime_binding_id=json_extract(h.command_body_json,'$.agentSessionRuntimeBindingId')
        AND p.schema_version=1 AND p.state='closing'
        AND NOT EXISTS(SELECT 1 FROM sandbox_participants peer WHERE peer.sandbox_incarnation=p.sandbox_incarnation
          AND peer.participant_id<>p.participant_id AND peer.state IN ('claimed','closing'))) AS warmMember
      FROM harness_instance_records h WHERE h.sandbox_runtime_id=? ORDER BY h.harness_instance_id`)
    .all(sandboxRuntimeId) as Array<{
    harnessInstanceId: string;
    harnessBindingRef: string;
    harnessCompatibilityKey: string;
    schemaVersion: unknown;
    lifecycleState: string;
    drainState: string;
    activeTurnCount: number;
    operationState: string;
    maxActiveTurns: number;
    openSessionCount: number;
    maxOpenSessions: number;
    operation: string | null;
    operationId: string | null;
    disposition: string | null;
    reason: string | null;
    hasBinding: number;
    bound: number;
    warmMember: number;
  }>;
  return rows.map((row) =>
    readRetainedV1(row, () => {
      const failedClose =
        row.lifecycleState === 'failed' &&
        row.drainState === 'draining' &&
        row.operation === 'session.close' &&
        /^[0-9a-f]{64}$/.test(row.operationId ?? '') &&
        row.bound === 1;
      const refused = row.operationState === 'settled' && row.disposition === 'refused';
      const warmCloseCleanup =
        rows.length === 1 &&
        row.openSessionCount === 1 &&
        failedClose &&
        row.warmMember === 1 &&
        (refused || row.operationState === 'unknown');
      const emptyFailedDrain =
        row.lifecycleState === 'failed' &&
        row.drainState === 'draining' &&
        row.openSessionCount === 0 &&
        row.hasBinding === 0 &&
        ['idle', 'settled'].includes(row.operationState);
      return {
        ...row,
        warmCloseCleanup,
        closeCleanupRequired:
          emptyFailedDrain ||
          warmCloseCleanup ||
          (failedClose && refused && row.reason === 'cleanup_required'),
      };
    })
  );
}

/** Claims the current Sandbox and its exact idle Harness cohort under the existing Native transaction. */
export function claimIdleSandboxDrainRecords(
  owner: { readonly sqlite: Database.Database },
  sandboxRuntimeId: string,
  timestamp: string,
  physicalAbsent: boolean,
  warmCloseHarnessId?: string,
  alreadyDraining = false
): boolean {
  const absent = Number(physicalAbsent);
  const warm = warmCloseHarnessId ?? null;
  const sandboxUpdate = owner.sqlite
    .prepare(`UPDATE sandbox_runtime_records SET drain_state='draining',updated_at=?
    WHERE sandbox_runtime_id=? AND (?=1 OR (lifecycle_state='open' AND health_state='ready'
      AND cleanup_state='clean' AND drain_state=CASE WHEN ?=0 THEN 'accepting' ELSE 'draining' END))`)
    .run(timestamp, sandboxRuntimeId, absent, Number(alreadyDraining));
  const harnessUpdate = owner.sqlite
    .prepare(`UPDATE harness_instance_records SET drain_state='draining',updated_at=?
    WHERE sandbox_runtime_id=? AND active_turn_count=0 AND (?=1 OR harness_instance_id=? OR (
      operation_state IN ('idle','settled') AND ((lifecycle_state='open' AND (drain_state='accepting' OR (?=1 AND drain_state='draining')))
      OR (lifecycle_state='failed' AND drain_state='draining' AND ((operation='session.close'
      AND operation_state='settled' AND json_extract(result_json,'$.disposition')='refused'
      AND json_extract(result_json,'$.body.reasonCode')='cleanup_required')
      OR (open_session_count=0 AND NOT EXISTS (SELECT 1 FROM agent_session_runtime_bindings b
        WHERE b.harness_instance_id=harness_instance_records.harness_instance_id)))))))`)
    .run(timestamp, sandboxRuntimeId, absent, warm, Number(alreadyDraining));
  return sandboxUpdate.changes === 1 && (physicalAbsent || harnessUpdate.changes >= 1);
}

/** Claims an idle Harness drain at the matching binding, Sandbox reference and original Epoch. */
export function claimIdleCaptureDrainRecord(
  owner: { readonly sqlite: Database.Database },
  input: {
    readonly harnessBindingRef: string;
    readonly harnessInstanceId: string;
    readonly agentSessionRuntimeBindingId: string;
    readonly agentSessionId: string;
    readonly sandboxBindingRef: string;
    readonly originPhysicalEpoch: string;
  }
): boolean {
  return (
    owner.sqlite
      .prepare(`UPDATE harness_instance_records SET drain_state='draining'
    WHERE harness_binding_ref=? AND harness_instance_id=? AND lifecycle_state='open' AND operation_state IN ('idle','settled')
    AND EXISTS (SELECT 1 FROM agent_session_runtime_bindings b
      WHERE b.harness_instance_id=harness_instance_records.harness_instance_id
      AND b.agent_session_runtime_binding_id=? AND b.agent_session_id=?
      AND b.current_attempt_id IS NULL AND b.current_turn_id IS NULL)
    AND sandbox_runtime_id IN (SELECT sandbox_runtime_id FROM sandbox_runtime_records
    WHERE sandbox_binding_ref=? AND origin_physical_epoch=? AND lifecycle_state='open' AND health_state='ready' AND cleanup_state='clean')`)
      .run(
        input.harnessBindingRef,
        input.harnessInstanceId,
        input.agentSessionRuntimeBindingId,
        input.agentSessionId,
        input.sandboxBindingRef,
        input.originPhysicalEpoch
      ).changes === 1
  );
}

export { getWorkerBackendSession, getWorkerStorageBindingForSandbox };

export function writeHarnessEnvCheckVersions(
  owner: { readonly sqlite: Database.Database },
  input: {
    readonly agentSessionRuntimeBindingId: string;
    readonly harnessInstanceId: string;
    readonly agentSessionId: string;
    readonly expectedVersionsJson: string | null;
  },
  next: string | null
): boolean {
  return (
    owner.sqlite
      .prepare(`UPDATE agent_session_runtime_bindings SET runtime_env_check_versions_json=?
    WHERE agent_session_runtime_binding_id=? AND harness_instance_id=? AND agent_session_id=? AND runtime_env_check_versions_json IS ?`)
      .run(
        next,
        input.agentSessionRuntimeBindingId,
        input.harnessInstanceId,
        input.agentSessionId,
        input.expectedVersionsJson
      ).changes === 1
  );
}
