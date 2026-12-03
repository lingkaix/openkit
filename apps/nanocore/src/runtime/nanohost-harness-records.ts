import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  allocateEntityId,
  compareCodeUnits,
  isEntityId,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  canonicalNativeEnvironment,
  HARNESS_DEFAULT_MAX_ACTIVE_TURNS,
  HarnessCommandBodySchemas,
  HarnessQueuedCommandBodySchemas,
  HarnessResultEnvelopeReaderSchema,
  HarnessResumeSchema,
  NativeEnvironmentRecordSchema,
  parseHarnessResultBody,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { HarnessLoginReplacement } from '../operation-contract.js';
import { TurnStartValidationError } from '../operation-error.js';
import { requireSchedulerExecutionAttemptAdmissionContext } from '../scheduler-records.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { readProduct } from '../storage/control-store-product-records.js';
import {
  hasAppliedOriginalEpochFence,
  inspectAcceptedNanoHostFinalInDb,
  isRetiredOriginalAgentSessionBinding,
  readAppliedOriginalEpochFenceRef,
  requireCorePlacementWriterAbsence,
} from '../storage/core-journal-native.js';
import { type CoreDb, openWorkspaceReadDb, type WorkspaceDb } from '../storage/db.js';
import { requireNanoHostObservation } from '../storage/nanohost-observation.js';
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
import {
  inspectCoreHarnessConsumption,
  isNanoHostSandboxIngressFenced,
  readCoreHarnessConsumption,
  readExactEffectReceiptConsumption,
  recordCoreHarnessConsumption,
} from './core-journal-records.js';
import {
  requireSchedulerExecutionAttempt,
  type SchedulerExecutionAttemptRecord,
} from './execution-attempt-records.js';
import {
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from './execution-journal.js';
import type { ExecutionInvocation, LinkedExecutionInspection } from './execution-step-journal.js';
import { requireHarnessLoginBinding } from './harness-login-authority.js';
import type { HarnessLoginReplacementRead } from './harness-login-selection.js';
import { bindNanoHostAttemptRouteTokenHashes } from './nanohost-attempt-records.js';
import { nanoHostSandboxId } from './nanohost-capture-anchors.js';
import {
  nanoHostHarnessCompatibilityKey,
  nanoHostSandboxCompatibilityKey,
} from './nanohost-compatibility.js';
import {
  createNanoHostEffectRequest,
  nanoHostCleanupEffectInput,
  nanoHostSandboxIdFromBackendSessionId,
} from './nanohost-effect-identity.js';
import {
  isNanoHostPhysicalEpoch,
  matchesNanoHostPhysicalEpoch,
} from './nanohost-physical-epoch.js';
import {
  getNanoHostRuntimeTarget,
  type NanoHostRuntimeTargetRecord,
} from './nanohost-runtime-target-records.js';
import {
  getWorkerBackendSession,
  readNanoHostWorkerLease,
  readRetainedNanoHostWorkerRouteBinding,
  type WorkerBackendSessionRecord,
} from './worker-backend-session-records.js';
import { hashWorkerRouteToken } from './worker-control-gateway.js';
import {
  getHeldWorkerStorageParticipant,
  getWorkerStorageBinding,
  getWorkerStorageBindingForSandbox,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  type WorkerStorageContributor,
  WorkerStoragePlacementInputSchema,
  type WorkerStoragePlacementRecord,
} from './worker-storage-binding-records.js';

type NanoHostHarnessDb = { readonly sqlite: Database.Database };

/**
 * Pure current release inference over an already verified canonical/raw package read set.
 * Strictly later SAME association/slot plus exact old-domain absence relies on the existing
 * cleanup-owned release/reserve lifecycle. It is neither an old callback ACK nor capture repair.
 * All canonical package I/O belongs to preparation; this function performs only current Core reads.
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
      'The previous Login physical writer is not proved released.',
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
    attached.attachmentGeneration <= retained.attachmentGeneration ||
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
  const physical = z
    .object({
      sandboxBindingRef: z.string(),
      sandboxKey: z.string(),
      harnessKey: z.string(),
      runtimeTargetId: z.string(),
      originPhysicalEpoch: z.string(),
    })
    .parse(
      native.sqlite
        .prepare(
          `SELECT s.sandbox_binding_ref AS sandboxBindingRef, s.sandbox_compatibility_key AS sandboxKey,
      h.harness_compatibility_key AS harnessKey, s.runtime_target_id AS runtimeTargetId,
      s.origin_host_epoch_id AS originPhysicalEpoch FROM agent_session_runtime_bindings b
      JOIN harness_instance_records h ON h.harness_instance_id=b.harness_instance_id
      JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=h.sandbox_runtime_id
      WHERE b.agent_session_runtime_binding_id=?`
        )
        .get(context.agentSessionRuntimeBindingId)
    );
  if (
    physical.sandboxKey !== nanoHostSandboxCompatibilityKey(successor) ||
    physical.harnessKey !== nanoHostHarnessCompatibilityKey(successor) ||
    physical.runtimeTargetId !== context.runtimeTargetId ||
    !matchesNanoHostPhysicalEpoch(physical.originPhysicalEpoch, context.physicalEpoch)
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
  const original = prepared.packages.find(
    (value) => value.snapshotId === predecessor.packageSnapshotId
  );
  if (!original) refuse();
  // NEVER use the normalized snapshot for original physical compatibility.
  const oldKey = nanoHostSandboxCompatibilityKey(original.retainedSnapshot);
  const oldHarnessKey = nanoHostHarnessCompatibilityKey(original.retainedSnapshot);
  const oldSandboxId = nanoHostSandboxId(oldKey);
  if (oldKey === physical.sandboxKey || oldHarnessKey === physical.harnessKey) refuse();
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
      nanoHostSandboxIdFromBackendSessionId(domain.backendSessionId) !== oldSandboxId ||
      domain.backendSessionId !==
        `${oldSandboxId}-${createHash('sha256').update(pkg.snapshotId).digest('hex').slice(0, 16)}`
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
      !oldTarget.predecessorFenced ||
      !oldTarget.freshEmpty ||
      !oldTarget.physicalEpoch ||
      !isNanoHostPhysicalEpoch(oldTarget.physicalEpoch) ||
      !isNanoHostPhysicalEpoch(domain.originPhysicalEpoch)
    )
      refuse();
    if (
      native.sqlite
        .prepare(`SELECT 1 FROM sandbox_runtime_records WHERE runtime_target_id=?
      AND origin_host_epoch_id=? AND sandbox_compatibility_key=? LIMIT 1`)
        .get(domain.runtimeTargetId, domain.originPhysicalEpoch, oldKey)
    )
      refuse();
    if (oldTarget.physicalEpoch === domain.originPhysicalEpoch) {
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
            value.backendSessionId.startsWith(`${oldSandboxId}-`) &&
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
  /** Exact start slot from the admitted A6 handoff, outside the unchanged Harness wire body. */
  readonly workSlotRef?: string | undefined;
  readonly command: NanoHostHarnessCommand;
  readonly wireBody: Readonly<Record<string, unknown>>;
}

