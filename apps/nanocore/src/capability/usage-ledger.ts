import type { TimelineRunEntry } from '@openkit/app-api-schemas';
import {
  type CapabilityCall,
  type GatewayRouteLineageEntry,
  UsageRecordSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { OperationError } from '../operation-error.js';
import type { PreparedControlPermissionDecision } from '../policy/permission-decisions.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import {
  ADMINISTRATION_POLICY_PROPOSE_FAMILY,
  ADMINISTRATION_POLICY_PROPOSE_TOOL,
  type AdministrationToolCallStatus,
  type AdministrationToolCallTerminalStatus,
  type AdmitBoundAdministrationToolCallInput,
  type AdmittedBoundAdministrationToolCall,
  admitBoundAdministrationToolCallInTx,
  assertWorkspaceCapabilityActor,
  type BoundAdministrationToolCall,
  type BoundAdministrationToolCallDamageReason,
  type BoundAdministrationToolCallInspection,
  type CapabilityAdmissionProofRead,
  type CapabilityAuditLineage,
  type CapabilityCallAdmissionProof,
  type CapabilityCallLedgerRecord,
  type CapabilityLedgerOwner,
  type CurrentLaunchLlmUsage,
  type FinishBoundAdministrationToolCallInput,
  finishBoundAdministrationToolCallInTx,
  finishCapabilityCallOffMain,
  type GatewayCallContext,
  type InspectBoundAdministrationToolCallQuery,
  inspectBoundAdministrationToolCallInTx,
  listCapabilityAdmissionProofsOffMain,
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  parseSourceIdsJson,
  readCapabilityAdmissionProofOffMain,
  readLatestCurrentLaunchLlmUsageOffMain,
  recordUsageOffMain,
  recoverRunningCapabilityCallsOffMain,
  type ServerGatewayCallContext,
  type StartedCapabilityCall,
  sourceIdsJson,
  stampCapabilityCallSchemaSnapshotOffMain,
  startCapabilityCallOffMain,
  type UsageMeasurementInput,
  type VerifyBoundAdministrationToolCallQuery,
  verifyBoundAdministrationToolCallInTx,
  writeGatewayRouteLineageOffMain,
} from './gateway-storage.js';

/** Gateway entry for atomic external Action admission, settlement and replay. */
export {
  ACTION_RECEIPT_RESULT_MAX_BYTES,
  type ActionReceiptExtension,
  ActionReceiptTargetKeySchema,
  type CapabilityCallRow,
  capabilityAuditOutcome,
  findActionReceiptOffMain,
  findCapabilityCallByIdInTx,
  finishCapabilityCallOffMain,
  linkCapabilityCallInTx,
  readCapabilityAdmissionProofInTx,
  startCapabilityCallOffMain,
  storedActionReceipt,
} from './gateway-storage.js';

export type {
  AdministrationToolCallStatus,
  AdministrationToolCallTerminalStatus,
  AdmitBoundAdministrationToolCallInput,
  AdmittedBoundAdministrationToolCall,
  BoundAdministrationToolCall,
  BoundAdministrationToolCallDamageReason,
  BoundAdministrationToolCallInspection,
  CapabilityAdmissionProofRead,
  CapabilityAuditLineage,
  CapabilityCallAdmissionProof,
  CapabilityCallLedgerRecord,
  CapabilityLedgerOwner,
  CurrentLaunchLlmUsage,
  FinishBoundAdministrationToolCallInput,
  GatewayCallContext,
  InspectBoundAdministrationToolCallQuery,
  ServerGatewayCallContext,
  StartedCapabilityCall,
  UsageMeasurementInput,
  VerifyBoundAdministrationToolCallQuery,
};

export {
  ADMINISTRATION_POLICY_PROPOSE_FAMILY,
  ADMINISTRATION_POLICY_PROPOSE_TOOL,
  admitBoundAdministrationToolCallInTx,
  assertWorkspaceCapabilityActor,
  finishBoundAdministrationToolCallInTx,
  inspectBoundAdministrationToolCallInTx,
  listCapabilityAdmissionProofsOffMain,
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  parseSourceIdsJson,
  readCapabilityAdmissionProofOffMain,
  readLatestCurrentLaunchLlmUsageOffMain,
  recoverRunningCapabilityCallsOffMain,
  sourceIdsJson,
  verifyBoundAdministrationToolCallInTx,
};

