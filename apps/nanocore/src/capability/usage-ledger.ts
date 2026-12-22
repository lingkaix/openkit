import type {
  CapabilityCall,
  GatewayRouteLineageEntry,
  ServerUsageRecord,
  UsageRecord,
} from '@openkit/protocol';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import type { CapabilityCallFamily } from '../storage/schema/index.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  assertWorkspaceCapabilityActor,
  type CapabilityAuditLineage,
  type CapabilityCallLedgerRecord,
  type CapabilityLedgerOwner,
  type CurrentLaunchLlmUsage,
  finishCapabilityCallOffMain,
  type GatewayCallContext,
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  mcpToolContactUsage,
  normalizeCapabilityRequestId,
  parseSourceIdsJson,
  type RecordedTurnEnvironment,
  readLatestCurrentLaunchLlmUsageOffMain,
  readRecordedTurnEnvironmentOffMain,
  recordUsageOffMain,
  recoverRunningCapabilityCallsOffMain,
  type ServerGatewayCallContext,
  type StartedCapabilityCall,
  sourceIdsJson,
  stampCapabilityCallSchemaSnapshotOffMain,
  startCapabilityCallOffMain,
  type UsageMeasurementInput,
  writeGatewayRouteLineageOffMain,
} from './gateway-storage.js';

export type {
  CapabilityAuditLineage,
  CapabilityCallLedgerRecord,
  CapabilityLedgerOwner,
  CurrentLaunchLlmUsage,
  GatewayCallContext,
  RecordedTurnEnvironment,
  ServerGatewayCallContext,
  StartedCapabilityCall,
  UsageMeasurementInput,
};

export {
  assertWorkspaceCapabilityActor,
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
  mcpToolContactUsage,
  normalizeCapabilityRequestId,
  parseSourceIdsJson,
  readLatestCurrentLaunchLlmUsageOffMain,
  readRecordedTurnEnvironmentOffMain,
  recoverRunningCapabilityCallsOffMain,
  sourceIdsJson,
};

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
  readonly auditLineage?: CapabilityAuditLineage | undefined;
  readonly workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'core' }>;
  readonly callId?: string | undefined;
  readonly systemPromptDigest?: string | undefined;
  readonly now?: Date | undefined;
}

/** Input for starting one capability call. */
export interface StartCapabilityCallInput extends GatewayCallContext {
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

/** Input for recovering non-terminal capability calls after restart. */
export interface RecoverRunningCapabilityCallsInput {
  readonly workspaceDb: CapabilityLedgerOwner;
  readonly now?: Date | undefined;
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
    ...(wsInput.auditLineage !== undefined ? { auditLineage: wsInput.auditLineage } : {}),
    ...(systemPromptDigest !== undefined ? { systemPromptDigest } : {}),
    ...(wsInput.initializeRaw !== undefined ? { initializeRaw: wsInput.initializeRaw } : {}),
    ...(wsInput.now !== undefined ? { now: wsInput.now.toISOString() } : {}),
  });
}

/**
 * Settles one MCP call with contacted usage and its terminal mutation in one off-Main transaction.
 */