/** Read-only preparation after the existing Harness slot wait, before native child admission. */
export interface PrepareNanoHostHarnessOperationInput {
  /** Original admitted start selection; required at first session.open queue publication. */
  readonly workSlotRef?: string | undefined;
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

/** Adds a resident Harness to its original placement using the canonical Sandbox compatibility key. */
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
  const sandboxCompatibilityKey =
    WorkerStoragePlacementInputSchema.shape.projection.shape.sandboxCompatibilityKey.safeParse(
      input.sandboxCompatibilityKey
    );
  if (!sandboxCompatibilityKey.success) {
    throw new Error('NanoHost Sandbox compatibility key is invalid.');
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(input.imageDigest)) {
    throw new Error('NanoHost image digest is invalid.');
  }
  if (!isNanoHostPhysicalEpoch(input.originPhysicalEpoch)) {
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
          readonly origin_host_epoch_id: string;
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
                ready, fresh_empty AS freshEmpty
         FROM nanohost_runtime_targets WHERE target_id = ?`
      )
      .get(input.runtimeTargetId) as
      | {
          readonly freshEmpty: 0 | 1;
          readonly physicalEpoch: string | null;
          readonly predecessorFenced: 0 | 1;
          readonly ready: 0 | 1;
        }
      | undefined;
    if (
      !target ||
      target.predecessorFenced !== 1 ||
      target.ready !== 1 ||
      target.freshEmpty !== 1 ||
      target.physicalEpoch !== input.originPhysicalEpoch
    ) {
      throw new Error('NanoHost Sandbox publication physical Epoch is not current.');
    }
    if (!sandbox) {
      throw new Error('NanoHost Harness requires its original admitted Sandbox placement.');
    } else if (
      sandbox.runtime_target_id !== input.runtimeTargetId ||
      sandbox.origin_host_epoch_id !== input.originPhysicalEpoch ||
      sandbox.sandbox_binding_ref !== input.sandboxBindingRef ||
      sandbox.sandbox_integration_binding_ref !== input.sandboxIntegrationBindingRef ||
      sandbox.sandbox_compatibility_key !== sandboxCompatibilityKey.data ||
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

/** Original Sandbox metadata for retained operations, not current readiness or release authority. */
export interface NanoHostOriginalSandboxBinding {
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxId: string;
  readonly placement: WorkerStoragePlacementRecord;
  readonly retirementTarget: {
    readonly runtimeTargetId: string;
    readonly deploymentId: string;
    readonly originHostEpochId: string;
  };
  /** Append-only Thread slots for this original writer generation, not current attachment fields. */
  readonly contributors: readonly WorkerStorageContributor[];
}

/**
 * Resolves a retained storage binding through the A4 claim, including after reopen.
 * @param owner Admitted NanoHost reader that owns original placement and storage records.
 * @param key Retained storage, Thread slot and writer generation. A carriage binding cannot select placement.
 * @returns Original placement, historical Thread slots and retirement target; null means no exact binding.
 * @throws When original claim or storage lineage is invalid; absence never proves physical release.
 */
export function readNanoHostOriginalSandboxBinding(
  owner: NanoHostHarnessDb,
  key: {
    readonly storageRef: string;
    readonly workSlotRef: string;
    readonly attachmentGeneration: number;
  }
): NanoHostOriginalSandboxBinding | null {
  const storageRef = requireIdentity(key.storageRef, 'original storage');
  const generation = z.number().int().positive().safe().parse(key.attachmentGeneration);
  const workSlotRef = requireIdentity(key.workSlotRef, 'original Thread slot');
  const rows = owner.sqlite
    .prepare(`SELECT sandbox_runtime_id AS sandboxRuntimeId,
      sandbox_binding_ref AS sandboxBindingRef,
      sandbox_integration_binding_ref AS sandboxIntegrationBindingRef
      FROM sandbox_runtime_records
      WHERE storage_ref = ? AND writer_generation = ?
      LIMIT 2`)
    .all(storageRef, generation) as Array<{
    readonly sandboxRuntimeId: string;
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
  }>;
  if (rows.length > 1) throw new Error('Original Sandbox binding is ambiguous.');
  const row = rows[0];
  if (!row) return null;
  const placement = getWorkerStoragePlacement(owner, { sandboxRuntimeId: row.sandboxRuntimeId });
  const storage = placement && getWorkerStorageBinding(owner, { storageRef: placement.storageRef });
  if (!placement || !storage || storage.runtimeTargetId !== placement.runtimeTargetId)
    throw new Error('Original Sandbox storage lineage is unavailable.');
  requireIdentity(row.sandboxBindingRef, 'original Sandbox binding');
  requireIdentity(row.sandboxIntegrationBindingRef, 'original Sandbox Integration binding');
  const contributors = storage.contributors.filter(
    (contributor) => contributor.attachmentGeneration === placement.writerGeneration
  );
  if (contributors.length === 0) throw new Error('Original Sandbox Thread slots are unavailable.');
  if (!contributors.some((contributor) => contributor.workSlotRef === workSlotRef)) return null;
  return {
    sandboxBindingRef: row.sandboxBindingRef,
    sandboxIntegrationBindingRef: row.sandboxIntegrationBindingRef,
    sandboxId: storage.sandboxId,
    placement,
    retirementTarget: {
      runtimeTargetId: placement.runtimeTargetId,
      deploymentId: storage.deploymentId,
      originHostEpochId: placement.originHostEpochId,
    },
    contributors,
  };
}

/** Resolves a retained backend attempt through its AgentSession's original Volume participant, not its Turn binding. */
export function readOriginalNanoHostPlacementForAttempt(
  owner: NanoHostHarnessDb,
  session: WorkerBackendSessionRecord,
  mode: 'held' | 'retained'
): NanoHostOriginalSandboxBinding | null {
  const create = getWorkerStoragePlacement(owner, { createAttemptId: session.attemptId });
  const route = readRetainedNanoHostWorkerRouteBinding(owner, session.attemptId);
  const current = owner.sqlite
    .prepare(`SELECT b.workspace_id AS workspaceId, b.thread_id AS threadId,
      b.schema_version AS sessionVersion, h.schema_version AS harnessVersion,
      h.sandbox_runtime_id AS sandboxRuntimeId
      FROM agent_session_runtime_bindings b
      LEFT JOIN harness_instance_records h ON h.harness_instance_id = b.harness_instance_id
      LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = h.sandbox_runtime_id
      WHERE b.agent_session_id = ? AND (b.lifecycle_state NOT IN ('closed', 'failed') OR
        (s.sandbox_runtime_id IS NOT NULL AND s.release_proof_ref IS NULL))`)
    .get(session.agentSessionId) as
    | {
        workspaceId: string;
        threadId: string;
        sessionVersion: number;
        harnessVersion: number | null;
        sandboxRuntimeId: string | null;
      }
    | undefined;
  const routed =
    route &&
    (owner.sqlite
      .prepare(
        'SELECT sandbox_runtime_id AS sandboxRuntimeId, schema_version AS version FROM harness_instance_records WHERE harness_instance_id = ?'
      )
      .get(route.harnessInstanceId) as
      | { sandboxRuntimeId: string; version: number }
      | undefined
      | null);
  const rows = owner.sqlite
    .prepare(`SELECT p.storage_ref AS storageRef, p.attachment_generation AS attachmentGeneration,
      s.sandbox_runtime_id AS sandboxRuntimeId, s.sandbox_compatibility_key AS compatibility
      FROM worker_storage_participants p JOIN sandbox_runtime_records s
        ON s.storage_ref = p.storage_ref AND s.writer_generation = p.attachment_generation
      WHERE p.agent_session_id = ? AND p.workspace_id = ? AND p.thread_id = ?
        AND s.runtime_target_id = ? AND s.origin_host_epoch_id = ?
        AND (? IS NULL OR s.sandbox_runtime_id = ?) LIMIT 2`)
    .all(
      session.agentSessionId,
      session.workspaceId,
      session.threadId,
      session.runtimeTargetId,
      session.originPhysicalEpoch,
      create?.sandboxRuntimeId ?? null,
      create?.sandboxRuntimeId ?? null
    ) as Array<{
    storageRef: string;
    attachmentGeneration: number;
    sandboxRuntimeId: string;
    compatibility: string;
  }>;
  if (!create && !current && !route && rows.length === 0) {
    // A missing join is historical absence only when no other retained lineage survives.
    const participant = owner.sqlite
      .prepare('SELECT 1 FROM worker_storage_participants WHERE agent_session_id = ? LIMIT 1')
      .get(session.agentSessionId);
    if (!participant) return null;
  }
  if (rows.length !== 1)
    throw new Error('Original NanoHost placement has no unique AgentSession participant.');
  const row = rows[0]!;
  const participant = getWorkerStorageParticipant(owner, {
    ...row,
    agentSessionId: session.agentSessionId,
  });
  const original = participant && readNanoHostOriginalSandboxBinding(owner, participant);
  if (
    !original ||
    participant.workspaceId !== session.workspaceId ||
    participant.threadId !== session.threadId ||
    original.placement.sandboxRuntimeId !== row.sandboxRuntimeId ||
    original.retirementTarget.runtimeTargetId !== session.runtimeTargetId ||
    original.retirementTarget.deploymentId !== session.deploymentId ||
    original.retirementTarget.originHostEpochId !== session.originPhysicalEpoch ||
    (current !== undefined &&
      (current.sessionVersion !== 1 ||
        current.harnessVersion !== 1 ||
        current.workspaceId !== session.workspaceId ||
        current.threadId !== session.threadId ||
        current.sandboxRuntimeId !== row.sandboxRuntimeId)) ||
    (route !== null &&
      (routed?.version !== 1 || routed.sandboxRuntimeId !== row.sandboxRuntimeId)) ||
    (!create &&
      nanoHostSandboxId(row.compatibility) !==
        nanoHostSandboxIdFromBackendSessionId(session.backendSessionId))
  )
    throw new Error('Original NanoHost placement disagrees with its backend lineage.');
  if (
    mode === 'held' &&
    (participant.releaseProofRef !== null || original.placement.releaseProofRef !== null)
  )
    return null;
  return original;
}

/** Reads the exact provider address even after the participant or original placement was released. */
export function readOriginalNanoHostDeleteAddress(
  owner: NanoHostHarnessDb,
  session: WorkerBackendSessionRecord
): string | null {
  const original = readOriginalNanoHostPlacementForAttempt(owner, session, 'retained');
  if (!original) return null;
  if (original.placement.providerNativeId === null)
    throw new Error('Original NanoHost delete placement has no bound provider identity.');
  return original.placement.providerAddress;
}

/** Matches current or historical Delete fingerprints only with the exact original journal consumption. */
export function matchConsumedNanoHostDelete(
  original: ExecutionInvocation,
  linked: readonly LinkedExecutionInspection[],
  session: WorkerBackendSessionRecord,
  readOriginalAddress: () => string | null | undefined
): string | null {
  const recorded = readExactEffectReceiptConsumption(original, linked);
  if (recorded === null) return null;
  const sandboxId = readOriginalAddress();
  if (sandboxId === undefined) return null;
  if (sandboxId !== null && recorded === commandInputHash({ sandboxId, state: 'deleted' }))
    return recorded;
  const logicalId = nanoHostSandboxIdFromBackendSessionId(session.backendSessionId);
  return recorded === commandInputHash({ sandboxId: logicalId, state: 'deleted' })
    ? recorded
    : null;
}

/** Holds legacy projection removal until #951 supplies the original qualified retirement handoff. */
export function removeNanoHostSandboxRuntimeForHarness(
  owner: NanoHostHarnessDb,
  harnessInstanceId: string
): void {
  requireIdentity(harnessInstanceId, 'Harness');
  const row = owner.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion FROM harness_instance_records WHERE harness_instance_id = ?'
    )
    .get(harnessInstanceId) as { readonly schemaVersion: unknown } | undefined;
  if (!row) {
    return;
  }
  readRetainedV1(row, () => row);
  // The referenced Sandbox owns original placement history, not a disposable physical projection.
  throw new Error('Original Sandbox placement history requires qualified retirement.');
}

/** Keeps the original claim held; a physical Delete result cannot authorize deletion of its history. */
export function removeNanoHostSandboxRuntimeByBinding(
  owner: NanoHostHarnessDb,
  sandboxBindingRef: string
): void {
  requireIdentity(sandboxBindingRef, 'Sandbox binding');
  const original = owner.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
    )
    .get(sandboxBindingRef) as { readonly schemaVersion: unknown } | undefined;
  if (!original) return;
  readRetainedV1(original, () => original);
  // A6.4 must first join its existing proof owner; no Boolean or current-resident lookup can substitute.
  throw new Error('Original Sandbox placement history requires qualified retirement.');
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

/**
 * Drains the exact resident and all its Harnesses without claiming unknown cleanup or changing occupancy.
 *
 * @param owner Existing runtime record owner.
 * @param input Exact original physical Sandbox and Epoch.
 */
export function drainNanoHostSandboxAdmission(
  owner: NanoHostHarnessDb,
  input: { readonly sandboxBindingRef: string; readonly originPhysicalEpoch: string }
): void {
  owner.sqlite
    .transaction(() => {
      const unpromoted = owner.sqlite
        .prepare(`SELECT 1 FROM sandbox_runtime_records
        WHERE sandbox_binding_ref = ? AND origin_host_epoch_id = ? AND release_proof_ref IS NULL
          AND lifecycle_state = 'open' AND health_state = 'unknown' AND drain_state = 'draining'
          AND cleanup_state = 'unknown'`)
        .get(input.sandboxBindingRef, input.originPhysicalEpoch);
      if (unpromoted) {
        // A reservation is already draining. Record accepted cleanup as a fence before a racing Create can promote.
        fenceNanoHostSandboxRuntimeInTransaction(owner, {
          sandboxBindingRef: input.sandboxBindingRef,
          timestamp: new Date().toISOString(),
        });
        return;
      }
      owner.sqlite
        .prepare(`UPDATE sandbox_runtime_records SET drain_state = 'draining'
      WHERE sandbox_binding_ref = ? AND origin_host_epoch_id = ?`)
        .run(input.sandboxBindingRef, input.originPhysicalEpoch);
      owner.sqlite
        .prepare(`UPDATE harness_instance_records SET lifecycle_state = 'failed', drain_state = 'draining'
      WHERE sandbox_runtime_id IN (SELECT sandbox_runtime_id FROM sandbox_runtime_records
        WHERE sandbox_binding_ref = ? AND origin_host_epoch_id = ?)`)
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
    ...(input.operation === 'session.open' && input.workSlotRef !== undefined
      ? { workSlotRef: input.workSlotRef }
      : {}),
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

/** Original start identity with its independently retained placement, never a current-resident lookup. */
export interface NanoHostWorkerStartBinding {
  readonly startOperationId: string;
  readonly workerId: string;
  readonly sandboxRuntimeId: string;
  readonly agentSessionId: string;
  readonly workSlotRef: string;
  readonly placement: WorkerStoragePlacementRecord;
}

/** Reads an original authorized start through the admitted Native opening, including after later commands. */
export function readNanoHostWorkerStartBinding(
  coreDb: CoreDb,
  startOperationId: string,
  owner?: NanoHostHarnessDb
): NanoHostWorkerStartBinding | null {
  if (!/^[0-9a-f]{64}$/.test(startOperationId))
    throw new Error('NanoHost original Worker start identity is invalid.');
  const read = (sqlite: Database.Database): NanoHostWorkerStartBinding | null => {
    const row = sqlite
      .prepare(`SELECT start_operation_id AS startOperationId, worker_id AS workerId,
        sandbox_runtime_id AS sandboxRuntimeId, agent_session_id AS agentSessionId,
        work_slot_ref AS workSlotRef, schema_version AS schemaVersion
        FROM worker_start_bindings WHERE start_operation_id = ?`)
      .get(startOperationId) as
      | (Omit<NanoHostWorkerStartBinding, 'placement'> & { readonly schemaVersion: unknown })
      | undefined;
    if (!row) return null;
    readRetainedV1(row, () => row);
    if (
      !isEntityId('wkr', row.workerId) ||
      !isEntityId('sbxi', row.sandboxRuntimeId) ||
      !isEntityId('as', row.agentSessionId) ||
      !row.workSlotRef
    )
      throw new Error('NanoHost original Worker start binding is invalid.');
    const placement = getWorkerStoragePlacement(
      { sqlite },
      {
        sandboxRuntimeId: row.sandboxRuntimeId,
      }
    );
    if (!placement) throw new Error('NanoHost original Worker placement is unavailable.');
    const storage = getWorkerStorageBinding({ sqlite }, { storageRef: placement.storageRef });
    if (
      !storage?.contributors.some(
        (contributor) =>
          contributor.attachmentGeneration === placement.writerGeneration &&
          contributor.workSlotRef === row.workSlotRef
      )
    )
      throw new Error('NanoHost original Worker work slot conflicts with its placement.');
    return {
      startOperationId: row.startOperationId,
      workerId: row.workerId,
      sandboxRuntimeId: row.sandboxRuntimeId,
      agentSessionId: row.agentSessionId,
      workSlotRef: row.workSlotRef,
      placement,
    };
  };
  return owner ? read(owner.sqlite) : requireNanoHostObservation(coreDb, read);
}

/** Queues the prepared identity and first Worker binding in one extension transaction. */
export function queueNanoHostHarnessOperation(
  coreDb: CoreDb,
  input: QueueNanoHostHarnessOperationInput,
  owner: NanoHostHarnessDb = coreDb
): number {
  const body = requireHarnessOperationBody(input.operation, input.body);

  return owner.sqlite.transaction(() => {
    const harness = requireHarness(owner, input.harnessInstanceId);
    const command = input.prepared.command;
    const durableBody = redactHarnessWireBody(input.operation, input.prepared.wireBody);
    const commandBodyJson = canonicalJson(durableBody);
    if (
      command.schemaVersion !== 2 ||
      command.harnessInstanceId !== harness.harness_instance_id ||
      command.operation !== input.operation ||
      canonicalJson(command.body) !== commandBodyJson ||
      canonicalJson(requireDurableHarnessBody(input.operation, command.body)) !==
        canonicalJson(body) ||
      command.operationId !==
        harnessOperationId(harness, input.operation, command.sequence, durableBody)
    )
      throw new Error('NanoHost Harness prepared identity conflicts with the original command.');

    if (input.operation === 'session.open') {
      const original = readNanoHostWorkerStartBinding(coreDb, command.operationId, owner);
      if (original) {
        if (
          original.sandboxRuntimeId !== harness.sandbox_runtime_id ||
          original.agentSessionId !== body.agentSessionId ||
          (input.prepared.workSlotRef !== undefined &&
            original.workSlotRef !== input.prepared.workSlotRef)
        )
          throw new Error('NanoHost original Worker start binding conflicts.');
        // A replay only reads its original identity, even if a later command owns the slot or stop won.
        return command.sequence;
      }
      if (
        owner.sqlite
          .prepare('SELECT 1 FROM worker_start_bindings WHERE agent_session_id = ? LIMIT 1')
          .get(body.agentSessionId)
      )
        throw new Error('NanoHost AgentSession already has an original Worker start.');
    }
    const placement =
      input.operation === 'session.open'
        ? getWorkerStoragePlacement(owner, { sandboxRuntimeId: harness.sandbox_runtime_id })
        : null;
    if (input.operation === 'session.open' && (!placement || placement.releaseProofRef !== null))
      throw new Error('NanoHost Worker start requires its original admitted placement.');
    if (isNanoHostHarnessIngressFenced(coreDb, owner, input.harnessInstanceId))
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
    if (command.sequence !== harness.next_sequence) {
      throw new Error(
        'NanoHost Harness prepared identity conflicts with current binding or sequence.'
      );
    }
    if (placement) {
      const storage = getWorkerStorageBinding(owner, { storageRef: placement.storageRef });
      const workSlotRef = input.prepared.workSlotRef;
      if (
        !workSlotRef ||
        !storage ||
        storage.workspaceId !== body.workspaceId ||
        storage.attachmentGeneration !== placement.writerGeneration ||
        typeof body.agentSessionId !== 'string' ||
        typeof body.threadId !== 'string' ||
        !getHeldWorkerStorageParticipant(owner, storage, {
          agentSessionId: body.agentSessionId,
          workspaceId: body.workspaceId,
          threadId: body.threadId,
          workSlotRef,
        })
      )
        throw new Error('NanoHost Worker start conflicts with its admitted work slot.');
      owner.sqlite
        .prepare(`INSERT INTO worker_start_bindings
          (start_operation_id, worker_id, sandbox_runtime_id, agent_session_id, work_slot_ref, schema_version)
          VALUES (?, ?, ?, ?, ?, 1)`)
        .run(
          command.operationId,
          allocateEntityId('wkr'),
          placement.sandboxRuntimeId,
          body.agentSessionId,
          workSlotRef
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
  })();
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
      readonly sandboxRuntimeId: string;
      readonly queuedHarnessId: string | null;
    }
  | undefined {
  requireIdentity(sandboxIntegrationBindingRef, 'Sandbox Integration binding');
  const selected = owner.sqlite
    .prepare(
      `SELECT s.runtime_target_id AS targetId, s.origin_host_epoch_id AS physicalEpoch,
              s.sandbox_binding_ref AS bindingRef, s.sandbox_runtime_id AS sandboxRuntimeId,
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
        readonly sandboxRuntimeId: string;
        readonly queuedHarnessId: string | null;
      }
    | undefined;
  if (!selected && sandboxBindingRef === undefined) {
    throw new Error('NanoHost Sandbox Integration binding is missing or stale.');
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
  admitted?: { readonly owner: NanoHostHarnessDb }
): NanoHostHarnessCommand | null {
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
      isNanoHostSandboxIngressFenced(coreDb, integration)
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
      readCoreHarnessConsumption(coreDb, {
        harnessBindingRef: harness.harness_binding_ref,
        operationId: receipt.result.operationId,
        sequence: receipt.result.sequence,
        resultFingerprint: receipt.resultFingerprint,
      }) === null
    )
      return null;
    requireConsumedHarnessResult(coreDb, harness);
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
          now
        );
      else setHarnessUnknown(owner, harness.harness_instance_id, now, 'queued');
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
    const sessionCompatibilityKey =
      operation === 'turn.steer'
        ? undefined
        : requireOperationLineage(coreDb, harness, operation, body, owner);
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
  input: ExpireNanoHostHarnessQueuedOperationInput
): void {
  try {
    const harness = requireHarnessByBinding(owner, input.harnessBindingRef);
    if (harness.operation_state !== 'queued') {
      throw new Error('NanoHost Harness enqueue expiry does not match a queued operation.');
    }
    const expected = input.expectedInspection;
    if (expected) {
      withdrawUndispatchedInspection(
        owner,
        harness,
        expected.operationId,
        expected.sequence,
        input.timestamp
      );
      return;
    }
    setHarnessUnknown(owner, harness.harness_instance_id, input.timestamp, 'queued');
  } catch (error) {
    throw error;
  }
}