/** Builds contacted MCP tool call measurement batch. */
export function mcpToolContactUsage(now: string): {
  readonly records: UsageMeasurementInput[];
  readonly now: string;
} {
  return {
    records: [
      {
        category: 'tool',
        unit: 'tool_calls',
        quantity: 1,
        source: 'mcp-gateway-request-dispatched',
      },
    ],
    now,
  };
}

/** Optional server-work ledger handle passed by Server LLM callers. */
export interface ServerGatewayCallLedgerHandle {
  readonly call: StartedCapabilityCall<ServerGatewayCallContext>;
  claimContact(): Promise<void>;
  recordUsage(input: Pick<RecordUsageInput, 'records' | 'now'>): Promise<string[]>;
  finish(
    input: Omit<FinishCapabilityCallInput, 'workspaceDb' | 'callId' | 'serverWorkCall'>
  ): Promise<void>;
  writeRouteLineage(input: {
    readonly logicalModelId: string;
    readonly entry: GatewayRouteLineageEntry;
    readonly entryIndex?: number | undefined;
  }): Promise<number>;
}

/** Server input for the shared capability-call writer. */
export interface StartServerCapabilityCallInput extends ServerGatewayCallContext {
  readonly decision?: PreparedControlPermissionDecision | undefined;
  readonly admissionProof?: CapabilityCallAdmissionProof | undefined;
  readonly requireAdmissionProof?: boolean | undefined;
  readonly auditLineage?: CapabilityAuditLineage | undefined;
  readonly workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'core' }>;
  readonly callId?: string | undefined;
  readonly systemPromptDigest?: string | undefined;
  readonly now?: Date | undefined;
}

/** Input for starting one capability call. */
export interface StartCapabilityCallInput extends GatewayCallContext {
  readonly decision?: PreparedControlPermissionDecision | undefined;
  readonly admissionProof?: CapabilityCallAdmissionProof | undefined;
  readonly requireAdmissionProof?: boolean | undefined;
  readonly auditLineage?: CapabilityAuditLineage | undefined;
  readonly workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'workspace' }>;
  readonly callId?: string | undefined;
  readonly systemPromptDigest?: string | undefined;
  readonly freshSystemPromptDigest?: string | undefined;
  readonly initializeRaw?: boolean | undefined;
  readonly now?: Date | undefined;
}

/** Input for recording usage rows for one capability call. */
export interface RecordUsageInput {
  readonly serverWorkCall?: ServerGatewayCallLedgerHandle | undefined;
  readonly workspaceDb: CapabilityLedgerOwner;
  readonly call: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>;
  readonly records: UsageMeasurementInput[];
  readonly auditLineage?: CapabilityAuditLineage | undefined;
  readonly now?: Date | undefined;
}

/** Input for finishing one capability call. */
export interface FinishCapabilityCallInput {
  readonly serverWorkCall?: ServerGatewayCallLedgerHandle | undefined;
  readonly upstreamHttpStatus?: number | undefined;
  readonly refusedResultBytes?: number | undefined;
  readonly deliveredKnowledgeAnswer?: string | undefined;
  readonly workspaceDb: CapabilityLedgerOwner;
  readonly callId: string;
  readonly status: Exclude<CapabilityCall['status'], 'queued' | 'running'>;
  readonly errorCode?: string | null | undefined;
  readonly auditLineage?: CapabilityAuditLineage | undefined;
  readonly now?: Date | undefined;
}

/** Input for binding a running call to its observed schema snapshot. */
export interface StampCapabilityCallSchemaSnapshotInput {
  readonly workspaceDb: CapabilityLedgerOwner;
  readonly callId: string;
  readonly schemaSnapshotId: string;
}

/** Existing call and admitted owner supplied to the shared Gateway dispatcher. */
export interface GatewayCallLedgerBinding {
  readonly serverWorkCall?: ServerGatewayCallLedgerHandle | undefined;
  readonly workspaceDb: CapabilityLedgerOwner;
  readonly call: StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>;
}