export async function finishMcpToolCall(
  call: StartedCapabilityCall,
  workspaceDb: Extract<CapabilityLedgerOwner, { readonly scope: 'workspace' }>,
  finish: Pick<
    FinishCapabilityCallInput,
    'status' | 'errorCode' | 'upstreamHttpStatus' | 'refusedResultBytes'
  > & {
    readonly clearItem?: boolean | undefined;
    readonly goalEscalationId?: string | undefined;
    readonly decision?: unknown;
  },
  contacted = true
): Promise<void> {
  const now = new Date().toISOString();
  try {
    await finishCapabilityCallOffMain(workspaceDb, {
      callId: call.id,
      status: finish.status,
      errorCode: finish.errorCode,
      upstreamHttpStatus: finish.upstreamHttpStatus,
      refusedResultBytes: finish.refusedResultBytes,
      ...(finish.clearItem ? { clearItem: true } : {}),
      ...(contacted
        ? {
            usage: {
              call: { id: call.id, inserted: call.inserted, context: call.context },
              records: mcpToolContactUsage(now).records,
              now,
            },
          }
        : {}),
      now,
    });
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') throw error;
    if (
      contacted &&
      ((error instanceof OperationError && error.code === 'usage_record_failed') ||
        (error instanceof TypeError && error.message === 'Unsupported retained record format.'))
    ) {
      try {
        await finishCapabilityCall({
          workspaceDb,
          callId: call.id,
          status: 'failed',
          errorCode: 'usage_record_failed',
        });
      } catch {
        // Best-effort diagnostic finish after rolled-back usage write.
      }
    }
    throw error;
  }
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

/** Terminates non-terminal capability calls left behind by a prior process off Main. */
export function recoverRunningCapabilityCalls(
  input: RecoverRunningCapabilityCallsInput
): Promise<number> {
  return recoverRunningCapabilityCallsOffMain(input.workspaceDb, input.now);
}

/** Reads Server calls from Core DB off Main. */
export async function listServerCapabilityCalls(
  core: { readonly dataRoot: string },
  caller?: StorageCaller
): Promise<CapabilityCallLedgerRecord[]> {
  return listCapabilityCallsOffMain({ scope: 'core', dataRoot: core.dataRoot }, { caller });
}

/** Reads Server usage measurements from Core DB off Main. */
export async function listServerUsageRecords(
  core: { readonly dataRoot: string },
  caller?: StorageCaller
): Promise<ServerUsageRecord[]> {
  return (await listUsageRecordsOffMain(
    { scope: 'core', dataRoot: core.dataRoot },
    { caller }
  )) as ServerUsageRecord[];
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

function retiredSyncRead(name: string): never {
  throw new OperationError(
    'storage_unavailable',
    `Synchronous Main capability ledger read (${name}) is retired; use the off-Main Gateway reader.`,
    503
  );
}

/** Retired sync helper: callers must use `listCapabilityCallsOffMain`. */
export function listWorkspaceTurnCapabilityCalls(
  _workspaceDb: CapabilityLedgerOwner,
  _input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly family: CapabilityCallFamily;
  }
): CapabilityCallLedgerRecord[] {
  retiredSyncRead('listWorkspaceTurnCapabilityCalls');
}

/** Retired sync helper: callers must use `listCapabilityCallsOffMain`. */
export function listWorkspaceCapabilityCalls(
  _workspaceDb: CapabilityLedgerOwner,
  _workspaceId: string,
  _selection?: 'unsettled'
): CapabilityCallLedgerRecord[] {
  retiredSyncRead('listWorkspaceCapabilityCalls');
}

/** Retired sync helper: callers must use `readRecordedTurnEnvironmentOffMain`. */
export function readRecordedTurnEnvironment(
  _workspaceDb: CapabilityLedgerOwner,
  _input: { workspaceId: string; threadId: string; turnId: string }
): RecordedTurnEnvironment {
  retiredSyncRead('readRecordedTurnEnvironment');
}

/** Retired sync helper: callers must use `listUsageRecordsOffMain`. */
export function listWorkspaceUsageRecords(
  _workspaceDb: CapabilityLedgerOwner,
  _workspaceId: string
): UsageRecord[] {
  retiredSyncRead('listWorkspaceUsageRecords');
}

/** Retired sync helper: callers must use `readLatestCurrentLaunchLlmUsageOffMain`. */
export function readLatestCurrentLaunchLlmUsage(
  _workspaceDb: CapabilityLedgerOwner,
  _input: {
    readonly launchId: string;
    readonly threadId: string;
    readonly workspaceId: string;
  }
): CurrentLaunchLlmUsage | null {
  retiredSyncRead('readLatestCurrentLaunchLlmUsage');
}