/** Dispatch and expiry contend for one slot. Only a still-queued original inspection proved no carriage. */
function withdrawUndispatchedInspection(
  owner: NanoHostHarnessDb,
  harness: HarnessRow,
  operationId: string,
  sequence: number,
  timestamp: string
): void {
  const removed = owner.sqlite
    .prepare(`UPDATE harness_instance_records
      SET operation_state='idle', operation=NULL, operation_id=NULL, operation_sequence=NULL,
          command_body_json=NULL, command_fingerprint=NULL, updated_at=?
      WHERE harness_instance_id=? AND operation_state='queued' AND operation='session.inspect'
        AND operation_id=? AND operation_sequence=? AND next_sequence=?`)
    .run(timestamp, harness.harness_instance_id, operationId, sequence, sequence);
  if (removed.changes !== 1) throw new Error('NanoHost queued inspection changed before expiry.');
  // The predecessor's settled result and sequence stay available for exact readback.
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
  admittedOwner?: NanoHostHarnessDb
): 'settled' | 'replayed' {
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
      ['idle', 'settled', 'queued', 'unknown'].includes(harness.operation_state) &&
      retained?.operationId === input.result.operationId;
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
      harness.operation_state !== 'dispatched' ||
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
      if (input.result.disposition === 'succeeded' && consumerContext)
        requireNanoHostCloseResumeHandoff(coreDb, owner, harness, command, consumerContext);
      const key = idleHarnessConsumptionKey(harness, input.result);
      const consumer = idleHarnessConsumer(coreDb, owner, harness, command);
      if (admittedOwner) {
        if (readCoreHarnessConsumption(coreDb, key) !== consumer)
          throw new Error('NanoHost idle close requires its original Core deciding writer.');
      } else if (consumer !== null) {
        recordCoreHarnessConsumption(coreDb, key, consumer, input.timestamp);
      }
    }
    const resultJson = canonicalJson({
      ...input.result,
      ...(consumerContext ? { consumerContext } : {}),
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
    if (input.result.disposition === 'unknown') {
      setHarnessUnknown(owner, harness.harness_instance_id, input.timestamp);
      const retainedUnknown = owner.sqlite
        .prepare(`UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?
          WHERE harness_instance_id = ? AND operation_state = 'unknown'
            AND operation_id = ? AND operation_sequence = ?`)
        .run(
          resultJson,
          sha256Hex(resultJson),
          harness.harness_instance_id,
          input.result.operationId,
          input.result.sequence
        );
      if (retainedUnknown.changes !== 1)
        throw new Error('NanoHost Harness unknown receipt changed concurrently.');
    } else {
      if (input.result.disposition === 'succeeded') {
        projectSuccessfulResult(owner, harness, input.result.body, input.timestamp);
      }
      const update = owner.sqlite
        .prepare(
          `UPDATE harness_instance_records
         SET operation_state = 'settled', result_json = ?, result_fingerprint = ?,
             next_sequence = next_sequence + 1, updated_at = ?
         WHERE harness_instance_id = ? AND operation_state = 'dispatched'
           AND operation_id = ? AND operation_sequence = ?`
        )
        .run(
          resultJson,
          sha256Hex(resultJson),
          input.timestamp,
          harness.harness_instance_id,
          input.result.operationId,
          input.result.sequence
        );
      if (update.changes !== 1) {
        throw new Error('NanoHost Harness result settlement changed concurrently.');
      }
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
  timestamp: string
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
         SET open_session_count = open_session_count - 1, active_turn_count = active_turn_count - ?
         WHERE harness_instance_id = ? AND open_session_count > 0 AND active_turn_count >= ?`
      )
      .run(releasedTurns, harness.harness_instance_id, releasedTurns);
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
  const reportedState = body.nativeHandleState;
  const reportedDigest = body.nativeHandleDigest;
  const bindingState = owner.sqlite
    .prepare(
      `SELECT lifecycle_state AS lifecycleState, native_handle_state AS nativeHandleState,
              native_handle_digest AS nativeHandleDigest FROM agent_session_runtime_bindings
       WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`
    )
    .get(bindingId, harness.harness_instance_id) as
    | {
        readonly lifecycleState: string;
        readonly nativeHandleState: string;
        readonly nativeHandleDigest: string | null;
      }
    | undefined;
  if (!bindingState) {
    throw new Error('NanoHost Harness result binding is missing.');
  }
  if (harness.operation === 'session.open' && command.resume !== null) {
    const resume = HarnessResumeSchema.parse(command.resume);
    if (reportedState !== 'ready' || reportedDigest !== resume.digest)
      throw new Error('NanoHost Harness open conflicts with the original resume digest.');
  }
  const { nativeHandleState: priorState, nativeHandleDigest: acceptedDigest } = bindingState;
  if (
    (reportedState === 'pending' && (priorState !== 'pending' || acceptedDigest !== null)) ||
    (reportedState === 'absent' &&
      ((priorState !== 'pending' && priorState !== 'absent') || acceptedDigest !== null)) ||
    (reportedState === 'ready' &&
      (priorState === 'absent' || (acceptedDigest !== null && reportedDigest !== acceptedDigest)))
  )
    throw new Error('NanoHost Harness native handle transition conflicts with its accepted proof.');
  // An unknown observation cannot erase accepted proof or reopen confirmed absence.
  // Retain the actual observation in the receipt, independently of the binding projection.
  const nativeHandleState =
    reportedState === 'unknown' && priorState === 'absent' ? 'absent' : reportedState;
  const nativeHandleDigest = reportedState === 'unknown' ? acceptedDigest : reportedDigest;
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
  const binding = owner.sqlite
    .prepare(
      `SELECT schema_version AS schemaVersion, agent_session_id AS agentSessionId, workspace_id AS workspaceId,
              thread_id AS threadId, lifecycle_state AS lifecycleState,
              current_turn_id AS currentTurnId, current_attempt_id AS currentAttemptId,
              next_turn_sequence AS nextTurnSequence, native_environment_json AS nativeEnvironment,
              agent_session_compatibility_key AS compatibilityKey
       FROM agent_session_runtime_bindings
       WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`
    )
    .get(body.agentSessionRuntimeBindingId, harness.harness_instance_id) as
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
  if (consumer !== null && result.disposition === 'succeeded')
    requireNanoHostCloseResumeHandoff(
      coreDb,
      owner,
      harness,
      command,
      readHarnessConsumerContext(owner, harness, command)
    );
  return consumer === null ? null : { key: idleHarnessConsumptionKey(harness, result), consumer };
}

/** Reads the original Native close after its binding has been removed by successful projection. */
export function hasSettledOriginalHarnessClose(
  owner: NanoHostHarnessDb,
  lease: NanoHostRecoveryLease,
  sandboxRuntimeId: string
): boolean {
  const { attempt, grant } = lease;
  const original = readNanoHostWorkerLease(owner, grant, attempt);
  if (!original) return false;
  const harness = requireHarness(owner, original.binding.harnessInstanceId);
  const sequence = harness.operation_sequence;
  const operationId = harness.operation_id;
  if (
    harness.sandbox_runtime_id !== sandboxRuntimeId ||
    harness.operation !== 'session.close' ||
    harness.operation_state !== 'settled' ||
    !operationId ||
    sequence === null ||
    sequence <= original.binding.harnessSequence
  )
    return false;
  const command = requireHarnessCloseCommand(harness);
  const receipt = readRetainedHarnessResult(harness);
  if (
    command.agentSessionId !== attempt.agentSessionId ||
    operationId !== harnessOperationId(harness, 'session.close', sequence, command) ||
    !receipt ||
    receipt.result.operationId !== operationId ||
    receipt.result.sequence !== sequence ||
    !isDeepStrictEqual(receipt.retained.consumerContext, {
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
    })
  )
    return false;
  const result = requireHarnessResult('session.close', receipt.result, harness.max_active_turns);
  return (
    result.disposition === 'succeeded' &&
    result.body.state === 'closed' &&
    result.body.privateState === 'absent'
  );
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

/** Requires the original Workspace and placement handoff when a close would remove accepted proof. */
function requireNanoHostCloseResumeHandoff(
  coreDb: CoreDb,
  owner: NanoHostHarnessDb,
  harness: HarnessRow,
  command: Readonly<Record<string, unknown>>,
  context: { readonly workspaceId: string; readonly threadId: string }
): void {
  const failure = 'NanoHost AgentSession close has no exact durable resume handoff.';
  const binding = owner.sqlite
    .prepare(`SELECT native_handle_state AS state, native_handle_digest AS digest
      FROM agent_session_runtime_bindings
      WHERE agent_session_runtime_binding_id = ? AND harness_instance_id = ?`)
    .get(command.agentSessionRuntimeBindingId, harness.harness_instance_id) as
    | { state: string; digest: string | null }
    | undefined;
  if (!binding) throw new Error(failure);
  // These null-digest states never accepted ready proof, even if inspection lost visibility.
  if (binding.digest === null && ['pending', 'unknown', 'absent'].includes(binding.state)) return;
  if (
    (binding.state !== 'ready' && binding.state !== 'unknown') ||
    binding.digest === null ||
    !/^[a-f0-9]{64}$/.test(binding.digest)
  )
    throw new Error(failure);

  const agentSessionId = requireIdentity(command.agentSessionId, 'close AgentSession');
  try {
    // Do not select by the current Harness command or the Volume's current holder.
    const starts = owner.sqlite
      .prepare(
        'SELECT start_operation_id FROM worker_start_bindings WHERE agent_session_id = ? LIMIT 2'
      )
      .pluck()
      .all(agentSessionId) as string[];
    if (starts.length !== 1) throw new Error(failure);
    const start = readNanoHostWorkerStartBinding(coreDb, starts[0]!, owner);
    if (start?.sandboxRuntimeId !== harness.sandbox_runtime_id) throw new Error(failure);

    // The Workspace is a separate owner. Observe its already committed proof; never repair it here.
    const workspace = openWorkspaceReadDb(coreDb.dataRoot, context.workspaceId);
    try {
      const row = readProduct(
        workspace.sqlite,
        { kind: 'workspace', workspaceId: context.workspaceId },
        'agent-session',
        agentSessionId
      );
      const session = row && AgentSessionRecordSchema.parse(row.record);
      if (
        session?.id !== agentSessionId ||
        session.threadId !== context.threadId ||
        !session.environmentPackageSnapshotId ||
        session.nativeHandleDigest !== binding.digest ||
        session.retainedStorage?.storageRef !== start.placement.storageRef ||
        session.retainedStorage.workSlotRef !== start.workSlotRef ||
        session.retainedStorage.attachmentGeneration !== start.placement.writerGeneration
      )
        throw new Error(failure);
    } finally {
      workspace.sqlite.close();
    }
  } catch (error) {
    // Keep the cause for the owning diagnostics without exposing retained values in the message.
    throw new Error(failure, { cause: error });
  }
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
  acknowledgedAt?: string
): string | null {
  const receipt = readRetainedHarnessResult(harness);
  if (!receipt) return null;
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

/** Identifies the retained unknown command; only the covering owner can use this for closeout. */
export function readNanoHostUnknownJournalCommand(
  owner: NanoHostHarnessDb,
  lease: NanoHostRecoveryLease,
  sandboxRuntimeId: string
) {
  const { grant, attempt } = lease;
  const original = readNanoHostWorkerLease(owner, grant, attempt);
  if (!original) return null;
  const harness = requireHarness(owner, original.binding.harnessInstanceId);
  const operation = harness.operation;
  const operationId = harness.operation_id;
  const sequence = harness.operation_sequence;
  if (
    harness.sandbox_runtime_id !== sandboxRuntimeId ||
    harness.operation_state !== 'unknown' ||
    (operation !== 'turn.interrupt' &&
      operation !== 'turn.steer' &&
      operation !== 'session.close' &&
      operation !== 'turn.start') ||
    !operationId ||
    sequence === null ||
    (operation === 'turn.start'
      ? attempt.disposition !== 'unknown' ||
        operationId !== original.binding.harnessOperationId ||
        sequence !== original.binding.harnessSequence
      : sequence <= original.binding.harnessSequence) ||
    !harness.command_body_json ||
    sha256Hex(harness.command_body_json) !== harness.command_fingerprint
  )
    return null;
  const command = requireHarnessOperationBody(operation, readJsonObject(harness.command_body_json));
  if (
    operationId !== harnessOperationId(harness, operation, sequence, command) ||
    command.agentSessionId !== attempt.agentSessionId ||
    !owner.sqlite
      .prepare(`SELECT 1 FROM agent_session_runtime_bindings
      WHERE schema_version=1 AND agent_session_runtime_binding_id=? AND harness_instance_id=?
        AND agent_session_id=? AND workspace_id=? AND thread_id=?`)
      .get(
        command.agentSessionRuntimeBindingId,
        harness.harness_instance_id,
        attempt.agentSessionId,
        attempt.workspaceId,
        attempt.threadId
      ) ||
    (operation !== 'session.close' &&
      (command.turnId !== attempt.turnId || command.leaseId !== attempt.attemptId)) ||
    ((operation === 'turn.steer' || operation === 'turn.start') &&
      (command.workspaceId !== attempt.workspaceId ||
        command.threadId !== attempt.threadId ||
        command.packageSnapshotId !== attempt.inputRef)) ||
    (operation === 'turn.start' && command.deadline !== attempt.deadline)
  )
    return null;
  return { operation, operationId, sequence, bindingRef: harness.harness_binding_ref };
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
  target: NanoHostRuntimeTargetRecord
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
        AND origin_host_epoch_id=?`)
    .get(
      harness.sandbox_runtime_id,
      session.sandboxBindingRef,
      target.targetId,
      session.originPhysicalEpoch
    );
  const laterFence =
    target.physicalEpoch !== session.originPhysicalEpoch
      ? readAppliedOriginalEpochFenceRef(coreDb, owner.sqlite, target, session.originPhysicalEpoch)
      : null;
  if (
    attempt.phase !== 'closing' ||
    (attempt.fenceRef !== null && laterFence !== attempt.fenceRef) ||
    !['cleanup-pending', 'cleanup-failed'].includes(session.state) ||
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
    !isNanoHostPhysicalEpoch(target.physicalEpoch)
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
    if (!receipt) return null;
    const result = requireHarnessResult('session.close', receipt.result, harness.max_active_turns);
    const widened =
      result.disposition === 'refused' && result.body.reasonCode === 'cleanup_required';
    if (
      (widened
        ? close.state !== 'failed'
        : !sandbox ||
          close.state !== 'completed' ||
          result.disposition !== 'succeeded' ||
          result.body.state !== 'closed' ||
          result.body.privateState !== 'absent' ||
          target.connectionGeneration !== Number(grant.generation) ||
          target.physicalEpoch !== session.originPhysicalEpoch) ||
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
    const linked = readExecutionJournalLinkedInspections(workspace, close.ref);
    if (
      !('turnId' in consumer) ||
      consumer.turnId !== attempt.turnId ||
      consumer.workspaceId !== attempt.workspaceId ||
      consumer.executionId !== executionId ||
      !linked.some(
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
    if (!widened) return { operationId, sequence, absence: false };

    // A refusal never proves absence. Join the original issued Delete to this exact refusal;
    // only applied coverage of its old domain can finish the unknown Delete and pending sends.
    const placement = readOriginalNanoHostPlacementForAttempt(owner, session, 'retained');
    if (
      placement?.placement.sandboxRuntimeId !== harness.sandbox_runtime_id ||
      target.physicalEpoch === session.originPhysicalEpoch ||
      target.connectionGeneration <= Number(grant.generation) ||
      !hasAppliedOriginalEpochFence(coreDb, owner.sqlite, target, session.originPhysicalEpoch) ||
      attempt.disposition !== 'accepted' ||
      inspectAcceptedNanoHostFinalInDb(coreDb, owner.sqlite, attempt.attemptId).state !==
        'settled' ||
      harness.active_turn_count !== 0 ||
      harness.drain_state !== 'draining' ||
      !isDeepStrictEqual(readHarnessConsumerContext(owner, harness, command), {
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
      })
    )
      return null;
    const deletes = workspace.sqlite
      .prepare(`SELECT step_id FROM control_execution_steps WHERE execution_id=?
        AND json_extract(invocation_json,'$.carriage.operation')='sandbox.delete'
        AND json_extract(control_json,'$.kind')<>'consume-receipt' LIMIT 2`)
      .pluck()
      .all(executionId) as string[];
    if (deletes.length !== 1) return null;
    const deletion = readExecutionJournalInvocation(workspace, {
      execution: close.ref.execution,
      stepId: deletes[0]!,
    });
    const { requestId } = createNanoHostEffectRequest(
      session,
      attempt.attemptId,
      'sandbox.delete',
      nanoHostCleanupEffectInput(session, attempt.attemptId)
    );
    const carriage = {
      operation: 'sandbox.delete',
      requestId,
      sequence: null,
      bindingRef: attempt.bindingRef,
    };
    return deletion.state === 'unknown' &&
      deletion.control.outputRefs.length === 0 &&
      linked.some(({ inspection }) => isDeepStrictEqual(inspection.ref, deletion.ref)) &&
      isDeepStrictEqual(deletion.carriage, carriage) &&
      deletion.control.attemptId === attempt.attemptId &&
      deletion.control.operationId === requestId &&
      deletion.control.kind === 'inspect-cleanup' &&
      deletion.control.workId === attempt.turnId &&
      deletion.control.fingerprint ===
        commandInputHash({
          execution: readExecutionJournalRoot(workspace, deletion.ref.execution).fingerprint,
          kind: 'inspect-cleanup',
          carriage,
        })
      ? { operationId, sequence, absence: true }
      : null;
  }

  // The absence writer can retire this exact queued/dispatched command to unknown after
  // readiness, so a journal or Harness bookkeeping clock cannot qualify or disqualify it.
  if (
    !sandbox ||
    !laterFence ||
    target.connectionGeneration <= Number(grant.generation) ||
    (receipt && receipt.result.disposition !== 'unknown') ||
    (!(
      close.state === 'intent' &&
      ['queued', 'dispatched', 'unknown'].includes(harness.operation_state)
    ) &&
      !(close.state === 'unknown' && harness.operation_state === 'unknown'))
  )
    return null;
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
      WHERE sandbox_runtime_id=? AND runtime_target_id=? AND origin_host_epoch_id=?`)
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
  const appliedPredecessor =
    target.physicalEpoch !== session.originPhysicalEpoch &&
    hasAppliedOriginalEpochFence(core, sqlite, target, session.originPhysicalEpoch);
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
    (!proof && target.physicalEpoch !== session.originPhysicalEpoch && !appliedPredecessor) ||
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
  const readyFenceReceipt =
    !!receipt &&
    !occurrence &&
    !!attempt.fenceRef &&
    appliedPredecessor &&
    receipt.physicalEpoch !== session.originPhysicalEpoch &&
    receipt.connectionGeneration <= target.connectionGeneration &&
    (receipt.connectionGeneration !== target.connectionGeneration ||
      receipt.physicalEpoch === target.physicalEpoch);
  if (
    (occurrence &&
      (occurrence.targetId !== target.targetId ||
        occurrence.identityId !== target.identityId ||
        occurrence.deploymentId !== target.deploymentId ||
        occurrence.physicalEpoch !== session.originPhysicalEpoch ||
        occurrence.connectionGeneration > target.connectionGeneration)) ||
    (receipt &&
      !readyFenceReceipt &&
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
      s.sandbox_binding_ref AS sandboxBinding, s.origin_host_epoch_id AS originEpoch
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
    if (readyFenceReceipt && attempt.phase === 'closed') {
      const placement = readOriginalNanoHostPlacementForAttempt({ sqlite }, session, 'retained');
      if (
        placement?.placement.releaseProofRef &&
        storage.state === 'idle' &&
        storage.currentSandboxBindingRef === null
      ) {
        const absence = requireCorePlacementWriterAbsence(
          core,
          { sqlite },
          attempt.attemptId,
          placement.sandboxBindingRef,
          'retained'
        );
        return absence.absence === 'epoch' &&
          absence.proofRef === placement.placement.releaseProofRef
          ? digest
          : undefined;
      }
    }
    return proof?.occurrence &&
      storage.state === 'idle' &&
      storage.currentSandboxBindingRef === null &&
      !sqlite
        .prepare('SELECT 1 FROM sandbox_runtime_records WHERE sandbox_binding_ref=?')
        .get(session.sandboxBindingRef)
      ? digest
      : undefined;
  }
  const [binding] = bindings;
  if (
    appliedPredecessor &&
    (!receipt || readyFenceReceipt) &&
    bindings.length === 1 &&
    binding &&
    storage.state === 'idle' &&
    storage.currentSandboxBindingRef === null &&
    binding.nativeHandleDigest === product.nativeHandleDigest &&
    binding.harnessBindingRef === bindingRef &&
    isRetiredOriginalAgentSessionBinding(core, sqlite, attempt, binding.bindingId)
  )
    return digest;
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
    !getHeldWorkerStorageParticipant({ sqlite }, storage, {
      ...session,
      workSlotRef: retained.workSlotRef,
    }) ||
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
    readCoreHarnessConsumption(coreDb, {
      harnessBindingRef: harness.harness_binding_ref,
      operationId: receipt.result.operationId,
      sequence: receipt.result.sequence,
      resultFingerprint: receipt.resultFingerprint,
    }) === null
  )
    return null;
  if (
    incoming.operationId !== receipt.result.operationId ||
    incoming.sequence !== receipt.result.sequence
  )
    return null;
  requireConsumedHarnessResult(coreDb, harness);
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
  timestamp: string,
  fromState: 'queued' | 'dispatched' = 'dispatched'
): void {
  const harness = requireHarness(owner, harnessInstanceId);
  const update = owner.sqlite
    .prepare(
      `UPDATE harness_instance_records
       SET operation_state = 'unknown', lifecycle_state = 'failed',
           drain_state = 'draining', updated_at = ?
       WHERE harness_instance_id = ? AND operation_state = ?`
    )
    .run(timestamp, harnessInstanceId, fromState);
  if (update.changes !== 1) {
    throw new Error('NanoHost Harness unknown cleanup transition changed concurrently.');
  }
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
          'SELECT sandbox_runtime_id AS sandboxRuntimeId FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
        )
        .get(input.sandboxBindingRef) as { readonly sandboxRuntimeId: string } | undefined)
    : (owner.sqlite
        .prepare(
          `SELECT s.sandbox_runtime_id AS sandboxRuntimeId
           FROM sandbox_runtime_records s
           JOIN harness_instance_records h ON h.sandbox_runtime_id = s.sandbox_runtime_id
           WHERE h.harness_binding_ref = ?`
        )
        .get(input.harnessBindingRef) as { readonly sandboxRuntimeId: string } | undefined);
  if (!sandbox) {
    return;
  }
  const harnesses = owner.sqlite
    .prepare(
      'SELECT schema_version AS schemaVersion FROM harness_instance_records WHERE sandbox_runtime_id = ?'
    )
    .all(sandbox.sandboxRuntimeId);
  for (const harness of harnesses) readRetainedV1(harness, () => harness);
  const sandboxUpdate = owner.sqlite
    .prepare(
      `UPDATE sandbox_runtime_records
       SET lifecycle_state = 'failed', health_state = 'unknown', drain_state = 'draining',
           cleanup_state = 'unknown', updated_at = ?
       WHERE sandbox_runtime_id = ?`
    )
    .run(input.timestamp, sandbox.sandboxRuntimeId);
  if (sandboxUpdate.changes !== 1) {
    throw new Error('NanoHost Sandbox fence changed concurrently.');
  }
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

/** Reads the exact Native resident identity used by the Core ingress fences. */
export function isNanoHostHarnessIngressFenced(
  core: CoreDb,
  owner: NanoHostHarnessDb,
  harnessInstanceId: string
): boolean {
  const row = owner.sqlite
    .prepare(`SELECT s.runtime_target_id AS targetId,
    s.origin_host_epoch_id AS physicalEpoch, s.sandbox_binding_ref AS bindingRef,
    s.sandbox_runtime_id AS sandboxRuntimeId
    FROM sandbox_runtime_records s JOIN harness_instance_records h
      ON h.sandbox_runtime_id=s.sandbox_runtime_id WHERE h.harness_instance_id=?`)
    .get(harnessInstanceId) as
    | { targetId: string; physicalEpoch: string; bindingRef: string; sandboxRuntimeId: string }
    | undefined;
  return row !== undefined && isNanoHostSandboxIngressFenced(core, row);
}