/** Starts a capability call through its off-Main database owner before any upstream contact. */
export function startCapabilityCall(
  input: StartServerCapabilityCallInput
): Promise<StartedCapabilityCall<ServerGatewayCallContext>>;
export function startCapabilityCall(
  input: StartCapabilityCallInput & Record<string, unknown>
): Promise<StartedCapabilityCall>;
export function startCapabilityCall(
  input: (StartCapabilityCallInput & Record<string, unknown>) | StartServerCapabilityCallInput
): Promise<StartedCapabilityCall<GatewayCallContext | ServerGatewayCallContext>> {
  if (
    input.capabilityId === ADMINISTRATION_POLICY_PROPOSE_TOOL ||
    input.operation === ADMINISTRATION_POLICY_PROPOSE_TOOL
  ) {
    return Promise.reject(
      new OperationError(
        'invalid_request',
        'Bound Administration Tool calls require governed Workspace transaction admission.',
        400
      )
    );
  }
  assertWorkspaceCapabilityActor(input);
  const owner = input.workspaceDb;
  if (owner.scope === 'core') {
    if ('workspaceId' in input && input.workspaceId !== undefined) {
      return Promise.reject(new Error('Capability call database owner mismatch.'));
    }
    if (input.family === 'llm' && input.capabilityId === 'llm.decision') {
      return Promise.reject(
        new OperationError(
          'operation_storage_unavailable',
          'Server Security Review is unavailable.',
          503
        )
      );
    }
    const serverInput = input as StartServerCapabilityCallInput;
    const context: ServerGatewayCallContext = {
      owner: { kind: 'server' },
      authorityActor: serverInput.authorityActor ?? null,
      ...(serverInput.authentication !== undefined
        ? { authentication: serverInput.authentication }
        : {}),
      threadId: serverInput.threadId ?? null,
      turnId: serverInput.turnId ?? null,
      itemId: serverInput.itemId ?? null,
      agentId: serverInput.agentId ?? null,
      launchId: serverInput.launchId ?? null,
      packageSnapshotId: serverInput.packageSnapshotId ?? null,
      schemaSnapshotId: serverInput.schemaSnapshotId ?? null,
      runtimeOriginRef: serverInput.runtimeOriginRef ?? null,
      runtimeCacheLineageRef: serverInput.runtimeCacheLineageRef ?? null,
      requestId: serverInput.requestId ?? null,
      sourceIds: serverInput.sourceIds ? [...serverInput.sourceIds] : [],
      family: serverInput.family,
      operation: serverInput.operation,
      capabilityId: serverInput.capabilityId,
      summary: serverInput.summary ?? null,
      providerRef: serverInput.providerRef ?? null,
      serviceRef: serverInput.serviceRef ?? null,
      redactionClass: serverInput.redactionClass,
    };
    return startCapabilityCallOffMain(owner, {
      ...(serverInput.callId !== undefined ? { callId: serverInput.callId } : {}),
      context,
      ...(serverInput.decision !== undefined ? { decision: serverInput.decision } : {}),
      ...(serverInput.admissionProof !== undefined
        ? { admissionProof: serverInput.admissionProof }
        : {}),
      ...(serverInput.requireAdmissionProof !== undefined
        ? { requireAdmissionProof: serverInput.requireAdmissionProof }
        : {}),
      ...(serverInput.auditLineage !== undefined ? { auditLineage: serverInput.auditLineage } : {}),
      ...(serverInput.systemPromptDigest !== undefined
        ? { systemPromptDigest: serverInput.systemPromptDigest }
        : {}),
      ...(serverInput.now !== undefined ? { now: serverInput.now.toISOString() } : {}),
    });
  }

  const wsInput = input as StartCapabilityCallInput;
  if (wsInput.workspaceId !== owner.workspaceId) {
    return Promise.reject(new Error('Capability call database owner mismatch.'));
  }
  const context: GatewayCallContext = {
    workspaceId: wsInput.workspaceId,
    authorityActor: wsInput.authorityActor ?? null,
    ...(wsInput.authentication !== undefined ? { authentication: wsInput.authentication } : {}),
    threadId: wsInput.threadId ?? null,
    turnId: wsInput.turnId ?? null,
    itemId: wsInput.itemId ?? null,
    agentId: wsInput.agentId ?? null,
    launchId: wsInput.launchId ?? null,
    packageSnapshotId: wsInput.packageSnapshotId ?? null,
    schemaSnapshotId: wsInput.schemaSnapshotId ?? null,
    runtimeOriginRef: wsInput.runtimeOriginRef ?? null,
    runtimeCacheLineageRef: wsInput.runtimeCacheLineageRef ?? null,
    requestId: wsInput.requestId ?? null,
    sourceIds: wsInput.sourceIds ? [...wsInput.sourceIds] : [],
    family: wsInput.family,
    operation: wsInput.operation,
    capabilityId: wsInput.capabilityId,
    summary: wsInput.summary ?? null,
    providerRef: wsInput.providerRef ?? null,
    serviceRef: wsInput.serviceRef ?? null,
    redactionClass: wsInput.redactionClass,
  };
  const systemPromptDigest = wsInput.systemPromptDigest ?? wsInput.freshSystemPromptDigest;
  return startCapabilityCallOffMain(owner, {
    ...(wsInput.callId !== undefined ? { callId: wsInput.callId } : {}),
    context,
    ...(wsInput.decision !== undefined ? { decision: wsInput.decision } : {}),
    ...(wsInput.admissionProof !== undefined ? { admissionProof: wsInput.admissionProof } : {}),
    ...(wsInput.requireAdmissionProof !== undefined
      ? { requireAdmissionProof: wsInput.requireAdmissionProof }
      : {}),
    ...(wsInput.auditLineage !== undefined ? { auditLineage: wsInput.auditLineage } : {}),
    ...(systemPromptDigest !== undefined ? { systemPromptDigest } : {}),
    ...(wsInput.initializeRaw !== undefined ? { initializeRaw: wsInput.initializeRaw } : {}),
    ...(wsInput.now !== undefined ? { now: wsInput.now.toISOString() } : {}),
  });
}

/** Records measurements through the off-Main Gateway owner for either canonical database scope. */
export async function recordUsage(input: RecordUsageInput): Promise<string[]> {
  const owner = input.workspaceDb;
  if (owner.scope === 'core' && input.serverWorkCall?.call.id === input.call.id) {
    return input.serverWorkCall.recordUsage(input);
  }
  if (
    owner.scope === 'workspace' &&
    (!('workspaceId' in input.call.context) || input.call.context.workspaceId !== owner.workspaceId)
  ) {
    throw new Error('Usage record database owner mismatch.');
  }
  const callId = input.call.id;
  const auditLineage = input.auditLineage && {
    commandRequestId: input.auditLineage.commandRequestId,
  };
  const recordedAt = (input.now ?? new Date()).toISOString();
  try {
    return await recordUsageOffMain(owner, {
      call: input.call,
      records: input.records,
      auditLineage,
      now: recordedAt,
    });
  } catch (error) {
    // A lost ACK cannot authorize a new failure diagnosis for the original command.
    if (!(error instanceof ControlStoreWorkerError && error.commit === 'unknown')) {
      try {
        await finishCapabilityCall({
          workspaceDb: owner,
          callId,
          auditLineage,
          status: 'failed',
          errorCode: 'usage_record_failed',
        });
      } catch {
        // Best-effort failure record after definite usage refusal.
      }
    }
    throw error;
  }
}

/** Finishes the actual Call and linked Audit through its off-Main database owner. */
export async function finishCapabilityCall(input: FinishCapabilityCallInput): Promise<void> {
  const { workspaceDb, now, callId, serverWorkCall, ...finish } = input;
  if (workspaceDb.scope === 'core' && serverWorkCall?.call.id === callId) {
    await serverWorkCall.finish({ ...finish, ...(now ? { now } : {}) });
    return;
  }
  await finishCapabilityCallOffMain(workspaceDb, {
    callId,
    status: finish.status,
    errorCode: finish.errorCode,
    upstreamHttpStatus: finish.upstreamHttpStatus,
    refusedResultBytes: finish.refusedResultBytes,
    deliveredKnowledgeAnswer: finish.deliveredKnowledgeAnswer,
    auditLineage: finish.auditLineage,
    now: (now ?? new Date()).toISOString(),
  });
}

/** Schema attribution uses the off-Main Call owner. */
export async function stampCapabilityCallSchemaSnapshot(
  input: StampCapabilityCallSchemaSnapshotInput
): Promise<void> {
  if (input.workspaceDb.scope === 'core') {
    throw new OperationError(
      'server_work_unavailable',
      'Server capability schema stamping is unavailable.',
      503
    );
  }
  await stampCapabilityCallSchemaSnapshotOffMain(
    input.workspaceDb.dataRoot,
    input.workspaceDb.workspaceId,
    input.callId,
    input.schemaSnapshotId
  );
}

/** Commits route lineage through the off-Main Call owner before dependent observations. */
export async function writeGatewayRouteLineage(
  input: GatewayCallLedgerBinding & {
    readonly logicalModelId: string;
    readonly entry: GatewayRouteLineageEntry;
    readonly entryIndex?: number | undefined;
  }
): Promise<number> {
  if (input.workspaceDb.scope === 'core' && input.serverWorkCall?.call.id === input.call.id) {
    return input.serverWorkCall.writeRouteLineage({
      logicalModelId: input.logicalModelId,
      entry: input.entry,
      entryIndex: input.entryIndex,
    });
  }
  return writeGatewayRouteLineageOffMain(input.workspaceDb, {
    callId: input.call.id,
    logicalModelId: input.logicalModelId,
    entry: input.entry,
    entryIndex: input.entryIndex,
  });
}

/** What the recorded calls of one Turn used, and how many of them went on to another route member. */
export type TurnUsage = Pick<TimelineRunEntry, 'usage' | 'fallback'>;

const TURN_MEASUREMENTS = 8;
const TurnMeasurementSchema = z.object({
  category: UsageRecordSchema.shape.category,
  unit: UsageRecordSchema.shape.unit,
  source: z.string().min(1).max(96).nullable(),
  quantity: UsageRecordSchema.shape.quantity,
});

/**
 * Sums what is recorded for every call of one Turn. A number is complete only when the Turn has
 * ended and nothing is unknown: a call that failed before the model answered has no record, and when
 * a later attempt answered, nobody knows what the earlier one used.
 */
export function readTurnUsageInTx(
  tx: StorageReadTx,
  turn: { workspaceId: string; threadId: string; turnId: string; ended: boolean }
): TurnUsage {
  const ofTurn = [turn.workspaceId, turn.threadId, turn.turnId] as const;
  const calls = tx.get<{ llm: number; unmeasured: number; unrouted: number; fallback: number }>(
    `SELECT COUNT(*) AS llm,
            TOTAL(NOT measured OR attempts > 1) AS unmeasured,
            TOTAL(reached = 0 OR excluded > 0) AS unrouted,
            TOTAL(reached > 1) AS fallback
     FROM (
       SELECT EXISTS (
                SELECT 1 FROM usage_records u WHERE u.capability_call_id = c.call_id
              ) AS measured,
              COUNT(DISTINCT CASE WHEN e.value ->> '$.kind' = 'attempt'
                                  THEN e.value ->> '$.routeMemberId' END) AS reached,
              TOTAL(e.value ->> '$.kind' = 'attempt') AS attempts,
              TOTAL(e.value ->> '$.kind' = 'unavailable') AS excluded
       FROM capability_calls c INDEXED BY capability_calls_turn_family_idx
       LEFT JOIN json_each(
         CASE WHEN c.schema_version = 1 AND json_valid(c.extensions_json)
              THEN c.extensions_json END,
         '$."openkit.gateway/routeLineage".entries'
       ) e
       WHERE c.workspace_id = ? AND c.thread_id = ? AND c.turn_id = ? AND c.family = 'llm'
       GROUP BY c.call_id
     )`,
    ...ofTurn
  )!;
  // Tokens and cost come first, so a limit never drops them by chance.
  const groups = tx.all<Record<string, unknown>>(
    `SELECT u.schema_version, u.category, u.unit, u.source, SUM(u.quantity) AS quantity
     FROM capability_calls c INDEXED BY capability_calls_turn_family_idx
     JOIN usage_records u INDEXED BY usage_records_capability_call_idx
       ON u.capability_call_id = c.call_id
     WHERE c.workspace_id = ? AND c.thread_id = ? AND c.turn_id = ?
     GROUP BY u.schema_version, u.category, u.unit, u.source
     ORDER BY u.unit NOT IN ('tokens', 'usd'), u.category, u.unit, u.source`,
    ...ofTurn
  );
  const readable = groups.flatMap(({ schema_version, ...group }) => {
    const parsed = TurnMeasurementSchema.safeParse(group);
    return schema_version === 1 && parsed.success ? [parsed.data] : [];
  });
  const measurements = readable.slice(0, TURN_MEASUREMENTS);
  const coverage = (complete: boolean) =>
    turn.ended && complete ? ('complete' as const) : ('partial' as const);
  return {
    usage: measurements.length
      ? {
          measurements,
          coverage: coverage(calls.unmeasured === 0 && measurements.length === groups.length),
        }
      : null,
    fallback:
      calls.llm > calls.unrouted || calls.fallback > 0
        ? { callsWithFallback: calls.fallback, coverage: coverage(calls.unrouted === 0) }
        : null,
  };
}
